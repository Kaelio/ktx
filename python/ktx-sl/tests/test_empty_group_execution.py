"""Execute queries that keep dimension rows without facts, which a LEFT JOIN pads."""

import sqlite3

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

# No primary key, so ingest writes every column as the grain.
ORDERS = {
    "name": "orders",
    "table": "orders",
    "grain": ["coupon", "customer_id", "amount", "status", "cancelled_at"],
    "columns": [
        {"name": "coupon", "type": "string"},
        {"name": "customer_id", "type": "number"},
        {"name": "amount", "type": "number"},
        {"name": "status", "type": "string"},
        {"name": "cancelled_at", "type": "time"},
    ],
    "joins": [
        {
            "to": "customers",
            "on": "customer_id = customers.id",
            "relationship": "many_to_one",
        }
    ],
    "measures": [
        {"name": "order_count", "expr": "count(*)"},
        {"name": "ones", "expr": "sum(1)"},
        {"name": "active", "expr": "count(*)", "filter": "cancelled_at is null"},
        {"name": "paid", "expr": "count(*)", "filter": "status = 'paid'"},
        {
            "name": "paid_flag_avg",
            "expr": "avg(case status when 'paid' then 1 else 0 end)",
        },
        {"name": "paid_rate", "expr": "1.0 * paid / order_count"},
        {"name": "revenue", "expr": "sum(amount * 1)"},
        {"name": "avg_order_value", "expr": "revenue / order_count"},
    ],
}


@pytest.fixture
def run():
    engine = make_engine({"customers": CUSTOMERS, "orders": ORDERS}, dialect="sqlite")
    db = sqlite3.connect(":memory:")
    db.execute("CREATE TABLE customers (id, segment)")
    db.executemany(
        "INSERT INTO customers VALUES (?, ?)",
        [(1, "Pro"), (2, "Team"), (3, "Team"), (4, "Free"), (5, "Free")],
    )
    db.execute(
        "CREATE TABLE orders (coupon, customer_id, amount, status, cancelled_at)"
    )
    db.executemany(
        "INSERT INTO orders VALUES (?, ?, ?, ?, ?)",
        [
            (None, 1, 100, "paid", None),
            ("SAVE", 1, 50, "refunded", "2026-02-06"),
            (None, 2, 30, "paid", None),
        ],
    )

    def execute(measure, **query):
        result = engine.query(
            {"measures": [measure], "dimensions": ["customers.segment"], **query}
        )
        cursor = db.execute(result.sql)
        columns = [column[0] for column in cursor.description]
        value = columns.index(measure.split(".")[-1])
        return {row[0]: row[value] for row in cursor}

    yield execute
    db.close()


@pytest.mark.parametrize(
    ("measure", "pro", "team", "free"),
    [
        ("order_count", 2, 1, 0),
        ("ones", 2, 1, None),
        ("active", 1, 1, 0),
        ("paid", 1, 1, 0),
        ("paid_flag_avg", 0.5, 1, None),
        ("paid_rate", 0.5, 1, None),
        ("revenue", 150, 30, None),
        ("avg_order_value", 75, 30, None),
    ],
)
def test_customers_without_orders_are_not_counted_as_orders(
    run, measure, pro, team, free
):
    assert run(f"orders.{measure}") == {"Pro": pro, "Team": team, "Free": free}
    assert run(f"orders.{measure}", include_empty=False) == {"Pro": pro, "Team": team}


def test_filter_on_count_finds_empty_groups(run):
    assert run("orders.order_count", filters=["orders.order_count = 0"]) == {"Free": 0}


def test_ratio_of_counts_cannot_divide_by_zero():
    # Postgres raises on 0 / 0, which SQLite returns as NULL.
    engine = make_engine({"customers": CUSTOMERS, "orders": ORDERS})
    sql = engine.query(
        {"measures": ["orders.paid_rate"], "dimensions": ["customers.segment"]}
    ).sql
    count = "COUNT(CASE WHEN orders.customer_id IS NOT NULL THEN 1 END)"
    assert f"/ NULLIF({count}, 0) AS paid_rate" in sql
