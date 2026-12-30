from __future__ import annotations

import pytest
from ktx_daemon.sql_analysis import (
    AnalyzeSqlBatchItem,
    AnalyzeSqlBatchRequest,
    ValidateReadOnlySqlRequest,
    _columns_from_nodes,
    analyze_sql_batch_response,
    validate_read_only_sql_response,
)


def test_analyze_sql_batch_extracts_tables_and_clause_columns() -> None:
    response = analyze_sql_batch_response(
        AnalyzeSqlBatchRequest(
            dialect="postgres",
            items=[
                AnalyzeSqlBatchItem(
                    id="orders_by_customer",
                    sql=(
                        "select o.status, count(*) "
                        "from public.orders o "
                        "join public.customers c on o.customer_id = c.id "
                        "where o.created_at >= current_date - interval '30 day' "
                        "group by o.status"
                    ),
                )
            ],
            max_workers=1,
        )
    )

    result = response.results["orders_by_customer"]
    assert result.error is None
    assert [item.model_dump() for item in result.tables_touched] == [
        {"catalog": None, "db": "public", "name": "orders"},
        {"catalog": None, "db": "public", "name": "customers"},
    ]
    assert result.columns_by_clause == {
        "select": ["status"],
        "where": ["created_at"],
        "join": ["customer_id", "id"],
        "groupBy": ["status"],
    }


def test_analyze_sql_batch_returns_per_item_parse_errors() -> None:
    response = analyze_sql_batch_response(
        AnalyzeSqlBatchRequest(
            dialect="postgres",
            items=[AnalyzeSqlBatchItem(id="broken", sql="select * from where")],
            max_workers=1,
        )
    )

    result = response.results["broken"]
    assert result.tables_touched == []
    assert result.columns_by_clause == {}
    assert result.error is not None


def test_analyze_sql_batch_qualifies_bare_table_from_catalog() -> None:
    response = analyze_sql_batch_response(
        AnalyzeSqlBatchRequest(
            dialect="postgres",
            catalog={
                "tables": [
                    {
                        "catalog": None,
                        "db": "orbit_raw",
                        "name": "accounts",
                        "columns": ["id"],
                    },
                    {
                        "catalog": None,
                        "db": "orbit_analytics",
                        "name": "orders",
                        "columns": ["id"],
                    },
                ]
            },
            items=[AnalyzeSqlBatchItem(id="bare", sql="select id from accounts")],
            max_workers=1,
        )
    )

    assert [item.model_dump() for item in response.results["bare"].tables_touched] == [
        {"catalog": None, "db": "orbit_raw", "name": "accounts"}
    ]


def test_analyze_sql_batch_returns_all_ambiguous_modeled_matches() -> None:
    response = analyze_sql_batch_response(
        AnalyzeSqlBatchRequest(
            dialect="postgres",
            catalog={
                "tables": [
                    {
                        "catalog": None,
                        "db": "orbit_raw",
                        "name": "events",
                        "columns": ["id"],
                    },
                    {
                        "catalog": None,
                        "db": "orbit_analytics",
                        "name": "events",
                        "columns": ["id"],
                    },
                ]
            },
            items=[AnalyzeSqlBatchItem(id="ambiguous", sql="select id from events")],
            max_workers=1,
        )
    )

    assert [
        item.model_dump() for item in response.results["ambiguous"].tables_touched
    ] == [
        {"catalog": None, "db": "orbit_raw", "name": "events"},
        {"catalog": None, "db": "orbit_analytics", "name": "events"},
    ]


def test_analyze_sql_batch_leaves_unresolved_bare_refs_unqualified() -> None:
    response = analyze_sql_batch_response(
        AnalyzeSqlBatchRequest(
            dialect="postgres",
            catalog={
                "tables": [{"catalog": None, "db": "orbit_raw", "name": "accounts"}]
            },
            items=[AnalyzeSqlBatchItem(id="missing", sql="select * from invoices")],
            max_workers=1,
        )
    )

    assert [
        item.model_dump() for item in response.results["missing"].tables_touched
    ] == [{"catalog": None, "db": None, "name": "invoices"}]


def test_analyze_sql_batch_returns_bigquery_project_dataset_table_refs() -> None:
    response = analyze_sql_batch_response(
        AnalyzeSqlBatchRequest(
            dialect="bigquery",
            catalog={
                "tables": [
                    {
                        "catalog": "demo-project",
                        "db": "orbit_analytics",
                        "name": "orders",
                    }
                ]
            },
            items=[
                AnalyzeSqlBatchItem(
                    id="bq",
                    sql="select * from `demo-project.orbit_analytics.orders`",
                )
            ],
            max_workers=1,
        )
    )

    assert [item.model_dump() for item in response.results["bq"].tables_touched] == [
        {"catalog": "demo-project", "db": "orbit_analytics", "name": "orders"}
    ]


def test_columns_from_nodes_ignores_non_expression_clause_values() -> None:
    assert _columns_from_nodes([True, False, None]) == []


def test_validate_read_only_sql_accepts_select_and_with_queries() -> None:
    select_response = validate_read_only_sql_response(
        ValidateReadOnlySqlRequest(
            dialect="postgres",
            sql="select id, status from public.orders where status = 'paid'",
        )
    )
    with_response = validate_read_only_sql_response(
        ValidateReadOnlySqlRequest(
            dialect="postgres",
            sql=(
                "with paid as (select * from public.orders where status = 'paid') "
                "select count(*) from paid"
            ),
        )
    )

    assert select_response.ok is True
    assert select_response.error is None
    assert with_response.ok is True
    assert with_response.error is None


def test_validate_read_only_sql_rejects_cte_dml() -> None:
    response = validate_read_only_sql_response(
        ValidateReadOnlySqlRequest(
            dialect="postgres",
            sql="with x as (insert into audit.events values (1) returning *) select * from x",
        )
    )

    assert response.ok is False
    assert response.error == "SQL contains read/write operation: Insert"


def test_validate_read_only_sql_rejects_mysql_conditional_comments() -> None:
    # MySQL/MariaDB execute the body of a /*! ... */ comment, so the validator
    # must treat it as live SQL rather than an inert comment.
    for sql in (
        "select * from (select id from t /*! for update */) q",
        "select * from (select id from t /*M! for update */) q",
        "select id from t /*!50000 for update */",
        # `--` is a comment only when whitespace follows, so `--/*!` stays live.
        "select 5--/*!50000 1+*/ 1",
        # Quote/backslash handling is sql_mode-dependent; the opener is refused
        # wherever it appears, so these quoting tricks cannot smuggle it in.
        "select 'a\\'' /*!50000 , 2*/",
        "select '/*! for update */' as s",
    ):
        response = validate_read_only_sql_response(
            ValidateReadOnlySqlRequest(dialect="mysql", sql=sql)
        )
        assert response.ok is False, sql
        assert response.error is not None and "conditional comment" in response.error


def test_validate_read_only_sql_allows_mysql_ordinary_comments_and_hints() -> None:
    for sql in (
        "select id from t /* plain */",
        "select /*+ BKA(t) */ id from t",
        "select '/* nested */' as s",
    ):
        response = validate_read_only_sql_response(
            ValidateReadOnlySqlRequest(dialect="mysql", sql=sql)
        )
        assert response.ok is True, sql


def test_validate_read_only_sql_ignores_conditional_comments_off_mysql() -> None:
    # `/*! ... */` is an ordinary comment everywhere except MySQL/MariaDB, so the
    # guard must not reject it on other dialects.
    response = validate_read_only_sql_response(
        ValidateReadOnlySqlRequest(
            dialect="postgres",
            sql="select * from (select id from t /*! for update */) q",
        )
    )
    assert response.ok is True


def test_validate_read_only_sql_rejects_multi_statement_payloads() -> None:
    response = validate_read_only_sql_response(
        ValidateReadOnlySqlRequest(
            dialect="postgres",
            sql="select * from public.orders; delete from public.orders",
        )
    )

    assert response.ok is False
    assert response.error == "Only one SQL statement can be executed."


def test_validate_read_only_sql_rejects_commands_and_pragmas() -> None:
    command_response = validate_read_only_sql_response(
        ValidateReadOnlySqlRequest(dialect="postgres", sql="call refresh_stats()")
    )
    pragma_response = validate_read_only_sql_response(
        ValidateReadOnlySqlRequest(dialect="sqlite", sql="pragma table_info(users)")
    )

    assert command_response.ok is False
    assert command_response.error == "SQL contains read/write operation: Command"
    assert pragma_response.ok is False
    assert pragma_response.error == "SQL contains read/write operation: Pragma"


def test_validate_read_only_sql_reports_parse_errors() -> None:
    response = validate_read_only_sql_response(
        ValidateReadOnlySqlRequest(dialect="postgres", sql="select * from where")
    )

    assert response.ok is False
    assert response.error is not None
    assert "Invalid expression" in response.error


def test_analyze_sql_batch_scopes_ctes_lexically_and_preserves_qualified_tables() -> (
    None
):
    response = analyze_sql_batch_response(
        AnalyzeSqlBatchRequest(
            dialect="postgres",
            items=[
                AnalyzeSqlBatchItem(
                    id="qualified_same_name_as_cte",
                    sql=(
                        "with orders as (select 1 as id) "
                        "select * from public.orders join orders on true"
                    ),
                ),
                AnalyzeSqlBatchItem(
                    id="inner_subquery_cte",
                    sql=(
                        "select * from orders "
                        "join (with orders as (select 1 as id) select * from orders) sub "
                        "on true"
                    ),
                ),
                AnalyzeSqlBatchItem(
                    id="outer_cte_in_nested_subquery",
                    sql=(
                        "with paid as (select * from public.orders) "
                        "select * from (select * from paid) sub"
                    ),
                ),
            ],
            max_workers=1,
        )
    )

    assert [
        item.model_dump()
        for item in response.results["qualified_same_name_as_cte"].tables_touched
    ] == [{"catalog": None, "db": "public", "name": "orders"}]
    assert [
        item.model_dump()
        for item in response.results["inner_subquery_cte"].tables_touched
    ] == [{"catalog": None, "db": None, "name": "orders"}]
    assert [
        item.model_dump()
        for item in response.results["outer_cte_in_nested_subquery"].tables_touched
    ] == [{"catalog": None, "db": "public", "name": "orders"}]


def test_validate_read_only_sql_rejects_select_into_and_locking_clauses() -> None:
    into_response = validate_read_only_sql_response(
        ValidateReadOnlySqlRequest(
            dialect="postgres",
            sql="select id into orders_snapshot from public.orders",
        )
    )
    lock_response = validate_read_only_sql_response(
        ValidateReadOnlySqlRequest(
            dialect="postgres",
            sql="select * from public.orders for update",
        )
    )

    assert into_response.ok is False
    assert into_response.error == "SQL contains read/write operation: Into"
    assert lock_response.ok is False
    assert lock_response.error == "SQL contains read/write operation: Lock"


@pytest.mark.parametrize(
    "sql",
    [
        "select * from dbo.orders with (updlock, rowlock)",
        "select * from dbo.orders o (xlock)",
        "with o as (select * from dbo.orders with (holdlock)) select * from o",
    ],
)
def test_validate_read_only_sql_rejects_locking_table_hints(sql: str) -> None:
    response = validate_read_only_sql_response(
        ValidateReadOnlySqlRequest(dialect="tsql", sql=sql)
    )

    assert response.ok is False
    assert response.error is not None
    assert response.error.startswith("SQL contains locking table hint: ")


def test_validate_read_only_sql_accepts_non_locking_table_hints() -> None:
    response = validate_read_only_sql_response(
        ValidateReadOnlySqlRequest(
            dialect="tsql",
            sql="select * from dbo.orders with (nolock, index(ix_orders))",
        )
    )

    assert response.ok is True


@pytest.mark.parametrize(
    "sql",
    [
        "(select 1 as a)",
        "((select 1 as a))",
        "(select id from orders limit 1) union all (select id from refunds limit 1)",
        "(select id from orders) order by id limit 1",
        "(with o as (select * from orders) select * from o)",
        "with o as (select * from orders) (select * from o) limit 1",
        "select id from orders except distinct select id from refunds",
        "(select id from orders) intersect distinct (select id from refunds)",
    ],
)
@pytest.mark.parametrize("dialect", ["postgres", "mysql", "duckdb", "bigquery"])
def test_validate_read_only_sql_accepts_parentheses_and_set_operations(
    dialect: str, sql: str
) -> None:
    response = validate_read_only_sql_response(
        ValidateReadOnlySqlRequest(dialect=dialect, sql=sql)
    )

    assert response.error is None
    assert response.ok is True


@pytest.mark.parametrize("depth", [1, 2, 4])
@pytest.mark.parametrize(
    ("dialect", "sql", "error"),
    [
        ("postgres", "select * from t for update", "operation: Lock"),
        ("postgres", "(select * from t) for share", "operation: Lock"),
        ("postgres", "(select 1) union all (select 2) for update", "operation: Lock"),
        ("postgres", "(select 1) except (select id from t for update)", "Lock"),
        ("mysql", "select * from t lock in share mode", "operation: Lock"),
        ("postgres", "select * into x from t", "operation: Into"),
        (
            "postgres",
            "with d as (delete from t returning *) select * from d",
            "operation: Delete",
        ),
        ("postgres", "delete from t", "Invalid expression"),
        ("postgres", "insert into t values (1)", "Invalid expression"),
        ("postgres", "drop table t", "Invalid expression"),
        ("postgres", "select 1; drop table t", "Invalid expression"),
        ("mysql", "select 1 into outfile '/tmp/x'", "Invalid expression"),
        ("tsql", "select * from t with (updlock)", "table hint: UPDLOCK"),
        ("postgres", "values (1)", "operation: Values"),
    ],
)
def test_validate_read_only_sql_rejects_writes_and_locks_in_parentheses(
    dialect: str, sql: str, error: str, depth: int
) -> None:
    response = validate_read_only_sql_response(
        ValidateReadOnlySqlRequest(dialect=dialect, sql="(" * depth + sql + ")" * depth)
    )

    assert response.ok is False
    assert response.error is not None
    assert error in response.error


@pytest.mark.parametrize(
    ("sql", "error"),
    [
        ("(select * from t) for update", "operation: Lock"),
        ("((select * from t) limit 1) for update", "operation: Lock"),
        ("(select 1); drop table t", "Only one SQL statement"),
        ("((select 1)); (select 2)", "Only one SQL statement"),
        ("(select 1) union (delete from t returning id)", "Invalid expression"),
    ],
)
def test_validate_read_only_sql_rejects_writes_and_locks_after_parentheses(
    sql: str, error: str
) -> None:
    response = validate_read_only_sql_response(
        ValidateReadOnlySqlRequest(dialect="postgres", sql=sql)
    )

    assert response.ok is False
    assert response.error is not None
    assert error in response.error
