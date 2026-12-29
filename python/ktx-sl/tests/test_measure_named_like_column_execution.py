"""Execute measures over a column that shares its name with another measure."""

import sqlite3

import pytest
from conftest import make_engine


@pytest.fixture
def run():
    orders = {
        "name": "orders",
        "table": "orders",
        "grain": ["id"],
        "columns": [
            {"name": "id", "type": "number"},
            {"name": "amount", "type": "number"},
        ],
        "measures": [
            {"name": "amount", "expr": "sum(amount)"},
            {"name": "average", "expr": "avg(amount)"},
            {"name": "large", "expr": "sum(amount)", "filter": "amount > 40"},
            {"name": "per_order", "expr": "amount / count(amount)"},
            {"name": "double", "expr": "amount * 2"},
        ],
    }
    engine = make_engine({"orders": orders}, dialect="sqlite")
    db = sqlite3.connect(":memory:")
    db.execute("CREATE TABLE orders (id, amount)")
    db.executemany("INSERT INTO orders VALUES (?, ?)", [(1, 100), (2, 50), (3, 30)])

    def execute(*measures) -> dict:
        cursor = db.execute(engine.query({"measures": list(measures)}).sql)
        return dict(zip([c[0] for c in cursor.description], cursor.fetchone()))

    yield execute
    db.close()


@pytest.mark.parametrize(
    ("measure", "expected"),
    [
        ("orders.average", {"average": 60}),
        ("orders.large", {"large": 150}),
        (
            "orders.per_order",
            {"amount": 180, "count_orders_amount": 3, "per_order": 60},
        ),
        ("orders.double", {"amount": 180, "double": 360}),
        ("orders.average * 2", {"average": 60, "orders_average_2": 120}),
    ],
)
def test_aggregate_reads_the_column(run, measure, expected):
    assert run(measure) == expected


def test_measure_and_column_in_one_query(run):
    assert run("orders.amount", "orders.average") == {"amount": 180, "average": 60}
