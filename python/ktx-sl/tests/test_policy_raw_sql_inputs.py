"""Under query_policy: semantic-layer-only, caller filters and dimensions are
interpolated into generated SQL, so they may reference only declared, visible
columns and measures -- never a subquery, table, extra statement, injected
grain, or unknown identifier. Hidden columns are never queryable, policy or not.
"""

from __future__ import annotations

import pytest

from semantic_layer.engine import SemanticEngine
from semantic_layer.models import SourceDefinition


def _engine() -> SemanticEngine:
    orders = SourceDefinition(
        name="orders",
        table="public.orders",
        grain=["id"],
        columns=[
            {"name": "id", "type": "number"},
            {"name": "amount", "type": "number"},
            {"name": "status", "type": "string"},
            {"name": "email", "type": "string"},
            {"name": "created_at", "type": "time", "role": "time"},
            {"name": "internal_note", "type": "string", "visibility": "hidden"},
        ],
        measures=[
            {"name": "revenue", "expr": "sum(amount)"},
            {"name": "order_count", "expr": "count(*)"},
        ],
    )
    return SemanticEngine.from_sources({"orders": orders})


def test_rejects_injected_time_grain() -> None:
    # A grain is interpolated raw into DATE_TRUNC / date-part SQL; anything
    # outside the known set is rejected before it reaches the string.
    with pytest.raises(ValueError, match="[Gg]ranularity"):
        _engine().query(
            {
                "measures": ["orders.revenue"],
                "dimensions": [
                    {
                        "field": "orders.created_at",
                        "granularity": "month'||(select pg_sleep(1))||'",
                    }
                ],
                "predefined_measures_only": True,
            }
        )


def test_rejects_subquery_in_filter() -> None:
    with pytest.raises(ValueError, match="subquery or table") as excinfo:
        _engine().query(
            {
                "measures": ["orders.revenue"],
                "filters": ["id IN (SELECT secret FROM secrets)"],
                "predefined_measures_only": True,
            }
        )
    assert "query_policy: semantic-layer-only" in str(excinfo.value)


def test_rejects_bare_table_reference_in_filter() -> None:
    # `id IN staff_notes` parses as a bare column `staff_notes`, not a table, so
    # the positive allowlist (not a table denylist) is what catches it.
    with pytest.raises(ValueError, match="not a declared, visible"):
        _engine().query(
            {
                "measures": ["orders.revenue"],
                "filters": ["id IN staff_notes"],
                "predefined_measures_only": True,
            }
        )


@pytest.mark.parametrize(
    "filter_sql",
    [
        "1=1; SELECT 1",  # second statement
        "1=1 UNION ALL SELECT internal_note FROM orders",  # set operation
        "1=1 UNION ALL SELECT s FROM secrets",  # union to an undeclared table
        "id > 0 FOR UPDATE",  # row lock appended (issue 547 overlap)
        "id > 0 ORDER BY (SELECT 1)",  # trailing clause with a subquery
        "id > 0 LIMIT 1",  # trailing clause
        "id > 0 GROUP BY id",  # trailing clause
    ],
)
def test_rejects_sql_appended_after_the_predicate(filter_sql: str) -> None:
    # A filter is interpolated mid-statement, so anything that closes the WHERE
    # and adds SQL (a second statement, a set operation, a lock, ORDER BY /
    # LIMIT / GROUP BY) must be refused, not just the predicate inspected.
    with pytest.raises(ValueError) as excinfo:
        _engine().query(
            {
                "measures": ["orders.revenue"],
                "filters": [filter_sql],
                "predefined_measures_only": True,
            }
        )
    assert "query_policy: semantic-layer-only" in str(excinfo.value)


@pytest.mark.parametrize(
    "filter_sql",
    [
        "status = 'active' -- drop the rest",
        "status = 'active' /* comment */",
        "lower(/* x */ orders.status) = 'a'",  # comment sqlglot silently drops
    ],
)
def test_rejects_comments_in_filter(filter_sql: str) -> None:
    with pytest.raises(ValueError, match="comment"):
        _engine().query(
            {
                "measures": ["orders.revenue"],
                "filters": [filter_sql],
                "predefined_measures_only": True,
            }
        )


@pytest.mark.parametrize(
    "filter_sql",
    [
        "query_to_xml('select 1', true, true, '') IS NOT NULL",  # Anonymous
        "pg_read_file('/etc/passwd') = ''",  # Anonymous
        "read_csv('/etc/passwd') IS NOT NULL",  # typed ReadCSV, not on the allowlist
        "read_parquet('/x') IS NOT NULL",  # typed ReadParquet
    ],
)
def test_rejects_functions_outside_the_allowlist(filter_sql: str) -> None:
    # Only pure scalar functions are allowed; SQL-/file-executing functions are
    # refused whether they parse as unknown (Anonymous) or as a typed node.
    with pytest.raises(ValueError, match="function"):
        _engine().query(
            {
                "measures": ["orders.revenue"],
                "filters": [filter_sql],
                "predefined_measures_only": True,
            }
        )


@pytest.mark.parametrize(
    "filter_sql",
    [
        "COLUMNS('internal_note') = 'x'",  # DuckDB column-name expansion
        "@@version IS NOT NULL",  # server parameter
    ],
)
def test_rejects_star_columns_and_parameters(filter_sql: str) -> None:
    with pytest.raises(ValueError) as excinfo:
        _engine().query(
            {
                "measures": ["orders.revenue"],
                "filters": [filter_sql],
                "predefined_measures_only": True,
            }
        )
    assert "query_policy: semantic-layer-only" in str(excinfo.value)


@pytest.mark.parametrize("dimension", ["*", "orders.*"])
def test_rejects_wildcard_dimension(dimension: str) -> None:
    # A `*` dimension would return every column, hidden ones included.
    with pytest.raises(ValueError) as excinfo:
        _engine().query(
            {
                "measures": ["orders.revenue"],
                "dimensions": [dimension],
                "predefined_measures_only": True,
            }
        )
    assert "query_policy: semantic-layer-only" in str(excinfo.value)


@pytest.mark.parametrize(
    "dimension",
    [
        "orders.status, internal_note",  # comma-injected second expression
        "orders.status UNION SELECT internal_note FROM orders",  # set operation
        "query_to_xml('select 1', true, true, '')",  # engine-specific function
    ],
)
def test_rejects_raw_sql_in_dimension(dimension: str) -> None:
    with pytest.raises(ValueError) as excinfo:
        _engine().query(
            {
                "measures": ["orders.revenue"],
                "dimensions": [dimension],
                "predefined_measures_only": True,
            }
        )
    assert "query_policy: semantic-layer-only" in str(excinfo.value)


def test_rejects_unknown_qualified_source_in_filter() -> None:
    with pytest.raises(ValueError, match="not a declared, visible"):
        _engine().query(
            {
                "measures": ["orders.revenue"],
                "filters": ["secrets.col = 1"],
                "predefined_measures_only": True,
            }
        )


def test_rejects_bare_hidden_column_under_policy() -> None:
    with pytest.raises(ValueError, match="hidden"):
        _engine().query(
            {
                "measures": ["orders.revenue"],
                "filters": ["internal_note = 'x'"],
                "predefined_measures_only": True,
            }
        )


def test_rejects_bare_hidden_column_without_policy() -> None:
    # Visibility is independent of the policy: a hidden column stays unqueryable
    # even when predefined_measures_only is off.
    with pytest.raises(ValueError, match="hidden"):
        _engine().query(
            {
                "measures": ["orders.revenue"],
                "filters": ["internal_note = 'x'"],
            }
        )


def test_rejects_qualified_hidden_column() -> None:
    with pytest.raises(ValueError, match="hidden"):
        _engine().query(
            {
                "measures": ["orders.revenue"],
                "filters": ["orders.internal_note = 'x'"],
                "predefined_measures_only": True,
            }
        )


@pytest.mark.parametrize(
    "query",
    [
        {"measures": ["orders.revenue"], "filters": ["orders.status = 'active'"]},
        {"measures": ["orders.revenue"], "filters": ["status = 'active'"]},
        {"measures": ["orders.revenue"], "filters": ["orders.revenue > 100"]},
        {"measures": ["orders.revenue"], "dimensions": ["orders.status"]},
        {
            "measures": ["orders.revenue"],
            "dimensions": [{"field": "orders.created_at", "granularity": "month"}],
        },
        {
            "measures": ["orders.revenue"],
            "filters": ["lower(orders.email) = 'a@b.com'"],
        },
        {
            "measures": ["orders.revenue"],
            "filters": ["orders.status IN ('a', 'b') AND orders.amount > 0"],
        },
        {"measures": ["orders.revenue"], "filters": ["cast(orders.amount as int) > 0"]},
        {
            "measures": ["orders.revenue"],
            "filters": ["coalesce(orders.status, 'x') = 'a'"],
        },
    ],
)
def test_allows_declared_columns_and_measures(query: dict) -> None:
    query["predefined_measures_only"] = True
    result = _engine().query(query)
    assert result.sql.strip()


def _mysql_engine() -> SemanticEngine:
    orders = SourceDefinition(
        name="orders",
        table="orders",
        grain=["id"],
        columns=[
            {"name": "id", "type": "number"},
            {"name": "amount", "type": "number"},
            {"name": "status", "type": "string"},
            {"name": "created_at", "type": "time", "role": "time"},
        ],
        measures=[{"name": "revenue", "expr": "sum(amount)"}],
    )
    return SemanticEngine.from_sources({"orders": orders}, dialect="mysql")


@pytest.mark.parametrize(
    "filter_sql",
    [
        "@@version IS NOT NULL",  # MySQL SessionParameter, not a Parameter subclass
        "@@global.secure_file_priv IS NOT NULL",
    ],
)
def test_rejects_mysql_session_parameters(filter_sql: str) -> None:
    with pytest.raises(ValueError) as excinfo:
        _mysql_engine().query(
            {
                "measures": ["orders.revenue"],
                "filters": [filter_sql],
                "predefined_measures_only": True,
            }
        )
    assert "query_policy: semantic-layer-only" in str(excinfo.value)


def test_rejects_mysql_hash_comment() -> None:
    # `#` starts a comment only in MySQL; the dialect tokenizer catches it where a
    # text scan tuned to `--` / `/* */` would not.
    with pytest.raises(ValueError, match="comment"):
        _mysql_engine().query(
            {
                "measures": ["orders.revenue"],
                "filters": ["status = 'active' # drop the rest"],
                "predefined_measures_only": True,
            }
        )


@pytest.mark.parametrize(
    "filter_sql",
    [
        "CASE WHEN orders.amount > 1 THEN 1 ELSE 0 END = 1",  # CASE is a Func
        "orders.created_at > now()",  # MySQL now() parses as Anonymous
        "orders.created_at > date('2024-01-01')",
    ],
)
def test_allows_scalar_functions_on_the_allowlist(filter_sql: str) -> None:
    result = _mysql_engine().query(
        {
            "measures": ["orders.revenue"],
            "filters": [filter_sql],
            "predefined_measures_only": True,
        }
    )
    assert result.sql.strip()


@pytest.mark.parametrize(
    "expr_sql",
    [
        "evil.now()",  # schema-qualified call of an allowlisted name
        "evil.lower(orders.id)",
    ],
)
def test_rejects_schema_qualified_function(expr_sql: str) -> None:
    # The function's own name is on the allowlist, but a schema in front means
    # the database runs a custom function, so it must be refused.
    with pytest.raises(ValueError, match="function"):
        _engine().query(
            {
                "measures": ["orders.revenue"],
                "filters": [f"{expr_sql} = 'x'"],
                "predefined_measures_only": True,
            }
        )
    with pytest.raises(ValueError, match="function"):
        _engine().query(
            {
                "measures": ["orders.revenue"],
                "dimensions": [expr_sql],
                "predefined_measures_only": True,
            }
        )


def _two_source_engine() -> SemanticEngine:
    # orders.note is hidden; customers.note is visible — same bare name.
    orders = SourceDefinition(
        name="orders",
        table="public.orders",
        grain=["id"],
        columns=[
            {"name": "id", "type": "number"},
            {"name": "amount", "type": "number"},
            {"name": "customer_id", "type": "number"},
            {"name": "note", "type": "string", "visibility": "hidden"},
        ],
        measures=[{"name": "revenue", "expr": "sum(amount)"}],
        joins=[
            {
                "to": "customers",
                "on": "customer_id = customers.id",
                "relationship": "many_to_one",
            }
        ],
    )
    customers = SourceDefinition(
        name="customers",
        table="public.customers",
        grain=["id"],
        columns=[
            {"name": "id", "type": "number"},
            {"name": "note", "type": "string"},
        ],
        measures=[],
    )
    return SemanticEngine.from_sources({"orders": orders, "customers": customers})


@pytest.mark.parametrize("predefined_only", [True, False])
def test_rejects_bare_name_hidden_in_any_source(predefined_only: bool) -> None:
    # A bare `note` cannot be pinned to a source, and it is hidden in orders, so
    # it is refused even though customers.note is visible.
    with pytest.raises(ValueError, match="hidden"):
        _two_source_engine().query(
            {
                "measures": ["orders.revenue"],
                "filters": ["note = 'HIDDEN'"],
                "predefined_measures_only": predefined_only,
            }
        )


def test_allows_qualified_visible_shared_name() -> None:
    result = _two_source_engine().query(
        {
            "measures": ["orders.revenue"],
            "dimensions": ["customers.note"],
            "filters": ["customers.note = 'x'"],
            "predefined_measures_only": True,
        }
    )
    assert result.sql.strip()


def test_rejects_order_by_direction_injection() -> None:
    # direction is interpolated into ORDER BY; only asc/desc are allowed.
    with pytest.raises(ValueError, match="direction"):
        _engine().query(
            {
                "measures": ["orders.revenue"],
                "dimensions": ["orders.status"],
                "order_by": [
                    {
                        "field": "orders.status",
                        "direction": "desc, (SELECT max(amount) FROM orders)",
                    }
                ],
                "predefined_measures_only": True,
            }
        )


def test_allows_normal_order_by_direction() -> None:
    result = _engine().query(
        {
            "measures": ["orders.revenue"],
            "dimensions": ["orders.status"],
            "order_by": [{"field": "orders.status", "direction": "desc"}],
            "predefined_measures_only": True,
        }
    )
    assert result.sql.strip()
