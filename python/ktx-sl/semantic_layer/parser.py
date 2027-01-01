from __future__ import annotations

import functools
import re
from dataclasses import dataclass, field

import sqlglot
from sqlglot import exp
from sqlglot.dialects.dialect import Dialect
from sqlglot.tokens import TokenType

from semantic_layer.models import SemanticQuery, SourceDefinition
from semantic_layer.reserved_words import reserved_words

# DIALECT CONVENTION:
#   `ExpressionParser` wraps read-only AST walks over user-authored
#   expressions. Callers must construct it with the connection's native
#   dialect (per sl_capture). The parse cache is keyed on (sql, dialect)
#   so engines with different dialects do not share AST collisions.

AGGREGATE_FUNCTIONS = frozenset(
    {
        "sum",
        "avg",
        "count",
        "count_distinct",
        "min",
        "max",
        "median",
        "percentile",
    }
)

# Maps sqlglot AggFunc subclasses to our canonical names
_AGG_NODE_MAP: dict[type, str] = {
    exp.Sum: "sum",
    exp.Avg: "avg",
    exp.Count: "count",
    exp.Min: "min",
    exp.Max: "max",
}

# Custom aggregates that sqlglot parses as Anonymous (not standard SQL)
_CUSTOM_AGG_NAMES = frozenset({"count_distinct", "percentile", "median"})

# SQL reserved words that cause parse failures when used as identifiers
_SQL_RESERVED = frozenset(
    {
        "select",
        "from",
        "where",
        "group",
        "order",
        "by",
        "having",
        "limit",
        "join",
        "on",
        "as",
        "and",
        "or",
        "not",
        "in",
        "is",
        "null",
        "true",
        "false",
        "between",
        "like",
        "case",
        "when",
        "then",
        "else",
        "end",
        "insert",
        "update",
        "delete",
        "create",
        "drop",
        "alter",
        "table",
        "index",
        "view",
        "union",
        "all",
        "distinct",
        "into",
        "values",
        "set",
        "with",
        "exists",
        "any",
        "some",
        "offset",
        "fetch",
        "for",
        "grant",
        "revoke",
        "primary",
        "key",
        "foreign",
        "references",
        "check",
        "constraint",
        "default",
        "column",
        "cross",
        "full",
        "inner",
        "left",
        "right",
        "outer",
        "natural",
        "using",
        "except",
        "intersect",
        # Snowflake / cross-dialect reserved words
        "glob",
        "ilike",
        "lateral",
        "match_recognize",
        "notnull",
        "out",
        "qualify",
        "regexp",
        "returning",
        "rlike",
        "rollback",
        "sample",
        "tablesample",
        "top",
        "uncache",
        "xor",
    }
)

# Regex pattern for source.column references (word.word)
_DOTTED_IDENT_RE = re.compile(r"\b(\w+)\.(\w+)\b")

# Matches single-quoted SQL string literals (including escaped quotes '')
_STRING_LITERAL_RE = re.compile(r"'(?:[^']|'')*'")

# The same plus quoted identifiers, where a dot is part of the name. Brackets quote
# only on T-SQL; elsewhere they are arrays and subscripts.
_QUOTED_RE = re.compile(
    rf'{_STRING_LITERAL_RE.pattern}|"(?:[^"\\]|\\.)*"|`[^`]*`', re.DOTALL
)
_QUOTED_TSQL_RE = re.compile(rf"{_QUOTED_RE.pattern}|\[[^\]]*\]", re.DOTALL)

# A name that SQL reads as one identifier without quotes, unless it is reserved
_PLAIN_NAME = r"[^\W\d][\w$]*"


@dataclass
class ParsedExpression:
    original: str
    source_refs: set[str] = field(default_factory=set)
    column_refs: set[str] = field(default_factory=set)  # "source.column" format
    is_aggregate: bool = False
    aggregate_function: str | None = None
    has_window_function: bool = False
    depends_on_measures: set[str] = field(default_factory=set)


def _strip_quotes(name: str) -> str:
    """Strip surrounding double quotes from an identifier."""
    if name.startswith('"') and name.endswith('"'):
        return name[1:-1]
    return name


@functools.lru_cache(maxsize=32)
def _identifier_quote(dialect: str) -> str:
    """The character `dialect` quotes identifiers with (backtick for BigQuery/MySQL,
    double-quote for ANSI dialects). A reserved-word column must be quoted with this so a
    backtick dialect does not read a double-quoted identifier as a string literal."""
    try:
        start = Dialect.get_or_raise(dialect).IDENTIFIER_START
    except Exception:
        start = '"'
    return start or '"'


def _quoted_text_re(dialect: str) -> re.Pattern[str]:
    return _QUOTED_TSQL_RE if _identifier_quote(dialect) == "[" else _QUOTED_RE


def is_plain_name(name: str) -> bool:
    return re.fullmatch(_PLAIN_NAME, name) is not None


def needs_quotes(name: str, dialect: str) -> bool:
    """Whether SQL can't read `name` as it is, such as `order notes` or `order`."""
    word = name.lower()
    return (
        not is_plain_name(name)
        or word in _SQL_RESERVED
        or word in reserved_words(dialect)
    )


def _quoted(name: str, dialect: str) -> str:
    return exp.to_identifier(name, quoted=True).sql(dialect=dialect)


def quote_name(name: str, dialect: str = "postgres") -> str:
    """Quote a name that the query defines, such as a table alias, if it needs it."""
    return _quoted(name, dialect) if needs_quotes(name, dialect) else name


def source_identifier(name: str, dialect: str) -> exp.Identifier:
    """The source name to put in front of a column."""
    return exp.to_identifier(name, quoted=needs_quotes(name, dialect))


def _quoting_changes_name(name: str, dialect: str) -> bool:
    """Whether `Name` and `"Name"` differ, as on Postgres, which lowercases the first."""
    normalize = Dialect.get_or_raise(dialect).normalize_identifier
    plain, quoted = (exp.to_identifier(name, quoted=q) for q in (False, True))
    return normalize(plain).name != normalize(quoted).name


def quote_path(path: str, dialect: str) -> str:
    """Quote the reserved words in the path of an existing table, such as `shop.order`.

    A word that only other databases reserve, such as `Index` on Postgres, stays as
    written when quotes would make it another table.
    """
    try:
        tokens = Dialect.get_or_raise(dialect).tokenize(path)
    except sqlglot.errors.TokenError:
        return path
    separators = (TokenType.DOT, TokenType.DASH)
    is_name = [t.token_type not in separators for t in tokens]
    unread = any(
        name
        and token.token_type != TokenType.IDENTIFIER
        and not is_plain_name(token.text)
        for name, token in zip(is_name, tokens)
    )
    if unread or any(a and b for a, b in zip(is_name, is_name[1:])):
        return path

    def _quote(name: str) -> str:
        if not needs_quotes(name, dialect):
            return name
        reserved = name.lower() in reserved_words(dialect)
        if not reserved and _quoting_changes_name(name, dialect):
            return name
        return _quoted(name, dialect)

    parts, end = [], 0
    for before, token, after in zip([None, *tokens], tokens, [*tokens[1:], None]):
        # BigQuery reads the project in `my-order.shop.notes` as one name.
        dashed = any(t and t.token_type == TokenType.DASH for t in (before, after))
        if dashed or token.token_type in (*separators, TokenType.IDENTIFIER):
            continue
        parts += [path[end : token.start], _quote(token.text)]
        end = token.end + 1
    return "".join([*parts, path[end:]])


def to_alias(name: str) -> str:
    """Turn a name such as `order notes.id` into an alias that needs no quotes."""
    alias = re.sub(r"[^\w$]+", "_", name.strip('"`[]'))
    return f"_{alias}" if alias[:1].isdigit() else alias


class NameQuoter:
    """Quotes declared table and column names that SQL can't read without quotes.

    Join conditions from ingest and the references in a query are written without
    quotes, as in `order notes.order_id`. Only the declared names tell that
    `order notes` is one table, so they are quoted before any expression is parsed.
    """

    def __init__(self, sources: dict[str, SourceDefinition], dialect: str) -> None:
        self._dialect = dialect
        aliases = {j.alias for s in sources.values() for j in s.joins if j.alias}
        self._tables = {n for n in {*sources, *aliases} if needs_quotes(n, dialect)}
        tables = self._alternatives(self._tables)
        columns = self._alternatives(
            {
                c.name
                for s in sources.values()
                for c in s.columns
                if not is_plain_name(c.name)
            }
        )
        self._pattern: re.Pattern[str] | None = None
        if tables or columns:
            table = "|".join([*tables, _PLAIN_NAME])
            column = rf"(?P<column>{'|'.join(columns)})(?![\w$])|" if columns else ""
            self._pattern = re.compile(
                rf"{_quoted_text_re(dialect).pattern}"
                rf"|(?<![\w$.])(?P<table>{table})\.(?:{column}(?=\D))",
                re.DOTALL,
            )

    @staticmethod
    def _alternatives(names: set[str]) -> list[str]:
        """The names as regex alternatives, longest first."""
        return [re.escape(n) for n in sorted(sorted(names), key=len, reverse=True)]

    def _quote_match(self, m: re.Match[str]) -> str:
        groups = m.groupdict()
        if groups["table"] is None:
            return m.group(0)
        table, column = groups["table"], groups.get("column") or ""
        if table in self._tables:
            table = _quoted(table, self._dialect)
        return f"{table}.{column and _quoted(column, self._dialect)}"

    def quote(self, expr: str) -> str:
        if self._pattern is None:
            return expr
        return self._pattern.sub(self._quote_match, expr)

    def _quote_fields(self, item, *fields: str):
        """Copy a model with the expressions in `fields` quoted."""
        return item.model_copy(
            update={f: self.quote(v) for f in fields if (v := getattr(item, f))}
        )

    def quote_sources(
        self, sources: dict[str, SourceDefinition]
    ) -> dict[str, SourceDefinition]:
        if self._pattern is None:
            return sources
        return {
            name: source.model_copy(
                update={
                    "columns": [self._quote_fields(c, "expr") for c in source.columns],
                    "joins": [self._quote_fields(j, "on") for j in source.joins],
                    "measures": [
                        self._quote_fields(m, "expr", "filter") for m in source.measures
                    ],
                    "segments": [
                        self._quote_fields(s, "expr") for s in source.segments
                    ],
                }
            )
            for name, source in sources.items()
        }

    def quote_query(self, query: SemanticQuery) -> SemanticQuery:
        if self._pattern is None:
            return query

        def _quote_item(item: str | dict, key: str) -> str | dict:
            if isinstance(item, str):
                return self.quote(item)
            return {**item, key: self.quote(item[key])} if item.get(key) else item

        return query.model_copy(
            update={
                "measures": [_quote_item(m, "expr") for m in query.measures],
                "dimensions": [_quote_item(d, "field") for d in query.dimensions],
                "filters": [self.quote(f) for f in query.filters],
            }
        )


def quote_reserved_identifiers(expr: str, dialect: str = "postgres") -> str:
    """Quote source.column references where either part is a SQL reserved word.

    Quoted with `dialect`'s identifier character, because the caller parses the
    result in that dialect: a double-quoted identifier on BigQuery/MySQL is a
    string literal, not an identifier. Quoted text is masked before processing to
    prevent matching dotted identifiers inside string literals like 'group.value'
    and inside quoted names like "group.value".
    """
    # Mask quoted text to avoid matching inside it
    literals: list[str] = []

    def _mask_literal(m: re.Match) -> str:
        literals.append(m.group(0))
        return f"__SL_LIT_{len(literals) - 1}__"

    masked = _quoted_text_re(dialect).sub(_mask_literal, expr)

    def _quote_match(m: re.Match) -> str:
        source, col = m.group(1), m.group(2)
        needs_quote = False
        source_q = source
        col_q = col
        if source.lower() in _SQL_RESERVED:
            source_q = _quoted(source, dialect)
            needs_quote = True
        if col.lower() in _SQL_RESERVED:
            col_q = _quoted(col, dialect)
            needs_quote = True
        if needs_quote:
            return f"{source_q}.{col_q}"
        return m.group(0)

    result = _DOTTED_IDENT_RE.sub(_quote_match, masked)

    # Restore quoted text
    for i, lit in enumerate(literals):
        result = result.replace(f"__SL_LIT_{i}__", lit)

    return result


def _predicate_select(expr: str, dialect: str = "postgres") -> str:
    """Wrap a user expression as `SELECT * WHERE …`, quoting reserved identifiers.

    Predicate, not projection: T-SQL reads a top-level `col = 'value'` projection
    as the `alias = expression` form and would compile the filter to `'value' AS col`.
    """
    return f"SELECT * WHERE {quote_reserved_identifiers(expr, dialect)}"


@functools.lru_cache(maxsize=256)
def _cached_parse_select(sql: str, dialect: str) -> exp.Expression:
    """Cache parsed SELECT wrapper trees keyed by (sql, dialect).

    Each (sql, dialect) pair gets its own entry, so engines using different
    dialects don't share AST cache collisions.
    """
    return sqlglot.parse_one(sql, read=dialect)


def parse_predicate(expr: str, dialect: str) -> exp.Expression:
    """Parse a user filter into a fresh, mutable WHERE-condition node.

    Uncached, so the result is safe to `.transform()`; raises on unparseable input.
    """
    return (
        sqlglot.parse_one(_predicate_select(expr, dialect), read=dialect)
        .find(exp.Where)
        .this
    )


def _is_aggregate_call(node: exp.Expression) -> bool:
    if isinstance(node, exp.Filter):
        return _is_aggregate_call(node.this)
    if isinstance(node, exp.WithinGroup):
        return True
    return isinstance(node, exp.AggFunc) or (
        isinstance(node, exp.Anonymous) and node.name.lower() in _CUSTOM_AGG_NAMES
    )


def outermost_aggregates(tree: exp.Expression) -> list[exp.Expression]:
    """The aggregate calls in `tree`, each with its WITHIN GROUP or FILTER clause."""
    nodes = tree.walk(prune=_is_aggregate_call)
    return [node for node in nodes if _is_aggregate_call(node)]


def value_without_rows(tree: exp.Expression) -> exp.Expression:
    """What an aggregate expression returns for no rows, such as 0 + 1 for COUNT(*) + 1.

    NULL is passed on here, because Postgres can't type NULL * NULL.
    """
    root = exp.Paren(this=tree.copy())
    for call in outermost_aggregates(root):
        function = call.this if isinstance(call, exp.Filter) else call
        is_count = isinstance(function, (exp.Count, exp.CountIf, exp.ApproxDistinct))
        if is_count or function.name.lower().startswith(("count", "uniq")):
            call.replace(exp.Literal.number(0))
        else:
            call.replace(exp.Null())
    for node in reversed(list(root.this.walk())):
        if _is_null(node):
            node.replace(exp.Null())
    return exp.Null() if root.find(exp.Column) else root.this


_PASSES_NULL_ON = (
    exp.Abs,
    exp.Add,
    exp.Bracket,
    exp.Cast,
    exp.Ceil,
    exp.Div,
    exp.Floor,
    exp.Mod,
    exp.Mul,
    exp.Neg,
    exp.Paren,
    exp.Round,
    exp.Sub,
)


def _is_null(node: exp.Expression) -> bool:
    """Whether `node` is NULL, given that its operands are already simplified."""
    if isinstance(node, exp.Case):
        results = [branch.args["true"] for branch in node.args["ifs"]]
        results.append(node.args.get("default") or exp.Null())
        return all(isinstance(result, exp.Null) for result in results)
    if isinstance(node, exp.Coalesce):
        return all(isinstance(n, exp.Null) for n in (node.this, *node.expressions))
    if isinstance(node, exp.Nullif):
        return isinstance(node.this, exp.Null) or node.this == node.expression
    if isinstance(node, exp.Div) and node.expression == exp.Literal.number(0):
        return True
    return isinstance(node, _PASSES_NULL_ON) and any(
        isinstance(n, exp.Null) for n in (node.this, node.args.get("expression"))
    )


def _is_local_to_subquery(column: exp.Column) -> bool:
    select = column.parent_select
    while select:
        relations = [select.args.get("from_"), *(select.args.get("joins") or [])]
        if any(r and r.this.alias_or_name == column.table for r in relations):
            return True
        select = select.parent_select
    return False


def aggregate_key(node: exp.Expression, dialect: str) -> str:
    """Text that is equal for two ways to write the same aggregate call."""
    node = node.copy()
    for identifier in node.find_all(exp.Identifier):
        identifier.set("quoted", False)
    return node.sql(dialect=dialect)


class ExpressionParser:
    """Parses user-authored SQL expressions for AST walks.

    Must be constructed with the connection's native dialect. User-authored
    `expr:`, `filter:`, and segment predicates from YAML are written in that
    dialect (per the sl_capture skill contract) and parsing them as postgres
    silently drops dialect-specific tokens (e.g. BigQuery `INTERVAL 30 DAY`).
    """

    def __init__(self, dialect: str = "postgres") -> None:
        self.dialect = dialect

    def _parse_as_select(self, expr: str) -> exp.Expression:
        """Parse a user fragment for read-only AST walks, via the parse cache."""
        return _cached_parse_select(_predicate_select(expr, self.dialect), self.dialect)

    def parse(
        self,
        expr: str,
        known_measure_names: set[str] | None = None,
    ) -> ParsedExpression:
        known_measure_names = known_measure_names or set()
        result = ParsedExpression(original=expr)

        if not expr or not expr.strip():
            return result

        tree = self._parse_as_select(expr)

        # Extract source.column references
        for col in tree.find_all(exp.Column):
            if col.table:
                source_name = _strip_quotes(col.table)
                col_name = _strip_quotes(col.name)
                result.source_refs.add(source_name)
                result.column_refs.add(f"{source_name}.{col_name}")

        # Detect aggregate functions (built-in AggFunc subclasses).
        # Aggregates nested inside scalar/correlated subqueries do NOT make the
        # outer expression aggregate — e.g. `col = (SELECT MAX(col) FROM t)` is a
        # plain column predicate, not a HAVING candidate.
        def _inside_subquery(node: exp.Expression) -> bool:
            parent = node.parent
            while parent is not None:
                if isinstance(parent, exp.Subquery):
                    return True
                parent = parent.parent
            return False

        agg_names: list[str] = []
        for node in tree.find_all(exp.AggFunc):
            if _inside_subquery(node):
                continue
            name = _AGG_NODE_MAP.get(type(node))
            if name:
                agg_names.append(name)
            else:
                agg_names.append(node.key.lower())

        # Detect custom aggregates parsed as Anonymous (count_distinct, percentile, median)
        for node in tree.find_all(exp.Anonymous):
            if _inside_subquery(node):
                continue
            if node.name.lower() in _CUSTOM_AGG_NAMES:
                agg_names.append(node.name.lower())

        if agg_names:
            result.is_aggregate = True
            result.aggregate_function = agg_names[0]

        # Detect window functions (OVER clause)
        if tree.find(exp.Window):
            result.has_window_function = True

        # Detect dependencies on named measures (bare identifiers without table qualifier)
        if known_measure_names:
            for col in tree.find_all(exp.Column):
                if not col.table and col.name in known_measure_names:
                    result.depends_on_measures.add(col.name)

        return result

    def extract_source_refs(self, expr: str) -> set[str]:
        """The sources that an expression needs, without tables a subquery reads itself."""
        if not expr or not expr.strip():
            return set()
        tree = self._parse_as_select(expr)
        return {
            _strip_quotes(col.table)
            for col in tree.find_all(exp.Column)
            if col.table and not _is_local_to_subquery(col)
        }
