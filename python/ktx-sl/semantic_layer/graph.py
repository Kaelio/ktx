from __future__ import annotations

import heapq
import logging
from collections.abc import Iterable
from dataclasses import dataclass, field

import sqlglot
from sqlglot import exp

from semantic_layer.models import JoinDeclaration, SourceDefinition
from semantic_layer.parser import (
    _SQL_RESERVED,
    quote_reserved_identifiers,
    source_identifier,
)

# DIALECT CONVENTION:
#   YAML-authored join `on:` clauses may contain dialect-specific casts
#   (e.g. BigQuery `SAFE_CAST(x AS INT64)`). `parse_join` parses them with
#   `read=self.dialect` so the AST reflects the author's intent.

logger = logging.getLogger(__name__)


RELATIONSHIP_INVERSE = {
    "many_to_one": "one_to_many",
    "one_to_many": "many_to_one",
    "one_to_one": "one_to_one",
}


@dataclass(frozen=True)
class JoinCondition:
    """A join's `on`, with every column qualified by the source or alias it reads."""

    sql: str
    local_columns: tuple[str, ...]
    target_columns: tuple[str, ...]
    # (local, target) columns that must be equal for any row to match
    key_pairs: tuple[tuple[str, str], ...]


@dataclass
class JoinEdge:
    from_source: str
    to_source: str
    on: str
    from_key_columns: tuple[str, ...]
    to_key_columns: tuple[str, ...]
    relationship: str
    alias: str | None = None


@dataclass
class JoinPath:
    edges: list[JoinEdge]
    has_one_to_many: bool = False
    is_ambiguous: bool = False

    @property
    def source_names(self) -> list[str]:
        if not self.edges:
            return []
        names = [self.edges[0].from_source]
        for e in self.edges:
            names.append(e.to_source)
        return names


@dataclass
class JoinTree:
    edges: list[JoinEdge] = field(default_factory=list)
    sources: set[str] = field(default_factory=set)
    has_one_to_many: bool = False


class JoinGraph:
    def __init__(
        self,
        sources: dict[str, SourceDefinition],
        *,
        dialect: str = "postgres",
    ):
        self.sources = sources
        self.dialect = dialect
        self.adjacency: dict[str, list[JoinEdge]] = {}

    def build(self) -> None:
        # alias_name → actual source name
        self.alias_map: dict[str, str] = {}

        for name in self.sources:
            self.adjacency.setdefault(name, [])

        for source in self.sources.values():
            for join in source.joins:
                condition = self.parse_join(source.name, join)
                target_name = join.alias if join.alias else join.to

                if join.alias:
                    self.alias_map[join.alias] = join.to

                # Forward edge: source → alias (or target)
                fwd = JoinEdge(
                    from_source=source.name,
                    to_source=target_name,
                    on=condition.sql,
                    from_key_columns=tuple(k[0] for k in condition.key_pairs),
                    to_key_columns=tuple(k[1] for k in condition.key_pairs),
                    relationship=join.relationship,
                    alias=join.alias,
                )
                self.adjacency.setdefault(target_name, [])
                self._add_edge(fwd)

                # Reverse edge: alias (or target) → source
                rev = JoinEdge(
                    from_source=target_name,
                    to_source=source.name,
                    on=condition.sql,
                    from_key_columns=tuple(k[1] for k in condition.key_pairs),
                    to_key_columns=tuple(k[0] for k in condition.key_pairs),
                    relationship=RELATIONSHIP_INVERSE[join.relationship],
                    alias=join.alias,
                )
                self._add_edge(rev)

    def _add_edge(self, edge: JoinEdge) -> None:
        """Record a join once, also when both of its sources declare it."""
        edges = self.adjacency[edge.from_source]
        if not any(
            e.to_source == edge.to_source
            and e.relationship == edge.relationship
            and self._same_condition(e.on, edge.on)
            for e in edges
        ):
            edges.append(edge)

    def _same_condition(self, left: str, right: str) -> bool:
        return self._condition_terms(left) == self._condition_terms(right)

    def _condition_terms(self, on: str) -> frozenset[frozenset[str]]:
        condition = sqlglot.parse_one(on, read=self.dialect)
        terms = condition.flatten() if isinstance(condition, exp.And) else [condition]
        return frozenset(
            frozenset(
                side.sql()
                for side in (
                    (term.this, term.expression)
                    if isinstance(term, exp.EQ)
                    else (term,)
                )
            )
            for term in (t.unnest() for t in terms)
        )

    def find_path(self, from_source: str, to_source: str) -> JoinPath | None:
        """Dijkstra shortest path between two sources.

        Also detects ambiguity: if multiple equal-cost paths exist to the
        destination, the returned ``JoinPath`` has ``is_ambiguous=True``.
        """
        if from_source == to_source:
            return JoinPath(edges=[], has_one_to_many=False)
        if from_source not in self.adjacency or to_source not in self.adjacency:
            return None

        # (cost, counter, current_node, path_edges)
        counter = 0
        heap: list[tuple[int, int, str, list[JoinEdge]]] = [
            (0, counter, from_source, [])
        ]
        visited: set[str] = set()
        first_path: JoinPath | None = None
        first_cost: int | None = None

        while heap:
            cost, _, current, path = heapq.heappop(heap)

            # All equal-cost alternatives exhausted — stop.
            if first_cost is not None and cost > first_cost:
                break

            if current == to_source:
                has_o2m = any(e.relationship == "one_to_many" for e in path)
                if first_path is None:
                    first_path = JoinPath(edges=path, has_one_to_many=has_o2m)
                    first_cost = cost
                    continue  # don't visit dest — keep looking for alternatives
                else:
                    first_path.is_ambiguous = True
                    return first_path

            if current in visited:
                continue
            visited.add(current)

            for edge in self.adjacency.get(current, []):
                if edge.to_source not in visited:
                    counter += 1
                    # Prefer safe (many_to_one / one_to_one) paths over one_to_many
                    edge_cost = (
                        1 if edge.relationship in ("many_to_one", "one_to_one") else 10
                    )
                    heapq.heappush(
                        heap, (cost + edge_cost, counter, edge.to_source, path + [edge])
                    )

        return first_path

    def join_conditions(self, source: str, other: str) -> list[str]:
        """The different ways to join two sources."""
        conditions: list[str] = []
        for edge in self.adjacency.get(source, []):
            if edge.to_source == other and not any(
                self._same_condition(edge.on, on) for on in conditions
            ):
                conditions.append(edge.on)
        return conditions

    def resolve_join_tree(
        self, source_names: set[str], root: str | None = None
    ) -> JoinTree:
        """
        Steiner tree approximation: pick root source,
        find shortest path to each other source, merge paths.
        """
        if len(source_names) <= 1:
            return JoinTree(sources=source_names)

        if root is not None and root in source_names:
            names = [root] + sorted(source_names - {root})
        else:
            names = sorted(source_names)
        root = names[0]
        tree = JoinTree(sources={root})

        for target in names[1:]:
            if target in tree.sources:
                continue
            path = self.find_path(root, target)
            if path is not None and path.is_ambiguous:
                logger.warning(
                    "Ambiguous join path from '%s' to '%s': multiple equal-cost "
                    "paths exist. The engine picked one arbitrarily. Use join "
                    "aliases to disambiguate.",
                    root,
                    target,
                )
            if path is None:
                raise ValueError(
                    f"No join path from '{root}' to '{target}'. "
                    f"These sources are not connected in the join graph."
                )
            for edge in path.edges:
                # Equal-cost paths can enter a source twice. Join it once.
                if edge.to_source in tree.sources:
                    continue
                tree.edges.append(edge)
                if edge.relationship == "one_to_many":
                    tree.has_one_to_many = True
                tree.sources.add(edge.to_source)

        return tree

    def find_components(self) -> list[set[str]]:
        """Partition the graph into connected components.

        Returns one set per component. For an empty graph, returns []. For a
        fully connected graph, returns a single-element list. Used both for
        validation (multi-component → warning) and for suggest().

        Aliases and their base source are treated as belonging to the same
        component, since alias-scoped queries resolve back to the base table.
        """
        # Bidirectional alias↔base adjacency so BFS treats them as one node
        alias_neighbors: dict[str, list[str]] = {}
        for alias, base in self.alias_map.items():
            alias_neighbors.setdefault(alias, []).append(base)
            alias_neighbors.setdefault(base, []).append(alias)

        components: list[set[str]] = []
        unvisited = set(self.adjacency)
        while unvisited:
            start = next(iter(unvisited))
            component: set[str] = set()
            queue = [start]
            while queue:
                node = queue.pop()
                if node in component:
                    continue
                component.add(node)
                for edge in self.adjacency.get(node, []):
                    if edge.to_source not in component:
                        queue.append(edge.to_source)
                for neighbor in alias_neighbors.get(node, []):
                    if neighbor not in component:
                        queue.append(neighbor)
            components.append(component)
            unvisited -= component
        return components

    def parse_join(self, source_name: str, join: JoinDeclaration) -> JoinCondition:
        """Resolve a join's `on` without losing any of its conditions.

        Raises ValueError when the condition can't be resolved to the two sources.
        """
        invalid = (
            f"Invalid join condition from '{source_name}' to '{join.to}': '{join.on}'"
        )
        try:
            tree = sqlglot.parse_one(
                "SELECT 1 FROM _a JOIN _b ON "
                + quote_reserved_identifiers(join.on, self.dialect),
                read=self.dialect,
            )
        except sqlglot.errors.ParseError as error:
            raise ValueError(f"{invalid}. {error}") from error

        condition = tree.args["joins"][0].args["on"]
        if condition.find(exp.Query):
            raise ValueError(f"{invalid}. Subqueries are not supported")
        for eq in condition.find_all(exp.EQ):
            if isinstance(eq.this, exp.EQ) or isinstance(eq.expression, exp.EQ):
                raise ValueError(f"{invalid}. Chained '=' is not supported")

        sides = self._column_sides(condition, source_name, join, invalid)
        local = _unique(c.name for c, is_target in sides if not is_target)
        target = _unique(c.name for c, is_target in sides if is_target)
        if not local or not target:
            raise ValueError(f"{invalid}. It must compare columns of both sources")

        is_target_by_id = {id(c): is_target for c, is_target in sides}
        key_pairs: list[tuple[str, str]] = []
        for term in (
            condition.flatten() if isinstance(condition, exp.And) else [condition]
        ):
            term = term.unnest()
            if not _is_column_equality(term):
                continue
            left, right = term.this, term.expression
            left_is_target = is_target_by_id[id(left)]
            if left_is_target != is_target_by_id[id(right)]:
                pair = (
                    (right.name, left.name)
                    if left_is_target
                    else (left.name, right.name)
                )
                key_pairs.append(pair)

        for column, is_target in sides:
            node = (join.alias or join.to) if is_target else source_name
            column.replace(_qualified(column, node, self.dialect))

        condition = tree.args["joins"][0].args["on"]
        return JoinCondition(
            sql=condition.sql(dialect=self.dialect, comments=False),
            local_columns=local,
            target_columns=target,
            key_pairs=tuple(key_pairs),
        )

    @staticmethod
    def _column_sides(
        condition: exp.Expression,
        source_name: str,
        join: JoinDeclaration,
        invalid: str,
    ) -> list[tuple[exp.Column, bool]]:
        """Pair each column with whether it belongs to the join target."""
        source, to = source_name.lower(), join.to.lower()
        alias = (join.alias or "").lower()
        columns = list(condition.find_all(exp.Column))
        uses_alias = bool(alias) and any(c.table.lower() == alias for c in columns)

        def side(column: exp.Column) -> bool | None:
            qualifier = column.table.lower()
            if alias and qualifier == alias:
                return True
            # In a self-join both sources share a name: it means the target
            # unless the alias already does.
            if qualifier == to and not (to == source and uses_alias):
                return True
            if qualifier == source:
                return False
            return None

        resolved: dict[int, bool] = {}
        for eq in condition.find_all(exp.EQ):
            if not _is_column_equality(eq):
                continue
            left, right = side(eq.this), side(eq.expression)
            same_name = to == source and left is True and right is True
            if (left is None and right is None) or same_name:
                left, right = False, True
            elif left is None:
                left = not right
            elif right is None:
                right = not left
            resolved[id(eq.this)], resolved[id(eq.expression)] = left, right

        result: list[tuple[exp.Column, bool]] = []
        for column in columns:
            is_target = resolved.get(id(column), side(column))
            if is_target is None:
                if column.table:
                    raise ValueError(
                        f"{invalid}. '{column.table}' is neither of the joined sources"
                    )
                is_target = False
            result.append((column, is_target))
        return result


def _is_column_equality(node: exp.Expression) -> bool:
    return (
        isinstance(node, exp.EQ)
        and isinstance(node.this, exp.Column)
        and isinstance(node.expression, exp.Column)
    )


def _unique(names: Iterable[str]) -> tuple[str, ...]:
    return tuple(dict.fromkeys(names))


def _qualified(column: exp.Column, source: str, dialect: str) -> exp.Column:
    name = column.this.copy()
    if isinstance(name, exp.Identifier) and name.name.lower() in _SQL_RESERVED:
        name.set("quoted", True)
    table = source_identifier(source, dialect)
    return exp.Column(this=name, table=table)
