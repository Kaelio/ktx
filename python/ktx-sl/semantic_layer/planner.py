from __future__ import annotations

import logging
import re
from collections import Counter
from collections.abc import Sequence

import sqlglot
from sqlglot import exp
from sqlglot.errors import ParseError, TokenError

from semantic_layer.graph import RELATIONSHIP_INVERSE, JoinGraph
from semantic_layer.models import (
    ColumnRole,
    ColumnVisibility,
    MeasureDefinition,
    MeasureGroup,
    MeasureWindow,
    OrderByClause,
    Provenance,
    QueryDimension,
    ResolvedColumn,
    ResolvedJoin,
    ResolvedMeasure,
    ResolvedPlan,
    SemanticQuery,
    SourceDefinition,
)
from semantic_layer.parser import (
    ExpressionParser,
    _strip_quotes,
    aggregate_key,
    outermost_aggregates,
    parse_predicate,
    quote_name,
    quote_reserved_identifiers,
    source_identifier,
    to_alias,
)
from semantic_layer.windows import TimeFilters, column_ref, is_column

# DIALECT CONVENTION:
#   User-authored measure `expr`, `filter`, and computed-column fragments must
#   be parsed with `read=self.dialect`. Authors write in the connection's
#   native dialect (per sl_capture); parsing as postgres silently drops
#   dialect-specific tokens. When re-emitting ASTs as strings for later
#   composition, use `sql(dialect=self.dialect)` so dialect-specific
#   functions (e.g. BigQuery `TIMESTAMP_SUB`, Snowflake `DATEADD`) survive.

logger = logging.getLogger(__name__)


def _contains_sql_comment(text: str, dialect: str) -> bool:
    """True if the text carries a comment, using the dialect's own tokenizer so
    every comment form (`--`, `/* */`, `#`, and comments after dialect-specific
    quoting like E'' or $$) is caught. A tokenizer failure is left for the parse
    step to reject."""
    try:
        tokens = sqlglot.tokenize(text, read=dialect)
    except (ParseError, TokenError):
        return False
    return any(token.comments for token in tokens)


# Aggregates whose result stays the same when a row is repeated.
_IGNORES_REPEATS = (
    exp.AnyValue,
    exp.ApproxDistinct,
    exp.Distinct,
    exp.LogicalAnd,
    exp.LogicalOr,
    exp.Max,
    exp.Min,
)


def _is_condition(node: exp.Expression) -> bool:
    """Whether `node` only decides which branch of a CASE or IF applies."""
    while node.parent:
        if node.arg_key == "this" and isinstance(node.parent, (exp.Case, exp.If)):
            return True
        node = node.parent
    return False


_DAY_OR_LONGER = frozenset({"day", "week", "month", "quarter", "year"})


def window_time_column(source: SourceDefinition, mdef: MeasureDefinition) -> str:
    """The column that says which day a row belongs to, for a measure with a window."""
    times = [c.name for c in source.columns if c.type == "time"]
    default = source.default_time_dimension and source.default_time_dimension.dbt
    column = mdef.time_column or (default if default in times else None)
    if column is None:
        main = [c.name for c in source.columns if c.role == ColumnRole.TIME]
        candidates = main or times
        column = candidates[0] if len(candidates) == 1 else None
    if column not in times:
        kind = "a window" if mdef.window or mdef.grain_to_date else "an offset"
        listed = ", ".join(times) or "(none)"
        raise ValueError(
            f"Measure '{mdef.name}' on source '{source.name}' has {kind}, so "
            f"'time_column' must name one of its time columns: {listed}."
            if column is None
            else f"Measure '{mdef.name}' on source '{source.name}' has the time_column "
            f"'{column}', which is not one of its time columns: {listed}."
        )
    return column


class QueryPlanner:
    def __init__(
        self,
        sources: dict[str, SourceDefinition],
        graph: JoinGraph,
        *,
        dialect: str = "postgres",
    ):
        self.sources = sources
        self.graph = graph
        self.dialect = dialect
        self.parser = ExpressionParser(dialect=dialect)
        self.sources = {
            name: self._shift_windows(source) for name, source in sources.items()
        }

    def plan(self, query: SemanticQuery) -> ResolvedPlan:
        # 0. Validate column visibility
        self._validate_visibility(query)

        # 1. Resolve dimensions
        dimensions = self._resolve_dimensions(query.dimensions)

        # 2. Resolve measures (parse, look up pre-defined, classify)
        raw_measures = self._resolve_measures(query.measures, dimensions, query.filters)
        if filter_only := self._filter_only_measures(query.filters, raw_measures):
            raw_measures = self._resolve_measures(
                query.measures + filter_only, dimensions, query.filters
            )

        if query.predefined_measures_only:
            self._reject_composed_measures(raw_measures)
            self._reject_composed_filter_aggregates(query.filters)
            self._reject_raw_sql_query_inputs(query.filters, dimensions, raw_measures)

        raw_measures = self._split_measures_across_sources(raw_measures, dimensions)

        # 3. Topological sort for derived measures
        measures = self._topological_sort_measures(raw_measures)

        # 3a. Apply query-time segments (AND each into matching measures' filter)
        measures = self._apply_query_segments(measures, query.segments)

        # 3b. Validate column references exist
        self._validate_column_refs(measures, dimensions, query.filters)

        # 3c. Classify filters
        where_filters, having_filters = self._classify_filters(query.filters, measures)
        filter_measures = self._filter_measures(having_filters, measures)

        # 4. Collect all referenced sources
        source_refs: set[str] = set()
        for m in measures:
            if not m.is_derived:
                source_refs.add(m.source_name)
                source_refs.update(self.parser.extract_source_refs(m.expr))
                if m.filter:
                    source_refs.update(self.parser.extract_source_refs(m.filter))
        for d in dimensions:
            refs = self.parser.extract_source_refs(d.field)
            source_refs.update(refs)
        for f in where_filters:
            source_refs.update(self.parser.extract_source_refs(f))
        for f in having_filters:
            # A measure it names may be built from other sources than its own.
            tree = parse_predicate(f, self.dialect)
            named = {id(c): ref[0] for c, ref in self._predefined_ref_nodes(tree)}
            read = {c.table for c in tree.find_all(exp.Column) if id(c) not in named}
            source_refs.update(
                self.parser.extract_source_refs(f) - ({*named.values()} - read)
            )

        if not source_refs:
            raise ValueError("Query does not reference any sources")

        # 5. Determine anchor source (must happen BEFORE resolve_join_tree)
        anchor_source = self._pick_anchor(
            measures,
            dimensions,
            source_refs,
            include_empty=query.include_empty,
        )

        # 6. Check that the sources are connected
        joins = self._join_tree(source_refs, anchor_source)

        # 7. Detect fanout / chasm trap
        grouped = measures + filter_measures
        has_fan_out, measure_groups, fan_out_desc, locality_descs = (
            self._detect_fan_out(grouped, dimensions, where_filters)
        )

        if any(m.window for m in measures):
            measure_groups = self._split_by_window(
                measure_groups
                or [
                    MeasureGroup(source_name=source, measures=own)
                    for source, own in self._by_source(grouped).items()
                ]
            )
            self._check_window_query(measure_groups, dimensions, where_filters)

        shared = [d.field for d in dimensions] + where_filters
        empty_groups = None

        # 8. Join from the measures' own source: the shortest path from a dimension
        # can lead around it, such as customers -> favorite product for orders.
        if measure_groups:
            for group in measure_groups:
                group.joins = self._join_tree(source_refs, group.source_name)
            joins = list(
                {
                    frozenset((j.from_source, j.to_source, j.on)): j
                    for group in measure_groups
                    for j in group.joins
                }.values()
            )
            if (
                query.include_empty
                and dimensions
                and anchor_source not in {g.source_name for g in measure_groups}
            ):
                # A dimension group may have rows in no fact table at all.
                needed = set().union(*map(self.parser.extract_source_refs, shared))
                empty_groups = MeasureGroup(
                    source_name=anchor_source,
                    measures=[],
                    joins=self._needed_joins(
                        self._reroot(joins, anchor_source), needed
                    ),
                )
        elif groups := self._by_source(grouped):
            root, own = next(iter(groups.items()))
            joins = self._join_tree(source_refs, root)
            if anchor_source != root:
                # Neither table has all the groups: an order may lack a customer, and
                # a customer an order. Read both.
                measure_groups = [
                    MeasureGroup(source_name=root, measures=own, joins=joins)
                ]
                needed = set().union(*map(self.parser.extract_source_refs, shared))
                empty_groups = MeasureGroup(
                    source_name=anchor_source,
                    measures=[],
                    joins=self._needed_joins(
                        self._reroot(joins, anchor_source), needed
                    ),
                )
        if measure_groups:
            for group in measure_groups:
                own = [e for m in group.measures for e in (m.expr, m.filter or "")]
                refs = map(self.parser.extract_source_refs, shared + own)
                self._reject_ambiguous_joins(group.joins, set().union(*refs))
        else:
            self._reject_ambiguous_joins(joins, source_refs)
        sources_used = {anchor_source}.union(
            *((j.from_source, j.to_source) for j in joins)
        )

        # 9. Compute anchor grain
        dim_sources = set()
        for d in dimensions:
            refs = self.parser.extract_source_refs(d.field)
            dim_sources.update(refs)
        anchor_grain = []
        for d in dimensions:
            anchor_grain.append(d.field)

        # 10. Build resolved columns
        columns = self._build_columns(measures, dimensions)
        as_of_columns = self._as_of_columns(measures, dimensions, columns)
        columns += [
            ResolvedColumn(name=name, provenance=Provenance.DIMENSION)
            for name in as_of_columns.values()
        ]

        # 11. Build join path descriptions
        join_paths = [f"{j.on} ({j.relationship})" for j in joins]

        # 12. Resolve order_by
        order_by_clauses = []
        for ob in query.order_by:
            if isinstance(ob, dict):
                order_by_clauses.append(OrderByClause(**ob))
            elif isinstance(ob, str):
                order_by_clauses.append(OrderByClause(field=ob))
            else:
                order_by_clauses.append(ob)

        return ResolvedPlan(
            sources_used=sorted(sources_used),
            join_paths=join_paths,
            joins=joins,
            anchor_source=anchor_source,
            anchor_grain=anchor_grain,
            fan_out_description=fan_out_desc,
            has_fan_out=has_fan_out,
            measure_groups=measure_groups,
            empty_groups=empty_groups,
            aggregate_locality=locality_descs,
            where_filters=where_filters,
            having_filters=having_filters,
            columns=columns,
            measures=measures,
            filter_measures=filter_measures,
            dimensions=dimensions,
            order_by=order_by_clauses,
            limit=query.limit,
            include_empty=query.include_empty,
            as_of_columns=as_of_columns,
            window_notes=self._window_notes(measures, dimensions, as_of_columns),
        )

    @staticmethod
    def _split_by_window(groups: list[MeasureGroup]) -> list[MeasureGroup]:
        """Give each window of a source its own group, because it reads other rows."""
        return [
            MeasureGroup(
                source_name=group.source_name,
                measures=[m for m in group.measures if m.window == window],
                window=window,
            )
            for group in groups
            for window in dict.fromkeys(m.window for m in group.measures)
        ]

    def _check_window_query(
        self,
        groups: list[MeasureGroup],
        dimensions: list[QueryDimension],
        where_filters: list[str],
    ) -> None:
        """Reject dimensions and filters that can't tell which days to show."""
        for group in groups:
            if group.window is None:
                continue
            filters = TimeFilters(
                where_filters,
                group.window.time_column,
                self.dialect,
                group.window.kind,
            )
            on_time = self._time_dimensions(group.window, dimensions)
            self._reject_related_columns(
                group.window,
                [d.field for d in dimensions if d not in on_time],
                where_filters,
            )
            for d in on_time:
                grain = d.granularity or ""
                if grain not in _DAY_OR_LONGER and not grain.startswith("week_"):
                    names = ", ".join(m.name for m in group.measures)
                    raise ValueError(
                        f"{names} can't be split by {d.field}"
                        f"{f' by {grain}' if grain else ''}, because {group.window.kind} "
                        f"{'ends on a' if group.window.unit else 'moves a'} whole day. "
                        f"Give {d.field} a granularity of day or longer."
                    )
            if group.window.offset:
                self._check_offset(group, [d.granularity or "" for d in on_time])
                if not (on_time or group.window.unit or filters.days):
                    names = ", ".join(m.name for m in group.measures)
                    raise ValueError(
                        f"{names} needs a period to compare with the one "
                        f"{group.window.offset.label} earlier. Add "
                        f"{group.window.time_column} as a dimension with a granularity "
                        f"such as 'month', or a filter on it."
                    )

    @staticmethod
    def _check_offset(group: MeasureGroup, grains: list[str]) -> None:
        """Reject an offset that moves a period to parts of two others."""
        offset = group.window and group.window.offset
        if not offset or "day" in grains:
            return
        in_days = offset.unit in ("day", "week")
        for grain in grains:
            if grain.startswith("week"):
                fits = offset.unit == "week" or (in_days and offset.count % 7 == 0)
                advice = "weeks, such as '4 weeks' or '52 weeks'"
            else:
                fits = not in_days
                advice = "months, quarters or years"
            if not fits:
                names = ", ".join(m.name for m in group.measures)
                raise ValueError(
                    f"{names} can't be shown by {grain}, because {offset.label} earlier "
                    f"isn't a whole {grain}. Use a measure with an offset in {advice}, or "
                    f"a granularity of day."
                )

    def _reject_related_columns(
        self, window: MeasureWindow, dimensions: list[str], filters: list[str]
    ) -> None:
        """Reject what would split or leave out the rows of a window by their own time.

        That is the time column inside an expression of a dimension, and any column
        computed from the same one: a filter on `order_day` for a window on `ordered_at`.
        """
        time_column = window.time_column
        source_name, column = column_ref(time_column, self.dialect) or ("", "")
        actual_name = self.graph.alias_map.get(source_name, source_name)
        computed = {
            c.name.lower(): c.expr
            for c in self.sources[actual_name].columns
            if c.expr is not None
        }

        def _base(name: str) -> set[str]:
            name = name.lower()
            if name not in computed:
                return {name}
            tree = parse_predicate(computed[name], self.dialect)
            return {name} | {c.name.lower() for c in tree.find_all(exp.Column)}

        exprs = [(d, True) for d in dimensions] + [(f, False) for f in filters]
        for expr, is_dimension in exprs:
            for node in parse_predicate(expr, self.dialect).find_all(exp.Column):
                if node.table not in ("", source_name):
                    continue
                is_time = is_column(node, source_name, column)
                if is_time and not is_dimension:
                    continue  # it chooses the days to show
                if is_time or _base(node.name) & _base(column):
                    advice = f"Use '{time_column}'"
                    if is_dimension:
                        advice += " with a granularity such as 'day' or 'month'"
                    raise ValueError(
                        f"'{expr}' can't be used with a measure that has {window.kind} "
                        f"on '{time_column}', because it reads the time of each row "
                        f"instead of the day that is shown. {advice}."
                    )

    def _time_dimensions(
        self, window: MeasureWindow, dimensions: list[QueryDimension]
    ) -> list[QueryDimension]:
        """The dimensions on the time column of a window."""
        time = column_ref(window.time_column, self.dialect)
        return [d for d in dimensions if column_ref(d.field, self.dialect) == time]

    def _as_of_columns(
        self,
        measures: list[ResolvedMeasure],
        dimensions: list[QueryDimension],
        columns: list[ResolvedColumn],
    ) -> dict[str, str]:
        """Name a result column for the day that windows end on, if no dimension tells."""
        taken = {c.name for c in columns}
        result: dict[str, str] = {}
        for window in dict.fromkeys(m.window for m in measures if m.window):
            time_column = window.time_column
            on_time = self._time_dimensions(window, dimensions)
            is_shown = on_time and (
                not window.offset or any(d.granularity == "day" for d in on_time)
            )
            if time_column in result or is_shown:
                continue
            source, column = column_ref(time_column, self.dialect) or ("", "")
            if not self._is_declared_visible(
                self.graph.alias_map.get(source, source), column
            ):
                continue
            name = to_alias(f"{column}_as_of")
            if name in taken:
                name = to_alias(f"{source}_{column}_as_of")
            while name in taken:
                name = f"{name}_1"
            taken.add(name)
            result[time_column] = name
        return result

    def _window_notes(
        self,
        measures: list[ResolvedMeasure],
        dimensions: list[QueryDimension],
        as_of_columns: dict[str, str],
    ) -> list[str]:
        """Say which days the values of windows are for, unless they are shown by day."""
        notes = []
        for window in dict.fromkeys(m.window for m in measures if m.window):
            grains = {d.granularity for d in self._time_dimensions(window, dimensions)}
            if "day" in grains:
                continue
            names = ", ".join(m.name for m in measures if m.window == window)
            as_of = as_of_columns.get(window.time_column)
            last_day = f"that has data{f', which is in {as_of}' if as_of else ''}"
            periods = " and ".join(sorted(map(str, grains)))
            earlier = window.offset.label if window.offset else ""
            if window.unit:
                when = f"{earlier} before" if earlier else "on"
                day = f"of each {periods} that has data" if periods else last_day
                value = f"the value {when} the last day {day}"
            elif periods:
                ends = f"has data up to the day in {as_of}" if as_of else "can be short"
                value = (
                    f"each {periods} has the value from {earlier} before. The last "
                    f"{periods} {ends}. If it isn't complete, it's still compared with "
                    f"all of the earlier one"
                )
            else:
                value = f"the rows from {earlier} before, up to the last day {last_day}"
            notes.append(
                f"{names} ({window.label}): {value}. Filters on {window.time_column} "
                f"choose the days to show"
                + (
                    ", not the earlier ones."
                    if earlier
                    else "; the window can start before them."
                )
            )
        return notes

    def _resolve_dimensions(self, dims: list[str | dict]) -> list[QueryDimension]:
        result = []
        seen: set[tuple[str, str | None]] = set()
        for d in dims:
            if isinstance(d, str):
                dim = QueryDimension(field=self._qualify_bare_column(d))
            elif isinstance(d, dict):
                field = d.get("field", "")
                dim = QueryDimension(**{**d, "field": self._qualify_bare_column(field)})
            else:
                continue
            key = (dim.field, dim.granularity)
            if key not in seen:
                seen.add(key)
                result.append(dim)
        return result

    def _qualify_bare_column(self, field: str) -> str:
        """Qualify a bare column name to source.column if unambiguous."""
        if "." in field or not field.strip().isidentifier():
            return field
        bare = field.strip()
        matches: list[str] = []
        for source_name, source in self.sources.items():
            if any(c.name == bare for c in source.columns):
                matches.append(source_name)
        if len(matches) == 1:
            return f"{quote_name(matches[0], self.dialect)}.{bare}"
        if len(matches) > 1:
            raise ValueError(
                f"Column '{bare}' is ambiguous: it exists in multiple sources "
                f"({', '.join(sorted(matches))}). Use a qualified name like "
                f"'{matches[0]}.{bare}' to disambiguate."
            )
        return field  # not found — leave as-is, downstream will error

    def _resolve_measures(
        self,
        raw: list[str | dict],
        dimensions: list[QueryDimension],
        filters: list[str] | None = None,
    ) -> list[ResolvedMeasure]:
        measures: list[ResolvedMeasure] = []
        # Collect all named measures for dependency detection
        named: set[str] = set()
        for m in raw:
            if isinstance(m, dict) and m.get("name"):
                named.add(m["name"])
        predefined_names = self._name_predefined_measures(raw)

        # Collect candidate sources from dimensions, other measures, and filters
        candidate_sources: set[str] = set()
        for d in dimensions:
            candidate_sources.update(self.parser.extract_source_refs(d.field))

        for m in raw:
            candidate_sources.update(self._extract_sources_from_raw_measure(m))

        for f in filters or ():
            if f and f.strip():
                candidate_sources.update(self.parser.extract_source_refs(f))

        for m in raw:
            if isinstance(m, str):
                measures.append(
                    self._resolve_measure_str(
                        m,
                        predefined_names,
                        candidate_sources=candidate_sources,
                    )
                )
            elif isinstance(m, dict):
                expr = m.get("expr", "")
                measures.append(
                    self._resolve_measure_expr(
                        expr,
                        m.get("name", expr),
                        named,
                        predefined_names,
                        candidate_sources=candidate_sources,
                    )
                )

        # Auto-add predefined measures that the requested ones are built from
        requested = {m.name for m in measures}
        dependencies = [
            self._resolve_measure_str(
                f"{quote_name(source_name, self.dialect)}.{measure_name}",
                predefined_names,
            )
            for (source_name, measure_name), name in predefined_names.items()
            if name not in requested
        ]
        # Expand pre-defined measure chains (e.g., profit = revenue - total_cost)
        measures = [
            self._expand_predefined_chain(m, predefined_names)
            for m in dependencies + measures
        ]
        # Qualify duplicate measure names across sources
        measures = self._qualify_duplicate_names(measures)
        return measures

    def _filter_only_measures(
        self, filters: list[str], requested: list[ResolvedMeasure]
    ) -> list[str]:
        """The predefined measures that only filters read.

        A filter reads the column if a source has one with the same name.
        """
        requested_refs = {m.qualified_ref for m in requested}
        known_names = {m.name for m in requested} | {
            c.name for source in self.sources.values() for c in source.columns
        }
        refs: list[tuple[str, str]] = []
        for f in filters:
            if not f or not f.strip():
                continue
            for column in parse_predicate(f, self.dialect).find_all(exp.Column):
                if column.table:
                    ref = self._predefined_ref(column)
                    if ref and self._has_column(*ref):
                        ref = None
                elif column.name in known_names:
                    ref = None
                else:
                    ref = self._resolve_unqualified_measure(column.name)
                if ref and ref not in refs and ".".join(ref) not in requested_refs:
                    refs.append(ref)
        return [f"{quote_name(source, self.dialect)}.{name}" for source, name in refs]

    def _filter_measures(
        self, having_filters: list[str], measures: list[ResolvedMeasure]
    ) -> list[ResolvedMeasure]:
        """The aggregates that filters write out and no measure provides.

        A measure with a filter of its own is not the aggregate it is built from:
        `sum(orders.amount)` is not the sum of the paid orders.
        """
        base = [m for m in measures if not m.is_derived]
        keys = [
            aggregate_key(parse_predicate(m.expr, self.dialect), self.dialect)
            for m in base
        ]
        known = {
            key for key, m in zip(keys, base) if m.filter is None and m.window is None
        }
        taken = {m.name for m in measures}
        result: list[ResolvedMeasure] = []
        for f in having_filters:
            for call in outermost_aggregates(parse_predicate(f, self.dialect)):
                key = aggregate_key(call, self.dialect)
                in_subquery = call.parent_select and call.parent_select.parent
                if key in known or in_subquery:
                    continue
                known.add(key)
                expr = call.sql(dialect=self.dialect)
                same = {m.source_name for k, m in zip(keys, base) if k == key}
                name, number = "ktx_filter", 1
                while name in taken:
                    number += 1
                    name = f"ktx_filter_{number}"
                taken.add(name)
                measure = ResolvedMeasure(
                    name=name, expr=expr, original_expr=expr, source_name=""
                )
                measure.source_name = self._filter_measure_source(
                    measure, same or {m.source_name for m in base}
                )
                result.append(measure)
        return result

    def _filter_measure_source(
        self, measure: ResolvedMeasure, measure_sources: set[str]
    ) -> str:
        """The source to aggregate at, given the sources of the query's measures."""
        refs = self.parser.extract_source_refs(measure.expr)
        if not refs:
            if len(measure_sources) != 1:
                self._raise_sourceless_measure_error(measure.expr, measure_sources)
            return next(iter(measure_sources))
        candidates = sorted(refs)
        # A maximum can be read from joined rows; a sum would count some twice.
        if len(measure_sources) == 1 and not self._repeatable_aggregates(measure):
            candidates = [*measure_sources, *candidates]
        return self._row_source(refs, candidates)

    def _row_source(self, refs: set[str], candidates: Sequence[str] = ()) -> str:
        """The source with one row per joined row of `refs`, such as orders for
        `sum(orders.quantity * customers.rate)`."""
        candidates = candidates or sorted(refs)
        return next(
            (
                name
                for name in candidates
                if all(self._joins_without_repeats(name, ref) for ref in refs)
            ),
            candidates[0],
        )

    def _has_column(self, source_name: str, name: str) -> bool:
        source = self.sources[self.graph.alias_map.get(source_name, source_name)]
        return any(c.name == name for c in source.columns)

    def _reject_composed_measures(self, measures: list[ResolvedMeasure]) -> None:
        composed = [m for m in measures if m.provenance is Provenance.COMPOSED]
        if not composed:
            return
        rejected = ", ".join(f"'{m.original_expr or m.expr}'" for m in composed)
        raise ValueError(
            f"Only predefined semantic-layer measures can be queried on this "
            f"connection (query_policy: semantic-layer-only); composed measure "
            f"expressions are not allowed: {rejected}. Use measures declared "
            f"on the semantic-layer sources, referenced as 'source.measure'."
        )

    def _reject_composed_filter_aggregates(self, filters: list[str]) -> None:
        # Predefined measures are compared in HAVING by name (e.g.
        # `orders.revenue > 100`), which parses as a plain column ref. Any
        # aggregate function written into a filter is therefore a runtime-composed
        # aggregate the policy forbids — without this guard it would slip through
        # `_classify_filters` into HAVING and evaluate an arbitrary aggregate.
        composed: list[str] = []
        for f in filters:
            if not f or not f.strip():
                continue
            for clause in self._split_top_level_and(f):
                if self.parser.parse(clause).is_aggregate:
                    composed.append(clause)
        if not composed:
            return
        rejected = ", ".join(f"'{c}'" for c in composed)
        raise ValueError(
            f"Only predefined semantic-layer measures can be queried on this "
            f"connection (query_policy: semantic-layer-only); filters may not "
            f"compose aggregate expressions: {rejected}. Filter on declared "
            f"dimensions or columns, or compare a predefined measure by name "
            f"(e.g. 'orders.revenue > 100')."
        )

    # Keys a caller filter (SELECT <proj> WHERE <expr>) or dimension
    # (SELECT <field>) may carry; any other clause means the caller closed the
    # WHERE/projection and appended SQL (UNION, ORDER BY, LIMIT, FOR UPDATE, ...).
    _FILTER_SELECT_ARGS = frozenset({"expressions", "where"})
    _DIMENSION_SELECT_ARGS = frozenset({"expressions"})

    # Pure scalar functions a caller predicate/expression may use, by sqlglot's
    # canonical sql_name(). Everything else — aggregates, engine-specific I/O
    # (read_csv, read_parquet, pg_read_file, dblink, ...), and unknown functions
    # (sql_name ANONYMOUS) — is refused, so file/SQL-executing functions cannot
    # slip in on a typed node.
    _SAFE_FUNCTION_NAMES = frozenset(
        {
            "case",
            "convert",
            "contains",
            "array",
            "date",
            "now",
            "datetime_add",
            "datetime_sub",
            "timestamp_add",
            "timestamp_sub",
            "timestampdiff",
            "date_from_parts",
            "ts_or_ds_to_timestamp",
            "time_str_to_time",
            "day_of_week",
            "lower",
            "upper",
            "trim",
            "ltrim",
            "rtrim",
            "btrim",
            "length",
            "char_length",
            "character_length",
            "substring",
            "substr",
            "left",
            "right",
            "concat",
            "concat_ws",
            "replace",
            "pad",
            "lpad",
            "rpad",
            "initcap",
            "reverse",
            "split_part",
            "str_position",
            "position",
            "strpos",
            "instr",
            "regexp_replace",
            "starts_with",
            "char",
            "chr",
            "ascii",
            "coalesce",
            "nullif",
            "ifnull",
            "nvl",
            "nvl2",
            "greatest",
            "least",
            "if",
            "iif",
            "abs",
            "round",
            "floor",
            "ceil",
            "ceiling",
            "mod",
            "power",
            "pow",
            "sqrt",
            "sign",
            "trunc",
            "ln",
            "log",
            "log10",
            "exp",
            "cast",
            "try_cast",
            "extract",
            "date_part",
            "date_trunc",
            "timestamp_trunc",
            "datetime_trunc",
            "current_date",
            "current_timestamp",
            "current_time",
            "now",
            "date_add",
            "date_sub",
            "dateadd",
            "datesub",
            "datediff",
            "date_diff",
            "to_date",
            "str_to_date",
            "ts_or_ds_to_date",
            "to_timestamp",
            "to_char",
            "time_to_str",
            "strftime",
            "year",
            "month",
            "day",
            "hour",
            "minute",
            "second",
            "quarter",
            "week",
            "weekofyear",
            "dayofweek",
            "dayofmonth",
            "dayofyear",
            "last_day",
            "make_date",
            "ts_or_ds_add",
            "ts_or_ds_diff",
            "todate",
            "toyear",
            "today",
            "datetime",
            "julianday",
            "current_datetime",
            "monthname",
            "find_in_set",
            "array_size",
            "array_length",
            "string_to_array",
            "md5",
            "age",
        }
    )

    _POLICY_PREFIX = (
        "Only predefined semantic-layer measures can be queried on this "
        "connection (query_policy: semantic-layer-only); "
    )
    _POLICY_HINT = (
        " Filter on declared dimensions or columns, or compare a predefined "
        "measure by name (e.g. 'orders.revenue > 100')."
    )

    def _reject_raw_sql_query_inputs(
        self,
        filters: list[str],
        dimensions: list[QueryDimension],
        measures: list[ResolvedMeasure],
    ) -> None:
        # Caller-supplied filters and dimensions are interpolated into the
        # generated SQL, so under semantic-layer-only each must be one plain
        # predicate / expression over declared, visible columns and measures:
        # no extra clause or statement, no subquery or table, no engine-specific
        # function, no comment. Declared measure/segment expressions are not
        # caller input and are unaffected.
        # A measure may be named bare in a filter (it resolves to its aggregate,
        # not a raw column): allow both source-declared names and the resolved
        # names a same-named measure from two sources is disambiguated to
        # (orders_revenue), which filter resolution recognises. Matched by exact
        # spelling, since that is what filter resolution turns into the total.
        measure_names = {
            measure.name
            for source in self.sources.values()
            for measure in source.measures
        }
        for measure in measures:
            measure_names.add(measure.name)
            measure_names.add(measure.original_name)
        for f in filters:
            if f and f.strip():
                self._reject_raw_sql_input(
                    f, kind="filter", measure_names=measure_names
                )
        for dimension in dimensions:
            field = dimension.field
            if field and field.strip():
                self._reject_raw_sql_input(
                    field, kind="dimension", measure_names=measure_names
                )

    def _reject_raw_sql_input(
        self, expr: str, *, kind: str, measure_names: set[str]
    ) -> None:
        prefix = self._POLICY_PREFIX
        hint = self._POLICY_HINT
        # Scanned on the raw text, not the parsed tree: sqlglot silently drops a
        # comment inside a call like lower(/* x */ col), but in the interpolated
        # SQL a comment can still hide appended tokens.
        if _contains_sql_comment(expr, self.dialect):
            raise ValueError(f"{prefix}a {kind} may not contain comments: '{expr}'.")
        wrapped = f"SELECT * WHERE {expr}" if kind == "filter" else f"SELECT {expr}"
        try:
            statements = [s for s in sqlglot.parse(wrapped, read=self.dialect) if s]
        except (ParseError, TokenError) as err:
            raise ValueError(
                f"{prefix}a {kind} could not be parsed: '{expr}'."
            ) from err
        # Exactly one plain SELECT: a set operation (UNION ...) parses to a
        # non-Select top node, and a second statement adds to the list.
        if len(statements) != 1 or type(statements[0]) is not exp.Select:
            raise ValueError(
                f"{prefix}a {kind} must be a single expression, not additional "
                f"SQL: '{expr}'.{hint}"
            )
        select = statements[0]
        allowed = (
            self._FILTER_SELECT_ARGS
            if kind == "filter"
            else self._DIMENSION_SELECT_ARGS
        )
        if any(value and key not in allowed for key, value in select.args.items()):
            raise ValueError(
                f"{prefix}a {kind} may not add clauses such as UNION, ORDER BY, "
                f"GROUP BY, LIMIT or FOR UPDATE: '{expr}'.{hint}"
            )
        if kind == "filter":
            node = select.args["where"].this
        else:
            projections = select.expressions
            if len(projections) != 1:
                raise ValueError(
                    f"{prefix}a dimension must be a single expression: '{expr}'.{hint}"
                )
            node = projections[0]
        self._reject_unsafe_sql_nodes(node, expr, kind, measure_names)

    def _reject_unsafe_sql_nodes(
        self, node: exp.Expression, expr: str, kind: str, measure_names: set[str]
    ) -> None:
        prefix = self._POLICY_PREFIX
        hint = self._POLICY_HINT
        for sub in node.walk():
            if isinstance(sub, (exp.Select, exp.Subquery, exp.Table)):
                raise ValueError(
                    f"{prefix}a {kind} may not contain a subquery or table "
                    f"reference: '{expr}'.{hint}"
                )
            # `*` (and `tbl.*`), DuckDB's COLUMNS(...), @@-style session
            # parameters (SessionParameter is not a Parameter subclass), and
            # placeholders read columns or state the model never declared.
            if isinstance(
                sub,
                (
                    exp.Star,
                    exp.Columns,
                    exp.Parameter,
                    exp.SessionParameter,
                    exp.Placeholder,
                ),
            ):
                raise ValueError(
                    f"{prefix}a {kind} may only name declared columns and "
                    f"measures: '{expr}'.{hint}"
                )
            # Only pure scalar functions on the allowlist are allowed. The name
            # is the raw name for an unknown function (sql_name is ANONYMOUS) and
            # the canonical sql_name otherwise, so file/SQL readers are refused
            # whether unknown (pg_read_file, dblink) or typed (read_csv), while a
            # legitimate function sqlglot leaves unknown (e.g. MySQL now) still
            # resolves by name. AND/OR parse as Binary functions, so operators
            # (Binary/Unary) are not gated here.
            if isinstance(sub, exp.Func) and not isinstance(
                sub, (exp.Binary, exp.Unary)
            ):
                # A schema-qualified call (schema.now()) parses as a function
                # under exp.Dot; its own name matches the allowlist but the
                # database runs the schema's custom function, so refuse it.
                if isinstance(sub.parent, exp.Dot):
                    raise ValueError(
                        f"{prefix}a {kind} may not call this function: '{expr}'.{hint}"
                    )
                fname = (
                    sub.name if isinstance(sub, exp.Anonymous) else sub.sql_name()
                ).lower()
                if fname not in self._SAFE_FUNCTION_NAMES:
                    raise ValueError(
                        f"{prefix}a {kind} may not call this function: '{expr}'.{hint}"
                    )
            if isinstance(sub, exp.Column):
                name = _strip_quotes(sub.name)
                if sub.table:
                    source = _strip_quotes(sub.table)
                    resolved = self.graph.alias_map.get(source, source)
                    if not self._is_declared_visible(resolved, name):
                        raise ValueError(
                            f"{prefix}'{source}.{name}' is not a declared, visible "
                            f"column or measure.{hint}"
                        )
                # A bare name binds to whatever column the database resolves it
                # against, which can be an undeclared physical column — even one
                # that shares a measure's name — so a column must be qualified.
                # Only a filter may name a measure bare, and only by the exact
                # spelling that filter resolution turns into the aggregate (any
                # other casing stays a raw column read); a dimension is always a
                # column read, never a measure, so a bare dimension is refused.
                elif kind != "filter" or name not in measure_names:
                    raise ValueError(
                        f"{prefix}column '{name}' must be written as a qualified "
                        f"'source.column' here.{hint}"
                    )

    def _is_declared_visible(self, resolved_source: str, name: str) -> bool:
        source = self.sources.get(resolved_source)
        if source is None:
            return False
        for col in source.columns:
            if col.name == name:
                return col.visibility != ColumnVisibility.HIDDEN
        return any(measure.name == name for measure in source.measures)

    def _name_predefined_measures(
        self, raw: list[str | dict]
    ) -> dict[tuple[str, str], str]:
        """Name every (source, measure) the query needs, directly or through another.

        Names are unique, since dependencies are matched by name from here on.
        """
        refs: list[tuple[str, str]] = []
        query_names: set[str] = set()
        for item in raw:
            expr = item
            if isinstance(item, dict):
                expr = item.get("expr", "")
                query_names.add(item.get("name", ""))
            elif ref := self._match_predefined_ref(item):
                refs.append(ref)
                continue
            else:
                query_names.add(self._auto_measure_name(item))
            refs.extend(sorted(self._extract_predefined_refs(expr)))

        # Grows while it is read, to reach the dependencies of dependencies.
        needed = list(dict.fromkeys(refs))
        for source_name, measure_name in needed:
            _, deps = self._measure_and_deps(source_name, measure_name)
            needed.extend(ref for ref in deps if ref not in needed)

        source_counts = Counter(name for _, name in needed)
        names: dict[tuple[str, str], str] = {}
        for source_name, measure_name in needed:
            name = measure_name
            if source_counts[name] > 1 or name in query_names:
                name = self._qualified_measure_name(source_name, measure_name)
            while name in query_names:
                name = f"{name}_1"
            names[source_name, measure_name] = name
        return names

    def _measure_and_deps(
        self, source_name: str, measure_name: str
    ) -> tuple[MeasureDefinition, list[tuple[str, str]]]:
        """A predefined measure and the (source, measure) pairs that it uses."""
        source = self.sources[self.graph.alias_map.get(source_name, source_name)]
        mdef = next(md for md in source.measures if md.name == measure_name)
        expr = self._qualify_aggregated_columns(
            mdef.expr, source_name, {c.name for c in source.columns}
        )
        mdef = mdef.model_copy(update={"expr": expr})
        deps = {(source_name, name) for name in self._measure_deps(mdef, source)}
        for _, (ref_source, name) in self._predefined_ref_nodes(
            parse_predicate(expr, self.dialect)
        ):
            deps.add((source_name if ref_source == source.name else ref_source, name))
        return mdef, sorted(deps)

    def _measure_deps(
        self, mdef: MeasureDefinition, source: SourceDefinition
    ) -> list[str]:
        others = {md.name for md in source.measures} - {mdef.name}
        parsed = self.parser.parse(mdef.expr, known_measure_names=others)
        return sorted(parsed.depends_on_measures)

    def _shift_windows(self, source: SourceDefinition) -> SourceDefinition:
        """Give a measure with an offset the windows of the measures it is built from.

        `{expr: revenue_7d, offset: 1 month}` needs the rows of an earlier window, and
        not an earlier value of this one. For a formula such as `revenue_7d / orders_7d`,
        each measure in it gets an earlier copy, named `revenue_7d_1_month_earlier`.
        """
        if not any(m.offset for m in source.measures):
            return source
        by_name = {m.name: m for m in source.measures}
        taken = {*by_name, *(c.name for c in source.columns)}
        copies: dict[tuple[str, str, str | None], MeasureDefinition] = {}

        def _reads_window(name: str, seen: tuple[str, ...] = ()) -> bool:
            mdef = by_name[name]
            return mdef.reads_other_days or any(
                _reads_window(dep, (*seen, name))
                for dep in self._measure_deps(mdef, source)
                if dep not in seen
            )

        def _shift(mdef: MeasureDefinition, path: tuple[str, ...]) -> MeasureDefinition:
            deps = self._measure_deps(mdef, source)
            tree = parse_predicate(mdef.expr, self.dialect)
            if (
                not any(map(_reads_window, deps))
                or any(by_name[dep].offset or dep in path for dep in deps)
                or mdef.filter
                or mdef.segments
                or mdef.window
                or mdef.grain_to_date
                or outermost_aggregates(tree)
            ):
                return mdef  # it has its own rows, or is rejected if a query uses it
            own = {"name": mdef.name, "description": mdef.description}
            if isinstance(tree.unnest(), exp.Column):
                [dep] = deps
                if by_name[dep].reads_other_days:
                    shifted = {**own, "offset": mdef.offset}
                    return by_name[dep].model_copy(update=shifted)
                mdef = mdef.model_copy(update={"expr": by_name[dep].expr})
                return _shift(mdef, (*path, dep))
            names = {}
            for dep in deps:
                key = (dep, mdef.offset or "", mdef.time_column)
                if key not in copies:
                    name = base = to_alias(f"{dep} {mdef.offset} earlier")
                    number = 1
                    while name in taken:
                        number += 1
                        name = f"{base}_{number}"
                    taken.add(name)
                    copy = mdef.model_copy(
                        update={"name": name, "expr": dep, "description": None}
                    )
                    copies[key] = copy  # the name has to be known for the next ones
                    copies[key] = _shift(copy, path)
                names[dep] = copies[key].name
            return mdef.model_copy(
                update={
                    "expr": self._rename_measure_refs(
                        mdef.expr,
                        {(source.name, dep): new for dep, new in names.items()},
                        source.name,
                    ),
                    "offset": None,
                    "time_column": None,
                }
            )

        measures = []
        for mdef in source.measures:
            if mdef.offset:
                try:
                    mdef = _shift(mdef, (mdef.name,))
                except (ParseError, TokenError):
                    pass  # only the queries that use it should fail
            measures.append(mdef)
        return source.model_copy(update={"measures": [*measures, *copies.values()]})

    def _qualify_aggregated_columns(
        self, expr: str, source_name: str, column_names: set[str]
    ) -> str:
        """Tell the column in `avg(amount)` from a measure that is also named `amount`."""
        tree = parse_predicate(expr, self.dialect)
        columns = [
            column
            for aggregate in outermost_aggregates(tree)
            for column in aggregate.find_all(exp.Column)
            if not column.table and column.name in column_names
        ]
        for column in columns:
            column.set("table", source_identifier(source_name, self.dialect))
        return tree.sql(dialect=self.dialect) if columns else expr

    def _predefined_ref(self, column: exp.Expression) -> tuple[str, str] | None:
        """The (source, measure) that a column node names, if it names one."""
        if not isinstance(column, exp.Column):
            return None
        source = self.sources.get(self.graph.alias_map.get(column.table, column.table))
        if source and any(md.name == column.name for md in source.measures):
            return column.table, column.name
        return None

    def _extract_predefined_refs(self, expr: str) -> set[tuple[str, str]]:
        if not expr.strip():
            return set()
        tree = parse_predicate(expr, self.dialect)
        return {ref for _, ref in self._predefined_ref_nodes(tree)}

    def _predefined_ref_nodes(
        self, tree: exp.Expression
    ) -> list[tuple[exp.Column, tuple[str, str]]]:
        """The predefined measures `tree` reads, with their nodes.

        `sum(orders.revenue)` reads the column if there is one with that name.
        """
        in_aggregates = {
            id(column)
            for aggregate in outermost_aggregates(tree)
            for column in aggregate.find_all(exp.Column)
        }
        nodes = []
        for column in tree.find_all(exp.Column):
            ref = self._predefined_ref(column)
            if ref is None:
                continue
            if id(column) in in_aggregates and self._has_column(*ref):
                continue
            nodes.append((column, ref))
        return nodes

    def _match_predefined_ref(self, expr: str) -> tuple[str, str] | None:
        """The measure that `expr` names, if it is only a name and no calculation."""
        if not expr.strip():
            return None
        column = parse_predicate(expr, self.dialect).unnest()
        if isinstance(column, exp.Column) and not column.table:
            return self._resolve_unqualified_measure(column.name)
        return self._predefined_ref(column)

    def _resolve_unqualified_measure(self, bare_name: str) -> tuple[str, str] | None:
        """Find a unique predefined measure matching a bare (unqualified) name.

        Returns (source_name, measure_name) if exactly one source defines it.
        Raises ValueError if ambiguous (multiple sources).
        """
        matches: list[str] = []
        for source_name, source in self.sources.items():
            if any(md.name == bare_name for md in source.measures):
                matches.append(source_name)
        if len(matches) == 0:
            return None
        if len(matches) == 1:
            return matches[0], bare_name
        raise ValueError(
            f"Measure '{bare_name}' is ambiguous: it exists in multiple sources "
            f"({', '.join(sorted(matches))}). Use a qualified name like "
            f"'{matches[0]}.{bare_name}' to disambiguate."
        )

    @staticmethod
    def _qualified_measure_name(source_name: str, measure_name: str) -> str:
        return to_alias(f"{source_name}_{measure_name}")

    @staticmethod
    def _auto_measure_name(expr: str) -> str:
        normalized = expr.replace(".", "_").strip().lower()
        normalized = re.sub(r"[^a-z0-9_]+", "_", normalized)
        normalized = re.sub(r"_+", "_", normalized).strip("_")
        if not normalized:
            return "measure"
        if normalized[0].isdigit():
            return f"m_{normalized}"
        return normalized

    def _qualify_duplicate_names(
        self, measures: list[ResolvedMeasure]
    ) -> list[ResolvedMeasure]:
        """Give every measure a name of its own.

        The source name tells most of them apart. `a * b` and `a + b` on one source
        get the same generated name, so the second one also gets a number.
        """
        distinct = {(m.name, m.expr, m.filter, m.window) for m in measures}
        name_counts = Counter(name for name, *_ in distinct)
        colliding = {name for name, count in name_counts.items() if count > 1}
        if not colliding:
            return measures
        used = {
            m.name: (m.expr, m.filter, m.window)
            for m in measures
            if m.name not in colliding
        }
        result = []
        for m in measures:
            if m.name in colliding:
                base = m.name
                if not m.is_derived:
                    base = self._qualified_measure_name(m.source_name, m.name)
                name, number = base, 1
                # The same measure requested twice stays one column.
                key = (m.expr, m.filter, m.window)
                while used.setdefault(name, key) != key:
                    number += 1
                    name = f"{base}_{number}"
                m = m.model_copy(update={"name": name})
            result.append(m)
        return result

    def _split_measures_across_sources(
        self, measures: list[ResolvedMeasure], dimensions: list[QueryDimension]
    ) -> list[ResolvedMeasure]:
        """Give each aggregate of `sum(orders.amount) / count(notes.id)` its own measure.

        Joining both sources first would repeat an order for each of its notes. An
        aggregate that reads several sources needs the joined rows, so it stays whole.
        """
        by_name = {m.name: m for m in measures}
        taken = {column.name for column in self._build_columns(measures, dimensions)}
        result: list[ResolvedMeasure] = []
        for m in measures:
            tree = parse_predicate(m.expr, self.dialect)
            aggregates = outermost_aggregates(tree)
            sources = [
                {c.table for c in agg.find_all(exp.Column) if c.table}
                for agg in aggregates
            ]
            declared_on = (m.qualified_ref or "").removesuffix(f".{m.original_name}")
            reads = sources
            if (
                declared_on
                and not (m.filter or m.window)
                and self._aggregates_repeated_rows(m.expr, declared_on)
            ):
                reads = [refs or {declared_on} for refs in sources]
            if not self._needs_split(m, reads):
                result.append(m)
                continue

            known = set().union(*sources) | self._base_sources(m, by_name)
            # `count(*)` in a predefined measure counts the source that declares it.
            own = {declared_on} if declared_on else known
            parts = set(m.depends_on)
            for agg, refs in zip(aggregates, sources):
                expr = agg.sql(dialect=self.dialect)
                if not refs and len(own) != 1:
                    self._raise_sourceless_measure_error(expr, known)
                source_name = min(refs or own)
                name = base = self._auto_measure_name(expr)
                number = 1
                while name in taken and not (
                    name in by_name
                    and by_name[name].filter == m.filter
                    and by_name[name].window is None
                    and by_name[name].source_name == source_name
                    and parse_predicate(by_name[name].expr, self.dialect) == agg
                ):
                    number += 1
                    name = f"{base}_{number}"
                if name not in taken:
                    taken.add(name)
                    by_name[name] = ResolvedMeasure(
                        name=name,
                        original_name=name,
                        expr=expr,
                        source_name=source_name,
                        filter=m.filter,
                        provenance=m.provenance,
                    )
                    result.append(by_name[name])
                parts.add(name)
                if agg is tree:
                    tree = exp.column(name)
                else:
                    agg.replace(exp.column(name))
            result.append(
                m.model_copy(
                    update={
                        "expr": tree.sql(dialect=self.dialect),
                        "original_expr": m.original_expr or m.expr,
                        "source_name": "__derived__",
                        "is_derived": True,
                        "depends_on": sorted(parts),
                        "filter": None,
                    }
                )
            )
        return result

    def _needs_split(self, m: ResolvedMeasure, sources: list[set[str]]) -> bool:
        if m.is_derived:
            return bool(sources)
        return all(len(refs) < 2 for refs in sources) and len(set().union(*sources)) > 1

    def _base_sources(
        self, m: ResolvedMeasure, by_name: dict[str, ResolvedMeasure]
    ) -> set[str]:
        """The sources of the measures that a measure is built from."""
        needed = [m.name]
        for name in needed:  # grows while it is read
            dependencies = by_name[name].depends_on if name in by_name else []
            needed.extend(d for d in dependencies if d not in needed)
        measures = [by_name[name] for name in needed if name in by_name]
        return {d.source_name for d in measures if not d.is_derived}

    def _expand_predefined_chain(
        self, m: ResolvedMeasure, names: dict[tuple[str, str], str]
    ) -> ResolvedMeasure:
        """Make a pre-defined measure read the other measures that it uses.

        It is derived from their results, unless it needs the rows behind them: for
        its own filter or window, or for an aggregate next to them as in
        `sum(x) / total`. Measures with a window or of another source can't share
        their rows.
        """
        if m.provenance != Provenance.VERIFIED or not m.original_name:
            return m
        mdef, deps = self._measure_and_deps(m.source_name, m.original_name)
        if not deps:
            if m.window:
                return m
            source_name = self._aggregated_source(m.expr, m.filter, m.source_name)
            return m.model_copy(update={"source_name": source_name})
        dep_names = {ref: names[ref] for ref in deps}
        depends_on = sorted(dep_names.values())
        expr = self._rename_measure_refs(mdef.expr, dep_names, m.source_name)
        apart = {ref: self._why_apart(ref, m.source_name) for ref in deps}
        apart = {ref: reason for ref, reason in apart.items() if reason}
        aggregates = outermost_aggregates(parse_predicate(expr, self.dialect))
        if apart and (m.filter or m.window):
            added = "a filter" if m.filter or not m.window else m.window.kind
            (dep_source, dep), reason = next(iter(apart.items()))
            dep = dep if dep_source == m.source_name else f"{dep_source}.{dep}"
            raise ValueError(
                f"Measure '{m.original_name}' can't add {added} to '{dep}', {reason}"
            )
        apart_aggregates = self._aggregates_repeated_rows(expr, m.source_name)
        if aggregates and (apart or apart_aggregates) and not (m.filter or m.window):
            expr = self._qualify_predefined_expr(expr, m.source_name, depends_on)
        elif m.filter or m.window or aggregates:
            expr = self._qualify_predefined_expr(expr, m.source_name, depends_on)
            return m.model_copy(update={"expr": expr, "depends_on": depends_on})
        return m.model_copy(
            update={
                "expr": expr,
                "source_name": "__derived__",
                "is_derived": True,
                "depends_on": depends_on,
            }
        )

    def _aggregated_source(
        self, expr: str, measure_filter: str | None, source_name: str
    ) -> str:
        """The source whose rows a measure declared on `source_name` adds up.

        `sum(tickets.cost)` declared on orders adds up tickets. Starting from orders
        would repeat a ticket for each order of its customer.
        """
        aggregates = outermost_aggregates(parse_predicate(expr, self.dialect))
        if not all(aggregate.find(exp.Column) for aggregate in aggregates):
            return source_name  # `count(*)` counts its own rows
        refs = self.parser.extract_source_refs(expr)
        refs |= self.parser.extract_source_refs(measure_filter or "")
        if source_name in refs or all(
            self._joins_without_repeats(source_name, ref) for ref in refs
        ):
            return source_name
        return self._row_source(refs)

    def _aggregates_repeated_rows(self, expr: str, source_name: str) -> bool:
        """Whether an aggregate reads a source that `source_name` can't join as is."""
        return any(
            column.table and not self._joins_without_repeats(source_name, column.table)
            for aggregate in outermost_aggregates(parse_predicate(expr, self.dialect))
            for column in aggregate.find_all(exp.Column)
        )

    def _why_apart(self, ref: tuple[str, str], source_name: str) -> str | None:
        """Why a measure can't share the rows of a measure of `source_name`, if so."""
        needed = [ref]
        for needed_source, name in needed:  # grows while it is read
            mdef, deps = self._measure_and_deps(needed_source, name)
            if needed_source != source_name or self._aggregates_repeated_rows(
                mdef.expr, source_name
            ):
                return (
                    "which reads another source. Add it to the measures that "
                    "this one is built from instead."
                )
            if mdef.reads_other_days:
                return (
                    "which has a window or an offset of its own. Define it from the "
                    "aggregate instead."
                )
            needed.extend(d for d in deps if d not in needed)
        return None

    def _rename_measure_refs(
        self, expr: str, names: dict[tuple[str, str], str], source_name: str
    ) -> str:
        """Replace the measures in an expression by their names in the query."""
        tree = sqlglot.parse_one(
            f"SELECT {quote_reserved_identifiers(expr, self.dialect)}",
            read=self.dialect,
        )
        in_aggregates = {
            id(column)
            for aggregate in outermost_aggregates(tree)
            for column in aggregate.find_all(exp.Column)
        }
        renamed = False
        for column in list(tree.find_all(exp.Column)):
            name = names.get((column.table or source_name, column.name))
            if name is None or (column.table and id(column) in in_aggregates):
                continue
            if column.table or name != column.name:
                column.replace(exp.column(name))
                renamed = True
        return tree.expressions[0].sql(dialect=self.dialect) if renamed else expr

    def _resolve_measure_str(
        self,
        s: str,
        predefined_names: dict[tuple[str, str], str],
        candidate_sources: set[str] | None = None,
    ) -> ResolvedMeasure:
        """
        "orders.revenue" → pre-defined lookup
        "orders.revenue * 2", "sum(orders.amount)" → runtime expression
        """
        predefined_ref = self._match_predefined_ref(s)
        if predefined_ref is None:
            return self._resolve_measure_expr(
                s, None, set(), predefined_names, candidate_sources
            )
        source_name, measure_name = predefined_ref
        mdef, _ = self._measure_and_deps(source_name, measure_name)
        return ResolvedMeasure(
            name=predefined_names[source_name, measure_name],
            original_name=measure_name,
            qualified_ref=f"{source_name}.{measure_name}",
            expr=self._qualify_predefined_expr(mdef.expr, source_name),
            source_name=source_name,
            filter=self._compose_measure_filter(mdef, source_name),
            provenance=Provenance.VERIFIED,
            description=mdef.description,
            window=self._resolve_window(mdef, source_name),
        )

    def _resolve_window(
        self, mdef: MeasureDefinition, source_name: str
    ) -> MeasureWindow | None:
        if not mdef.reads_other_days:
            return None
        source = self.sources[self.graph.alias_map.get(source_name, source_name)]
        column = window_time_column(source, mdef)
        table = quote_name(source_name, self.dialect)
        return mdef.window_on(f"{table}.{quote_name(column, self.dialect)}")

    def _resolve_measure_expr(
        self,
        expr: str,
        name: str | None,
        named: set[str],
        predefined_names: dict[tuple[str, str], str],
        candidate_sources: set[str] | None = None,
    ) -> ResolvedMeasure:
        """Resolve a calculation. Without a `name`, it gets one from the expression."""
        parsed = self.parser.parse(expr, known_measure_names=named)

        # Reject window functions
        if parsed.has_window_function:
            raise ValueError(
                f"Window functions (OVER clause) are not supported in measures: '{expr}'. "
                f"Window functions require row-level context and cannot be combined with "
                f"GROUP BY aggregation."
            )

        # Bare measure names plus predefined measures (e.g., "orders.revenue")
        depends_on: set[str] = set(parsed.depends_on_measures)
        tree = parse_predicate(expr, self.dialect)
        ref_nodes = self._predefined_ref_nodes(tree)
        for column, ref in ref_nodes:
            depends_on.add(predefined_names[ref])
            renamed = exp.column(predefined_names[ref])
            if column is tree:
                tree = renamed
            else:
                column.replace(renamed)

        if depends_on:
            name = name or self._auto_measure_name(expr)
            return ResolvedMeasure(
                name=name,
                original_name=name,
                expr=tree.sql(dialect=self.dialect) if ref_nodes else expr,
                original_expr=expr,
                source_name="__derived__",
                provenance=Provenance.COMPOSED,
                is_derived=True,
                depends_on=sorted(depends_on),
            )

        # A function that sqlglot doesn't know can be an aggregate of the warehouse.
        if not parsed.is_aggregate and not tree.find(exp.Anonymous):
            if parsed.column_refs:
                src = sorted(parsed.column_refs)[0].split(".", 1)[0]
                measures = self.sources[src].measures if src in self.sources else []
                listed = f" ({', '.join(m.name for m in measures)})" if measures else ""
                raise ValueError(
                    f"Measure '{expr}' is not a pre-defined measure on source '{src}'"
                    f"{listed} and has no aggregate function. Use an aggregate like "
                    f"sum({expr}), count({expr}), avg({expr}), etc."
                )
            raise ValueError(f"Measure '{expr}' does not reference any source")

        inferred_source = None
        if not parsed.source_refs:
            if candidate_sources and len(candidate_sources) == 1:
                inferred_source = next(iter(candidate_sources))
                expr = self._qualify_bare_columns(expr, inferred_source)
                parsed = self.parser.parse(expr, known_measure_names=named)
            else:
                self._raise_sourceless_measure_error(expr, candidate_sources)

        # Reject nested aggregation (e.g., avg(sum(orders.amount)))
        self._check_nested_aggregation(expr)

        source_name = inferred_source or self._row_source(parsed.source_refs)
        name = name or self._auto_measure_name(expr)
        return ResolvedMeasure(
            name=name,
            original_name=name,
            expr=expr,
            source_name=source_name,
            provenance=Provenance.COMPOSED,
        )

    def _extract_sources_from_raw_measure(self, m: str | dict) -> set[str]:
        if isinstance(m, str):
            if predefined_ref := self._match_predefined_ref(m):
                return {predefined_ref[0]}
            return self.parser.extract_source_refs(m)
        return self.parser.extract_source_refs(m.get("expr", ""))

    def _qualify_bare_columns(self, expr: str, source_name: str) -> str:
        """Qualify bare column references in an aggregate expression with the inferred source name."""
        try:
            quoted = quote_reserved_identifiers(expr, self.dialect)
            tree = sqlglot.parse_one(f"SELECT {quoted}", read=self.dialect)

            def _qualify(node: exp.Expression) -> exp.Expression:
                if isinstance(node, exp.Column) and not node.table:
                    return exp.Column(
                        this=node.this.copy(),
                        table=source_identifier(source_name, self.dialect),
                    )
                return node

            transformed = tree.transform(_qualify)
            return transformed.expressions[0].sql(dialect=self.dialect)
        except (ParseError, TokenError) as e:
            logger.debug(
                "Failed to qualify bare columns in expression '%s' for source '%s': %s",
                expr,
                source_name,
                e,
            )
            return expr

    def _raise_sourceless_measure_error(
        self, expr: str, candidate_sources: set[str] | None
    ) -> None:
        candidate_sources = candidate_sources or set()
        if candidate_sources:
            src_list = sorted(list(candidate_sources))
            msg_prefix = f"is ambiguous. The query references multiple sources: {', '.join(src_list)}"
        else:
            src_list = sorted(list(self.sources.keys()))
            msg_prefix = "does not reference any source"
            if src_list:
                msg_prefix += f". The model has multiple sources: {', '.join(src_list)}"
            else:
                msg_prefix += ". The model has no sources defined"

        suggestions = []
        for src_name in src_list:
            source = self.sources.get(src_name)
            if source:
                pk_col = source.grain[0] if source.grain else "id"
                suggestions.append(f"count({src_name}.{pk_col})")
                for mdef in source.measures[:2]:
                    suggestions.append(f"{src_name}.{mdef.name}")

        msg = f"Measure expr '{expr}' {msg_prefix}."
        if suggestions:
            msg += f" Suggest using one of: {', '.join(suggestions)}"
        raise ValueError(msg)

    def _check_nested_aggregation(self, expr: str) -> None:
        """Reject expressions with nested aggregate functions (e.g., avg(sum(x)))."""
        try:
            tree = sqlglot.parse_one(
                f"SELECT {quote_reserved_identifiers(expr, self.dialect)}",
                dialect=self.dialect,
            )
            for agg_node in tree.find_all(exp.AggFunc):
                # Check if this aggregate contains another aggregate inside
                for inner in agg_node.find_all(exp.AggFunc):
                    if inner is not agg_node:
                        raise ValueError(
                            f"Nested aggregation is not supported: '{expr}'. "
                            f"Use a derived measure to combine aggregates "
                            f"(e.g., define sum_amount first, then avg it as a derived measure)."
                        )
        except ValueError:
            raise
        except Exception:
            logger.debug("Failed to check nested aggregation for: %s", expr)

    def _topological_sort_measures(
        self, measures: list[ResolvedMeasure]
    ) -> list[ResolvedMeasure]:
        by_name = {m.name: m for m in measures}
        visited: set[str] = set()
        in_stack: set[str] = set()
        result: list[ResolvedMeasure] = []

        def visit(m: ResolvedMeasure) -> None:
            if m.name in in_stack:
                raise ValueError(f"Circular dependency detected: {m.name}")
            if m.name in visited:
                return
            in_stack.add(m.name)
            for dep_name in m.depends_on:
                if dep_name in by_name:
                    visit(by_name[dep_name])
            in_stack.discard(m.name)
            visited.add(m.name)
            result.append(m)

        for m in measures:
            visit(m)
        return result

    def _pick_anchor(
        self,
        measures: list[ResolvedMeasure],
        dimensions: list[QueryDimension],
        source_refs: set[str],
        include_empty: bool,
    ) -> str:
        if include_empty:
            for d in dimensions:
                refs = self.parser.extract_source_refs(d.field)
                if refs:
                    return sorted(refs)[0]
        # Prefer the first non-derived measure's source
        for m in measures:
            if not m.is_derived and m.source_name in self.sources:
                return m.source_name
        # Fallback to first dimension's source
        for d in dimensions:
            refs = self.parser.extract_source_refs(d.field)
            if refs:
                return sorted(refs)[0]
        return sorted(source_refs)[0]

    def _compose_measure_filter(
        self, mdef: MeasureDefinition, source_name: str
    ) -> str | None:
        """Compose mdef.filter with mdef.segments[*].expr into a single AND-ed,
        qualified predicate. Returns None if neither contributes.

        Segments are bare names resolved against the measure's own source.
        Unknown names raise at plan time.
        """
        parts: list[str] = []
        if mdef.filter:
            parts.append(self._qualify_predefined_expr(mdef.filter, source_name))
        if mdef.segments:
            actual_source_name = self.graph.alias_map.get(source_name, source_name)
            source = self.sources.get(actual_source_name)
            seg_by_name = {s.name: s for s in (source.segments if source else [])}
            for seg_name in mdef.segments:
                seg = seg_by_name.get(seg_name)
                if not seg:
                    available = ", ".join(sorted(seg_by_name)) or "(none)"
                    raise ValueError(
                        f"Measure '{mdef.name}' on source '{actual_source_name}' "
                        f"references unknown segment '{seg_name}'. "
                        f"Available segments: {available}."
                    )
                parts.append(self._qualify_predefined_expr(seg.expr, source_name))
        if not parts:
            return None
        if len(parts) == 1:
            return parts[0]
        return " AND ".join(f"({p})" for p in parts)

    def _apply_query_segments(
        self,
        measures: list[ResolvedMeasure],
        query_segments: list[str],
    ) -> list[ResolvedMeasure]:
        """AND each query-time segment into the filter of every measure whose
        base source matches the segment's source.

        Errors:
        - Segment string isn't dotted source.name
        - Source or segment doesn't exist
        - No measure in the query has the segment's source as its base source
        """
        if not query_segments:
            return measures

        segs_by_source: dict[str, list[str]] = {}
        for raw in query_segments:
            if "." not in raw:
                raise ValueError(
                    f"Query-time segment '{raw}' must be a dotted "
                    f"'source.segment_name' reference."
                )
            src_name, seg_name = raw.split(".", 1)
            actual = self.graph.alias_map.get(src_name, src_name)
            source = self.sources.get(actual)
            if not source:
                raise ValueError(
                    f"Query-time segment '{raw}' references unknown source "
                    f"'{src_name}'."
                )
            seg = next((s for s in source.segments if s.name == seg_name), None)
            if not seg:
                avail = ", ".join(sorted(s.name for s in source.segments)) or "(none)"
                raise ValueError(
                    f"Query-time segment '{raw}' references unknown segment "
                    f"'{seg_name}' on source '{src_name}'. Available: {avail}."
                )
            qualified = self._qualify_predefined_expr(seg.expr, src_name)
            segs_by_source.setdefault(src_name, []).append(qualified)

        updated: list[ResolvedMeasure] = []
        matched_sources: set[str] = set()
        for m in measures:
            if m.is_derived or m.source_name not in segs_by_source:
                updated.append(m)
                continue
            matched_sources.add(m.source_name)
            new_parts: list[str] = []
            if m.filter:
                new_parts.append(m.filter)
            new_parts.extend(segs_by_source[m.source_name])
            composed = (
                new_parts[0]
                if len(new_parts) == 1
                else " AND ".join(f"({p})" for p in new_parts)
            )
            updated.append(m.model_copy(update={"filter": composed}))

        for src in segs_by_source:
            if src not in matched_sources:
                raise ValueError(
                    f"Query-time segment(s) on source '{src}' have no matching "
                    f"measure in the query. A query-time segment only applies to "
                    f"measures whose base source matches the segment's source."
                )

        return updated

    def _qualify_predefined_expr(
        self, expr: str, source_name: str, measure_names: Sequence[str] = ()
    ) -> str:
        """Qualify bare column references in predefined measure expressions using sqlglot AST.

        BFS-traverses many_to_one/one_to_one joins from the measure's source to find
        columns on transitively reachable sources. This handles measure filters that
        reference joined-source columns (e.g., filter: "level = 'premium'" where
        'level' is on a 'tiers' table reachable via orders → customers → tiers).
        """
        actual_source_name = self.graph.alias_map.get(source_name, source_name)
        source = self.sources.get(actual_source_name)
        if not source:
            return expr

        # BFS through m2o/o2o joins to build column->source mapping
        col_to_source: dict[str, str] = {}
        visited: set[str] = set()
        queue = [actual_source_name]
        while queue:
            current_name = queue.pop(0)
            if current_name in visited:
                continue
            visited.add(current_name)
            current_src = self.sources.get(current_name)
            if not current_src:
                continue
            # Add columns from this source (first-discovered wins for ambiguity)
            for c in current_src.columns:
                if c.name not in col_to_source:
                    current_ref = (
                        source_name
                        if current_name == actual_source_name
                        else current_name
                    )
                    col_to_source[c.name] = current_ref
            # Traverse m2o/o2o joins
            for join_decl in current_src.joins:
                if join_decl.relationship in ("many_to_one", "one_to_one"):
                    target = join_decl.alias or join_decl.to
                    actual = join_decl.to
                    if actual not in visited:
                        queue.append(actual)
                        # Map columns using alias if present
                        joined_src = self.sources.get(actual)
                        if joined_src:
                            for c in joined_src.columns:
                                if c.name not in col_to_source:
                                    col_to_source[c.name] = target
        # Own columns always take highest priority
        for c in source.columns:
            col_to_source[c.name] = source_name

        condition = parse_predicate(expr, self.dialect)

        def _qualify_column(node):
            if (
                isinstance(node, exp.Column)
                and not node.table
                and node.name in col_to_source
                and node.name not in measure_names
            ):
                target_source = col_to_source[node.name]
                return exp.Column(
                    this=node.this.copy(),
                    table=source_identifier(target_source, self.dialect),
                )
            return node

        transformed = condition.transform(_qualify_column)
        return transformed.sql(dialect=self.dialect)

    def _join_tree(self, source_refs: set[str], root: str) -> list[ResolvedJoin]:
        """The shortest paths from `root` to the other sources."""
        tree = self.graph.resolve_join_tree(source_refs, root=root)
        return [
            ResolvedJoin(
                from_source=e.from_source,
                to_source=e.to_source,
                on=e.on,
                relationship=e.relationship,
            )
            for e in tree.edges
        ]

    def _reject_ambiguous_joins(
        self, joins: list[ResolvedJoin], targets: set[str]
    ) -> None:
        """Reject a join to `targets` that could use another key.

        Such as an airport that is the origin or the destination.
        """
        joined_by = {join.to_source: join for join in joins}
        for target in sorted(targets):
            while join := joined_by.get(target):
                target = join.from_source
                keys = self.graph.join_conditions(target, join.to_source)
                if len(keys) > 1:
                    raise ValueError(
                        f"'{target}' and '{join.to_source}' are joined in "
                        f"{len(keys)} ways: {'; '.join(keys)}. Give each of these "
                        f"joins an `alias` in the semantic layer and use the alias "
                        f"instead of the joined source's name, such as "
                        f"'<alias>.<column>'."
                    )

    @staticmethod
    def _reroot(joins: list[ResolvedJoin], root: str) -> list[ResolvedJoin]:
        """The same joins, ordered and directed from `root`."""
        result: list[ResolvedJoin] = []
        reached = [root]
        for source in reached:  # grows while it is read
            for join in joins:
                if join.from_source == source and join.to_source not in reached:
                    result.append(join)
                elif join.to_source == source and join.from_source not in reached:
                    result.append(
                        ResolvedJoin(
                            from_source=source,
                            to_source=join.from_source,
                            on=join.on,
                            relationship=RELATIONSHIP_INVERSE[join.relationship],
                        )
                    )
                else:
                    continue
                reached.append(result[-1].to_source)
        return result

    @staticmethod
    def _needed_joins(
        joins: list[ResolvedJoin], needed: set[str]
    ) -> list[ResolvedJoin]:
        """The joins that lead to `needed`."""
        needed = set(needed)
        for join in reversed(joins):  # a join comes after the one it continues
            if join.to_source in needed:
                needed.add(join.from_source)
        return [join for join in joins if join.to_source in needed]

    @staticmethod
    def _by_source(
        measures: list[ResolvedMeasure],
    ) -> dict[str, list[ResolvedMeasure]]:
        groups: dict[str, list[ResolvedMeasure]] = {}
        for m in measures:
            if not m.is_derived:
                groups.setdefault(m.source_name, []).append(m)
        return groups

    def _detect_fan_out(
        self,
        measures: list[ResolvedMeasure],
        dimensions: list[QueryDimension],
        where_filters: list[str],
    ) -> tuple[bool, list[MeasureGroup], str, list[str]]:
        """
        Detect fanout and chasm traps. Group measures by source.
        If multiple measure sources exist, each needs its own pre-aggregation CTE.
        Also checks filter sources — a filter forcing a one_to_many join from the
        measure source is an error (cannot be safely pre-aggregated).
        """
        groups = self._by_source(measures)

        # Validate multi-source aggregate expressions: if a non-derived measure
        # references sources from multiple groups, it can't be safely placed in
        # a single CTE (the other source won't be available in the CTE scope).
        if len(groups) > 1:
            for m in measures:
                if m.is_derived:
                    continue
                measure_source_refs = self.parser.extract_source_refs(m.expr)
                other_group_refs = measure_source_refs - {m.source_name}
                for ref in other_group_refs:
                    if ref in groups and not self._joins_without_repeats(
                        m.source_name, ref
                    ):
                        raise ValueError(
                            f"Measure '{m.name}' references multiple independent "
                            f"sources ({m.source_name}, {ref}) that are in separate "
                            f"measure groups. In aggregate locality mode, each CTE "
                            f"can only access its own source's tables. Decompose "
                            f"the expression into separate named measures and combine "
                            f"as a derived measure: e.g., "
                            f'{{"expr": "part1", "name": "a"}}, '
                            f'{{"expr": "part2", "name": "b"}}, '
                            f'{{"expr": "a / b", "name": "{m.name}"}}'
                        )

        # Collect dimension sources
        dim_sources: set[str] = set()
        for d in dimensions:
            refs = self.parser.extract_source_refs(d.field)
            dim_sources.update(refs)

        # Collect filter sources
        filter_sources: set[str] = set()
        for f in where_filters:
            filter_sources.update(self.parser.extract_source_refs(f))

        if len(groups) <= 1:
            # Single measure group: check the path FROM measure source TO dimension sources.
            # Only flag fanout if those specific paths have one_to_many edges.
            if groups:
                source_name = next(iter(groups))
                has_o2m = False
                for dim_src in dim_sources:
                    if dim_src == source_name:
                        continue
                    path = self.graph.find_path(source_name, dim_src)
                    if path and path.has_one_to_many:
                        has_o2m = True
                        break

                # Also check filter sources for one_to_many fanout
                if not has_o2m:
                    self._reject_filter_fan_out(
                        source_name, filter_sources - dim_sources
                    )

                if has_o2m:
                    measure_groups = [
                        MeasureGroup(
                            source_name=source_name, measures=groups[source_name]
                        )
                    ]
                    return (
                        True,
                        measure_groups,
                        f"Fanout detected: one_to_many edges from {source_name} to dimensions",
                        [f"Pre-aggregate {source_name} measures before joining"],
                    )
            self._reject_measure_fan_out(measures)
            return False, [], "No fanout", []

        # Each source is aggregated on its own, one_to_one ones too: accounts without
        # a profile are missing from the rows of profiles.
        # A row filter has to reach every group.
        for filter_src in sorted(filter_sources - dim_sources):
            missed = [
                name
                for name in groups
                if not self._joins_without_repeats(name, filter_src)
            ]
            if not missed:
                continue
            unfiltered = ", ".join(
                m.original_expr or m.name for name in missed for m in groups[name]
            )
            raise ValueError(
                f"Filter on '{filter_src}' can't be applied to {unfiltered}, "
                f"because {' and '.join(missed)} can't be joined to it without "
                f"repeating rows. Query those measures separately, or put the "
                f"condition inside the measures it is meant for, such as "
                f"sum(case when <condition> then <column> end)."
            )

        measure_groups = []
        locality_descs = []
        for source_name, group_measures in groups.items():
            mg = MeasureGroup(source_name=source_name, measures=group_measures)
            measure_groups.append(mg)
            measure_names = ", ".join(m.name for m in group_measures)
            locality_descs.append(
                f"Pre-aggregate {source_name} ({measure_names}) by dimension keys"
            )

        return (
            True,
            measure_groups,
            f"Measures of {', '.join(groups)} were each totaled separately "
            f"before joining, so joins repeat no rows in these totals.",
            locality_descs,
        )

    def _joins_without_repeats(self, source_name: str, other: str) -> bool:
        """Whether joining `other` keeps one row per row of `source_name`."""
        path = self.graph.find_path(source_name, other)
        return path is not None and not path.has_one_to_many

    def _reject_filter_fan_out(
        self, source_name: str, filter_sources: set[str]
    ) -> None:
        """Reject filters whose join would repeat the rows of the measure source."""
        for filter_src in filter_sources - {source_name}:
            path = self.graph.find_path(source_name, filter_src)
            if path and path.has_one_to_many:
                raise ValueError(
                    f"Filter on '{filter_src}' requires a one_to_many join "
                    f"from measure source '{source_name}', which would cause "
                    f"incorrect aggregation (fanout). Consider rewriting the "
                    f"filter as a subquery or adding the filter source as a "
                    f"dimension source."
                )

    def _reject_measure_fan_out(self, measures: list[ResolvedMeasure]) -> None:
        """Reject measures whose rows are repeated by a source that any measure joins."""
        joined = [
            (ref, m)
            for m in measures
            if not m.is_derived
            for ref in sorted(
                self.parser.extract_source_refs(m.expr)
                | self.parser.extract_source_refs(m.filter or "")
            )
        ]
        for m in measures:
            if m.is_derived:
                continue
            for sources in self._repeatable_aggregates(m):
                root = self._row_source(sources)
                for ref in sorted(sources):
                    if not self._joins_without_repeats(root, ref):
                        raise ValueError(
                            f"Measure '{m.original_expr or m.name}' would be wrong: "
                            f"it combines columns of {' and '.join(sorted(sources))}, "
                            f"and each row of one matches several rows of the other. "
                            f"Aggregate each of them on its own instead."
                        )
                for ref, joined_by in joined:
                    if all(self._repeats_rows(source, ref) for source in sources):
                        name = m.original_expr or m.name
                        joined_name = joined_by.original_expr or joined_by.name
                        repeated = ", ".join(sorted(sources))
                        cause = (
                            f"it joins '{ref}'"
                            if joined_by is m
                            else f"'{joined_name}' joins '{ref}'"
                        )
                        advice = (
                            f"Use count(distinct ...) to count rows, or move the "
                            f"condition on '{ref}' into a column of a `sql:` source "
                            f"with one row per row of '{repeated}'."
                            if joined_by is m
                            else f"Query '{name}' and '{joined_name}' separately."
                        )
                        raise ValueError(
                            f"Measure '{name}' would be wrong: {cause}, which repeats "
                            f"rows of '{repeated}' (fanout). {advice}"
                        )

    def _repeats_rows(self, source: str, joined: str) -> bool:
        path = self.graph.find_path(source, joined)
        return bool(path) and any(
            edge.relationship == "one_to_many"
            and not self._identifies_row(edge.to_source, edge.to_key_columns)
            for edge in path.edges
        )

    def _identifies_row(self, source_name: str, columns: Sequence[str]) -> bool:
        source = self.sources.get(self.graph.alias_map.get(source_name, source_name))
        grain = {c.strip() for c in source.grain} if source else set()
        return bool(grain) and grain <= set(columns)

    def _repeatable_aggregates(self, m: ResolvedMeasure) -> list[set[str]]:
        """The sources that each aggregate reads, leaving out those that ignore repeats."""
        result = []
        for call in outermost_aggregates(parse_predicate(m.expr, self.dialect)):
            aggregate = call.this if isinstance(call, exp.Filter) else call
            if aggregate.find(*_IGNORES_REPEATS) or (
                isinstance(aggregate, exp.Anonymous)
                and aggregate.name.lower() == "count_distinct"
            ):
                continue
            columns = [c for c in aggregate.find_all(exp.Column) if c.table]
            values = [c for c in columns if not _is_condition(c)]
            result.append({c.table for c in values or columns} or {m.source_name})
        return result

    def _classify_filter_clause(
        self,
        clause: str,
        measure_names: set[str],
        predefined_refs: set[str],
    ) -> str:
        """Classify a single filter clause as 'where' or 'having'."""
        parsed = self.parser.parse(clause, known_measure_names=measure_names)
        if parsed.is_aggregate or parsed.depends_on_measures:
            return "having"
        if parsed.column_refs & predefined_refs:
            matching_refs = parsed.column_refs & predefined_refs
            all_are_columns = True
            for ref in matching_refs:
                src_name, col_name = ref.split(".", 1)
                src = self.sources.get(src_name)
                if not src or not any(c.name == col_name for c in src.columns):
                    all_are_columns = False
                    break
            return "where" if all_are_columns else "having"
        return "where"

    def _classify_filters(
        self, filters: list[str], measures: list[ResolvedMeasure]
    ) -> tuple[list[str], list[str]]:
        measure_names = {m.name for m in measures}
        where_filters = []
        having_filters = []

        # Build set of qualified pre-defined measure refs (e.g. "orders.revenue")
        predefined_refs: set[str] = set()
        for src in self.sources.values():
            for mdef in src.measures:
                predefined_refs.add(f"{src.name}.{mdef.name}")

        for f in filters:
            if not f or not f.strip():
                continue
            # Split compound AND expressions so each clause is classified independently.
            # e.g. "sum(x) > 100 AND status = 'active'" → HAVING + WHERE
            clauses = self._split_top_level_and(f)
            for clause in clauses:
                kind = self._classify_filter_clause(
                    clause, measure_names, predefined_refs
                )
                if kind == "having":
                    # Validate: if an OR expression mixes aggregate and non-aggregate
                    # sub-expressions, it cannot be split and would produce invalid SQL.
                    self._validate_or_filter_consistency(
                        clause, measure_names, predefined_refs
                    )
                    having_filters.append(clause)
                else:
                    where_filters.append(clause)

        return where_filters, having_filters

    def _validate_or_filter_consistency(
        self,
        clause: str,
        measure_names: set[str],
        predefined_refs: set[str],
    ) -> None:
        """Raise an error if an OR expression mixes WHERE and HAVING conditions."""
        try:
            inner = parse_predicate(clause, self.dialect)
            # Only check if the top level contains OR
            or_parts: list[str] = []

            def _collect_or(node):
                if isinstance(node, exp.Or):
                    _collect_or(node.left)
                    _collect_or(node.right)
                else:
                    or_parts.append(node.sql(dialect=self.dialect))

            _collect_or(inner)
            if len(or_parts) <= 1:
                return
            # Classify each OR branch independently
            kinds = set()
            for part in or_parts:
                kinds.add(
                    self._classify_filter_clause(part, measure_names, predefined_refs)
                )
            if kinds == {"where", "having"}:
                raise ValueError(
                    f"Filter '{clause}' mixes aggregate and non-aggregate conditions "
                    f"with OR, which cannot be split into WHERE and HAVING. "
                    f"Rewrite as separate filters or use a subquery."
                )
        except ValueError:
            raise
        except Exception:
            logger.debug("Failed to validate OR filter consistency for: %s", clause)

    def _split_top_level_and(self, expr: str) -> list[str]:
        """Split a filter expression on top-level AND (not inside parentheses or strings)."""
        try:
            inner = parse_predicate(expr, self.dialect)
            parts: list[str] = []

            def _collect_and(node):
                if isinstance(node, exp.And):
                    _collect_and(node.left)
                    _collect_and(node.right)
                else:
                    parts.append(node.sql(dialect=self.dialect))

            _collect_and(inner)
            if len(parts) > 1:
                return parts
        except Exception:
            logger.debug("Failed to split top-level AND in filter: %s", expr)
        return [expr]

    def _validate_column_refs(
        self,
        measures: list[ResolvedMeasure],
        dimensions: list[QueryDimension],
        filters: list[str],
    ) -> None:
        """Validate that referenced columns exist in their source definitions."""
        # Build separate column and measure name sets per source
        valid_cols: dict[str, set[str]] = {}
        valid_measure_names: dict[str, set[str]] = {}
        for src in self.sources.values():
            valid_cols[src.name] = {c.name for c in src.columns}
            valid_measure_names[src.name] = {m.name for m in src.measures}

        def _check_refs(
            expr: str, allow_measures: bool, joined: frozenset[str] = frozenset()
        ) -> None:
            parsed = self.parser.parse(expr)
            for col_ref in parsed.column_refs:
                parts = col_ref.split(".", 1)
                if len(parts) != 2:
                    continue
                source_name, col_name = parts
                resolved = self.graph.alias_map.get(source_name, source_name)
                if resolved not in valid_cols:
                    if source_name not in joined:
                        continue  # unknown source — handled elsewhere
                    raise ValueError(
                        f"Source '{source_name}' in '{expr}' does not exist. "
                        f"Available: {', '.join(sorted(valid_cols))}"
                    )
                if allow_measures:
                    all_valid = valid_cols[resolved] | valid_measure_names.get(
                        resolved, set()
                    )
                else:
                    all_valid = valid_cols[resolved]
                if col_name not in all_valid:
                    available = sorted(
                        valid_cols[resolved] | valid_measure_names.get(resolved, set())
                    )
                    raise ValueError(
                        f"Column '{col_name}' does not exist in source '{source_name}'. "
                        f"Available: {', '.join(available)}"
                    )

        # Dimension refs: only columns allowed (not measure names)
        for d in dimensions:
            _check_refs(d.field, allow_measures=False)

        # Measure/filter refs: columns + measure names allowed
        for m in measures:
            # Without the tables of a subquery.
            refs = frozenset(self.parser.extract_source_refs(m.expr))
            _check_refs(m.expr, allow_measures=True, joined=refs)
        for f in filters:
            if f and f.strip():
                _check_refs(f, allow_measures=True)

    def _validate_visibility(self, query: SemanticQuery) -> None:
        """Reject queries that reference hidden columns."""
        # Hidden columns, casefolded: a database folds an unquoted identifier's
        # case, so SECRET reaches the hidden `secret`, and the check must too.
        hidden: dict[str, set[str]] = {}
        hidden_names: set[str] = set()
        for source in self.sources.values():
            for col in source.columns:
                if col.visibility == ColumnVisibility.HIDDEN:
                    hidden.setdefault(source.name.casefold(), set()).add(
                        col.name.casefold()
                    )
                    hidden_names.add(col.name.casefold())

        if not hidden:
            return

        # Collect all source.column references from dimensions, measures, filters
        all_exprs: list[str] = []
        for d in query.dimensions:
            if isinstance(d, str):
                all_exprs.append(d)
            elif isinstance(d, dict):
                all_exprs.append(d.get("field", ""))
        for m in query.measures:
            if isinstance(m, str):
                all_exprs.append(m)
            elif isinstance(m, dict):
                all_exprs.append(m.get("expr", ""))
        all_exprs.extend(query.filters)

        for expr in all_exprs:
            if not expr or not expr.strip():
                continue
            parsed = self.parser.parse(expr)
            for col_ref in parsed.column_refs:
                source_name, col_name = col_ref.split(".", 1)
                resolved = self.graph.alias_map.get(source_name, source_name).casefold()
                if col_name.casefold() in hidden.get(resolved, set()):
                    raise ValueError(
                        f"Column '{source_name}.{col_name}' is hidden and cannot be queried"
                    )
            # A bare name resolves against every source, so refuse it whenever it
            # is hidden in any source — a visible column of the same name
            # elsewhere does not make the hidden one reachable unqualified.
            try:
                node = parse_predicate(expr, self.dialect)
            except (ParseError, TokenError):
                continue
            for col in node.find_all(exp.Column):
                if col.table:
                    continue
                if _strip_quotes(col.name).casefold() in hidden_names:
                    raise ValueError(
                        f"Column '{col.name}' is hidden and cannot be queried"
                    )
            # `(orders).secret` carries the column as a Dot's right-hand
            # identifier, not an exp.Column, so check it too.
            for dot in node.find_all(exp.Dot):
                field = dot.expression
                if isinstance(field, exp.Identifier):
                    if _strip_quotes(field.name).casefold() in hidden_names:
                        raise ValueError(
                            f"Column '{field.name}' is hidden and cannot be queried"
                        )

    def _build_columns(
        self,
        measures: list[ResolvedMeasure],
        dimensions: list[QueryDimension],
    ) -> list[ResolvedColumn]:
        from collections import Counter

        columns: list[ResolvedColumn] = []

        leaves = [
            d.field.split(".")[-1] if "." in d.field else d.field for d in dimensions
        ]
        colliding = {leaf for leaf, count in Counter(leaves).items() if count > 1}

        for d in dimensions:
            leaf = d.field.split(".")[-1] if "." in d.field else d.field
            col_name = to_alias(d.field) if leaf in colliding else leaf
            columns.append(
                ResolvedColumn(
                    name=col_name,
                    provenance=Provenance.DIMENSION,
                    expr=d.field,
                    granularity=d.granularity,
                )
            )

        for m in measures:
            columns.append(
                ResolvedColumn(
                    name=m.name,
                    provenance=m.provenance,
                    expr=m.expr,
                    description=getattr(m, "description", None),
                )
            )

        return columns
