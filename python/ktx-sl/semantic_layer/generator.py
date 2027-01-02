from __future__ import annotations

import logging
import re
from collections import Counter
from decimal import Decimal, InvalidOperation

import sqlglot
from sqlglot import exp
from sqlglot.dialects.dialect import Dialect

from semantic_layer.models import (
    MeasureGroup,
    MeasureWindow,
    Provenance,
    QueryDimension,
    ResolvedJoin,
    ResolvedMeasure,
    ResolvedPlan,
    SourceDefinition,
)
from semantic_layer.parser import (
    ExpressionParser,
    aggregate_key,
    is_plain_name,
    outermost_aggregates,
    parse_predicate,
    quote_name,
    quote_path,
    quote_reserved_identifiers,
    source_identifier,
    to_alias,
    value_without_rows,
)
from semantic_layer.windows import (
    TimeFilters,
    add_days,
    column_ref,
    earlier_day,
    later_day,
    max_days,
    months_start,
)

# DIALECT CONVENTION:
#   User-authored SQL fragments (measure `expr`, segment `expr`, filter,
#   computed-column `expr`, `sql:` source bodies, join `on:` clauses) must
#   be parsed with `read=self.dialect`. The `sl_capture` skill instructs
#   authors to write in the connection's native dialect; parsing as postgres
#   silently drops dialect-specific tokens (e.g. BigQuery `INTERVAL 30 DAY`).
#   Source CTE bodies stay verbatim; the outer scaffold is written in
#   postgres-compatible form with dialect-specific helpers where needed
#   (see `_time_trunc`), and `_transpile()` round-trips it through
#   `self.dialect` so embedded user exprs survive intact.

logger = logging.getLogger(__name__)

# T-SQL only reads a WITH clause at the start of a statement.
_NO_NESTED_WITH = ("fabric", "tsql")

# BigQuery's median and percentiles are picked from this many equal steps.
_BIGQUERY_QUANTILES = 1000


# The most days that a query with a window can show, which is 109 years. The dates of
# some databases don't reach much further.
_DAYS = 40_000

# The grains without a day or time, from the shortest.
_PERIODS = ("week", "month", "quarter", "year")

_NULL_IF_ANY_SIDE_IS = (
    *(exp.Add, exp.Sub, exp.Mul, exp.Div, exp.Mod, exp.DPipe),
    *(exp.EQ, exp.NEQ, exp.GT, exp.GTE, exp.LT, exp.LTE),
)
_NULL_IF_INPUT_IS = (
    *(exp.Paren, exp.Neg, exp.Not, exp.Cast, exp.TryCast, exp.Dot),
    *(exp.Abs, exp.Round, exp.Lower, exp.Upper, exp.Trim),
)


def _unquoted(ref: str) -> str:
    """A reference in the form used to compare ORDER BY fields."""
    return re.sub(r'["`\[\]]', "", ref).lower()


def _table_ref(src: SourceDefinition, dialect: str) -> str | None:
    """The table to read, with names such as `order notes` or `order` quoted.

    A `table` that parses as SQL is kept as written, such as a table function.
    """
    if not src.table:
        return src.table
    path, name = src.table, ""
    if not is_plain_name(src.name) and path.endswith(src.name):
        prefix = path.removesuffix(src.name)
        if not prefix or prefix.endswith("."):
            path, name = prefix, quote_name(src.name, dialect)
    table = f"{quote_path(path, dialect)}{name}"
    try:
        sqlglot.parse_one(f"SELECT * FROM {table} AS t", read=dialect)
    except sqlglot.errors.SqlglotError:
        path = ".".join(quote_name(p, dialect) if p else p for p in path.split("."))
        return f"{path}{name}"
    return table


def _is_null_without_values(node: exp.Expression) -> bool:
    """Whether an expression is surely NULL where all of its columns are."""
    if isinstance(node, exp.Column):
        return True
    if isinstance(node, exp.Case):
        conditions = [node.this] if node.this else [i.this for i in node.args["ifs"]]
        return not node.args.get("default") and all(
            map(_is_null_without_values, conditions)
        )
    if isinstance(node, (exp.And, exp.Or)):
        return all(map(_is_null_without_values, (node.left, node.right)))
    if isinstance(node, _NULL_IF_ANY_SIDE_IS):
        return any(map(_is_null_without_values, (node.left, node.right)))
    if isinstance(node, _NULL_IF_INPUT_IS):
        return _is_null_without_values(node.this)
    return False


class SqlGenerator:
    def __init__(
        self, dialect: str = "postgres", alias_map: dict[str, str] | None = None
    ):
        if dialect != "postgres":
            from sqlglot import Dialect

            try:
                Dialect.get_or_raise(dialect)
            except ValueError:
                raise ValueError(
                    f"Unknown SQL dialect '{dialect}'. Use a dialect supported by sqlglot "
                    f"(e.g., postgres, bigquery, snowflake, mysql, duckdb)."
                )
        self.dialect = dialect
        self._parser = ExpressionParser(dialect=dialect)
        self._alias_map: dict[str, str] = alias_map or {}

    def _quote(self, name: str) -> str:
        return quote_name(name, self.dialect)

    def generate(self, plan: ResolvedPlan, sources: dict[str, SourceDefinition]) -> str:
        cte_names = self._source_cte_names(sources)
        native_source_ctes = self._build_source_ctes(plan, sources, cte_names)
        sources = {
            name: src.model_copy(update={"sql": None, "table": cte_names[name]})
            if src.is_sql_source
            else src
            for name, src in sources.items()
        }
        if plan.measure_groups:
            outer_sql = self._generate_with_locality(plan, sources)
        else:
            outer_sql = self._generate_simple(plan, sources)

        if self._needs_join_nulls(plan):
            outer_sql += "\nSETTINGS join_use_nulls = 1"

        outer_transpiled = self._transpile(outer_sql)

        if not native_source_ctes:
            return outer_transpiled

        source_header = ",\n".join(native_source_ctes)
        stripped = outer_transpiled.lstrip()
        if stripped[:5].upper() == "WITH ":
            # Outer scaffold already has a WITH clause (e.g. locality CTEs).
            # Merge the native source CTEs into the same WITH clause.
            rest = stripped[5:].lstrip()
            return "WITH " + source_header + ",\n" + rest
        return "WITH " + source_header + "\n" + outer_transpiled

    # ── Path A: Simple (no fanout) ────────────────────────────────────

    def _generate_simple(
        self, plan: ResolvedPlan, sources: dict[str, SourceDefinition]
    ) -> str:
        parts: list[str] = []
        joins, sources = self._build_joins(plan.joins, sources)

        # SELECT — use DISTINCT when nothing is aggregated (dimension-only query)
        aggregated = plan.measures + plan.filter_measures
        has_measures = any(not m.is_derived for m in aggregated)
        select_cols = self._build_select_columns(plan, sources)
        if not has_measures and plan.dimensions:
            parts.append("SELECT DISTINCT\n  " + ",\n  ".join(select_cols))
        else:
            parts.append("SELECT\n  " + ",\n  ".join(select_cols))

        # FROM
        anchor = plan.anchor_source
        if anchor:
            from_ref = self._source_ref(anchor, sources)
            parts.append(f"FROM {from_ref}")

        # JOINs
        parts.extend(joins)

        # WHERE
        if plan.where_filters:
            where_clauses = [
                self._qualify_filter(f, sources, plan) for f in plan.where_filters
            ]
            parts.append("WHERE " + self._and_join(where_clauses))

        # GROUP BY (skip for dimension-only queries — DISTINCT handles dedup)
        dim_exprs = self._build_group_by_exprs(plan, sources)
        if dim_exprs and has_measures:
            parts.append("GROUP BY " + ", ".join(dim_exprs))

        # HAVING — expand predefined measure references to aggregate expressions
        if plan.having_filters:
            having_clauses = [
                self._expand_having_filter(f, plan, sources)
                for f in plan.having_filters
            ]
            parts.append("HAVING " + self._and_join(having_clauses))

        # ORDER BY
        if plan.order_by:
            parts.append(self._build_order_by(plan))
        elif dim_exprs:
            parts.append(
                "ORDER BY " + ", ".join(str(i) for i in range(1, len(dim_exprs) + 1))
            )

        # LIMIT
        if plan.limit is not None:
            parts.append(f"LIMIT {plan.limit}")

        return "\n".join(parts)

    def _needs_join_nulls(self, plan: ResolvedPlan) -> bool:
        """ClickHouse fills the row a LEFT JOIN adds with 0 and '' unless told not to."""
        if self.dialect != "clickhouse":
            return False
        if plan.measure_groups:
            return any(self._group_joins(group, plan) for group in plan.measure_groups)
        return bool(plan.joins)

    # ── Path B: Aggregate locality ─────────────────────────────────────

    def _generate_with_locality(
        self, plan: ResolvedPlan, sources: dict[str, SourceDefinition]
    ) -> str:
        parts: list[str] = []
        # Only locality CTEs — source CTEs are concatenated by generate() so
        # the native-dialect source body never reaches the postgres transpile.
        cte_parts: list[str] = []

        # All dimension key expressions
        all_dim_keys = self._build_dim_key_exprs(plan, sources)

        # Compute per-CTE reachable dimensions
        per_cte_dims: dict[tuple[str, MeasureWindow | None], list[dict]] = {}
        for group in plan.measure_groups:
            reachable = []
            for dk in all_dim_keys:
                dim_sources = self._parser.extract_source_refs(dk["expr"])
                if all(
                    self._safe_path(group, source) is not None for source in dim_sources
                ):
                    reachable.append(dk)
            per_cte_dims[group.key] = reachable

        # Validate: every dimension must be reachable from at least one CTE
        for dk in all_dim_keys:
            reachable_from_any = any(
                any(d["alias"] == dk["alias"] for d in per_cte_dims[g.key])
                for g in plan.measure_groups
            )
            if not reachable_from_any:
                dim_sources = self._parser.extract_source_refs(dk["expr"])
                source_names = [g.source_name for g in plan.measure_groups]
                raise ValueError(
                    f"Measures of {', '.join(source_names)} can't be split by "
                    f"{dk['expr']}: '{', '.join(sorted(dim_sources))}' can have several "
                    f"rows per measured row, which would count values more than once. "
                    f"Use a measure defined on a source at that level of detail."
                )

        # Shared dimensions: reachable from ALL CTEs (the merge key)
        shared_dim_aliases = None
        for group in plan.measure_groups:
            aliases = {dk["alias"] for dk in per_cte_dims[group.key]}
            if shared_dim_aliases is None:
                shared_dim_aliases = aliases
            else:
                shared_dim_aliases &= aliases
        shared_dim_aliases = shared_dim_aliases or set()

        # Validate grain consistency: asymmetric dims cause fanout
        if len(plan.measure_groups) > 1:
            for group in plan.measure_groups:
                cte_dim_aliases = {dk["alias"] for dk in per_cte_dims[group.key]}
                non_shared = cte_dim_aliases - shared_dim_aliases
                if non_shared:
                    for other_group in plan.measure_groups:
                        if other_group.source_name == group.source_name:
                            continue
                        other_aliases = {
                            dk["alias"] for dk in per_cte_dims[other_group.key]
                        }
                        missing_from_other = non_shared - other_aliases
                        if missing_from_other:
                            shared = self._sources_every_group_joins(plan)
                            advice = (
                                f"Group by columns of {' or '.join(shared)} instead, or query"
                                if shared
                                else "Query"
                            )
                            raise ValueError(
                                f"Measures of '{other_group.source_name}' can't be split by "
                                f"{', '.join(sorted(missing_from_other))}, which "
                                f"'{group.source_name}' is grouped by, because no join "
                                f"leads there without repeating rows. {advice} the "
                                f"measures of each source separately."
                            )

        # Pre-aggregation CTEs for each measure group
        tables = {src.table.split(".")[-1] for src in sources.values() if src.table}
        assigned_aliases: set[str] = {*sources, *plan.sources_used, *tables}
        cte_aliases: list[str] = []
        day_ctes = self._build_day_ctes(plan, sources, assigned_aliases, cte_parts)
        for group in plan.measure_groups:
            name = group.source_name
            if group.window:
                name += f"_{group.window.label}"
            alias = self._unique_cte_alias(to_alias(f"{name}_agg"), assigned_aliases)
            cte_aliases.append(alias)
            cte_dim_keys = per_cte_dims[group.key]
            days = None
            if group.window:
                days = self._unique_cte_alias(
                    to_alias(f"{name}_rows"), assigned_aliases
                )
                shown = day_ctes[group.window.time_column]
                grains = self._window_grains(plan, group.window.time_column)
                if group.window.unit is None and "day" not in grains:
                    body = self._build_earlier_days(group, plan, sources, shown)
                else:
                    body = self._build_window_days(group.window, shown, grains)
                cte_parts.append(f"{days} AS (\n{body}\n)")
            cte_sql = self._build_agg_cte(group, plan, sources, cte_dim_keys, days)
            cte_parts.append(f"{alias} AS (\n{cte_sql}\n)")

        # Fold the per-fact aggregates into one relation, two at a time
        dim_aliases = [dk["alias"] for dk in all_dim_keys]
        result_alias = cte_aliases[0]
        result_measures = self._values_without_rows(
            plan.measure_groups[0], plan, sources
        )
        merged = plan.measure_groups[1:]
        if plan.empty_groups:
            alias = self._unique_cte_alias("all_groups", assigned_aliases)
            cte_aliases.append(alias)
            cte_sql = self._build_agg_cte(
                plan.empty_groups, plan, sources, all_dim_keys
            )
            cte_parts.append(f"{alias} AS (\n{cte_sql}\n)")
            merged = [*merged, plan.empty_groups]
        for alias, group in zip(cte_aliases[1:], merged):
            group_measures = self._values_without_rows(group, plan, sources)
            merge_sql = self._build_merge_cte(
                (result_alias, result_measures),
                (alias, group_measures),
                dim_aliases,
                plan.include_empty,
            )
            result_alias = self._unique_cte_alias("merged_facts", assigned_aliases)
            result_measures = {**result_measures, **group_measures}
            cte_parts.append(f"{result_alias} AS (\n{merge_sql}\n)")

        if cte_parts:
            parts.append("WITH " + ",\n".join(cte_parts))

        # Final SELECT
        select_cols, derived_inline_map = self._build_locality_select(
            plan, result_alias, dim_aliases
        )
        for time_column, name in plan.as_of_columns.items():
            last_day = f"(SELECT MAX(ktx_day) FROM {day_ctes[time_column]})"
            as_date = (
                f"toDate({last_day})"  # a CAST fails for NULL
                if self.dialect == "clickhouse"
                else f"CAST({last_day} AS DATE)"
            )
            select_cols.append(f"{as_date} AS {self._quote(name)}")
        parts.append("SELECT\n  " + ",\n  ".join(select_cols))
        parts.append(f"FROM {result_alias}")

        # HAVING filters applied as WHERE on outer query (no GROUP BY at this level)
        if plan.having_filters:
            having_clauses = [
                self._resolve_having_for_locality(
                    f, plan, result_alias, derived_inline_map
                )
                for f in plan.having_filters
            ]
            parts.append("WHERE " + self._and_join(having_clauses))

        # ORDER BY
        if plan.order_by:
            parts.append(self._build_order_by(plan))
        elif all_dim_keys:
            parts.append(
                "ORDER BY " + ", ".join(str(i) for i in range(1, len(all_dim_keys) + 1))
            )

        # LIMIT
        if plan.limit is not None:
            parts.append(f"LIMIT {plan.limit}")

        return "\n".join(parts)

    def _build_agg_cte(
        self,
        group: MeasureGroup,
        plan: ResolvedPlan,
        sources: dict[str, SourceDefinition],
        dim_keys: list[dict],
        days: str | None = None,
    ) -> str:
        """Build a pre-aggregation CTE for one measure group.

        A group with a window reads its rows once for each day of `days` whose window
        they are in.
        """
        parts: list[str] = []
        joins, sources = self._build_joins(self._group_joins(group, plan), sources)
        reachable = {dk["alias"] for dk in dim_keys}
        dim_keys = [
            dk
            for dk in self._build_dim_key_exprs(
                plan, sources, group.window.time_column if group.window else None, days
            )
            if dk["alias"] in reachable
        ]

        # SELECT: dimension keys + aggregated measures
        select_cols: list[str] = []
        for dk in dim_keys:
            select_cols.append(f"{dk['expr']} AS {dk['alias']}")

        for m in group.measures:
            measure_expr = self._build_measure_expr(m, plan, sources)
            if group.window and group.window.offset and not dim_keys:
                # Nothing earlier to compare with isn't the same as 0.
                measure_expr = f"CASE WHEN COUNT(*) > 0 THEN {measure_expr} END"
            select_cols.append(f"{measure_expr} AS {self._quote(m.name)}")

        parts.append("  SELECT\n    " + ",\n    ".join(select_cols))

        # FROM the measure's source
        from_ref = self._source_ref(group.source_name, sources)
        where_filters = plan.where_filters
        if group.window and days:
            row_day = f"{days}.ktx_row_day"
            time = self._time_trunc("day", group.window.time_column)
            if self.dialect == "bigquery":
                # Moving a DATE gives a DATETIME.
                time, row_day = f"CAST({time} AS DATE)", f"CAST({row_day} AS DATE)"
            on = self._expand_computed_columns(f"{time} = {row_day}", sources)
            from_ref = f"{days} JOIN {from_ref} ON {on}"
            where_filters = self._window_conditions(group.window, plan, days)
        parts.append(f"  FROM {from_ref}")

        parts.extend(f"  {join}" for join in joins)

        if where_filters:
            where_clauses = [
                self._qualify_filter(f, sources, plan) for f in where_filters
            ]
            parts.append("  WHERE " + self._and_join(where_clauses))

        # GROUP BY dimension keys
        if dim_keys:
            group_by = ", ".join(dk["expr"] for dk in dim_keys)
            parts.append(f"  GROUP BY {group_by}")

        # HAVING filters are NOT placed here — they go on the outer query
        # after the merge to ensure correct semantics across CTEs

        return "\n".join(parts)

    def _build_day_ctes(
        self,
        plan: ResolvedPlan,
        sources: dict[str, SourceDefinition],
        taken: set[str],
        cte_parts: list[str],
    ) -> dict[str, str]:
        """Add a CTE with the days to show for each time column that windows use.

        For a period such as a month, that is its last day. Returns the CTE names.
        """
        names: dict[str, str] = {}
        for group in plan.measure_groups:
            if group.window is None or group.window.time_column in names:
                continue
            if not names:
                digits = " UNION ALL ".join(
                    ["SELECT 0 AS d", *(f"SELECT {d}" for d in range(1, 10))]
                )
                cte_parts.append(f"ktx_digits AS (\n  {digits}\n)")
            time_column = group.window.time_column
            source = group.source_name
            name = self._unique_cte_alias(to_alias(f"{source}_days"), taken)
            names[time_column] = name
            body = self._build_days(time_column, source, plan, sources)
            cte_parts.append(f"{name} AS (\n{body}\n)")
        return names

    @staticmethod
    def _numbers_below(limit: int) -> str:
        """A subquery with the numbers from 0 up to `limit`, to count days with.

        Cross joins of digits count far enough on every database. Recursive queries stop
        after 100 steps on SQL Server and 1,000 on MySQL.
        """
        places = range(len(str(limit - 1)))
        number = " + ".join(f"{10**i} * d{i}.d" for i in places)
        joined = " CROSS JOIN ".join(f"ktx_digits AS d{i}" for i in places)
        return f"(SELECT {number} AS n FROM {joined} WHERE {number} < {limit})"

    def _build_window_days(
        self, window: MeasureWindow, shown: str, grains: list[str]
    ) -> str:
        """List the days whose rows a window reads, for each day to show.

        Rows then match by their day, which needs one pass over the table.
        """
        from_ref = shown
        if window.offset:
            day = earlier_day(
                f"{shown}.ktx_day",
                window.offset,
                self.dialect,
                month_ends="day" not in grains,
            )
            periods = [f"{shown}.ktx_period_{i}" for i in range(1, len(grains) + 1)]
            cols = ", ".join([*periods, f"{day} AS ktx_day"])
            from_ref = f"(SELECT {cols} FROM {shown}) AS ktx_earlier"
            shown = "ktx_earlier"
        row_day = add_days(f"{shown}.ktx_day", "-ktx_numbers.n", self.dialect)
        where = ""
        if window.to_date or window.unit not in ("day", "week", None):
            start = (
                self._time_trunc(window.unit or "day", f"{shown}.ktx_day")
                if window.to_date
                else months_start(window, f"{shown}.ktx_day", self.dialect)
            )
            where = f"\n  WHERE {row_day} >= {start}"
        numbers = self._numbers_below(min(max_days(window), _DAYS))
        return (
            f"  SELECT {shown}.*, {row_day} AS ktx_row_day\n"
            f"  FROM {from_ref}\n"
            f"  CROSS JOIN {numbers} AS ktx_numbers{where}"
        )

    def _build_earlier_days(
        self,
        group: MeasureGroup,
        plan: ResolvedPlan,
        sources: dict[str, SourceDefinition],
        shown: str,
    ) -> str:
        """List all the days whose rows a period with an offset reads.

        Each day moves to the day that its rows are shown for, and then to the period
        of that day. So every row counts once, also if the months differ in length:
        January 29 to 31 move to February 28.
        """
        window = group.window
        assert window and window.offset
        grains = self._window_grains(plan, window.time_column)
        row_day, ends, conditions = self._list_days(
            window.time_column, group.source_name, plan, sources, "ktx_row_day"
        )
        last_day = f"(SELECT MAX(ktx_day) FROM {shown})"
        # Weeks and months never come together here, so the first one is the shortest.
        for grain in sorted(grains, key=lambda g: _PERIODS.index(g.split("_")[0]))[:1]:
            conditions.append(
                f"{self._time_trunc(grain, 'ktx_list.ktx_day')} <= "
                f"{self._time_trunc(grain, last_day)}"
            )
        if not grains:
            conditions.append(f"ktx_list.ktx_day <= {last_day}")
        cols = [
            f"{self._time_trunc(grain, 'ktx_list.ktx_day')} AS ktx_period_{i}"
            for i, grain in enumerate(grains, start=1)
        ]
        day = later_day("ktx_rows.ktx_row_day", window.offset, self.dialect)
        return "\n".join(
            [
                "  SELECT " + ", ".join([*cols, "ktx_list.ktx_row_day"]),
                "  FROM (",
                f"    SELECT {day} AS ktx_day, ktx_rows.*",
                f"    FROM (SELECT {row_day} AS ktx_row_day, ktx_ends.*",
                f"      FROM ({ends}) AS ktx_ends",
                f"      CROSS JOIN {self._numbers_below(_DAYS)} AS ktx_numbers",
                "    ) AS ktx_rows",
                "  ) AS ktx_list",
                f"  WHERE {self._and_join(conditions)}",
            ]
        )

    def _build_days(
        self,
        time_column: str,
        source: str,
        plan: ResolvedPlan,
        sources: dict[str, SourceDefinition],
    ) -> str:
        """Select the last day of each period to show, counting back from the last row."""
        day, ends_sql, conditions = self._list_days(
            time_column, source, plan, sources, "ktx_day"
        )
        suffix = "OrNull" if self.dialect == "clickhouse" else ""
        periods = [
            self._time_trunc(grain, "ktx_list.ktx_day")
            for grain in self._window_grains(plan, time_column)
        ]
        cols = [f"{p} AS ktx_period_{i}" for i, p in enumerate(periods, start=1)]
        cols.append(f"MAX{suffix}(ktx_list.ktx_day) AS ktx_day")
        parts = [
            "  SELECT " + ", ".join(cols),
            "  FROM (",
            f"    SELECT {day} AS ktx_day, ktx_ends.*",
            f"    FROM ({ends_sql}) AS ktx_ends",
            f"    CROSS JOIN {self._numbers_below(_DAYS)} AS ktx_numbers",
            "  ) AS ktx_list",
        ]
        if conditions:
            parts.append(f"  WHERE {self._and_join(conditions)}")
        if periods:
            parts.append(f"  GROUP BY {', '.join(periods)}")
        return "\n".join(parts)

    def _list_days(
        self,
        time_column: str,
        source: str,
        plan: ResolvedPlan,
        sources: dict[str, SourceDefinition],
        row_day: str,
    ) -> tuple[str, str, list[str]]:
        """What lists the days between the first and the last row.

        Returns a day of the list, the query for both ends, and the conditions: the
        time filters for `ktx_day`, and the ends for the column `row_day`.
        """
        filters = TimeFilters(plan.where_filters, time_column, self.dialect)
        time = self._expand_computed_columns(time_column, sources)
        local = self._offset_free(time)
        # Without rows, ClickHouse's own MAX is 1970-01-01.
        suffix = "OrNull" if self.dialect == "clickhouse" else ""
        ends = [f"{self._time_trunc('day', f'MAX{suffix}({local})')} AS last_day"]
        conditions = filters.on_day("ktx_list.ktx_day")
        if not filters.has_start():
            ends.append(
                f"{self._time_trunc('day', f'MIN{suffix}({local})')} AS first_day"
            )
            conditions.insert(0, f"ktx_list.{row_day} >= ktx_list.first_day")
        if self.dialect == "clickhouse":
            # Counting back to before 1970 ends up in the future.
            conditions.insert(0, f"ktx_list.{row_day} <= ktx_list.last_day")
        near = [self._expand_computed_columns(f, sources) for f in filters.near_days()]
        where = f" WHERE {self._and_join(near)}" if near else ""
        ends_sql = (
            f"SELECT {', '.join(ends)} FROM {self._source_ref(source, sources)}{where}"
        )
        day = add_days("ktx_ends.last_day", "-ktx_numbers.n", self.dialect)
        return day, ends_sql, conditions

    def _window_dimensions(
        self, plan: ResolvedPlan, time_column: str
    ) -> list[QueryDimension]:
        """The dimensions on the time column of a window, in the order of the query."""
        time = column_ref(time_column, self.dialect)
        return [d for d in plan.dimensions if column_ref(d.field, self.dialect) == time]

    def _window_grains(self, plan: ResolvedPlan, time_column: str) -> list[str]:
        """The periods that the days of a window are shown by."""
        dimensions = self._window_dimensions(plan, time_column)
        return [d.granularity or "day" for d in dimensions]

    def _window_conditions(
        self, window: MeasureWindow, plan: ResolvedPlan, days: str
    ) -> list[str]:
        """The conditions on the rows of a window, besides having the right day."""
        filters = TimeFilters(plan.where_filters, window.time_column, self.dialect)
        first = f"(SELECT MIN(ktx_row_day) FROM {days})"
        if self.dialect in ("snowflake", "tsql"):
            # Two UTC offsets can be up to 26 hours apart.
            first = add_days(first, -2, self.dialect)
        return [
            f"{window.time_column} >= {first}",
            *filters.near_rows(window),
            *filters.rows,
        ]

    @staticmethod
    def _unique_cte_alias(base: str, taken: set[str]) -> str:
        """Return `base`, suffixed if needed, and record it in `taken`."""
        alias = base
        suffix = 1
        while alias in taken:
            alias = f"{base}_{suffix}"
            suffix += 1
        taken.add(alias)
        return alias

    @staticmethod
    def _build_merge_cte(
        left: tuple[str, dict[str, str]],
        right: tuple[str, dict[str, str]],
        dim_aliases: list[str],
        include_empty: bool,
    ) -> str:
        """Combine two aggregates, each unique per dimension tuple, into one.

        Each comes with its measures and their values in a group that it lacks.
        Window partitions match NULL dimension values, which join equality does
        not, and FIRST_VALUE accepts measure types that MAX rejects. Only two
        inputs are unioned because Postgres types a column that is NULL in the
        first two branches as text.
        """
        measures = {**left[1], **right[1]}
        branches = []
        for side, (alias, own_measures) in enumerate((left, right)):
            cols = [f"{alias}.{d}" for d in dim_aliases]
            cols += [
                f"{alias}.{m}" if m in own_measures else f"{missing} AS {m}"
                for m, missing in measures.items()
            ]
            cols.append(f"{side} AS ktx_side")
            branches.append(f"      SELECT {', '.join(cols)} FROM {alias}")

        partition = f"PARTITION BY {', '.join(dim_aliases)} " if dim_aliases else ""
        left_first = f"OVER ({partition}ORDER BY ktx_side)"
        right_first = f"OVER ({partition}ORDER BY ktx_side DESC)"
        paired_cols = [
            *dim_aliases,
            *(f"FIRST_VALUE({m}) {left_first} AS {m}" for m in left[1]),
            *(f"FIRST_VALUE({m}) {right_first} AS {m}" for m in right[1]),
            f"ROW_NUMBER() {left_first} AS ktx_row",
            f"COUNT(*) OVER ({partition.strip()}) AS ktx_sides",
        ]
        where = "ktx_row = 1" if include_empty else "ktx_row = 1 AND ktx_sides = 2"
        return "\n".join(
            [
                "  SELECT\n    " + ",\n    ".join([*dim_aliases, *measures]),
                "  FROM (",
                "    SELECT\n      " + ",\n      ".join(paired_cols),
                "    FROM (",
                "\n      UNION ALL\n".join(branches),
                "    ) AS facts",
                "  ) AS paired_facts",
                f"  WHERE {where}",
            ]
        )

    def _build_dim_key_exprs(
        self,
        plan: ResolvedPlan,
        sources: dict[str, SourceDefinition],
        window_time: str | None = None,
        days: str | None = None,
    ) -> list[dict]:
        """Build dimension key expressions for aggregate locality CTEs.

        With a window, its time column is read from the list of days instead.
        """
        colliding = self._colliding_dim_leaves(plan.dimensions)
        periods = self._window_dimensions(plan, window_time) if window_time else []
        result = []
        for dim in plan.dimensions:
            if dim in periods:
                expr = f"{days}.ktx_period_{periods.index(dim) + 1}"
            else:
                expr = self._dim_expr(dim, sources)
            result.append(
                {"expr": expr, "alias": self._dimension_alias(dim, colliding)}
            )
        return result

    def _build_locality_select(
        self,
        plan: ResolvedPlan,
        result_alias: str,
        dim_aliases: list[str],
    ) -> tuple[list[str], dict[str, str]]:
        """Build SELECT columns for the final query over the combined aggregates."""
        cols = [f"{result_alias}.{alias} AS {alias}" for alias in dim_aliases]

        measure_source_map: dict[str, tuple[str, MeasureWindow | None]] = {}
        unknown_without_rows: set[str] = set()
        filter_only = {m.name for m in plan.filter_measures}
        for group in plan.measure_groups:
            for m in group.measures:
                if m.name in filter_only:
                    continue
                cols.append(f"{result_alias}.{self._quote(m.name)}")
                measure_source_map[m.name] = group.key
                if not self._is_zero_without_rows(m, plan):
                    unknown_without_rows.add(m.name)

        # Derived measures — wrap cross-fact refs in COALESCE: a fact without the group is NULL.
        # Process in order (topological) so that derived-of-derived gets inlined.
        derived_inline_map: dict[str, str] = {}  # measure_name → fully inlined expr
        derived_facts: dict[str, set[tuple[str, MeasureWindow | None]]] = {}
        for m in plan.measures:
            if m.is_derived:
                # Collect all fact sources used by this derived measure
                dep_facts: set[tuple[str, MeasureWindow | None]] = set()
                for d in m.depends_on:
                    if d in measure_source_map:
                        dep_facts.add(measure_source_map[d])
                    elif d in derived_facts:
                        dep_facts |= derived_facts[d]
                derived_facts[m.name] = dep_facts
                use_coalesce = len(dep_facts) > 1
                replacements = {}
                for dep_name in m.depends_on:
                    if dep_name in measure_source_map:
                        ref = f"{result_alias}.{self._quote(dep_name)}"
                        if use_coalesce and dep_name not in unknown_without_rows:
                            ref = f"COALESCE({ref}, 0)"
                        replacements[dep_name] = ref
                    elif dep_name in derived_inline_map:
                        # Derived dependency — inline its already-resolved expression
                        replacements[dep_name] = derived_inline_map[dep_name]
                expr = self._substitute_measure_refs(m.expr, replacements)
                derived_inline_map[m.name] = expr
                cols.append(f"{expr} AS {self._quote(m.name)}")

        return cols, derived_inline_map

    def _values_without_rows(
        self,
        group: MeasureGroup,
        plan: ResolvedPlan,
        sources: dict[str, SourceDefinition],
    ) -> dict[str, str]:
        """What each measure is where no row is measured, such as 0 for a count."""
        values = {}
        if group.window and group.window.offset:
            return {self._quote(m.name): "NULL" for m in group.measures}
        for m in group.measures:
            expr = self._build_measure_expr(m, plan, sources)
            value = value_without_rows(parse_predicate(expr, self.dialect))
            values[self._quote(m.name)] = value.sql(dialect=self.dialect)
        return values

    def _is_zero_without_rows(self, m: ResolvedMeasure, plan: ResolvedPlan) -> bool:
        """Whether a group without rows means 0, as for a total but not an average."""
        if m.window and m.window.offset:
            return False
        tree = parse_predicate(self._inline_measures(m, plan), self.dialect)
        is_ratio = any(
            outermost_aggregates(d.expression) for d in tree.find_all(exp.Div)
        )
        return not is_ratio and all(
            call.find(exp.Sum, exp.Count, exp.CountIf, exp.ApproxDistinct)
            or call.name.lower().startswith(("sum", "count", "uniq"))
            for call in outermost_aggregates(tree)
        )

    def _inline_measures(self, m: ResolvedMeasure, plan: ResolvedPlan) -> str:
        """The expression of a measure, with those it uses written out."""
        used = {
            other.name: self._inline_measures(other, plan)
            for other in plan.measures
            if other.name in m.depends_on
        }
        return self._substitute_measure_refs(m.expr, used) if used else m.expr

    # ── Shared helpers ─────────────────────────────────────────────────

    def _build_source_ctes(
        self,
        plan: ResolvedPlan,
        sources: dict[str, SourceDefinition],
        cte_names: dict[str, str],
    ) -> list[str]:
        """Build CTEs for SQL-based sources."""

        def _cte(cte_name: str, body: str) -> str:
            # The setting of the outer query reaches into its CTEs. Keep the joins
            # that the user wrote on ClickHouse's default.
            if self._needs_join_nulls(plan) and self._has_join(body):
                body = f"SELECT * FROM (\n{body}\n) SETTINGS join_use_nulls = 0"
            return f"{cte_name} AS (\n{body}\n)"

        ctes = []
        for name in sorted({self._alias_map.get(s, s) for s in plan.sources_used}):
            src = sources[name]
            if not src.sql:
                continue
            body = src.sql.strip()
            if self.dialect in _NO_NESTED_WITH:
                inner_ctes, body = self._extract_inner_ctes(body)
                renames = {
                    inner: to_alias(f"{cte_names[name]}__{inner}")
                    for inner, _ in inner_ctes
                }
                for old, new in renames.items():
                    inner_ctes = [
                        (inner, self._rename_table_ref(inner_body, old, new))
                        for inner, inner_body in inner_ctes
                    ]
                    body = self._rename_table_ref(body, old, new)
                ctes += [_cte(renames[n], inner_body) for n, inner_body in inner_ctes]
            ctes.append(_cte(cte_names[name], body))
        return ctes

    def _source_cte_names(self, sources: dict[str, SourceDefinition]) -> dict[str, str]:
        """The CTEs of `sql:` sources, which must not hide a table of the same name."""
        taken: set[str] = set()
        return {
            name: self._unique_cte_alias(to_alias(f"ktx_{name.lower()}"), taken)
            for name, src in sources.items()
            if src.is_sql_source
        }

    def _has_join(self, sql_text: str) -> bool:
        try:
            tree = sqlglot.parse_one(sql_text, read=self.dialect)
        except sqlglot.errors.SqlglotError:
            return True
        return tree.find(exp.Join) is not None

    def _extract_inner_ctes(self, sql_text: str) -> tuple[list[tuple[str, str]], str]:
        """Parse SQL and extract CTEs if present.

        Source SQL is user-provided in the target dialect, so we parse and
        serialize using ``self.dialect`` to avoid lossy cross-dialect
        conversion (e.g. Snowflake DATEDIFF → postgres AGE).
        """
        try:
            tree = sqlglot.parse_one(sql_text, read=self.dialect)
            with_clause = tree.find(exp.With)
            if not with_clause:
                return [], sql_text
            cte_list = []
            for cte in with_clause.expressions:
                cte_name = cte.alias
                cte_body = cte.this.sql(dialect=self.dialect)
                cte_list.append((cte_name, cte_body))
            # Get the main query without the WITH clause
            tree_copy = tree.copy()
            w = tree_copy.find(exp.With)
            if w:
                w.pop()
            final_select = tree_copy.sql(dialect=self.dialect)
            return cte_list, final_select
        except Exception:
            logger.debug(
                "Failed to extract inner CTEs from SQL source, treating as raw SQL"
            )
            return [], sql_text

    def _rename_table_ref(self, sql_text: str, old_name: str, new_name: str) -> str:
        """Rename table references in SQL text.

        Uses ``self.dialect`` for parsing/serialization to preserve
        dialect-specific constructs in user-provided source SQL.
        """
        try:
            tree = sqlglot.parse_one(sql_text, read=self.dialect)

            def _rename(node):
                if (
                    isinstance(node, exp.Table)
                    and node.name == old_name
                    and not node.db
                ):
                    alias = node.args.get("alias") or exp.TableAlias(
                        this=exp.to_identifier(old_name)
                    )
                    return exp.Table(this=exp.to_identifier(new_name), alias=alias)
                return node

            transformed = tree.transform(_rename)
            return transformed.sql(dialect=self.dialect)
        except Exception:
            logger.debug(
                "AST-based table rename failed for '%s' -> '%s', falling back to regex",
                old_name,
                new_name,
            )
            return re.sub(rf"\b{re.escape(old_name)}\b", new_name, sql_text)

    def _build_select_columns(
        self, plan: ResolvedPlan, sources: dict[str, SourceDefinition]
    ) -> list[str]:
        """Build SELECT columns for simple (non-locality) path."""
        colliding = self._colliding_dim_leaves(plan.dimensions)
        cols: list[str] = []

        # Dimensions
        for dim in plan.dimensions:
            expr = self._dim_expr(dim, sources)
            cols.append(f"{expr} AS {self._dimension_alias(dim, colliding)}")

        for name, expr in self._measure_exprs(plan, sources).items():
            cols.append(f"{expr} AS {self._quote(name)}")

        return cols

    def _measure_exprs(
        self, plan: ResolvedPlan, sources: dict[str, SourceDefinition]
    ) -> dict[str, str]:
        """Map each measure's name to its aggregate expression, without other measures."""
        measure_expr_map: dict[str, str] = {}
        for m in plan.measures:
            if not m.is_derived:
                expr = self._build_measure_expr(m, plan, sources)
            else:
                # Derived: substitute dependencies with their expressions
                expr = self._substitute_measure_refs(
                    m.expr,
                    {
                        dep: measure_expr_map[dep]
                        for dep in m.depends_on
                        if dep in measure_expr_map
                    },
                )
            measure_expr_map[m.name] = expr

        return measure_expr_map

    def _build_measure_expr(
        self,
        m: ResolvedMeasure,
        plan: ResolvedPlan,
        sources: dict[str, SourceDefinition],
    ) -> str:
        """Build the SQL expression for a single measure."""
        expr = self._qualify_expr(m.expr, sources)

        # Translate custom functions (median, percentile, count_distinct)
        expr = self._translate_custom_funcs(expr)

        used = {
            other.name: self._build_measure_expr(other, plan, sources)
            for other in plan.measures
            if other.name in m.depends_on
        }
        if used:
            expr = self._substitute_measure_refs(expr, used)
        elif "/" in expr or "%" in expr:
            tree = sqlglot.parse_one(
                f"SELECT {quote_reserved_identifiers(expr, self.dialect)}",
                read=self.dialect,
            )
            expr = self._adapt_divisions(tree).expressions[0].sql(dialect=self.dialect)

        if m.filter:
            condition = self._qualify_expr(m.filter, sources)
            return self._apply_measure_filter(expr, condition)

        return expr

    def _apply_measure_filter(self, expr: str, filter_sql: str) -> str:
        """Apply a measure-level filter by injecting CASE WHEN into each aggregate."""
        try:
            tree = sqlglot.parse_one(
                f"SELECT {quote_reserved_identifiers(expr, self.dialect)}",
                read=self.dialect,
            )
            select_expr = tree.expressions[0]
            if isinstance(select_expr, exp.Alias):
                select_expr = select_expr.this

            filter_cond = parse_predicate(filter_sql, self.dialect)

            def _make_case(inner_node):
                return exp.Case(
                    ifs=[exp.If(this=filter_cond.copy(), true=inner_node.copy())]
                )

            def _inject_filter(node):
                """Walk the AST and inject CASE WHEN filter into each aggregate's argument."""
                if self._is_aggregate(node):
                    if isinstance(node, exp.Count) and (
                        node.this is None or isinstance(node.this, exp.Star)
                    ):
                        # COUNT(*) reads no column, so count a constant instead.
                        node.set("this", exp.Literal.number(1))
                    for value in self._aggregated_values(node):
                        value.replace(_make_case(value))
                return node

            transformed = select_expr.transform(_inject_filter)
            result = transformed.sql(dialect=self.dialect)
            if result != expr:
                return result
        except Exception:
            logger.debug(
                "Failed to inject filter into aggregates for measure: %s", expr
            )

        return f"CASE WHEN {filter_sql} THEN {expr} END"

    @staticmethod
    def _is_aggregate(node: exp.Expression) -> bool:
        # sqlglot doesn't know every aggregate, such as T-SQL's APPROX_PERCENTILE_CONT.
        return isinstance(node, exp.AggFunc) or (
            isinstance(node, exp.Anonymous) and isinstance(node.parent, exp.WithinGroup)
        )

    @staticmethod
    def _aggregated_values(agg: exp.Func) -> list[exp.Expression]:
        """The expressions to make NULL so that `agg` skips a row.

        `PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY x)` reads `x`, not its argument.
        DISTINCT and ORDER BY wrap the argument, so look inside them.
        """
        order_keys: list[exp.Expression] = []
        if isinstance(agg.parent, exp.WithinGroup):
            order_keys = [key.this for key in agg.parent.expression.expressions]
            if isinstance(
                agg, (exp.PercentileCont, exp.PercentileDisc, exp.Mode, exp.Anonymous)
            ):
                return order_keys

        value = agg.this
        if isinstance(value, str):  # ClickHouse: `sumIf(x, c)`, `topK(3)(x)`
            value = (agg.args.get("params") or agg.expressions or [None])[0]
        if isinstance(value, exp.Order):
            order_keys = [key.this for key in value.expressions]
            value = value.this
        if isinstance(value, exp.Distinct):
            value = value.expressions[0]
        if value is None:
            return []
        # With DISTINCT, an ORDER BY key must be the same expression as the argument.
        return [value, *(key for key in order_keys if key == value)]

    def _translate_custom_funcs(self, expr: str) -> str:
        """Translate custom functions: median(), percentile(), count_distinct()."""
        tree = sqlglot.parse_one(
            f"SELECT {quote_reserved_identifiers(expr, self.dialect)}",
            read=self.dialect,
        )

        def _percentile_args(node):
            """The value and fraction of median(), percentile() or PERCENTILE_CONT(x, p)."""
            if isinstance(node, exp.Median):
                return node.this, exp.Literal.number("0.5")
            if isinstance(node, exp.Anonymous) and node.name.lower() == "percentile":
                return node.expressions if len(node.expressions) == 2 else None
            # sqlglot writes MEDIAN(x) like this for Athena and MySQL, which don't have it.
            if isinstance(node, exp.PercentileCont) and node.expression:
                is_window = isinstance(node.parent, exp.Window)
                return None if is_window else (node.this, node.expression)
            return None

        def _replace(node):
            if args := _percentile_args(node):
                return self._percentile(*args)
            if (
                isinstance(node, exp.Anonymous)
                and node.name.lower() == "count_distinct"
            ):
                if node.expressions:
                    col_sql = node.expressions[0].sql(dialect=self.dialect)
                    return sqlglot.parse_one(
                        f"SELECT COUNT(DISTINCT {col_sql})", read=self.dialect
                    ).expressions[0]
            return node

        transformed = tree.transform(_replace)
        if transformed == tree:
            return expr
        return transformed.expressions[0].sql(dialect=self.dialect)

    def _percentile(
        self, value: exp.Expression, fraction: exp.Expression
    ) -> exp.Expression:
        """The aggregate behind `median(value)` or `percentile(value, fraction)`."""
        if self.dialect == "mysql":
            raise ValueError("median() and percentile() are not supported on mysql")
        value_sql = value.sql(dialect=self.dialect)
        fraction_sql = fraction.sql(dialect=self.dialect)
        if self.dialect == "bigquery":
            # PERCENTILE_CONT only exists as a window function here.
            step = self._bigquery_quantile(fraction_sql)
            sql = (
                f"APPROX_QUANTILES({value_sql}, {_BIGQUERY_QUANTILES})[OFFSET({step})]"
            )
        elif self.dialect == "clickhouse":
            sql = f"quantile({fraction_sql})({value_sql})"
        elif self.dialect == "sqlite":
            sql = f"PERCENTILE_CONT({value_sql}, {fraction_sql})"
        else:
            # T-SQL's PERCENTILE_CONT is a window function too.
            approx = "APPROX_" if self.dialect in ("fabric", "tsql") else ""
            sql = (
                f"{approx}PERCENTILE_CONT({fraction_sql}) "
                f"WITHIN GROUP (ORDER BY {value_sql})"
            )
        return sqlglot.parse_one(f"SELECT {sql}", read=self.dialect).expressions[0]

    @staticmethod
    def _bigquery_quantile(fraction_sql: str) -> int:
        """The step at `fraction_sql`, such as 950 for 0.95."""
        try:
            step = Decimal(fraction_sql) * _BIGQUERY_QUANTILES
        except InvalidOperation:
            step = None
        if step is None or step % 1 or not 0 <= step <= _BIGQUERY_QUANTILES:
            raise ValueError(
                f"percentile() on bigquery takes a number from 0 to 1 with at most "
                f"3 decimal places, such as 0.995, not {fraction_sql}"
            )
        return int(step)

    def _extract_outer_aggregate(self, expr: str) -> tuple[str | None, str | None]:
        """Use AST to extract the outer aggregate function name and inner expression."""
        tree = sqlglot.parse_one(
            f"SELECT {quote_reserved_identifiers(expr, self.dialect)}",
            read=self.dialect,
        )
        select_expr = tree.expressions[0]
        if isinstance(select_expr, exp.Alias):
            select_expr = select_expr.this
        if isinstance(select_expr, exp.AggFunc):
            func_name = select_expr.sql_name()
            inner = select_expr.this.sql(dialect=self.dialect)
            return func_name, inner
        if isinstance(select_expr, exp.Anonymous):
            func_name = select_expr.name
            if select_expr.expressions:
                inner = select_expr.expressions[0].sql(dialect=self.dialect)
                return func_name, inner
        return None, None

    def _adapt_divisions(self, node: exp.Expression) -> exp.Expression:
        """Divide totals without losing digits, and by NULL instead of by zero.

        Most databases fail the whole query if one group divides by zero, and DuckDB
        and ClickHouse return infinity, which passes a filter such as `rate > 1`.

        `/` between integers drops the fraction on some databases. ClickHouse gives a
        decimal quotient the scale of the decimal, and MySQL rounds one between
        integers to four digits.

        A division inside an aggregate, such as `sum(cents / 100)`, stays as written.
        """
        typed_division = Dialect.get_or_raise(self.dialect).TYPED_DIVISION
        keeps_fractions = not typed_division and self.dialect not in (
            "clickhouse",
            "mysql",
        )
        for div in list(node.find_all(exp.Div, exp.Mod)):
            if div.find_ancestor(exp.AggFunc):
                continue
            if isinstance(div, exp.Div) and not keeps_fractions:
                # `1e0` rather than `1.0`: Athena rounds a decimal quotient to
                # the scale of its operands.
                one = exp.Literal.number("1e0")
                div.set("this", exp.Mul(this=div.this, expression=one))
            divisor = div.expression.unnest()
            is_constant = not divisor.find(exp.Column, exp.AggFunc, exp.Anonymous)
            if not is_constant and not isinstance(divisor, exp.Nullif):
                zero = exp.Literal.number(0)
                div.set("expression", exp.Nullif(this=divisor, expression=zero))
        return node

    def _parse_operand(self, expr: str) -> exp.Expression:
        """Parse an expression to inline into another, e.g. `a - b` into `x / c`."""
        node = sqlglot.parse_one(f"SELECT {expr}", read=self.dialect).expressions[0]
        if isinstance(node, (exp.Binary, exp.Predicate, exp.Not)):
            return exp.paren(node, copy=False)
        return node

    def _substitute_measure_refs(self, expr: str, replacements: dict[str, str]) -> str:
        """Replace bare measure name references in an expression using AST transform."""
        if not replacements:
            return expr
        tree = sqlglot.parse_one(
            f"SELECT {quote_reserved_identifiers(expr, self.dialect)}",
            read=self.dialect,
        )
        self._adapt_divisions(tree)

        def _replace(node):
            if (
                isinstance(node, exp.Column)
                and not node.table
                and node.name in replacements
            ):
                return self._parse_operand(replacements[node.name])
            return node

        transformed = tree.transform(_replace)
        return transformed.expressions[0].sql(dialect=self.dialect)

    def _build_joins(
        self, joins: list[ResolvedJoin], sources: dict[str, SourceDefinition]
    ) -> tuple[list[str], dict[str, SourceDefinition]]:
        """Build the LEFT JOINs, and the sources to read columns from after them."""
        clauses = []
        for join in joins:
            join_ref = self._source_ref(join.to_source, sources)
            on = self._expand_computed_columns(join.on, sources)
            clauses.append(f"LEFT JOIN {join_ref} ON {on}")
            sources = {
                **sources,
                join.to_source: self._empty_without_match(join, sources),
            }
        return clauses, sources

    def _empty_without_match(
        self, join: ResolvedJoin, sources: dict[str, SourceDefinition]
    ) -> SourceDefinition:
        """The joined source, with its computed columns NULL where no row matched.

        Otherwise `case when plan = 'pro' then 'paid' else 'free' end` would count
        an order without a customer as an order of a free customer.
        """
        name = join.to_source
        src = sources.get(name) or sources[self._alias_map[name]]
        computed = {c.name for c in src.columns if c.expr is not None}
        computed -= self._quoted_columns(src).keys()
        if not computed:
            return src

        # A column that the join compares with `=` isn't NULL in a matched row. Without
        # one, a row is there if any column of its grain is.
        on = parse_predicate(join.on, self.dialect).unnest()
        conditions = on.flatten() if isinstance(on, exp.And) else [on]
        keys = [
            side.name
            for condition in conditions
            if isinstance(condition, exp.EQ)
            for side in (condition.left, condition.right)
            if isinstance(side, exp.Column)
            and side.table == name
            and side.name not in computed
        ][:1] or [g for g in src.grain if g not in computed]
        if not keys:
            return src

        source = source_identifier(src.name, self.dialect)
        matched = exp.or_(
            *(
                exp.column(exp.to_identifier(k), table=source.copy())
                .is_(exp.null())
                .not_()
                for k in keys
            )
        )
        columns = [
            col.model_copy(update={"expr": self._only_if(matched, col.expr)})
            if col.expr is not None
            else col
            for col in src.columns
        ]
        return src.model_copy(update={"columns": columns})

    def _only_if(self, condition: exp.Expression, expr: str) -> str:
        """`expr` where the condition holds, unless it's NULL elsewhere anyway."""
        try:
            tree = sqlglot.parse_one(
                f"SELECT {quote_reserved_identifiers(expr, self.dialect)}",
                read=self.dialect,
            ).expressions[0]
        except sqlglot.errors.SqlglotError:
            logger.debug("Failed to parse computed column: %s", expr)
            return expr
        # SQL Server has no boolean values that a CASE could return.
        is_condition = self.dialect == "tsql" and isinstance(
            tree.unnest(), (exp.Predicate, exp.Connector, exp.Not)
        )
        if is_condition or _is_null_without_values(tree):
            return expr
        case = exp.Case(ifs=[exp.If(this=condition.copy(), true=tree)])
        return case.sql(self.dialect)

    def _build_group_by_exprs(
        self, plan: ResolvedPlan, sources: dict[str, SourceDefinition]
    ) -> list[str]:
        exprs = []
        for dim in plan.dimensions:
            exprs.append(self._dim_expr(dim, sources))
        return exprs

    # SQLite strftime format strings for time truncation.
    # None entries require special date arithmetic (handled in _sqlite_time_trunc).
    _SQLITE_STRFTIME: dict[str, str | None] = {
        "year": "%Y-01-01",
        "month": "%Y-%m-01",
        "day": "%Y-%m-%d",
        "hour": "%Y-%m-%d %H:00:00",
        "minute": "%Y-%m-%d %H:%M:00",
        "second": "%Y-%m-%d %H:%M:%S",
        "quarter": None,
        "week": None,
    }

    def _dim_expr(
        self, dim: QueryDimension, sources: dict[str, SourceDefinition]
    ) -> str:
        """Build dimension expression, including time truncation and computed column expansion."""
        field = self._expand_computed_columns(dim.field, sources)
        if dim.granularity:
            return self._time_trunc(dim.granularity, field)
        return field

    _WEEKDAYS = frozenset(
        {"sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"}
    )
    _VALID_GRAINS = frozenset(
        {"year", "quarter", "month", "week", "day", "hour", "minute", "second"}
    )

    def _bigquery_date_part(self, granularity: str) -> str:
        # BigQuery spells a week starting on a given weekday as WEEK(MONDAY),
        # not the bare WEEK_MONDAY that other systems accept.
        if granularity.startswith("week_"):
            weekday = granularity[len("week_") :]
            if weekday in self._WEEKDAYS:
                return f"WEEK({weekday.upper()})"
        return granularity.upper()

    def _offset_free(self, expr: str) -> str:
        """The local time without its UTC offset, which truncating would keep: rows of
        one month with two offsets would be two months.
        """
        if self.dialect == "snowflake":
            return f"CAST({expr} AS TIMESTAMP_NTZ)"
        if self.dialect == "tsql":
            return f"CAST({expr} AS DATETIME2)"
        return expr

    def _time_trunc(self, granularity: str, field: str) -> str:
        """Generate dialect-appropriate time truncation expression."""
        g = granularity.lower()
        # The grain is interpolated into raw SQL below, so only the fixed set of
        # known grains (plus BigQuery's week_<weekday>) is ever allowed here;
        # anything else is rejected before it can reach the SQL string.
        if g not in self._VALID_GRAINS and not (
            g.startswith("week_") and g[len("week_") :] in self._WEEKDAYS
        ):
            raise self._unsupported_grain(g)
        field = self._offset_free(field)
        if self.dialect == "sqlite":
            return self._sqlite_time_trunc(g, field)
        if self.dialect == "bigquery":
            # A bare WEEK starts on Sunday here, and on Monday in the other dialects.
            g = "week_monday" if g == "week" else g
            return f"DATE_TRUNC({field}, {self._bigquery_date_part(g)})"
        if self.dialect == "mysql":
            return self._mysql_time_trunc(g, field)
        if g.startswith("week_"):
            # Only BigQuery has WEEK(<weekday>); DATE_TRUNC('week_monday', ...)
            # is rejected by Postgres, DuckDB and the rest.
            raise self._unsupported_grain(g)
        if g == "week" and self.dialect == "tsql":
            # SQL Server's WEEK starts on the day set by DATEFIRST, Sunday by default.
            return f"DATETRUNC(ISO_WEEK, {field})"
        if g == "week" and self.dialect == "snowflake":
            # Snowflake's WEEK starts on the day set by WEEK_START, if there is one.
            return (
                f"DATEADD('day', 1 - DAYOFWEEKISO({field}), DATE_TRUNC('day', {field}))"
            )
        return f"DATE_TRUNC('{g}', {field})"

    def _unsupported_grain(self, granularity: str) -> ValueError:
        return ValueError(
            f"Granularity '{granularity}' is not supported on {self.dialect}"
        )

    def _sqlite_time_trunc(self, granularity: str, field: str) -> str:
        """SQLite time truncation using strftime / date arithmetic."""
        fmt = self._SQLITE_STRFTIME.get(granularity)
        if fmt is not None:
            return f"STRFTIME('{fmt}', {field})"
        if granularity == "quarter":
            return (
                f"DATE(STRFTIME('%Y', {field}) || '-' || "
                f"PRINTF('%02d', ((CAST(STRFTIME('%m', {field}) AS INTEGER) - 1) / 3) * 3 + 1) || '-01')"
            )
        if granularity == "week":
            # 'weekday 1' leaves a Monday unchanged, so step back before it, not after.
            return f"DATE({field}, '-6 days', 'weekday 1')"
        raise self._unsupported_grain(granularity)

    _MYSQL_DATE_FORMAT: dict[str, str] = {
        "year": "%Y-01-01",
        "quarter": "%Y-01-01",
        "month": "%Y-%m-01",
        "week": "%Y-%m-%d",
        "day": "%Y-%m-%d",
        "hour": "%Y-%m-%d %H:00:00",
        "minute": "%Y-%m-%d %H:%i:00",
        "second": "%Y-%m-%d %H:%i:%s",
    }

    def _mysql_time_trunc(self, granularity: str, field: str) -> str:
        """MySQL time truncation using DATE_FORMAT / quarter arithmetic."""
        if granularity == "quarter":
            return (
                f"DATE(CONCAT(YEAR({field}), '-', "
                f"LPAD((QUARTER({field}) - 1) * 3 + 1, 2, '0'), '-01'))"
            )
        if granularity == "week":
            return f"DATE(DATE_SUB({field}, INTERVAL WEEKDAY({field}) DAY))"
        fmt = self._MYSQL_DATE_FORMAT.get(granularity)
        if fmt is not None:
            formatted = f"DATE_FORMAT({field}, '{fmt}')"
            # DATE() would drop the time of day.
            if granularity in ("hour", "minute", "second"):
                return formatted
            return f"DATE({formatted})"
        raise self._unsupported_grain(granularity)

    def _colliding_dim_leaves(self, dims: list[QueryDimension]) -> set[str]:
        leaves = [d.field.split(".")[-1] if "." in d.field else d.field for d in dims]
        return {leaf for leaf, count in Counter(leaves).items() if count > 1}

    def _dimension_alias(
        self, dim: QueryDimension, colliding_leaves: set[str] | None = None
    ) -> str:
        leaf = dim.field.split(".")[-1] if "." in dim.field else dim.field
        if colliding_leaves and leaf in colliding_leaves:
            alias = to_alias(dim.field)
        else:
            alias = leaf
        if dim.granularity:
            alias = f"{alias.strip('"`[]')}_{dim.granularity}"
        already_quoted = alias[0] in '"`['
        return alias if already_quoted else self._quote(alias)

    def _build_order_by(self, plan: ResolvedPlan) -> str:
        """Build ORDER BY for the requested fields, with groups without data last.

        An ascending dimension keeps the database's own NULL order. sqlglot would
        write it as a CASE on the dimension's expression, which MySQL rejects for a
        computed one such as a month, and SQL Server rejects with SELECT DISTINCT.
        """
        measures = {self._quote(m.name) for m in plan.measures}
        order_parts = []
        for ob in plan.order_by:
            part = self._resolve_order_field(ob.field, plan)
            is_measure = part in measures
            descending = ob.direction.lower() != "asc"
            if descending:
                part += f" {ob.direction.upper()}"
            if descending or is_measure:
                part += " NULLS LAST"
            order_parts.append(part)
        return "ORDER BY " + ", ".join(order_parts)

    def _resolve_order_field(self, field: str, plan: ResolvedPlan) -> str:
        colliding = self._colliding_dim_leaves(plan.dimensions)
        field_lower = _unquoted(field)
        for measure in plan.measures:
            names = [measure.name]
            if measure.qualified_ref:
                names.append(measure.qualified_ref)
            if not measure.is_derived:
                names.append(f"{measure.source_name}.{measure.name}")
            if field_lower in map(_unquoted, names):
                return self._quote(measure.name)
        for measure in plan.measures:
            # `sum(orders.amount)` is not the predefined sum of the paid orders.
            if measure.provenance == Provenance.VERIFIED and measure.filter:
                continue
            if measure.window:
                continue
            if field_lower == _unquoted(measure.original_expr or measure.expr):
                return self._quote(measure.name)

        for dim in plan.dimensions:
            alias = self._dimension_alias(dim, colliding)
            if field_lower == _unquoted(dim.field) or field_lower == _unquoted(alias):
                return alias

        raise ValueError(
            f"ORDER BY field '{field}' is not a recognized measure or dimension in this query"
        )

    def _group_joins(
        self, group: MeasureGroup, plan: ResolvedPlan
    ) -> list[ResolvedJoin]:
        """The joins that one pre-aggregation reads, without repeating its rows."""
        if group is plan.empty_groups:
            return group.joins
        exprs = [dim.field for dim in plan.dimensions] + plan.where_filters
        for m in group.measures:
            exprs += [m.expr, m.filter or ""]
        targets = set().union(*map(self._parser.extract_source_refs, exprs))

        joins: list[ResolvedJoin] = []
        for target in sorted(targets):
            path = self._safe_path(group, target)
            if path is None:
                raise ValueError(
                    f"Aggregate locality cannot safely reach '{target}' from "
                    f"'{group.source_name}' without traversing one_to_many edges"
                )
            joins += [join for join in path if join not in joins]
        return joins

    @staticmethod
    def _safe_path(group: MeasureGroup, target: str) -> list[ResolvedJoin] | None:
        """The joins from the group's source to `target`, if none repeats rows."""
        by_target = {join.to_source: join for join in group.joins}
        path: list[ResolvedJoin] = []
        while target != group.source_name:
            join = by_target.get(target)
            if join is None or join.relationship == "one_to_many":
                return None
            path.insert(0, join)
            target = join.from_source
        return path

    def _resolve_having_for_locality(
        self,
        filter_expr: str,
        plan: ResolvedPlan,
        result_alias: str,
        derived_expr_map: dict[str, str],
    ) -> str:
        """Rewrite HAVING filter to reference CTE output columns."""
        fills_gaps = len(plan.measure_groups) > 1

        values: dict[str, exp.Expression] = {}
        for m in plan.measures + plan.filter_measures:
            if m.is_derived:
                # Inline it: a WHERE clause can't read a SELECT alias.
                operand = self._parse_operand(derived_expr_map[m.name])
                values[m.name] = exp.paren(operand.unnest())
                continue
            values[m.name] = self._parse_operand(
                f"{result_alias}.{self._quote(m.name)}"
            )
            # With several facts, NULL from a fact without the group should
            # be treated as 0 so that filters like "count(x) = 0" work.
            if fills_gaps and self._is_zero_without_rows(m, plan):
                values[m.name] = exp.Coalesce(
                    this=values[m.name], expressions=[exp.Literal.number(0)]
                )

        condition = self._replace_measures(filter_expr, plan, values)
        return condition.sql(dialect=self.dialect)

    def _sources_every_group_joins(self, plan: ResolvedPlan) -> list[str]:
        """Sources whose columns can split the measures of every group."""
        return [
            source
            for source in sorted(plan.sources_used)
            if all(
                self._safe_path(group, source) is not None
                for group in plan.measure_groups
            )
        ]

    def _source_ref(self, name: str, sources: dict[str, SourceDefinition]) -> str:
        """The table to read for a source or a join alias, under that name."""
        src = sources.get(name) or sources.get(self._alias_map.get(name, name))
        if src is None:
            raise ValueError(f"Cannot generate SQL: source '{name}' is not defined")
        return f"{_table_ref(src, self.dialect)} AS {self._quote(name)}"

    # ── Computed column expansion ─────────────────────────────────────

    def _get_computed_col_map(
        self, sources: dict[str, SourceDefinition]
    ) -> dict[str, str]:
        """Get or build the computed column map: {"source.col": "(qualified_expr)"}."""
        if getattr(self, "_computed_col_sources", None) is not sources:
            self._computed_col_map = self._build_computed_col_map(sources)
            self._computed_col_sources = sources
        return self._computed_col_map

    def _build_computed_col_map(
        self, sources: dict[str, SourceDefinition]
    ) -> dict[str, str]:
        """Build a lookup from 'source.column' to qualified expression for computed columns."""
        result: dict[str, str] = {}
        aliased = {
            alias: sources[name]
            for alias, name in self._alias_map.items()
            if name in sources
        }
        for src_name, src in {**aliased, **sources}.items():
            col_names = {c.name for c in src.columns}
            quoted = self._quoted_columns(src)
            for col in src.columns:
                if col.expr is None:
                    continue
                qualified = self._qualify_bare_refs_in_expr(
                    col.expr,
                    src.name,
                    src_name,
                    col_names,
                    {*sources, *self._alias_map},
                    quoted,
                )
                result[f"{src_name}.{col.name}"] = f"({qualified})"
        return result

    def _quoted_columns(self, src: SourceDefinition) -> dict[str, exp.Identifier]:
        """Columns whose `expr` only puts quotes around their own name."""
        quoted = {}
        for col in src.columns:
            if col.expr == exp.to_identifier(col.name, quoted=True).sql(self.dialect):
                quoted[col.name] = exp.to_identifier(col.name, quoted=True)
        return quoted

    def _qualify_bare_refs_in_expr(
        self,
        expr: str,
        source_name: str,
        query_name: str,
        col_names: set[str],
        tables: set[str],
        quoted: dict[str, exp.Identifier],
    ) -> str:
        """Point a computed column at `query_name`, the source or its join alias."""
        try:
            tree = sqlglot.parse_one(
                f"SELECT {quote_reserved_identifiers(expr, self.dialect)}",
                read=self.dialect,
            )

            source = source_identifier(query_name, self.dialect)

            # On BigQuery `a`.`b` is a path into a STRUCT, unless `a` is a table.
            root = tree.expressions[0]
            head = root
            while isinstance(head, exp.Dot):
                head = head.this
            if (
                self.dialect == "bigquery"
                and isinstance(head, exp.Column)
                and head.table
                and head.parts[0].name.lower() not in {t.lower() for t in tables}
            ):
                return f"{source.sql(self.dialect)}.{root.sql(self.dialect)}"

            def _qualify(node: exp.Expression) -> exp.Expression:
                # Declared names have no dot, so a dotted identifier is a physical column.
                if (
                    isinstance(node, exp.Column)
                    and not node.table
                    and (node.name in col_names or "." in node.name)
                ):
                    name = quoted.get(node.name, node.this)
                    return exp.Column(this=name.copy(), table=source.copy())
                if isinstance(node, exp.Column) and node.table == source_name:
                    name = quoted.get(node.name, node.this)
                    node.set("this", name.copy())
                    node.set("table", source.copy())
                return node

            transformed = tree.transform(_qualify)
            return transformed.expressions[0].sql(dialect=self.dialect)
        except Exception:
            logger.debug(
                "AST-based bare ref qualification failed for expr '%s' on source '%s'",
                expr,
                source_name,
            )
            return expr

    def _expand_computed_columns(
        self, expr: str, sources: dict[str, SourceDefinition]
    ) -> str:
        """Expand computed column references to their underlying expressions."""
        computed_map = self._get_computed_col_map(sources)
        if not computed_map:
            return expr

        try:
            condition = parse_predicate(expr, self.dialect)

            changed = False

            def _replace(node: exp.Expression) -> exp.Expression:
                nonlocal changed
                if isinstance(node, exp.Column) and node.table:
                    qualified = f"{node.table}.{node.name}"
                    if qualified in computed_map:
                        changed = True
                        return sqlglot.parse_one(
                            f"SELECT {computed_map[qualified]}", read=self.dialect
                        ).expressions[0]
                return node

            transformed = condition.transform(_replace)
            if changed:
                return transformed.sql(dialect=self.dialect)
        except Exception:
            logger.debug("AST-based computed column expansion failed for: %s", expr)

        return expr

    def _qualify_expr(self, expr: str, sources: dict[str, SourceDefinition]) -> str:
        """Expand computed column references in expressions."""
        return self._expand_computed_columns(expr, sources)

    def _and_join(self, clauses: list[str]) -> str:
        """Combine filters with AND, keeping `a OR b` as one condition."""
        if len(clauses) == 1:
            return clauses[0]
        return " AND ".join(
            f"({c})"
            if isinstance(parse_predicate(c, self.dialect), (exp.Or, exp.Xor))
            else c
            for c in clauses
        )

    def _qualify_filter(
        self, f: str, sources: dict[str, SourceDefinition], plan: ResolvedPlan
    ) -> str:
        """Expand computed column references in WHERE filters."""
        return self._expand_computed_columns(f, sources)

    def _expand_having_filter(
        self, f: str, plan: ResolvedPlan, sources: dict[str, SourceDefinition]
    ) -> str:
        """Expand the measures and totals that a HAVING filter reads.

        e.g., 'orders.revenue > 1000' → 'SUM(orders.amount) > 1000'
        when revenue is a predefined measure with expr='sum(amount)'.
        """
        values = {
            name: self._parse_operand(expr)
            for name, expr in self._measure_exprs(plan, sources).items()
        }
        for m in plan.filter_measures:
            expr = self._build_measure_expr(m, plan, sources)
            values[m.name] = self._parse_operand(expr)
        condition = self._replace_measures(f, plan, values)
        return condition.sql(dialect=self.dialect)

    def _replace_measures(
        self,
        filter_expr: str,
        plan: ResolvedPlan,
        values: dict[str, exp.Expression],
    ) -> exp.Expression:
        """Put `values`, by measure name, where a filter reads a measure.

        A filter names a measure in any letter case, or writes out its aggregate.
        """
        aggregates: dict[str, exp.Expression] = {}
        names: dict[str, exp.Expression] = {}
        for m in plan.measures + plan.filter_measures:
            value = values[m.name]
            if not m.is_derived:
                if m.filter is None and m.window is None:
                    call = parse_predicate(m.expr, self.dialect)
                    aggregates[aggregate_key(call, self.dialect)] = value
                names[f"{m.source_name}.{m.name}".lower()] = value
            if m.qualified_ref:
                names[m.qualified_ref.lower()] = value
            names[m.name.lower()] = value

        def _replace(node: exp.Expression) -> exp.Expression:
            if isinstance(node, exp.Query) or node.find_ancestor(exp.Query):
                return node  # a subquery reads its own tables
            if isinstance(
                node, (exp.AggFunc, exp.Anonymous, exp.Filter, exp.WithinGroup)
            ):
                value = aggregates.get(aggregate_key(node, self.dialect))
            elif isinstance(node, exp.Column):
                ref = f"{node.table}.{node.name}" if node.table else node.name
                value = names.get(ref.lower())
            else:
                value = None
            return value.copy() if value else node

        condition = self._adapt_divisions(parse_predicate(filter_expr, self.dialect))
        return condition.transform(_replace)

    def _transpile(self, outer_sql: str) -> str:
        """Normalize the outer scaffold for the target dialect.

        Source CTEs are concatenated by generate() verbatim, so only the
        engine-generated outer scaffold (which embeds user-authored expr:
        fragments already in self.dialect) reaches this function. Reading and
        writing in self.dialect preserves dialect-specific constructs
        (TIMESTAMP_SUB, DATEADD, APPROX_COUNT_DISTINCT, etc.) that a
        postgres-round-trip would mangle.
        """
        if self.dialect == "postgres":
            return outer_sql
        try:
            # Quote reserved-word identifiers so target dialect parsers do not
            # confuse them with keywords (e.g. Snowflake's SAMPLE, QUALIFY).
            quoted_outer = quote_reserved_identifiers(outer_sql, self.dialect)
            results = sqlglot.transpile(
                quoted_outer, read=self.dialect, write=self.dialect
            )
            return results[0] if results else outer_sql
        except Exception:
            logger.debug(
                "Outer transpile in '%s' failed; returning un-normalized outer",
                self.dialect,
            )
            return outer_sql
