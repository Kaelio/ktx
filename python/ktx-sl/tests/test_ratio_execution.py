import sqlite3

import pytest

ORDERS = {
    "name": "orders",
    "table": "orders",
    "grain": ["id"],
    "columns": [
        {"name": "id", "type": "number"},
        {"name": "customer_id", "type": "number"},
        {"name": "amount", "type": "number"},
        {"name": "status", "type": "string"},
    ],
    "joins": [
        {
            "to": "customers",
            "on": "customer_id = customers.id",
            "relationship": "many_to_one",
        }
    ],
    "measures": [
        {"name": "order_count", "expr": "count(id)"},
        {"name": "revenue", "expr": "sum(amount)"},
        {"name": "paid", "expr": "sum(amount)", "filter": "status = 'paid'"},
        {"name": "paid_share", "expr": "paid / revenue"},
        {"name": "average", "expr": "sum(amount) / count(id)"},
        {"name": "whole_tens", "expr": "sum(amount / 10)"},
    ],
}
TICKETS = {
    "name": "tickets",
    "table": "tickets",
    "grain": ["id"],
    "columns": [
        {"name": "id", "type": "number"},
        {"name": "customer_id", "type": "number"},
    ],
    "joins": ORDERS["joins"],
    "measures": [{"name": "ticket_count", "expr": "count(id)"}],
}
CUSTOMERS = {
    "name": "customers",
    "table": "customers",
    "grain": ["id"],
    "columns": [{"name": "id", "type": "number"}, {"name": "region", "type": "string"}],
}
SOURCES = {"orders": ORDERS, "tickets": TICKETS, "customers": CUSTOMERS}


@pytest.fixture
def ask(make_engine_factory):
    db = sqlite3.connect(":memory:")
    db.row_factory = sqlite3.Row
    db.executescript("""
        CREATE TABLE customers (id INTEGER, region TEXT);
        CREATE TABLE orders (id INTEGER, customer_id INTEGER, amount INTEGER, status TEXT);
        CREATE TABLE tickets (id INTEGER, customer_id INTEGER);
        INSERT INTO customers VALUES (1, 'EU');
        INSERT INTO orders VALUES (1, 1, 15, 'paid'), (2, 1, 25, 'open');
        INSERT INTO tickets VALUES (1, 1), (2, 1), (3, 1);
    """)
    engine = make_engine_factory(SOURCES, dialect="sqlite")

    def _ask(measures, **query):
        sql = engine.query({"measures": measures, **query}).sql
        return [dict(row) for row in db.execute(sql)]

    return _ask


@pytest.mark.parametrize(
    "measure,expected",
    [
        ("orders.paid_share", 15 / 40),
        ("orders.average", 20),
        ({"name": "per_order", "expr": "sum(orders.amount) / 3"}, 40 / 3),
        # Row-level division stays as written: 15 / 10 + 25 / 10.
        ("orders.whole_tens", 3),
    ],
)
def test_ratio_of_whole_numbers(ask, measure, expected):
    name = measure["name"] if isinstance(measure, dict) else measure.split(".")[1]
    assert ask([measure])[0][name] == pytest.approx(expected)


def test_ratio_across_facts(ask):
    ratio = {"name": "per_ticket", "expr": "orders.revenue / tickets.ticket_count"}
    rows = ask(
        ["orders.revenue", "tickets.ticket_count", ratio],
        dimensions=["customers.region"],
    )
    assert rows[0]["per_ticket"] == pytest.approx(40 / 3)


@pytest.mark.parametrize("measures", [[], ["tickets.ticket_count"]])
@pytest.mark.parametrize("least,matches", [(0.3, 1), (0.4, 0)])
def test_filter_on_ratio(ask, measures, least, matches):
    rows = ask(
        ["orders.paid", "orders.revenue", *measures],
        dimensions=["customers.region"],
        filters=[f"orders.paid / orders.revenue > {least}"],
    )
    assert len(rows) == matches


@pytest.mark.parametrize(
    "dialect,expected",
    [
        ("postgres", "SUM(orders.amount) * 1e0 / NULLIF(COUNT(orders.id), 0)"),
        ("tsql", "SUM(orders.amount) * 1e0 / NULLIF(COUNT(orders.id), 0)"),
        ("athena", "SUM(orders.amount) * 1e0 / NULLIF(COUNT(orders.id), 0)"),
        ("mysql", "SUM(orders.amount) * 1e0 / NULLIF(COUNT(orders.id), 0)"),
        ("clickhouse", "sum(orders.amount) * 1e0 / nullIf(count(orders.id), 0)"),
        ("snowflake", "SUM(orders.amount) / NULLIF(COUNT(orders.id), 0)"),
    ],
)
def test_only_dialects_that_lose_digits_change(make_engine_factory, dialect, expected):
    engine = make_engine_factory(SOURCES, dialect=dialect)
    assert expected in engine.query({"measures": ["orders.average"]}).sql
