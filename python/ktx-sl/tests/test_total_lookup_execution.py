"""Execute sorting and filters that write out a total instead of naming a measure."""

import sqlite3

import pytest
from conftest import make_engine

SOURCES = {
    "customers": {
        "name": "customers",
        "table": "customers",
        "grain": ["id"],
        "columns": [{"name": c, "type": "string"} for c in ("id", "plan")],
    },
    "orders": {
        "name": "orders",
        "table": "orders",
        "grain": ["id"],
        "columns": [
            *({"name": c, "type": "string"} for c in ("id", "customer_id", "status")),
            {"name": "amount", "type": "number"},
            {"name": "fee", "type": "number"},
            {"name": "net", "type": "number", "expr": "amount - fee"},
        ],
        "joins": [
            {
                "to": "customers",
                "on": "customer_id = customers.id",
                "relationship": "many_to_one",
            }
        ],
        "measures": [
            {"name": "in_euros", "expr": "sum(amount) / 100"},
            {"name": "paid", "expr": "sum(amount)", "filter": "status = 'paid'"},
            {"name": "fee", "expr": "sum(fee)"},
        ],
    },
}
SOURCES["tickets"] = {
    "name": "tickets",
    "table": "tickets",
    "grain": ["id"],
    "columns": [{"name": c, "type": "number"} for c in ("id", "customer_id", "hours")],
    "joins": SOURCES["orders"]["joins"],
    "measures": [{"name": "per_ticket", "expr": "sum(hours) / count(id)"}],
}


@pytest.fixture
def run():
    db = sqlite3.connect(":memory:")
    db.executescript("""
        create table customers (id, plan);
        insert into customers values (1, 'Pro'), (2, 'Team'), (3, 'Free');
        create table orders (id, customer_id, status, amount, fee);
        insert into orders values
            (1, 1, 'paid', 300, 1), (2, 1, 'paid', 100, 1),
            (3, 2, 'paid', 50, 40), (4, 2, 'open', 900, 40);
        create table tickets (id, customer_id, hours);
        insert into tickets values (1, 1, 2), (2, 1, 4), (3, 3, 9);
    """)
    engine = make_engine(SOURCES, dialect="sqlite")

    def execute(measures: list[str], **query) -> list[str]:
        query |= {"measures": measures, "dimensions": ["customers.plan"]}
        return [row[0] for row in db.execute(engine.query(query).sql)]

    return execute


def test_sorting_by_a_total_ignores_a_filtered_measure(run):
    order_by = [{"field": "sum(orders.amount)", "direction": "desc"}]
    measures = ["orders.paid", "sum(orders.amount)"]
    assert run(measures, order_by=order_by, limit=1) == ["Team"]
    with pytest.raises(ValueError, match="not a recognized measure"):
        run(["orders.paid"], order_by=order_by)


def test_filter_on_count_star_skips_the_row_of_a_group_without_orders(run):
    assert run(["orders.paid"], filters=["count(*) = 1"]) == []
    assert run(["orders.paid"], filters=["count(*) = 0"]) == ["Free"]


@pytest.mark.parametrize(
    ("measures", "filter_sql", "plans"),
    [
        (["sum(orders.net)"], "sum(orders.net) > 500", ["Team"]),
        (["orders.paid"], "sum(orders.net) > 500", ["Team"]),
        (["orders.fee", "max(orders.fee)"], "max(orders.fee) > 5", ["Team"]),
        (
            ["count(orders.id)"],
            "count(orders.id) >= (select count(orders.id) / 2 from orders)",
            ["Pro", "Team"],
        ),
    ],
)
def test_filter_on_a_total_of_a_computed_or_shared_name(
    run, measures, filter_sql, plans
):
    assert run(measures, filters=[filter_sql]) == plans


@pytest.mark.parametrize(
    ("measures", "filter_sql", "plans"),
    [
        (["avg(tickets.hours)"], "avg(tickets.hours) < 5", ["Pro"]),
        (["tickets.per_ticket"], "tickets.per_ticket < 5", ["Pro"]),
        ([], "min(tickets.hours) < 5", ["Pro"]),
        (["count(tickets.id)"], "count(tickets.id) < 1", ["Team"]),
        (["count(tickets.id)"], "orders.in_euros < 1", ["Free"]),
    ],
)
def test_average_of_a_group_without_rows_is_not_zero(run, measures, filter_sql, plans):
    assert run(["orders.paid", *measures], filters=[filter_sql]) == plans


def test_calculation_with_the_average_of_a_group_without_rows_is_empty():
    engine = make_engine(SOURCES)
    a, b = {"name": "a", "expr": "avg(tickets.hours)"}, "orders.in_euros"
    query = {"measures": [b, a, {"name": "c", "expr": f"{b} - a"}]}
    sql = engine.query(query).sql
    assert "COALESCE(merged_facts.in_euros, 0) - merged_facts.a AS c" in sql


def test_dividing_by_an_average_of_zero_is_empty():
    engine = make_engine(SOURCES)
    a, b = {"name": "a", "expr": "avg(tickets.hours)"}, "orders.in_euros"
    query = {"measures": [b, a, {"name": "c", "expr": f"{b} / a"}]}
    assert "/ NULLIF(merged_facts.a, 0) AS c" in engine.query(query).sql
