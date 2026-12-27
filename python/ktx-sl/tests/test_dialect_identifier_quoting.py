"""Reserved-word identifiers and week-of-day granularity must produce valid SQL
in the connection's native dialect.

Regression: on backtick dialects (BigQuery, MySQL) a reserved-word column such
as `default` or `like` was quoted with postgres-style double quotes, which those
dialects read as a *string literal* — `WHERE loans.'like' = 'x'` — yielding the
production error `Syntax error: Unexpected string literal "like"`.
"""

from __future__ import annotations

import sqlite3

import pytest
import sqlglot

from conftest import make_engine
from semantic_layer.parser import quote_reserved_identifiers


def _loans_engine(dialect: str):
    source = {
        "name": "loans",
        "table": "mydataset.loans",
        "grain": ["id"],
        "columns": [
            {"name": "id", "type": "number"},
            {"name": "amount", "type": "number"},
            {"name": "default", "type": "boolean"},
            {"name": "like", "type": "string"},
            {"name": "created_at", "type": "time"},
        ],
        "measures": [{"name": "total", "expr": "sum(amount)"}],
    }
    return make_engine({"loans": source}, dialect=dialect)


def test_reserved_word_column_filter_valid_on_bigquery():
    sql = (
        _loans_engine("bigquery")
        .query({"measures": ["loans.total"], "filters": ["loans.default = true"]})
        .sql
    )
    sqlglot.parse_one(sql, read="bigquery")  # must not raise
    assert "`default`" in sql
    assert "'default'" not in sql


def test_reserved_word_column_filter_valid_on_mysql():
    sql = (
        _loans_engine("mysql")
        .query({"measures": ["loans.total"], "filters": ["loans.default = true"]})
        .sql
    )
    sqlglot.parse_one(sql, read="mysql")
    assert "`default`" in sql
    assert "'default'" not in sql


def test_like_column_filter_valid_on_bigquery():
    # Mirrors the production message: Unexpected string literal "like".
    sql = (
        _loans_engine("bigquery")
        .query({"measures": ["loans.total"], "filters": ["loans.like = 'x'"]})
        .sql
    )
    sqlglot.parse_one(sql, read="bigquery")
    assert "`like`" in sql
    assert "'like'" not in sql


def test_reserved_word_column_still_double_quoted_on_snowflake():
    sql = (
        _loans_engine("snowflake")
        .query({"measures": ["loans.total"], "filters": ["loans.default = true"]})
        .sql
    )
    sqlglot.parse_one(sql, read="snowflake")
    assert '"default"' in sql


def test_week_weekday_granularity_translated_on_bigquery():
    sql = (
        _loans_engine("bigquery")
        .query(
            {
                "measures": ["loans.total"],
                "dimensions": [
                    {"field": "loans.created_at", "granularity": "week_monday"}
                ],
            }
        )
        .sql
    )
    sqlglot.parse_one(sql, read="bigquery")  # must not raise
    assert "WEEK_MONDAY" not in sql
    assert "WEEK(MONDAY)" in sql


def _dotted_column_engine(dialect: str, expr: str, source: str = "sales"):
    """Two joinable sources whose physical column behind `net_amount` is `expr`."""
    columns = [
        {"name": "id", "type": "number"},
        {"name": "net_amount", "type": "number", "expr": expr},
    ]
    return make_engine(
        {
            source: {
                "name": source,
                "table": "fact_sales",
                "grain": ["id"],
                "columns": [*columns, {"name": "customer_id", "type": "number"}],
                "joins": [
                    {
                        "to": "customers",
                        "on": "customer_id = customers.id",
                        "relationship": "many_to_one",
                    }
                ],
            },
            "customers": {
                "name": "customers",
                "table": "dim_customers",
                "grain": ["id"],
                "columns": [*columns, {"name": "city", "type": "string"}],
            },
        },
        dialect=dialect,
    )


@pytest.mark.parametrize("source", ["sales", "order"])
def test_dotted_column_shared_by_joined_sources_is_not_ambiguous(source):
    sql = (
        _dotted_column_engine("sqlite", '"net.amount"', source)
        .query(
            {
                "measures": [f"sum({source}.net_amount)"],
                "dimensions": ["customers.city"],
            }
        )
        .sql
    )
    db = sqlite3.connect(":memory:")
    db.executescript(
        """
        CREATE TABLE fact_sales (id, customer_id, "net.amount");
        CREATE TABLE dim_customers (id, city, "net.amount");
        INSERT INTO fact_sales VALUES (1, 1, 5), (2, 1, 6);
        INSERT INTO dim_customers VALUES (1, 'Oslo', 100);
        """
    )
    assert db.execute(sql).fetchall() == [("Oslo", 11)]
    db.close()


@pytest.mark.parametrize(
    ("dialect", "expr", "emitted"),
    [
        ("postgres", '"net.amount"', '"net.amount"'),
        ("snowflake", '"net.amount"', '"net.amount"'),
        ("duckdb", '"net.amount"', '"net.amount"'),
        ("athena", '"net.amount"', '"net.amount"'),
        ("mysql", "`net.amount`", "`net.amount`"),
        ("clickhouse", "`net.amount`", '"net.amount"'),
        ("tsql", "[net.amount]", "[net.amount]"),
        ("clickhouse", "`order.amount`", '"order.amount"'),
        ("postgres", '"sales order.total"', '"sales order.total"'),
        ("tsql", "[sales order.total]", "[sales order.total]"),
    ],
)
def test_dotted_column_stays_one_identifier(dialect, expr, emitted):
    sql = (
        _dotted_column_engine(dialect, expr)
        .query({"measures": ["sum(sales.net_amount)"], "dimensions": []})
        .sql
    )
    assert f"sales.{emitted}" in sql


@pytest.mark.parametrize("path", ["address.city", "hits.page.path", "a.b.c.d.e"])
def test_dotted_column_is_nested_field_access_on_bigquery(path):
    quoted = ".".join(f"`{field}`" for field in path.split("."))
    sql = (
        _dotted_column_engine("bigquery", quoted)
        .query(
            {
                "measures": ["count(sales.id)"],
                "dimensions": ["sales.net_amount", "customers.net_amount"],
            }
        )
        .sql
    )
    assert f"sales.{quoted}" in sql
    assert f"customers.{quoted}" in sql


@pytest.mark.parametrize("table", ["customers", "Customers"])
def test_column_of_another_source_is_not_nested_field_access_on_bigquery(table):
    sql = (
        _dotted_column_engine("bigquery", f"{table}.city")
        .query(
            {
                "measures": ["count(sales.id)"],
                "dimensions": ["sales.net_amount", "customers.id"],
            }
        )
        .sql
    )
    assert f"{table}.city" in sql
    assert f"sales.{table}" not in sql


def test_reserved_word_after_string_with_escaped_quote_is_quoted():
    expr = r'loans.note = "a\"b" AND loans.default = "c"'
    assert (
        quote_reserved_identifiers(expr, "bigquery")
        == r'loans.note = "a\"b" AND loans.`default` = "c"'
    )
