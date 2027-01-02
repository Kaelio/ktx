"""Ratios without a value, in queries that also read another source."""

import sqlite3

import pytest

from .conftest import make_engine


def _source(name, columns, measures=(), joins=("customers",)):
    return {
        "name": name,
        "table": name,
        "grain": ["id"],
        "columns": [{"name": c, "type": "number"} for c in ["id", *columns]],
        "joins": [
            {"to": to, "on": f"customer_id = {to}.id", "relationship": "many_to_one"}
            for to in joins
        ],
        "measures": [{"name": n, "expr": e, **extra} for n, e, extra in measures],
    }


PAID = {"filter": "paid = 1"}
SOURCES = {
    "orders": _source(
        "orders",
        ["customer_id", "amount", "paid"],
        [
            ("revenue", "sum(amount)", {}),
            ("order_count", "count(id)", {}),
            ("smallest", "min(amount)", {}),
            ("paid_revenue", "revenue", PAID),
            ("paid_count", "count(id)", PAID),
            ("paid_average", "revenue / order_count", PAID),
            ("per_paid_order", "sum(amount) / paid_count", {}),
            ("above_smallest", "sum(amount) - smallest", PAID),
            ("average", "revenue / order_count", {}),
            ("average_twice", "average * 2", {}),
            ("combined", "paid_revenue + average_twice", {}),
        ],
    ),
    "tickets": _source("tickets", ["customer_id"], [("ticket_count", "count(id)", {})]),
    "customers": _source("customers", [], joins=()),
}


@pytest.fixture
def run():
    """Each customer's value of a measure. Customer 2 has no paid orders."""
    db = sqlite3.connect(":memory:")
    db.executescript("""
        create table customers (id);
        create table orders (id, customer_id, amount, paid);
        create table tickets (id, customer_id);
        insert into customers values (1), (2);
        insert into orders values (1, 1, 30.0, 1), (2, 1, 40.0, 1), (3, 2, 90.0, 0);
        insert into tickets values (1, 1), (2, 2), (3, 2);
    """)
    engine = make_engine(SOURCES, dialect="sqlite")

    def execute(measure, filters=(), others=("tickets.ticket_count",)):
        query = {
            "measures": [measure, *others],
            "dimensions": ["customers.id"],
            "filters": list(filters),
        }
        cursor = db.execute(engine.query(query).sql)
        names = [column[0] for column in cursor.description]
        name = measure["name"] if isinstance(measure, dict) else measure.split(".")[1]
        value = names.index(name)
        return {row[names.index("id")]: row[value] for row in cursor}

    return execute


@pytest.mark.parametrize(
    ("measure", "first"),
    [("paid_average", 35), ("per_paid_order", 35), ("above_smallest", 40)],
)
def test_empty_ratio_is_not_0(run, measure, first):
    assert run(f"orders.{measure}") == {1: first, 2: None}
    assert run(f"orders.{measure}", [f"orders.{measure} < 50"]) == {1: first}
    score = {"name": "score", "expr": f"tickets.ticket_count + orders.{measure}"}
    assert run(score) == {1: first + 1, 2: None}


def test_empty_total_is_still_0(run):
    assert run("orders.paid_revenue", ["orders.paid_revenue < 50"]) == {2: None}
    score = {"name": "score", "expr": "tickets.ticket_count + orders.paid_revenue"}
    assert run(score) == {1: 71, 2: 2}


def test_measure_does_not_depend_on_the_others_in_the_query(run):
    alone = run("orders.combined", others=())
    assert alone == {1: 140, 2: None}
    assert run("orders.combined") == alone
