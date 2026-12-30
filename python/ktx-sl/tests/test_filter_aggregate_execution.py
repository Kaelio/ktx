"""Execute filters that write out an aggregate next to measures of several sources."""

import sqlite3

import pytest
from conftest import make_engine


def _source(name: str, columns: list[str], **extra) -> dict:
    return {
        "name": name,
        "table": name,
        "grain": ["id"],
        "columns": [{"name": c, "type": "string"} for c in columns],
        **extra,
    }


CUSTOMER = [
    {
        "to": "customers",
        "on": "customer_id = customers.id",
        "relationship": "many_to_one",
    }
]
SOURCES = {
    "customers": _source("customers", ["id", "plan"]),
    "orders": _source(
        "orders",
        ["id", "customer_id", "amount", "status"],
        joins=CUSTOMER,
        measures=[
            {"name": "revenue", "expr": "sum(amount)"},
            {"name": "paid", "expr": "sum(amount)", "filter": "status = 'paid'"},
        ],
        segments=[{"name": "open", "expr": "status = 'open'"}],
    ),
    "tickets": _source(
        "tickets",
        ["id", "customer_id"],
        joins=CUSTOMER,
        measures=[{"name": "tickets", "expr": "count(id)"}],
    ),
}
TICKETS = "tickets.tickets"


@pytest.fixture
def run():
    db = sqlite3.connect(":memory:")
    db.executescript("""
        create table customers (id, plan);
        insert into customers values (1, 'Pro'), (2, 'Team');
        create table orders (id, customer_id, amount, status);
        insert into orders
        values (1, 1, 1000, 'paid'), (2, 1, 500, 'open'), (3, 2, 800, 'paid');
        create table tickets (id, customer_id);
        insert into tickets values (1, 1), (2, 2), (3, 2);
    """)
    engine = make_engine(SOURCES, dialect="sqlite")

    def execute(measures: list[str], filter_sql: str, **query) -> list[dict]:
        query |= {"measures": measures, "filters": [filter_sql]}
        cursor = db.execute(
            engine.query({"dimensions": ["customers.plan"], **query}).sql
        )
        names = [column[0] for column in cursor.description]
        return [dict(zip(names, row)) for row in cursor]

    return execute


@pytest.mark.parametrize(
    "measures",
    [
        ["orders.paid"],
        ["orders.paid", TICKETS],
        [TICKETS, "orders.paid"],
        ["orders.revenue", "orders.paid", TICKETS],
        ["orders.paid", "orders.revenue", TICKETS],
    ],
)
def test_filter_on_a_total_ignores_the_filter_of_a_measure(run, measures):
    assert [r["plan"] for r in run(measures, "sum(orders.amount) > 1200")] == ["Pro"]
    assert run(measures, "sum(orders.amount) > 1600") == []


def test_the_total_is_not_added_to_the_result(run):
    assert run(["orders.paid", TICKETS], "sum(orders.amount) > 1200") == [
        {"plan": "Pro", "paid": 1000, "tickets": 1}
    ]


@pytest.mark.parametrize(
    "filter_sql",
    [
        "max(orders.amount) < 900",
        "sum(orders.amount) - max(orders.amount) = 0",
        "coalesce(sum(orders.amount), 0) < 1200",
        "count(distinct orders.id) = 1",
        "count(orders.id) filter (where orders.status = 'open') = 0",
    ],
)
def test_filter_on_an_aggregate_no_measure_has(run, filter_sql):
    assert [r["plan"] for r in run(["orders.paid", TICKETS], filter_sql)] == ["Team"]


def test_filter_on_a_measure_by_name_keeps_its_filter(run):
    measures = ["orders.paid", TICKETS]
    assert run(measures, "orders.paid > 1200") == []
    assert [r["plan"] for r in run(measures, "orders.paid > 900")] == ["Pro"]


@pytest.mark.parametrize("measures", [["orders.revenue"], ["orders.revenue", TICKETS]])
def test_a_segment_does_not_change_the_total(run, measures):
    rows = run(measures, "sum(orders.amount) > 1200", segments=["orders.open"])
    assert [(r["plan"], r["revenue"]) for r in rows] == [("Pro", 500)]
