"""Execute one measure that combines aggregates of two joined sources."""

import sqlite3

import pytest
from conftest import make_engine


PER_NOTE = "sum(orders.amount) + count(notes.id)"


def _source(name: str, columns: list[str], **extra) -> dict:
    return {
        "name": name,
        "table": name,
        "grain": ["id"],
        "columns": [{"name": c, "type": "number"} for c in columns],
        **extra,
    }


def _join(to: str, on: str, relationship: str = "many_to_one") -> list[dict]:
    return [{"to": to, "on": on, "relationship": relationship}]


SOURCES = {
    "customers": _source("customers", ["id", "region"]),
    "orders": _source(
        "orders",
        ["id", "customer_id", "amount"],
        joins=_join("customers", "customer_id = customers.id"),
        measures=[{"name": "combined", "expr": PER_NOTE}],
    ),
    "notes": _source(
        "notes",
        ["id", "order_id"],
        joins=_join("orders", "order_id = orders.id"),
    ),
    "invoices": _source(
        "invoices",
        ["id", "total"],
        joins=_join("orders", "id = orders.id", "one_to_one"),
    ),
}


@pytest.fixture
def run():
    db = sqlite3.connect(":memory:")
    db.executescript("""
        create table customers (id, region);
        insert into customers values (1, 7), (2, 8);
        create table orders (id, customer_id, amount);
        insert into orders values (1, 1, 10), (2, 1, 20), (3, 2, 30);
        create table notes (id, order_id);
        insert into notes values (1, 1), (2, 1), (3, 1), (4, 3);
        create table invoices (id, total);
        insert into invoices values (1, 11), (2, 22), (3, 33);
    """)
    engine = make_engine(SOURCES, dialect="sqlite")

    def execute(**query) -> list[dict]:
        cursor = db.execute(engine.query(query).sql)
        names = [column[0] for column in cursor.description]
        return [dict(zip(names, row)) for row in cursor]

    return execute


def test_rows_of_one_source_are_not_repeated_by_the_other(run):
    rows = run(measures=[{"name": "r", "expr": PER_NOTE}])
    assert [row["r"] for row in rows] == [64]


def test_measure_per_dimension(run):
    rows = run(
        measures=[{"name": "r", "expr": PER_NOTE}],
        dimensions=["customers.region"],
        filters=["r > 31"],
    )
    assert [(row["region"], row["r"]) for row in rows] == [(7, 33)]


def test_order_by_the_requested_expression(run):
    rows = run(
        measures=[PER_NOTE],
        dimensions=["customers.region"],
        order_by=[{"field": PER_NOTE, "direction": "asc"}],
    )
    assert [row["region"] for row in rows] == [8, 7]


@pytest.mark.parametrize("field", ["orders.combined", PER_NOTE])
def test_filter_on_a_predefined_measure(run, field):
    rows = run(
        measures=["orders.combined"],
        dimensions=["customers.region"],
        filters=[f"{field} > 31"],
    )
    assert [(row["region"], row["combined"]) for row in rows] == [(7, 33)]


def test_requested_measure_is_reused(run):
    rows = run(measures=["SUM(orders.amount)", {"name": "r", "expr": PER_NOTE}])
    assert rows == [{"sum_orders_amount": 60, "count_notes_id": 4, "r": 64}]


def test_name_of_another_measure_is_not_taken(run):
    rows = run(
        measures=[
            {"name": "sum_orders_amount", "expr": "max(orders.amount)"},
            {"name": "r", "expr": PER_NOTE},
        ]
    )
    assert rows[0]["sum_orders_amount"] == 30
    assert rows[0]["r"] == 64


def test_one_to_one_sources_stay_one_measure(run):
    expr = "sum(orders.amount) + sum(invoices.total)"
    assert run(measures=[{"name": "r", "expr": expr}]) == [{"r": 126}]


def test_aggregate_over_joined_rows_stays_one_measure(run):
    expr = "sum(orders.amount * notes.id) / sum(notes.id)"
    assert run(measures=[{"name": "r", "expr": expr}]) == [{"r": 18}]


def test_aggregate_without_a_source_is_rejected(run):
    with pytest.raises(ValueError, match="ambiguous"):
        run(measures=[f"{PER_NOTE} + count(*)"])


@pytest.mark.parametrize(
    "measures",
    [
        ["sum(orders.amount)"],
        ["sum(orders.amount)", "sum(invoices.total)"],
        ["sum(invoices.total)", "sum(orders.amount)"],
    ],
)
def test_filter_that_repeats_the_rows_of_one_to_one_sources_is_rejected(run, measures):
    """Order 1 has three notes, so the join would count its amount three times."""
    with pytest.raises(ValueError, match="Filter on 'notes' requires a one_to_many"):
        run(measures=measures, filters=["notes.id > 0"])


@pytest.mark.parametrize(
    "filter_expr", ["orders.amount > 10", "invoices.total > 11", "customers.region > 0"]
)
def test_filter_on_one_to_one_sources_keeps_each_row_once(run, filter_expr):
    rows = run(
        measures=["sum(orders.amount)", "sum(invoices.total)"], filters=[filter_expr]
    )
    first = 0 if "region" in filter_expr else 1
    assert rows == [
        {
            "sum_orders_amount": 60 - 10 * first,
            "sum_invoices_total": 66 - 11 * first,
        }
    ]
