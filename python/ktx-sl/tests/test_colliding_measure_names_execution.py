"""Execute measures that would get the same column name."""

import sqlite3

import pytest
from conftest import make_engine


def _source(name: str) -> dict:
    return {
        "name": name,
        "table": "orders",
        "grain": ["id"],
        "columns": [
            {"name": "id", "type": "number"},
            {"name": "price", "type": "number"},
            {"name": "qty", "type": "number"},
            {"name": "city", "type": "string"},
        ],
        "measures": [
            {"name": "tokyo", "expr": "sum(qty)", "filter": "city = '東京'"},
        ],
    }


@pytest.fixture
def run():
    db = sqlite3.connect(":memory:")
    db.execute("CREATE TABLE orders (id, price, qty, city)")
    db.executemany(
        "INSERT INTO orders VALUES (?, ?, ?, ?)",
        [(1, 100, 2, "東京"), (2, 50, 3, "東京"), (3, 10, 5, "大阪")],
    )

    def execute(*measures, source="orders", **query):
        engine = make_engine({"source": _source(source)}, dialect="sqlite")
        cursor = db.execute(engine.query({"measures": list(measures), **query}).sql)
        return [column[0] for column in cursor.description], cursor.fetchone()

    yield execute
    db.close()


@pytest.mark.parametrize("source", ["orders", "order notes"])
@pytest.mark.parametrize(
    ("measures", "expected"),
    [
        (["sum({0}.price * {0}.qty)", "sum({0}.price + {0}.qty)"], (400, 170)),
        (
            [
                "count(case when {0}.price > 50 then 1 end)",
                "count(case when {0}.price < 50 then 1 end)",
                "count(case when {0}.price = 50 then 1 end)",
                "count(case when {0}.price <= 50 then 1 end)",
            ],
            (1, 1, 1, 2),
        ),
        (
            [
                "count(case when {0}.city = '東京' then 1 end)",
                "count(case when {0}.city = '大阪' then 1 end)",
            ],
            (2, 1),
        ),
    ],
)
def test_every_expression_gets_a_column(run, source, measures, expected):
    names, row = run(*(m.format(source) for m in measures), source=source)
    assert row == expected
    assert len(set(names)) == len(expected)


def test_query_name_used_twice(run):
    measures = [
        {"expr": "sum(orders.price)", "name": "x"},
        {"expr": "sum(orders.qty)", "name": "x"},
    ]
    assert run(*measures) == (["orders_x", "orders_x_2"], (160, 10))


def test_query_name_of_a_filtered_measure(run):
    names, row = run("orders.tokyo", {"expr": "sum(orders.qty)", "name": "tokyo"})
    assert (len(set(names)), row) == (2, (5, 10))


def test_numbered_name_that_is_already_used(run):
    measures = [
        {"expr": "sum(orders.price)", "name": "x"},
        {"expr": "sum(orders.qty)", "name": "x"},
        {"expr": "max(orders.qty)", "name": "orders_x_2"},
    ]
    names, row = run(*measures)
    assert dict(zip(names, row)) == {"orders_x": 160, "orders_x_3": 10, "orders_x_2": 5}


def test_same_measure_twice_is_one_column(run):
    assert run("sum(orders.qty)", "sum(orders.qty)")[1] == (10,)


def test_order_by_and_filter_find_the_second_measure(run):
    names, row = run(
        "sum(orders.price * orders.qty)",
        "sum(orders.price + orders.qty)",
        dimensions=["orders.city"],
        filters=["sum(orders.price + orders.qty) < 100"],
        order_by=[
            {"field": "sum(orders.price + orders.qty)", "direction": "desc"},
        ],
    )
    assert row == ("大阪", 50, 15)
