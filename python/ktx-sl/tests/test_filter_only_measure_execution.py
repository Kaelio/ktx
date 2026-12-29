"""Execute filters on predefined measures that the query doesn't request."""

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
            {"name": "customer_id", "type": "number"},
            {"name": "amount", "type": "number"},
            {"name": "tax", "type": "number"},
        ],
        "joins": [
            {
                "to": "customers",
                "on": "orders.customer_id = customers.id",
                "relationship": "many_to_one",
            }
        ],
        "measures": [
            {"name": "revenue", "expr": "sum(amount)"},
            {"name": "order_count", "expr": "count(id)"},
            {"name": "aov", "expr": "revenue / order_count"},
            {"name": "large", "expr": "sum(amount)", "filter": "amount > 60"},
            {"name": "tax", "expr": "sum(tax)"},
        ],
    }
    customers = {
        "name": "customers",
        "table": "customers",
        "grain": ["id"],
        "columns": [
            {"name": "id", "type": "number"},
            {"name": "name", "type": "string"},
        ],
        "measures": [
            {"name": "customer_count", "expr": "count(id)"},
            {"name": "large", "expr": "count(id)"},
        ],
    }
    engine = make_engine({"orders": orders, "customers": customers}, dialect="sqlite")
    db = sqlite3.connect(":memory:")
    db.execute("CREATE TABLE customers (id, name)")
    db.execute("CREATE TABLE orders (id, customer_id, amount, tax)")
    db.executemany(
        "INSERT INTO customers VALUES (?, ?)", [(1, "A"), (2, "B"), (3, "C")]
    )
    db.executemany(
        "INSERT INTO orders VALUES (?, ?, ?, ?)",
        [(1, 1, 100, 10), (2, 1, 50, 5), (3, 2, 30, 3)],
    )

    def _run(measures: list, filters: list[str], **options) -> dict[str, dict]:
        query = {
            "measures": measures,
            "dimensions": ["customers.name"],
            "filters": filters,
            **options,
        }
        cursor = db.execute(engine.query(query).sql)
        names = [column[0] for column in cursor.description]
        rows = [dict(zip(names, row)) for row in cursor]
        return {row.pop("name"): row for row in rows}

    return _run


@pytest.mark.parametrize(
    ("measure", "filter_expr", "expected"),
    [
        (
            "orders.order_count",
            "orders.revenue > 50",
            {"A": {"order_count": 2, "revenue": 150}},
        ),
        (
            "orders.order_count",
            "revenue > 50",
            {"A": {"order_count": 2, "revenue": 150}},
        ),
        (
            "orders.order_count",
            "orders.large > 50",
            {"A": {"order_count": 2, "large": 100}},
        ),
        (
            "orders.order_count",
            "orders.aov < 50",
            {"B": {"order_count": 1, "revenue": 30, "aov": 30}},
        ),
        (
            "customers.customer_count",
            "orders.revenue > 50",
            {"A": {"customer_count": 1, "revenue": 150}},
        ),
    ],
)
def test_filter_reads_a_measure_that_is_not_requested(
    run, measure, filter_expr, expected
):
    assert run([measure], [filter_expr]) == expected


def test_filter_on_a_requested_measure_adds_no_column(run):
    assert run(["orders.revenue"], ["orders.revenue > 50"]) == {"A": {"revenue": 150}}


def test_filter_by_bare_name_reads_the_requested_measure(run):
    """`customers` has a measure named `large` too."""
    assert run(["orders.large"], ["large > 50"]) == {"A": {"large": 100}}


def test_filter_by_bare_name_reads_a_dependency_of_the_requested_measure(run):
    rows = run(["orders.aov"], ["revenue > 50"])
    assert rows == {"A": {"revenue": 150, "order_count": 2, "aov": 75}}


def test_filter_by_ambiguous_bare_name_is_rejected(run):
    with pytest.raises(ValueError, match="'large' is ambiguous"):
        run(["orders.order_count"], ["large > 50"])


def test_filter_reads_the_column_that_shares_its_name_with_a_measure(run):
    assert run(["orders.order_count"], ["orders.tax > 4"]) == {"A": {"order_count": 2}}


def test_filter_reads_a_composed_measure_by_its_name(run):
    measure = {"name": "revenue", "expr": "sum(orders.amount) * 2"}
    assert run([measure], ["revenue > 100"]) == {"A": {"revenue": 300}}


def test_filter_only_measure_is_allowed_with_predefined_measures_only(run):
    rows = run(
        ["orders.order_count"], ["orders.revenue > 50"], predefined_measures_only=True
    )
    assert rows == {"A": {"order_count": 2, "revenue": 150}}
