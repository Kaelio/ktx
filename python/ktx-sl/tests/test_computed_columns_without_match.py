"""A computed column of a joined table is empty where the join finds no row."""

import sqlite3

import pytest
from conftest import make_engine

PLAN = "case when seats > 10 then 'paid' else 'free' end"


def _column(name, type_="string", **extra):
    return {"name": name, "type": type_, **extra}


def _sources(on="customer_id = customers.id", **customers):
    return {
        "orders": {
            "name": "orders",
            "table": "orders",
            "grain": ["id"],
            "columns": [
                _column("id", "number"),
                _column("customer_id", "number"),
                _column("referrer_id", "number"),
                _column("customer_key", "number", expr="coalesce(customer_id, 2)"),
                _column("amount", "number"),
                _column(
                    "size", expr="case when amount > 15 then 'big' else 'small' end"
                ),
            ],
            "joins": [
                {"to": "customers", "on": on, "relationship": "many_to_one"},
                {
                    "to": "customers",
                    "alias": "referrer",
                    "on": "referrer_id = referrer.id",
                    "relationship": "many_to_one",
                },
            ],
            "measures": [{"name": "revenue", "expr": "sum(amount)"}],
        },
        "customers": {
            "name": "customers",
            "table": "customers",
            "grain": ["id"],
            "columns": [
                _column("id", "number"),
                _column("seats", "number"),
                _column("plan", expr=PLAN),
                _column("score", "number", expr="coalesce(seats, 0)"),
            ],
            "measures": [{"name": "customer_count", "expr": "count(id)"}],
            **customers,
        },
        "items": {
            "name": "items",
            "table": "items",
            "grain": ["id"],
            "columns": [
                _column("id", "number"),
                _column("order_id", "number"),
                _column("qty", "number"),
            ],
            "joins": [
                {
                    "to": "orders",
                    "on": "order_id = orders.id",
                    "relationship": "many_to_one",
                }
            ],
            "measures": [{"name": "quantity", "expr": "sum(qty)"}],
        },
    }


@pytest.fixture
def ask():
    db = sqlite3.connect(":memory:")
    db.executescript("""
        CREATE TABLE customers (id INTEGER, seats INTEGER);
        CREATE TABLE orders (
            id INTEGER, customer_id INTEGER, referrer_id INTEGER, amount INTEGER
        );
        CREATE TABLE items (id INTEGER, order_id INTEGER, qty INTEGER);
        INSERT INTO customers VALUES (1, 50), (2, 5), (3, NULL);
        INSERT INTO orders VALUES (1, 1, 2, 10), (2, 2, NULL, 20), (3, NULL, 1, 40);
        INSERT INTO items VALUES (1, 1, 1), (2, 2, 2), (3, 3, 4), (4, NULL, 8);
    """)

    def _ask(measures, sources=None, **query):
        engine = make_engine(sources or _sources(), dialect="sqlite")
        sql = engine.query({"measures": measures, **query}).sql
        return sorted(map(tuple, db.execute(sql)), key=str)

    yield _ask
    db.close()


@pytest.mark.parametrize(
    ("measure", "dimension", "expected"),
    [
        ("orders.revenue", "customers.plan", [("free", 20), ("paid", 10), (None, 40)]),
        ("orders.revenue", "referrer.plan", [("free", 10), ("paid", 40), (None, 20)]),
        ("items.quantity", "orders.size", [("big", 6), ("small", 1), (None, 8)]),
        ("items.quantity", "customers.plan", [("free", 2), ("paid", 1), (None, 12)]),
        # Every customer is there, so one without seats stays free.
        ("customers.customer_count", "customers.plan", [("free", 2), ("paid", 1)]),
    ],
)
def test_rows_without_a_match_get_their_own_group(ask, measure, dimension, expected):
    assert ask([measure], dimensions=[dimension]) == expected


def test_two_facts(ask):
    rows = ask(
        ["orders.revenue", "customers.customer_count"], dimensions=["customers.plan"]
    )
    assert rows == [("free", 20, 2), ("paid", 10, 1), (None, 40, 0)]


def test_filter_leaves_out_rows_without_a_match(ask):
    assert ask(["orders.revenue"], filters=["customers.plan = 'free'"]) == [(20,)]


def test_measure_filter_leaves_out_rows_without_a_match(ask):
    sources = _sources()
    sources["orders"]["measures"].append(
        {"name": "free", "expr": "sum(amount)", "filter": "customers.plan = 'free'"}
    )
    assert ask(["orders.free"], sources) == [(20,)]


@pytest.mark.parametrize(
    ("on", "expected"),
    [
        # Order 3 has no customer, but its key does.
        ("customer_key = customers.id", [("free", 60), ("paid", 10)]),
        ("coalesce(customer_id, 3) = customers.id", [("free", 60), ("paid", 10)]),
        # Customer 3 has no seats, and is still a match.
        (
            "customer_id = customers.id or (customer_id is null and customers.seats is null)",
            [("free", 60), ("paid", 10)],
        ),
    ],
)
def test_other_join_conditions(ask, on, expected):
    rows = ask(["orders.revenue"], _sources(on), dimensions=["customers.plan"])
    assert rows == expected


def test_computed_key_of_a_missing_row_matches_nothing(ask):
    sources = _sources("customer_key = customers.id")
    rows = ask(["items.quantity"], sources, dimensions=["customers.plan"])
    # Item 4 has no order, so no customer either.
    assert rows == [("free", 6), ("paid", 1), (None, 8)]


@pytest.mark.parametrize(
    "expr",
    [
        "seats * 2",
        "upper(seats)",
        "case when seats > 10 then 'paid' end",
        "cast(seats as text) || '!'",
    ],
)
def test_sql_stays_short_for_a_column_that_is_empty_anyway(expr):
    sources = _sources()
    sources["customers"]["columns"][2]["expr"] = expr
    sql = make_engine(sources).query(
        {"measures": ["orders.revenue"], "dimensions": ["customers.plan"]}
    )
    assert "customers.id IS NULL" not in sql.sql
