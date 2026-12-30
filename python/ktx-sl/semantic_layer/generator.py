from __future__ import annotations

import logging
import re
from collections import Counter

import sqlglot
from sqlglot import exp
from sqlglot.dialects.dialect import Dialect

from semantic_layer.graph import RELATIONSHIP_INVERSE
from semantic_layer.models import (
    MeasureGroup,
    QueryDimension,
    ResolvedJoin,
    ResolvedMeasure,
    ResolvedPlan,
    SourceDefinition,
)
from semantic_layer.parser import (
    ExpressionParser,
    is_plain_name,
    outermost_aggregates,
    parse_predicate,
    quote_name,
    quote_path,
    quote_reserved_identifiers,
    source_identifier,
    to_alias,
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

# An expression built only from these is NULL when its columns are NULL.
_NULL_PROPAGATING = (
    exp.Add,
    exp.Cast,
    exp.Column,
    exp.DataType,
    exp.Distinct,
    exp.Div,
    exp.Identifier,
    exp.Literal,
    exp.Mul,
    exp.Neg,
    exp.Paren,
    exp.Sub,
)

# A join built only from these matches no row with a NULL key.
_EQUI_JOIN = (exp.And, exp.Column, exp.EQ, exp.Identifier, exp.Literal, exp.Paren)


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
        native_source_ctes = self._build_source_ctes(plan, sources)
        if plan.has_fan_out and plan.measure_groups:
            outer_sql = self._generate_with_locality(plan, sources)
        else:
            outer_sql = self._generate_simple(plan, sources)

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

        # SELECT — use DISTINCT when no measures (dimension-only query)
        has_measures = any(not m.is_derived for m in plan.measures)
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
        for join in plan.joins:
            join_sql = self._build_join(join, sources, plan)
            parts.append(join_sql)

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

        if self._needs_join_nulls(plan):
            parts.append("SETTINGS join_use_nulls = 1")

        return "\n".join(parts)

    def _needs_join_nulls(self, plan: ResolvedPlan) -> bool:
        """ClickHouse fills the row a LEFT JOIN adds with 0 and '' unless told not to."""
        locality = plan.has_fan_out and plan.measure_groups
        return (
            self.dialect == "clickhouse"
            and plan.include_empty
            and bool(plan.joins)
            and not locality
        )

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
        safe_adj = self._build_safe_adjacency(plan)
        per_cte_dims: dict[str, list[dict]] = {}
        for group in plan.measure_groups:
            reachable = []
            for dk in all_dim_keys:
                dim_sources = self._parser.extract_source_refs(dk["expr"])
                can_reach = True
                for ds in dim_sources:
                    if ds == group.source_name:
                        continue
                    path = self._find_join_path_steps(group.source_name, ds, safe_adj)
                    if not path and ds != group.source_name:
                        can_reach = False
                        break
                if can_reach:
                    reachable.append(dk)
            per_cte_dims[group.source_name] = reachable

        # Validate: every dimension must be reachable from at least one CTE
        for dk in all_dim_keys:
            reachable_from_any = any(
                any(d["alias"] == dk["alias"] for d in per_cte_dims[g.source_name])
                for g in plan.measure_groups
            )
            if not reachable_from_any:
                dim_sources = self._parser.extract_source_refs(dk["expr"])
                source_names = [g.source_name for g in plan.measure_groups]
                raise ValueError(
                    f"Aggregate locality cannot safely reach '{', '.join(dim_sources)}' from "
                    f"any measure source ({', '.join(source_names)}) without traversing one_to_many edges"
                )

        # Shared dimensions: reachable from ALL CTEs (the merge key)
        shared_dim_aliases = None
        for group in plan.measure_groups:
            aliases = {dk["alias"] for dk in per_cte_dims[group.source_name]}
            if shared_dim_aliases is None:
                shared_dim_aliases = aliases
            else:
                shared_dim_aliases &= aliases
        shared_dim_aliases = shared_dim_aliases or set()

        # Validate grain consistency: asymmetric dims cause fanout
        if len(plan.measure_groups) > 1:
            for group in plan.measure_groups:
                cte_dim_aliases = {
                    dk["alias"] for dk in per_cte_dims[group.source_name]
                }
                non_shared = cte_dim_aliases - shared_dim_aliases
                if non_shared:
                    for other_group in plan.measure_groups:
                        if other_group.source_name == group.source_name:
                            continue
                        other_aliases = {
                            dk["alias"] for dk in per_cte_dims[other_group.source_name]
                        }
                        missing_from_other = non_shared - other_aliases
                        if missing_from_other:
                            raise ValueError(
                                f"Asymmetric dimension grain in chasm trap: "
                                f"'{group.source_name}' groups by {sorted(cte_dim_aliases)} "
                                f"but '{other_group.source_name}' cannot reach "
                                f"{sorted(missing_from_other)}. "
                                f"Combining on shared dimensions ({sorted(shared_dim_aliases)}) "
                                f"would fan out '{other_group.source_name}' measures across "
                                f"the extra dimensions, producing incorrect results. "
                                f"Remove the asymmetric dimensions or query each measure "
                                f"source separately."
                            )

        # Pre-aggregation CTEs for each measure group
        measure_groups, filter_columns = self._add_filter_aggregates(plan)
        assigned_aliases: set[str] = set(sources) | set(plan.sources_used)
        cte_aliases: list[str] = []
        for group in measure_groups:
            alias = self._unique_cte_alias(
                to_alias(f"{group.source_name}_agg"), assigned_aliases
            )
            cte_aliases.append(alias)
            cte_dim_keys = per_cte_dims[group.source_name]
            cte_sql = self._build_agg_cte(group, plan, sources, cte_dim_keys)
            cte_parts.append(f"{alias} AS (\n{cte_sql}\n)")

        # Fold the per-fact aggregates into one relation, two at a time
        dim_aliases = [dk["alias"] for dk in all_dim_keys]
        result_alias = cte_aliases[0]
        result_measures = [self._quote(m.name) for m in measure_groups[0].measures]
        for alias, group in zip(cte_aliases[1:], measure_groups[1:]):
            group_measures = [self._quote(m.name) for m in group.measures]
            merge_sql = self._build_merge_cte(
                (result_alias, result_measures),
                (alias, group_measures),
                dim_aliases,
                plan.include_empty,
            )
            result_alias = self._unique_cte_alias("merged_facts", assigned_aliases)
            result_measures = result_measures + group_measures
            cte_parts.append(f"{result_alias} AS (\n{merge_sql}\n)")

        if cte_parts:
            parts.append("WITH " + ",\n".join(cte_parts))

        # Final SELECT
        select_cols, derived_inline_map = self._build_locality_select(
            plan, result_alias, dim_aliases
        )
        parts.append("SELECT\n  " + ",\n  ".join(select_cols))
        parts.append(f"FROM {result_alias}")

        # HAVING filters applied as WHERE on outer query (no GROUP BY at this level)
        if plan.having_filters:
            having_clauses = [
                self._resolve_having_for_locality(
                    f, plan, result_alias, derived_inline_map, filter_columns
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
    ) -> str:
        """Build a pre-aggregation CTE for one measure group."""
        parts: list[str] = []

        # SELECT: dimension keys + aggregated measures
        select_cols: list[str] = []
        for dk in dim_keys:
            select_cols.append(f"{dk['expr']} AS {dk['alias']}")

        for m in group.measures:
            measure_expr = self._build_measure_expr(m, plan, sources)
            select_cols.append(f"{measure_expr} AS {self._quote(m.name)}")

        parts.append("  SELECT\n    " + ",\n    ".join(select_cols))

        # FROM the measure's source
        from_ref = self._source_ref(group.source_name, sources)
        parts.append(f"  FROM {from_ref}")

        joined_sources = {group.source_name}
        target_sources = self._collect_cte_target_sources(group, plan, dim_keys)
        join_steps = self._build_group_join_steps(
            group.source_name, target_sources, plan
        )
        for join, next_source in join_steps:
            if next_source in joined_sources:
                continue
            join_ref = self._source_ref(next_source, sources)
            on = self._expand_computed_columns(join.on, sources)
            parts.append(f"  JOIN {join_ref} ON {on}")
            joined_sources.add(next_source)

        # WHERE filters — only push down filters whose sources are within this CTE
        if plan.where_filters:
            relevant_where = []
            for f in plan.where_filters:
                filter_sources = self._parser.extract_source_refs(f)
                if not filter_sources or filter_sources <= joined_sources:
                    relevant_where.append(f)
            if relevant_where:
                where_clauses = [
                    self._qualify_filter(f, sources, plan) for f in relevant_where
                ]
                parts.append("  WHERE " + self._and_join(where_clauses))

        # GROUP BY dimension keys
        if dim_keys:
            group_by = ", ".join(dk["expr"] for dk in dim_keys)
            parts.append(f"  GROUP BY {group_by}")

        # HAVING filters are NOT placed here — they go on the outer query
        # after the merge to ensure correct semantics across CTEs

        return "\n".join(parts)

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
        left: tuple[str, list[str]],
        right: tuple[str, list[str]],
        dim_aliases: list[str],
        include_empty: bool,
    ) -> str:
        """Combine two aggregates, each unique per dimension tuple, into one.

        Window partitions match NULL dimension values, which join equality does
        not, and FIRST_VALUE accepts measure types that MAX rejects. Only two
        inputs are unioned because Postgres types a column that is NULL in the
        first two branches as text.
        """
        measures = left[1] + right[1]
        branches = []
        for side, (alias, own_measures) in enumerate((left, right)):
            cols = [f"{alias}.{d}" for d in dim_aliases]
            cols += [
                f"{alias}.{m}" if m in own_measures else f"NULL AS {m}"
                for m in measures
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
        self, plan: ResolvedPlan, sources: dict[str, SourceDefinition]
    ) -> list[dict]:
        """Build dimension key expressions for aggregate locality CTEs."""
        colliding = self._colliding_dim_leaves(plan.dimensions)
        result = []
        for dim in plan.dimensions:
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

        measure_source_map: dict[str, str] = {}
        for group in plan.measure_groups:
            for m in group.measures:
                cols.append(f"{result_alias}.{self._quote(m.name)}")
                measure_source_map[m.name] = group.source_name

        # Derived measures — wrap cross-fact refs in COALESCE: a fact without the group is NULL.
        # Process in order (topological) so that derived-of-derived gets inlined.
        derived_inline_map: dict[str, str] = {}  # measure_name → fully inlined expr
        for m in plan.measures:
            if m.is_derived:
                # Collect all fact sources used by this derived measure
                dep_facts: set[str] = set()
                for d in m.depends_on:
                    if d in measure_source_map:
                        dep_facts.add(measure_source_map[d])
                    elif d in derived_inline_map:
                        # Derived dep — inherit its fact references
                        # (cross-fact if the inlined dep already spans facts)
                        dep_facts.add("__derived__")
                use_coalesce = len(dep_facts) > 1
                # Detect which deps are used as divisors
                divisor_deps = self._find_divisor_deps(m.expr, m.depends_on)
                replacements = {}
                for dep_name in m.depends_on:
                    if dep_name in measure_source_map:
                        ref = f"{result_alias}.{self._quote(dep_name)}"
                        if use_coalesce:
                            if dep_name in divisor_deps:
                                ref = f"NULLIF(COALESCE({ref}, 0), 0)"
                            else:
                                ref = f"COALESCE({ref}, 0)"
                        replacements[dep_name] = ref
                    elif dep_name in derived_inline_map:
                        # Derived dependency — inline its already-resolved expression
                        ref = derived_inline_map[dep_name]
                        if dep_name in divisor_deps:
                            ref = f"NULLIF({ref}, 0)"
                        replacements[dep_name] = ref
                expr = self._substitute_measure_refs(m.expr, replacements)
                derived_inline_map[m.name] = expr
                cols.append(f"{expr} AS {self._quote(m.name)}")

        return cols, derived_inline_map

    def _find_divisor_deps(self, expr: str, depends_on: list[str]) -> set[str]:
        """Find which dependency names appear as divisors in the expression."""
        divisors: set[str] = set()
        try:
            tree = sqlglot.parse_one(f"SELECT {expr}", read=self.dialect)
            for div_node in tree.find_all(exp.Div):
                rhs = div_node.right
                if isinstance(rhs, exp.Column) and not rhs.table:
                    if rhs.name in depends_on:
                        divisors.add(rhs.name)
        except Exception:
            logger.debug("Failed to parse expression for divisor detection: %s", expr)
        return divisors

    # ── Shared helpers ─────────────────────────────────────────────────

    def _build_source_ctes(
        self, plan: ResolvedPlan, sources: dict[str, SourceDefinition]
    ) -> list[str]:
        """Build CTEs for SQL-based sources, flattening inner WITH clauses."""

        def _cte(cte_name: str, body: str) -> str:
            # The setting of the outer query reaches into its CTEs. Keep the joins
            # that the user wrote on ClickHouse's default.
            if self._needs_join_nulls(plan) and self._has_join(body):
                body = f"SELECT * FROM (\n{body}\n) SETTINGS join_use_nulls = 0"
            return f"{cte_name} AS (\n{body}\n)"

        ctes = []
        for name in plan.sources_used:
            src = sources.get(name)
            if src and src.is_sql_source and src.sql:
                sql_text = src.sql.strip()
                cte_name = quote_name(name, self.dialect)
                inner_ctes, final_select = self._extract_inner_ctes(sql_text)
                if inner_ctes:
                    # Promote inner CTEs with prefixed names
                    renames: list[tuple[str, str]] = []
                    for inner_name, inner_body in inner_ctes:
                        prefixed = to_alias(f"{name}__{inner_name}")
                        renames.append((inner_name, prefixed))

                    # Apply all renames to inner CTE bodies and final SELECT
                    promoted: list[tuple[str, str]] = []
                    for inner_name, inner_body in inner_ctes:
                        renamed_body = inner_body
                        for old, new in renames:
                            renamed_body = self._rename_table_ref(
                                renamed_body, old, new
                            )
                        prefixed = to_alias(f"{name}__{inner_name}")
                        promoted.append((prefixed, renamed_body))

                    renamed_final = final_select
                    for old, new in renames:
                        renamed_final = self._rename_table_ref(renamed_final, old, new)

                    for prefixed, body in promoted:
                        ctes.append(_cte(prefixed, body))
                    ctes.append(_cte(cte_name, renamed_final))
                else:
                    ctes.append(_cte(cte_name, sql_text))
        return ctes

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
                expr = self._build_joined_measure_expr(m, plan, sources)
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
                if plan.include_empty and plan.joins:
                    expr = self._guard_count_divisors(expr)
            measure_expr_map[m.name] = expr

        return measure_expr_map

    def _build_measure_expr(
        self,
        m: ResolvedMeasure,
        plan: ResolvedPlan,
        sources: dict[str, SourceDefinition],
        row_exists: str | None = None,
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
            if m.filter:
                expr = self._guard_count_divisors(expr)
        elif "/" in expr:
            tree = sqlglot.parse_one(
                f"SELECT {quote_reserved_identifiers(expr, self.dialect)}",
                read=self.dialect,
            )
            expr = self._keep_fractions(tree).expressions[0].sql(dialect=self.dialect)

        conditions = []
        if row_exists and not self._skips_missing_rows(expr, m.source_name):
            conditions.append(row_exists)
        if m.filter:
            conditions.append(self._qualify_expr(m.filter, sources))
        if conditions:
            return self._apply_measure_filter(expr, self._and_join(conditions))

        return expr

    def _build_joined_measure_expr(
        self,
        m: ResolvedMeasure,
        plan: ResolvedPlan,
        sources: dict[str, SourceDefinition],
    ) -> str:
        """Build a measure that ignores the row a LEFT JOIN adds when nothing matches."""
        join = next((j for j in plan.joins if j.to_source == m.source_name), None)
        if not plan.include_empty or join is None:
            return self._build_measure_expr(m, plan, sources)

        # A row matched by `a = b` has a non-NULL join key. Any other join, such as
        # `coalesce(a, -1) = b`, can match a NULL key, so check the grain too. Not
        # always: without a primary key the grain is every column.
        on = parse_predicate(
            self._expand_computed_columns(join.on, sources), self.dialect
        )
        columns = [
            column.sql(dialect=self.dialect)
            for column in on.find_all(exp.Column)
            if column.table == m.source_name
        ]
        if not all(isinstance(node, _EQUI_JOIN) for node in on.walk()):
            source = self._quote(m.source_name)
            columns += [
                self._qualify_expr(f"{source}.{self._quote(name)}", sources)
                for name in sources[m.source_name].grain
            ]
        row_exists = " OR ".join(f"{c} IS NOT NULL" for c in dict.fromkeys(columns))
        expr = self._build_measure_expr(m, plan, sources, row_exists=row_exists)
        return self._guard_count_divisors(expr)

    def _skips_missing_rows(self, expr: str, source_name: str) -> bool:
        """Whether every aggregate reads NULL from a row that `source_name` lacks."""
        tree = sqlglot.parse_one(
            f"SELECT {quote_reserved_identifiers(expr, self.dialect)}",
            read=self.dialect,
        )
        return all(
            any(c.table == source_name for c in agg.this.find_all(exp.Column))
            and all(isinstance(node, _NULL_PROPAGATING) for node in agg.this.walk())
            for agg in tree.find_all(exp.AggFunc)
            # The column of an ordered-set aggregate is in its ORDER BY.
            if isinstance(agg.this, exp.Expression)
            and not isinstance(agg.parent, exp.WithinGroup)
        )

    def _guard_count_divisors(self, expr: str) -> str:
        """Divide by NULL instead of 0 where a group without rows has a count of 0."""
        tree = sqlglot.parse_one(
            f"SELECT {quote_reserved_identifiers(expr, self.dialect)}",
            read=self.dialect,
        )

        def _guard(node: exp.Expression) -> exp.Expression:
            if isinstance(node, exp.Div):
                divisor = node.expression
                if divisor.find(exp.Count) and not isinstance(divisor, exp.Nullif):
                    zero = exp.Literal.number(0)
                    node.set("expression", exp.Nullif(this=divisor, expression=zero))
            return node

        guarded = tree.transform(_guard)
        return expr if guarded == tree else guarded.expressions[0].sql(self.dialect)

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
                if isinstance(node, exp.AggFunc):
                    if isinstance(node.this, exp.Star):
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
    def _aggregated_values(agg: exp.AggFunc) -> list[exp.Expression]:
        """The expressions to make NULL so that `agg` skips a row.

        `PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY x)` reads `x`, not its argument.
        DISTINCT and ORDER BY wrap the argument, so look inside them.
        """
        order_keys: list[exp.Expression] = []
        if isinstance(agg.parent, exp.WithinGroup):
            order_keys = [key.this for key in agg.parent.expression.expressions]
            if isinstance(agg, (exp.PercentileCont, exp.PercentileDisc, exp.Mode)):
                return order_keys

        value = agg.this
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

        has_custom = False
        has_custom = has_custom or any(True for _ in tree.find_all(exp.Median))
        for node in tree.find_all(exp.Anonymous):
            if node.name.lower() in ("percentile", "count_distinct"):
                has_custom = True
                break
        if not has_custom:
            return expr

        def _replace(node):
            if isinstance(node, exp.Median):
                col_sql = node.this.sql(dialect=self.dialect)
                return sqlglot.parse_one(
                    f"SELECT PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY {col_sql})",
                    read=self.dialect,
                ).expressions[0]
            if isinstance(node, exp.Anonymous) and node.name.lower() == "percentile":
                if len(node.expressions) >= 2:
                    col_sql = node.expressions[0].sql(dialect=self.dialect)
                    p_sql = node.expressions[1].sql(dialect=self.dialect)
                    return sqlglot.parse_one(
                        f"SELECT PERCENTILE_CONT({p_sql}) WITHIN GROUP (ORDER BY {col_sql})",
                        read=self.dialect,
                    ).expressions[0]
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
        return transformed.expressions[0].sql(dialect=self.dialect)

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

    def _keep_fractions(self, node: exp.Expression) -> exp.Expression:
        """Divide totals without rounding down, as `/` does between integers.

        A division inside an aggregate, such as `sum(cents / 100)`, stays as written.
        """
        if Dialect.get_or_raise(self.dialect).TYPED_DIVISION:
            for div in list(node.find_all(exp.Div)):
                if not div.find_ancestor(exp.AggFunc):
                    # `1e0` rather than `1.0`: Athena rounds a decimal quotient to
                    # the scale of its operands.
                    one = exp.Literal.number("1e0")
                    div.set("this", exp.Mul(this=div.this, expression=one))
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
        self._keep_fractions(tree)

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

    def _build_join(
        self,
        join: ResolvedJoin,
        sources: dict[str, SourceDefinition],
        plan: ResolvedPlan,
    ) -> str:
        join_type = "LEFT JOIN" if plan.include_empty else "JOIN"
        # If to_source is an alias, resolve the actual source for the table ref
        actual_source = self._alias_map.get(join.to_source, join.to_source)
        if actual_source != join.to_source:
            # This is an aliased join: JOIN actual_table AS alias
            src = sources.get(actual_source)
            alias = quote_name(join.to_source, self.dialect)
            if src and src.is_table_source and src.table:
                join_ref = f"{_table_ref(src, self.dialect)} AS {alias}"
            else:
                join_ref = f"{quote_name(actual_source, self.dialect)} AS {alias}"
        else:
            join_ref = self._source_ref(join.to_source, sources)
        on = self._expand_computed_columns(join.on, sources)
        return f"{join_type} {join_ref} ON {on}"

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

    def _bigquery_date_part(self, granularity: str) -> str:
        # BigQuery spells a week starting on a given weekday as WEEK(MONDAY),
        # not the bare WEEK_MONDAY that other systems accept.
        if granularity.startswith("week_"):
            weekday = granularity[len("week_") :]
            if weekday in self._WEEKDAYS:
                return f"WEEK({weekday.upper()})"
        return granularity.upper()

    def _time_trunc(self, granularity: str, field: str) -> str:
        """Generate dialect-appropriate time truncation expression."""
        g = granularity.lower()
        if self.dialect == "sqlite":
            return self._sqlite_time_trunc(g, field)
        if self.dialect == "bigquery":
            return f"DATE_TRUNC({field}, {self._bigquery_date_part(g)})"
        if self.dialect == "mysql":
            return self._mysql_time_trunc(g, field)
        return f"DATE_TRUNC('{g}', {field})"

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
        logger.warning(
            "Unsupported SQLite granularity '%s', returning raw field", granularity
        )
        return field

    _MYSQL_DATE_FORMAT: dict[str, str] = {
        "year": "%Y-01-01",
        "quarter": "%Y-01-01",
        "month": "%Y-%m-01",
        "week": "%Y-%m-%d",
        "day": "%Y-%m-%d",
        "hour": "%Y-%m-%d %H:00:00",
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
            # DATE() would drop the hour.
            return formatted if granularity == "hour" else f"DATE({formatted})"
        logger.warning(
            "Unsupported MySQL granularity '%s', returning raw field", granularity
        )
        return field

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
            if field_lower == _unquoted(measure.name):
                return self._quote(measure.name)
            if field_lower == _unquoted(measure.original_expr or measure.expr):
                return self._quote(measure.name)
            if measure.qualified_ref and field_lower == _unquoted(
                measure.qualified_ref
            ):
                return self._quote(measure.name)
            source_ref = _unquoted(f"{measure.source_name}.{measure.name}")
            if (
                measure.source_name not in {"__derived__", ""}
                and field_lower == source_ref
            ):
                return self._quote(measure.name)

        for dim in plan.dimensions:
            alias = self._dimension_alias(dim, colliding)
            if field_lower == _unquoted(dim.field) or field_lower == _unquoted(alias):
                return alias

        raise ValueError(
            f"ORDER BY field '{field}' is not a recognized measure or dimension in this query"
        )

    def _collect_cte_target_sources(
        self,
        group: MeasureGroup,
        plan: ResolvedPlan,
        dim_keys: list[dict] | None = None,
    ) -> set[str]:
        """Collect sources needed for this CTE — only safely reachable ones."""
        safe_adj = self._build_safe_adjacency(plan)
        target_sources: set[str] = set()

        # Only include dimension sources reachable via safe edges
        dims_to_check = (
            dim_keys
            if dim_keys is not None
            else [{"expr": dim.field} for dim in plan.dimensions]
        )
        for dk in dims_to_check:
            dim_sources = self._parser.extract_source_refs(dk["expr"])
            for ds in dim_sources:
                if ds == group.source_name:
                    target_sources.add(ds)
                    continue
                path = self._find_join_path_steps(group.source_name, ds, safe_adj)
                if path is not None:
                    target_sources.add(ds)

        known_sources = set(target_sources)
        known_sources.add(group.source_name)
        for filter_expr in plan.where_filters:
            filter_sources = self._parser.extract_source_refs(filter_expr)
            if not filter_sources or filter_sources & known_sources:
                for fs in filter_sources:
                    if fs == group.source_name:
                        target_sources.add(fs)
                        continue
                    path = self._find_join_path_steps(group.source_name, fs, safe_adj)
                    if path is not None:
                        target_sources.add(fs)
                        known_sources.add(fs)
            elif all(
                self._find_join_path_steps(group.source_name, fs, safe_adj)
                for fs in filter_sources
            ):
                # Only this filter needs these tables; without them it is dropped.
                target_sources |= filter_sources

        # Include sources from measure-level filters
        for m in group.measures:
            if m.filter:
                filter_sources = self._parser.extract_source_refs(m.filter)
                for fs in filter_sources:
                    if fs == group.source_name:
                        target_sources.add(fs)
                        continue
                    path = self._find_join_path_steps(group.source_name, fs, safe_adj)
                    if path is not None:
                        target_sources.add(fs)
                        known_sources.add(fs)

        # Include sources from measure expressions themselves
        for m in group.measures:
            measure_sources = self._parser.extract_source_refs(m.expr)
            for ms in measure_sources:
                if ms == group.source_name or ms in known_sources:
                    target_sources.add(ms)
                    continue
                path = self._find_join_path_steps(group.source_name, ms, safe_adj)
                if path is not None:
                    target_sources.add(ms)
                    known_sources.add(ms)

        return target_sources

    def _build_safe_adjacency(
        self, plan: ResolvedPlan
    ) -> dict[str, list[tuple[str, ResolvedJoin]]]:
        """Build adjacency graph using only many_to_one and one_to_one edges."""
        adjacency: dict[str, list[tuple[str, ResolvedJoin]]] = {}
        for join in plan.joins:
            if join.relationship in ("many_to_one", "one_to_one"):
                adjacency.setdefault(join.from_source, []).append(
                    (join.to_source, join)
                )
            if RELATIONSHIP_INVERSE[join.relationship] in ("many_to_one", "one_to_one"):
                adjacency.setdefault(join.to_source, []).append(
                    (join.from_source, join)
                )
        return adjacency

    def _add_filter_aggregates(
        self, plan: ResolvedPlan
    ) -> tuple[list[MeasureGroup], dict[str, str]]:
        """Add the aggregates that filters write out and no measure provides.

        A measure with a filter of its own is not the aggregate it is built from:
        `sum(orders.amount)` is not the sum of the paid orders. Returns the groups
        and the column of each added aggregate, which the query does not select.
        """
        groups = [
            g.model_copy(update={"measures": list(g.measures)})
            for g in plan.measure_groups
        ]
        provided = {
            m.expr.lower() for g in groups for m in g.measures if m.filter is None
        }
        taken = {m.name for m in plan.measures}
        added: dict[str, str] = {}
        for f in plan.having_filters:
            condition = parse_predicate(f, self.dialect)
            for node in outermost_aggregates(condition):
                expr = node.sql(dialect=self.dialect)
                key = expr.lower()
                if key in provided or key in added:
                    continue
                refs = self._parser.extract_source_refs(expr)
                group = next(
                    (
                        g
                        for g in groups
                        if any(m.expr.lower() == key for m in g.measures)
                        or refs == {g.source_name}
                    ),
                    None,
                )
                if group is None:
                    continue
                name = self._unique_cte_alias("ktx_filter", taken)
                group.measures.append(
                    ResolvedMeasure(name=name, expr=expr, source_name=group.source_name)
                )
                added[key] = name
        return groups, added

    def _resolve_having_for_locality(
        self,
        filter_expr: str,
        plan: ResolvedPlan,
        result_alias: str,
        derived_expr_map: dict[str, str] | None = None,
        filter_columns: dict[str, str] | None = None,
    ) -> str:
        """Rewrite HAVING filter to reference CTE output columns.

        Handles: raw aggregates (sum(orders.amount)), predefined measure refs
        (orders.revenue), bare measure names, derived measure names (inlined),
        and case-insensitive matching.
        """

        def _cte_ref(name: str) -> str:
            column = f"{result_alias}.{self._quote(name)}"
            # With several facts, NULL from a fact without the group should
            # be treated as 0 so that filters like "count(x) = 0" work.
            if len(plan.measure_groups) > 1:
                return f"COALESCE({column}, 0)"
            return column

        # Build comprehensive replacement map
        replacement_map: dict[str, str] = {
            expr: _cte_ref(name) for expr, name in (filter_columns or {}).items()
        }
        for m in plan.measures:
            if m.is_derived:
                # For derived measures, inline the full expression so the outer
                # WHERE clause doesn't reference a SELECT alias (which is illegal).
                if derived_expr_map and m.name in derived_expr_map:
                    derived_expr = f"({derived_expr_map[m.name]})"
                    replacement_map[m.name.lower()] = derived_expr
                    if m.qualified_ref:
                        replacement_map[m.qualified_ref.lower()] = derived_expr
                continue
            cte_ref = _cte_ref(m.name)
            if m.filter is None:
                replacement_map[m.expr.lower()] = cte_ref
            if m.qualified_ref:
                replacement_map[m.qualified_ref.lower()] = cte_ref
            elif m.source_name and m.source_name not in ("__derived__", ""):
                replacement_map[f"{m.source_name}.{m.name}".lower()] = cte_ref
            replacement_map[m.name.lower()] = cte_ref

        # AST-based rewriting for robustness
        try:
            condition = self._keep_fractions(parse_predicate(filter_expr, self.dialect))

            def _rewrite(node):
                if isinstance(
                    node, (exp.AggFunc, exp.Anonymous, exp.Filter, exp.WithinGroup)
                ):
                    node_sql = node.sql(dialect=self.dialect).lower()
                    if node_sql in replacement_map:
                        return sqlglot.parse_one(
                            f"SELECT {replacement_map[node_sql]}", read=self.dialect
                        ).expressions[0]
                if isinstance(node, exp.Column):
                    if node.table:
                        ref = f"{node.table}.{node.name}".lower()
                        if ref in replacement_map:
                            return sqlglot.parse_one(
                                f"SELECT {replacement_map[ref]}", read=self.dialect
                            ).expressions[0]
                    if not node.table and node.name.lower() in replacement_map:
                        return sqlglot.parse_one(
                            f"SELECT {replacement_map[node.name.lower()]}",
                            read=self.dialect,
                        ).expressions[0]
                return node

            transformed = condition.transform(_rewrite)
            return transformed.sql(dialect=self.dialect)
        except Exception:
            logger.debug(
                "AST-based HAVING rewrite failed for locality filter, falling back to regex: %s",
                filter_expr,
            )
            import re as _re

            result = filter_expr
            for pattern, replacement in sorted(
                replacement_map.items(), key=lambda x: -len(x[0])
            ):
                result = _re.sub(
                    _re.escape(pattern), replacement, result, flags=_re.IGNORECASE
                )
            return result

    def _build_group_join_steps(
        self,
        source_name: str,
        target_sources: set[str],
        plan: ResolvedPlan,
    ) -> list[tuple[ResolvedJoin, str]]:
        if not target_sources:
            return []

        adjacency: dict[str, list[tuple[str, ResolvedJoin]]] = {}
        for join in plan.joins:
            if join.relationship in ("many_to_one", "one_to_one"):
                adjacency.setdefault(join.from_source, []).append(
                    (join.to_source, join)
                )
            if RELATIONSHIP_INVERSE[join.relationship] in ("many_to_one", "one_to_one"):
                adjacency.setdefault(join.to_source, []).append(
                    (join.from_source, join)
                )

        steps: list[tuple[ResolvedJoin, str]] = []
        seen_edges: set[tuple[str, str, str]] = set()

        for target in sorted(target_sources - {source_name}):
            path_steps = self._find_join_path_steps(source_name, target, adjacency)
            if not path_steps:
                raise ValueError(
                    f"Aggregate locality cannot safely reach '{target}' from "
                    f"'{source_name}' without traversing one_to_many edges"
                )
            for join, next_source in path_steps:
                edge_key = (join.from_source, join.to_source, join.on)
                if edge_key in seen_edges:
                    continue
                seen_edges.add(edge_key)
                steps.append((join, next_source))

        return steps

    def _find_join_path_steps(
        self,
        start: str,
        target: str,
        adjacency: dict[str, list[tuple[str, ResolvedJoin]]],
    ) -> list[tuple[ResolvedJoin, str]]:
        if start == target:
            return []

        queue = [start]
        parents: dict[str, tuple[str | None, ResolvedJoin | None]] = {
            start: (None, None)
        }

        while queue:
            current = queue.pop(0)
            if current == target:
                break

            for next_source, join in adjacency.get(current, []):
                if next_source in parents:
                    continue
                parents[next_source] = (current, join)
                queue.append(next_source)

        if target not in parents:
            return []

        steps: list[tuple[ResolvedJoin, str]] = []
        current = target
        while current != start:
            parent, join = parents[current]
            if parent is None or join is None:
                break
            steps.append((join, current))
            current = parent

        steps.reverse()
        return steps

    def _source_ref(self, name: str, sources: dict[str, SourceDefinition]) -> str:
        """Get the FROM reference for a source (table or CTE name)."""
        qname = quote_name(name, self.dialect)
        src = sources.get(name)
        if not src and name in self._alias_map:
            actual_name = self._alias_map[name]
            actual_src = sources.get(actual_name)
            if actual_src is None:
                raise ValueError(
                    f"Cannot generate SQL: alias '{name}' refers to source "
                    f"'{actual_name}', which is not defined"
                )
            if actual_src.is_table_source and actual_src.table:
                return f"{_table_ref(actual_src, self.dialect)} AS {qname}"
            return f"{quote_name(actual_name, self.dialect)} AS {qname}"
        if not src:
            raise ValueError(f"Cannot generate SQL: source '{name}' is not defined")
        if src.is_sql_source:
            return qname  # references the CTE
        return f"{_table_ref(src, self.dialect)} AS {qname}" if src.table else qname

    # ── Computed column expansion ─────────────────────────────────────

    def _get_computed_col_map(
        self, sources: dict[str, SourceDefinition]
    ) -> dict[str, str]:
        """Get or build the computed column map: {"source.col": "(qualified_expr)"}."""
        cache_key = id(sources)
        if getattr(self, "_computed_cache_key", None) != cache_key:
            self._computed_col_map = self._build_computed_col_map(sources)
            self._computed_cache_key = cache_key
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
        """Expand predefined measure references in HAVING filters to aggregate expressions.

        e.g., 'orders.revenue > 1000' → 'SUM(orders.amount) > 1000'
        when revenue is a predefined measure with expr='sum(amount)'.
        """
        # Measures can be referenced by qualified or bare name
        measure_expr_map = self._measure_exprs(plan, sources)
        for m in plan.measures:
            if m.qualified_ref:
                measure_expr_map[m.qualified_ref] = measure_expr_map[m.name]
            if not m.is_derived:
                qualified = f"{m.source_name}.{m.name}"
                measure_expr_map[qualified] = measure_expr_map[m.name]

        # Use AST to find and replace column references matching measure names
        try:
            condition = parse_predicate(f, self.dialect)
            changed = condition.find(exp.Div) is not None
            self._keep_fractions(condition)

            def _replace(node):
                nonlocal changed
                if isinstance(node, exp.Column):
                    table = node.table
                    col_name = node.name
                    if table:
                        qualified = f"{table}.{col_name}"
                        if qualified in measure_expr_map:
                            changed = True
                            return self._parse_operand(measure_expr_map[qualified])
                    elif col_name in measure_expr_map:
                        changed = True
                        return self._parse_operand(measure_expr_map[col_name])
                return node

            new_where = condition.transform(_replace)
            if changed:
                return new_where.sql(dialect=self.dialect)
        except Exception:
            logger.debug(
                "AST-based HAVING expansion failed, returning filter unchanged: %s", f
            )
        return f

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
