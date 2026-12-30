"""Execute totals of rows whose parent is missing, next to measures that read the parent."""

import sqlite3

import pytest
from conftest import make_engine

CUSTOMER = {
    "to": "customers",
    "on": "customer_id = customers.id",
    "relationship": "many_to_one",
}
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
            {"name": c, "type": "string"}
            for c in ("id", "customer_id", "status", "amount")
        ],
        "joins": [CUSTOMER],
        "measures": [
            {"name": "revenue", "expr": "sum(amount)"},
            {
                "name": "pro_revenue",
                "expr": "sum(amount)",
                "filter": "customers.plan = 'Pro'",
            },
        ],
    },
    "tickets": {
        "name": "tickets",
        "table": "tickets",
        "grain": ["id"],
        "columns": [{"name": c, "type": "string"} for c in ("id", "customer_id")],
        "joins": [CUSTOMER],
    },
}
BOTH = ["orders.revenue", "orders.pro_revenue"]
TICKETS = "count(tickets.id)"


@pytest.fixture
def run():
    db = sqlite3.connect(":memory:")
    db.executescript("""
        create table customers (id, plan);
        insert into customers values (1, 'Pro'), (2, null);
        create table orders (id, customer_id, status, amount);
        insert into orders values
            (1, 1, 'open', 10), (2, 2, 'open', 200), (3, null, 'open', 3000);
        create table tickets (id, customer_id);
        insert into tickets values (1, 1);
    """)
    engine = make_engine(SOURCES, dialect="sqlite")

    def execute(measures: list[str], **query) -> list[tuple]:
        return list(db.execute(engine.query({"measures": measures, **query}).sql))

    return execute


@pytest.mark.parametrize("include_empty", [True, False])
def test_filter_of_one_measure_keeps_the_rows_of_another(run, include_empty):
    options = {"include_empty": include_empty}
    assert run(BOTH, **options) == [(3210, 10)]
    assert run([*BOTH, TICKETS], **options) == [(3210, 10, 1)]
    by_status = options | {"dimensions": ["orders.status"]}
    assert run(BOTH, **by_status) == [("open", 3210, 10)]


@pytest.mark.parametrize("include_empty", [True, False])
@pytest.mark.parametrize("measures", [["orders.revenue"], ["orders.revenue", TICKETS]])
def test_filter_on_a_missing_value_finds_rows_without_a_parent(
    run, measures, include_empty
):
    filters = ["customers.plan is null"]
    rows = run(measures, filters=filters, include_empty=include_empty)
    assert rows[0][0] == 3200


def test_clickhouse_reads_unmatched_rows_as_null_with_several_facts():
    engine = make_engine(SOURCES, dialect="clickhouse")
    sql = engine.query({"measures": [*BOTH, TICKETS]}).sql
    assert sql.endswith("SETTINGS join_use_nulls = 1")
    sql = engine.query({"measures": ["orders.revenue", TICKETS]}).sql
    assert "SETTINGS" not in sql
