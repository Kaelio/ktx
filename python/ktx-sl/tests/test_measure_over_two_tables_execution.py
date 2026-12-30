"""Execute aggregates that read a row together with its parent, such as qty * rate."""

import sqlite3

import pytest
from conftest import make_engine


def _source(name: str, columns: list[str], joined: bool = True) -> dict:
    return {
        "name": name,
        "table": name,
        "grain": ["id"],
        "columns": [{"name": c, "type": "string"} for c in columns],
        "joins": [
            {
                "to": "customers",
                "on": "customer_id = customers.id",
                "relationship": "many_to_one",
            }
        ]
        if joined
        else [],
        "measures": [{"name": "n", "expr": "count(*)"}],
    }


@pytest.fixture
def ask():
    db = sqlite3.connect(":memory:")
    db.executescript("""
        create table customers (id, rate, region);
        insert into customers values (1, 2, 'north'), (2, 3, 'south'), (3, 5, 'south');
        create table orders (id, customer_id, qty, kind);
        insert into orders values
            (1, 1, 10, 'web'), (2, 1, 20, 'shop'), (3, 2, 100, 'web');
        create table tickets (id, customer_id, hours);
        insert into tickets values (1, 1, 1), (2, 1, 1), (3, 3, 1);
    """)
    engine = make_engine(
        {
            "customers": _source("customers", ["id", "rate", "region"], joined=False),
            "orders": _source("orders", ["id", "customer_id", "qty", "kind"]),
            "tickets": _source("tickets", ["id", "customer_id", "hours"]),
        },
        dialect="sqlite",
    )

    def execute(*measures: str, **query) -> list[tuple]:
        return db.execute(engine.query({"measures": measures, **query}).sql).fetchall()

    return execute


VALUE = "sum(orders.qty * customers.rate)"


def test_grouped_or_filtered_by_a_column_of_the_child(ask):
    assert ask(VALUE, dimensions=["orders.kind"]) == [("shop", 40), ("web", 320)]
    assert ask(VALUE, filters=["orders.kind = 'web'"]) == [(320,)]


def test_next_to_measures_of_other_tables(ask):
    assert ask(VALUE, "customers.n", "orders.n", "tickets.n") == [(360, 3, 3, 3)]
    by_region = ask(VALUE, "customers.n", "tickets.n", dimensions=["customers.region"])
    assert by_region == [("north", 60, 1, 2), ("south", 300, 2, 1)]


def test_two_tables_without_a_common_row_are_rejected(ask):
    with pytest.raises(ValueError, match="combines columns of orders and tickets"):
        ask("sum(orders.qty * tickets.hours)")
    assert ask("max(orders.qty * tickets.hours)") == [(20,)]
