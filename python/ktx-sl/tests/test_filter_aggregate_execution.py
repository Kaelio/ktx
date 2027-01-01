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
    "invoices": _source(
        "invoices",
        ["id", "order_id", "total"],
        joins=[
            {
                "to": "orders",
                "on": "order_id = orders.id",
                "relationship": "one_to_one",
            }
        ],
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
        create table invoices (id, order_id, total);
        insert into invoices values (11, 1, 1100), (12, 2, 550), (13, 3, 880);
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
        "max(invoices.total) < 1000",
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


def test_totals_that_differ_in_a_text_value_are_not_the_same(run):
    total = "sum(case when orders.status = '{}' then 1 else 0 end)"
    rows = run([total.format("PAID"), TICKETS], f"{total.format('paid')} = 1")
    assert [r["plan"] for r in rows] == ["Pro", "Team"]


@pytest.mark.parametrize(
    ("measure", "filter_sql", "plans"),
    [
        # Pro has one customer, who has two orders.
        ("orders.revenue", "count(customers.id) = 1", ["Pro", "Team"]),
        ("orders.revenue", "max(customers.id) = 1", ["Pro"]),
        ("orders.revenue", "count(tickets.id) = 2", ["Team"]),
        ("count(customers.id)", "sum(orders.amount) > 1000", ["Pro"]),
    ],
)
def test_total_of_another_table_is_computed_on_its_own_rows(
    run, measure, filter_sql, plans
):
    assert [r["plan"] for r in run([measure], filter_sql)] == plans


def test_total_without_measures(run):
    assert run([], "count(orders.id) > 1") == [{"plan": "Pro"}]


def test_count_star_next_to_two_tables_is_ambiguous(run):
    with pytest.raises(ValueError, match="ambiguous.*orders, tickets"):
        run(["orders.revenue", TICKETS], "count(*) > 1")


def test_ratio_of_a_group_without_rows_does_not_divide_by_zero():
    query = {
        "measures": ["orders.revenue", TICKETS],
        "dimensions": ["customers.plan"],
        "filters": ["sum(orders.amount) / count(orders.id) > 1"],
    }
    sql = make_engine(SOURCES).query(query).sql
    assert "NULLIF(COALESCE(merged_facts_1.ktx_filter, 0), 0)" in sql


@pytest.mark.parametrize(
    "filter_sql",
    [
        "sum(orders.amount) > (select max(tickets.id) * 400 from tickets)",
        "sum(orders.amount) > (select max(t.id) * 400 from customers join tickets t)",
        "orders.id in (select tickets.id from tickets where tickets.id < 3)",
        "exists (select 1 from tickets t where t.id = orders.id and t.id < 3)",
    ],
)
def test_tables_of_a_subquery_are_not_joined(run, filter_sql):
    assert run(["orders.revenue"], filter_sql) == [{"plan": "Pro", "revenue": 1500}]
