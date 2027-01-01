"""Execute queries whose measures are calculations on predefined measures."""

import sqlite3

import pytest
from conftest import make_engine

CUSTOMERS = {
    "name": "customers",
    "table": "customers",
    "grain": ["id"],
    "columns": [
        {"name": "id", "type": "number"},
        {"name": "segment", "type": "string"},
    ],
}
ORDERS = {
    "name": "orders",
    "table": "orders",
    "grain": ["id"],
    "columns": [
        {"name": "id", "type": "number"},
        {"name": "customer_id", "type": "number"},
        {"name": "amount", "type": "number"},
        {"name": "tax", "type": "number"},
    ],
    "joins": [
        {
            "to": "customers",
            "on": "customer_id = customers.id",
            "relationship": "many_to_one",
        }
    ],
    "measures": [
        {"name": "revenue", "expr": "sum(amount)"},
        {"name": "rows", "expr": "count(id)"},
        {"name": "average", "expr": "revenue / rows"},
        {"name": "large", "expr": "sum(amount)", "filter": "amount > 40"},
        {"name": "tax", "expr": "sum(tax)"},
    ],
}
NOTES = {
    "name": "notes",
    "table": "notes",
    "grain": ["id"],
    "columns": [
        {"name": "id", "type": "number"},
        {"name": "order_id", "type": "number"},
    ],
    "joins": [
        {"to": "orders", "on": "order_id = orders.id", "relationship": "many_to_one"}
    ],
    "measures": [{"name": "written", "expr": "count(id)"}],
}


@pytest.fixture
def run():
    engine = make_engine(
        {"customers": CUSTOMERS, "orders": ORDERS, "notes": NOTES}, dialect="sqlite"
    )
    db = sqlite3.connect(":memory:")
    db.executescript(
        """
        CREATE TABLE customers (id, segment);
        CREATE TABLE orders (id, customer_id, amount, tax);
        CREATE TABLE notes (id, order_id);
        INSERT INTO customers VALUES (1, 'Pro'), (2, 'Team');
        INSERT INTO orders VALUES (1, 1, 100, 10), (2, 1, 50, 5), (3, 2, 30, 3);
        INSERT INTO notes VALUES (1, 1), (2, 1), (3, 3);
        """
    )

    def execute(*measures, **query) -> list[dict]:
        cursor = db.execute(engine.query({"measures": list(measures), **query}).sql)
        names = [c[0] for c in cursor.description]
        return [dict(zip(names, row)) for row in cursor]

    yield execute
    db.close()


@pytest.mark.parametrize(
    ("expr", "expected"),
    [
        ("orders.revenue * 2", 360),
        ("2 * orders.revenue", 360),
        ("orders.revenue / 100", 1.8),
        ("-orders.revenue", -180),
        ("round(orders.average, 0) + 1", 61),
        ("orders.average * 2", 120),
        ("orders.large - 50", 100),
        ("orders.revenue / orders.rows", 60),
        ("orders.revenue / notes.written", 60),
        ("orders.revenue - sum(orders.tax)", 162),
        ("orders.revenue / count(notes.id)", 60),
        ("orders.revenue / count(*)", 60),
        ("orders.tax * 2", 36),
    ],
)
def test_calculation_on_measures(run, expr, expected):
    assert list(run(expr)[0].values())[-1] == expected
    assert run({"expr": expr, "name": "result"})[0]["result"] == expected


@pytest.mark.parametrize("expr", ["orders.revenue", "(orders.revenue)", "revenue"])
def test_plain_name_stays_the_predefined_measure(run, expr):
    assert run(expr) == [{"revenue": 180}]


def test_measure_next_to_calculations_on_it(run):
    assert run(
        "orders.revenue", "orders.revenue * 2", "orders.revenue", "orders.revenue / 2"
    ) == [{"revenue": 180, "orders_revenue_2": 360, "orders_revenue_2_2": 90}]


def test_mixed_calculation_next_to_another_source(run):
    row = run("orders.revenue - sum(orders.tax)", "notes.written")[0]
    assert row["orders_revenue_sum_orders_tax"] == 162
    assert row["written"] == 3


def test_count_without_a_clear_source_is_rejected(run):
    with pytest.raises(ValueError, match="multiple sources: notes, orders"):
        run("orders.revenue / notes.written + count(*)")


def test_sort_and_filter_by_calculation(run):
    expr = "orders.revenue * 2"
    rows = run(
        expr,
        dimensions=["customers.segment"],
        order_by=[{"field": expr, "direction": "asc"}],
    )
    assert [row["orders_revenue_2"] for row in rows] == [60, 300]

    rows = run(expr, dimensions=["customers.segment"], filters=[f"{expr} > 100"])
    assert [row["segment"] for row in rows] == ["Pro"]


def test_policy_rejects_calculation():
    engine = make_engine({"customers": CUSTOMERS, "orders": ORDERS})
    with pytest.raises(ValueError, match=r"not allowed: 'orders\.revenue \* 2'"):
        engine.query(
            {"measures": ["orders.revenue * 2"], "predefined_measures_only": True}
        )


@pytest.mark.parametrize("measure", ["orders.id * 2", {"expr": "orders.id * 2"}])
def test_calculation_without_aggregate_is_rejected(run, measure):
    with pytest.raises(ValueError, match="has no aggregate function"):
        run(measure)


def test_unknown_function_reaches_the_warehouse():
    engine = make_engine({"customers": CUSTOMERS, "orders": ORDERS})
    sql = engine.query({"measures": ["my_aggregate(orders.amount)"]}).sql
    assert "my_aggregate(orders.amount)" in sql.lower()
