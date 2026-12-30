"""Execute filters on measures that are built from other measures."""

import sqlite3

import pytest
from conftest import make_engine

ORDERS = {
    "name": "orders",
    "table": "orders",
    "grain": ["id"],
    "columns": [
        {"name": "id", "type": "number"},
        {"name": "region", "type": "string"},
        {"name": "amount", "type": "number"},
    ],
    "measures": [
        {"name": "revenue", "expr": "sum(amount)"},
        {"name": "order_count", "expr": "count(*)"},
        {"name": "avg_order_value", "expr": "revenue / order_count"},
        {"name": "twice", "expr": "avg_order_value + avg_order_value"},
    ],
}


@pytest.fixture
def regions():
    db = sqlite3.connect(":memory:")
    db.executescript("""
        create table orders (id, region, amount);
        insert into orders values (1, 'EU', 10), (2, 'EU', 30), (3, 'US', 90);
    """)
    engine = make_engine({"orders": ORDERS}, dialect="sqlite")

    def execute(measure, filter_sql: str) -> list[str]:
        sql = engine.query(
            {
                "measures": [measure],
                "dimensions": ["orders.region"],
                "filters": [filter_sql],
            }
        ).sql
        # SQLite accepts a SELECT alias in HAVING, but Postgres does not.
        having = sql.split("HAVING")[1]
        assert "avg_order_value" not in having and "ratio" not in having
        return [row[0] for row in db.execute(sql)]

    return execute


@pytest.mark.parametrize(
    "filter_sql",
    [
        "orders.avg_order_value > 50",
        "avg_order_value > 50",
        "2 * orders.avg_order_value - 100 > 0",
    ],
)
def test_filter_on_a_ratio(regions, filter_sql):
    assert regions("orders.avg_order_value", filter_sql) == ["US"]


def test_filter_on_a_measure_of_a_derived_measure(regions):
    assert regions("orders.twice", "orders.twice < 100") == ["EU"]


def test_filter_on_a_ratio_named_in_the_query(regions):
    ratio = {"name": "ratio", "expr": "orders.revenue / orders.order_count"}
    assert regions(ratio, "ratio < 50") == ["EU"]
