"""ClickHouse pads a LEFT JOIN with 0 and '' instead of NULL by default."""

import pytest
from conftest import make_engine

CUSTOMERS = {
    "name": "customers",
    "table": "customers",
    "grain": ["id"],
    "columns": [
        {"name": "id", "type": "number"},
        {"name": "segment", "type": "string"},
    ],
}
ORDERS = {
    "name": "orders",
    "grain": ["id"],
    "columns": [
        {"name": "id", "type": "number"},
        {"name": "customer_id", "type": "number"},
    ],
    "joins": [
        {
            "to": "customers",
            "on": "customer_id = customers.id",
            "relationship": "many_to_one",
        }
    ],
}
QUERY = {"measures": ["count(orders.id)"], "dimensions": ["customers.segment"]}


def _sql(dialect: str = "clickhouse", orders: dict | None = None, **query) -> str:
    sources = {
        "customers": CUSTOMERS,
        "orders": ORDERS | (orders or {"table": "orders"}),
    }
    return make_engine(sources, dialect=dialect).query({**QUERY, **query}).sql


def test_left_join_returns_nulls():
    assert _sql().endswith("LIMIT 1000 SETTINGS join_use_nulls = 1")


@pytest.mark.parametrize(
    "query",
    [
        pytest.param({"include_empty": False}, id="inner-join"),
        pytest.param({"dimensions": ["orders.id"]}, id="no-join"),
    ],
)
def test_setting_is_left_out_without_a_left_join(query: dict):
    assert "SETTINGS" not in _sql(**query)


def test_other_dialects_have_no_setting():
    assert "SETTINGS" not in _sql("postgres")


def test_joins_in_a_sql_source_keep_the_default():
    joined = "SELECT o.* FROM orders AS o LEFT JOIN items AS i ON i.order_id = o.id"
    sql = _sql(orders={"sql": joined})
    assert ") SETTINGS join_use_nulls = 0\n)" in sql
    assert sql.endswith("SETTINGS join_use_nulls = 1")


def test_sql_source_without_a_join_is_unchanged():
    assert "join_use_nulls = 0" not in _sql(orders={"sql": "SELECT * FROM orders"})


@pytest.mark.parametrize(
    ("measure", "expected"),
    [
        ("count()", "count(CASE WHEN {} THEN 1 END)"),
        (
            "uniqExact(coalesce(orders.id, 0))",
            "uniqExact(CASE WHEN {} THEN coalesce(orders.id, 0) END)",
        ),
        ("uniqExact(orders.id)", "uniqExact(orders.id)"),
    ],
)
def test_customers_without_orders_are_not_counted(measure: str, expected: str):
    orders = {"measures": [{"name": "m", "expr": measure}], "table": "orders"}
    sql = _sql(orders=orders, measures=["orders.m"])
    assert expected.format("NOT (orders.customer_id IS NULL)") in sql, sql
