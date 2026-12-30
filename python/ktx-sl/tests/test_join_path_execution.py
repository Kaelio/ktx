"""Execute queries on a model where a dimension can be reached in two ways."""

import sqlite3

import pytest
from conftest import make_engine


def _source(name: str, columns: list[str], joins: dict[str, str]) -> dict:
    return {
        "name": name,
        "table": name,
        "grain": ["id"],
        "columns": [{"name": c, "type": "string"} for c in columns],
        "joins": [
            {"to": to, "on": f"{key} = {to}.id", "relationship": "many_to_one"}
            for to, key in joins.items()
        ],
    }


@pytest.fixture
def run():
    db = sqlite3.connect(":memory:")
    db.executescript("""
        create table products (id, category);
        insert into products values (1, 'shoes'), (2, 'hats');
        create table customers (id, plan, favorite_id);
        insert into customers values (1, 'Pro', 1), (2, 'Team', 1), (3, 'Free', 2);
        create table orders (id, customer_id, product_id, amount);
        insert into orders values (1, 1, 2, 10), (2, 1, 1, 200), (3, 2, 2, 3000);
        create table tickets (id, customer_id);
        insert into tickets values (1, 1), (2, 3), (3, 3);
    """)
    engine = make_engine(
        {
            "products": _source("products", ["id", "category"], {}),
            "customers": _source(
                "customers",
                ["id", "plan", "favorite_id"],
                {"products": "favorite_id"},
            ),
            "orders": _source(
                "orders",
                ["id", "customer_id", "product_id", "amount"],
                {"customers": "customer_id", "products": "product_id"},
            ),
            "tickets": _source(
                "tickets", ["id", "customer_id"], {"customers": "customer_id"}
            ),
        },
        dialect="sqlite",
    )

    def execute(measures: list[str], dimensions: list[str], **query) -> set[tuple]:
        query |= {"measures": measures, "dimensions": dimensions}
        return set(db.execute(engine.query(query).sql))

    return execute


REVENUE = "sum(orders.amount)"


def test_orders_are_grouped_by_the_product_that_was_ordered(run):
    by_plan = ["customers.plan", "products.category"]
    expected = {("Pro", "hats", 10), ("Pro", "shoes", 200), ("Team", "hats", 3000)}
    assert run([REVENUE], by_plan, include_empty=False) == expected
    assert run([REVENUE], by_plan) == {*expected, ("Free", None, None)}
    assert run([REVENUE], by_plan[::-1]) == {(b, a, n) for a, b, n in expected}


def test_orders_are_filtered_by_the_product_that_was_ordered(run):
    rows = run([REVENUE], ["customers.plan"], filters=["products.category = 'hats'"])
    assert rows == {("Pro", 10), ("Team", 3000)}


def test_each_measure_is_joined_from_its_own_table(run):
    # Tickets have no product, so they are grouped by the customer's favorite.
    rows = run([REVENUE, "count(tickets.id)"], ["products.category"])
    assert rows == {("shoes", 200, 1), ("hats", 3010, 2)}
    rows = run(["count(tickets.id)", REVENUE], ["products.category"])
    assert rows == {("shoes", 1, 200), ("hats", 2, 3010)}
