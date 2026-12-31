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
                "filters": ["orders.id IN (SELECT secret FROM secrets)"],
                "predefined_measures_only": True,
            }
        )
    assert "query_policy: semantic-layer-only" in str(excinfo.value)


def test_rejects_bare_table_reference_in_filter() -> None:
    # `orders.id IN staff_notes` parses `staff_notes` as a bare column, not a
    # table; a bare column must be qualified, so it is refused.
    with pytest.raises(ValueError, match="qualified"):
        _engine().query(
            {
                "measures": ["orders.revenue"],
                "filters": ["orders.id IN staff_notes"],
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
        {"measures": ["orders.revenue"], "filters": ["revenue > 100"]},  # bare measure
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
            # declared visible on customers only; orders may still have a
            # physical email column the model does not declare.
            {"name": "email", "type": "string"},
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


@pytest.mark.parametrize(
    "query",
    [
        {"filters": ["status = 'active'"]},  # bare column in a filter
        {"filters": ["lower(status) = 'a'"]},  # bare column inside a function
        {"dimensions": ["lower(status)"]},  # bare column inside a dimension function
    ],
)
def test_rejects_bare_column_requires_qualification(query: dict) -> None:
    # A bare column binds to whatever table the database picks, which can be an
    # undeclared physical column on another source, so under the policy a column
    # must be written source.column (a plain-identifier dimension is qualified
    # upstream; a measure may still be named bare).
    query |= {"measures": ["orders.revenue"], "predefined_measures_only": True}
    with pytest.raises(ValueError, match="qualified"):
        _engine().query(query)


@pytest.mark.parametrize(
    "query",
    [
        {"filters": ["email = 'x@y.com'"]},  # bare, binds to orders' physical email
        {"dimensions": ["lower(email)"]},
    ],
)
def test_rejects_bare_name_declared_only_on_another_source(query: dict) -> None:
    # `email` is declared visible on customers, but a bare reference can bind to
    # an undeclared physical `email` on orders, so it must be qualified.
    query |= {"measures": ["orders.revenue"], "predefined_measures_only": True}
    with pytest.raises(ValueError, match="qualified"):
        _two_source_engine().query(query)


@pytest.mark.parametrize(
    "filter_sql",
    [
        "INTERNAL_NOTE = 'x'",  # case-folded match of the hidden `internal_note`
        "(orders).internal_note = 'x'",  # qualifier via a parenthesized table
        "(orders).INTERNAL_NOTE = 'x'",  # both forms at once
    ],
)
def test_rejects_hidden_column_without_policy(filter_sql: str) -> None:
    # Hidden columns are refused independently of the policy; a database folds an
    # unquoted identifier's case, and `(t).col` carries the column as a Dot's
    # right-hand identifier, so both are caught.
    with pytest.raises(ValueError, match="hidden"):
        _engine().query(
            {
                "measures": ["orders.revenue"],
                "filters": [filter_sql],
            }
        )


def test_allows_filter_on_disambiguated_measure_name() -> None:
    # Selecting a same-named measure from two sources disambiguates the output
    # names (orders_revenue / refunds_revenue); a HAVING filter on the resolved
    # name must still be allowed under the policy.
    orders = SourceDefinition(
        name="orders",
        table="public.orders",
        grain=["id"],
        columns=[
            {"name": "id", "type": "number"},
            {"name": "amount", "type": "number"},
        ],
        measures=[{"name": "revenue", "expr": "sum(amount)"}],
        joins=[
            {
                "to": "refunds",
                "on": "id = refunds.order_id",
                "relationship": "one_to_many",
            }
        ],
    )
    refunds = SourceDefinition(
        name="refunds",
        table="public.refunds",
        grain=["id"],
        columns=[
            {"name": "id", "type": "number"},
            {"name": "order_id", "type": "number"},
            {"name": "amount", "type": "number"},
        ],
        measures=[{"name": "revenue", "expr": "sum(amount)"}],
    )
    engine = SemanticEngine.from_sources({"orders": orders, "refunds": refunds})
    result = engine.query(
        {
            "measures": ["orders.revenue", "refunds.revenue"],
            "filters": ["orders_revenue > 100"],
            "predefined_measures_only": True,
        }
    )
    assert result.sql.strip()


def _measure_named_like_column_engine() -> SemanticEngine:
    # `cost` is a measure but not a declared column; a table may still have an
    # undeclared physical `cost` column.
    orders = SourceDefinition(
        name="orders",
        table="public.orders",
        grain=["id"],
        columns=[
            {"name": "id", "type": "number"},
            {"name": "amount", "type": "number"},
        ],
        measures=[
            {"name": "revenue", "expr": "sum(amount)"},
            {"name": "cost", "expr": "sum(amount)"},
        ],
    )
    return SemanticEngine.from_sources({"orders": orders})


@pytest.mark.parametrize(
    "query",
    [
        {"dimensions": ["cost"]},  # a measure name as a dimension reads the column
        {"dimensions": ["cost + 0"]},
        {"filters": ["COST = 777"]},  # wrong case is not turned into the total
    ],
)
def test_rejects_measure_name_that_reads_a_raw_column(query: dict) -> None:
    query |= {"measures": ["orders.revenue"], "predefined_measures_only": True}
    with pytest.raises(ValueError, match="qualified"):
        _measure_named_like_column_engine().query(query)


def test_allows_bare_measure_in_filter_by_exact_name() -> None:
    # The exact measure spelling in a filter is turned into its aggregate (a
    # HAVING on sum(amount)), so it is allowed.
    result = _measure_named_like_column_engine().query(
        {
            "measures": ["orders.cost"],
            "filters": ["cost > 100"],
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
