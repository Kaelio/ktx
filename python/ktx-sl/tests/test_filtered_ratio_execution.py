"""Execute measures that filter other measures, such as `revenue / rows` for paid orders."""

import sqlite3

import pytest
from conftest import make_engine

CUSTOMERS = {
    "name": "customers",
    "table": "customers",
    "grain": ["id"],
    "columns": [
        {"name": "id", "type": "number"},
        {"name": "region", "type": "string"},
    ],
    "measures": [{"name": "customer_count", "expr": "count(id)"}],
}

ORDERS = {
    "name": "orders",
    "table": "orders",
    "grain": ["id"],
    "columns": [
        {"name": "id", "type": "number"},
        {"name": "customer_id", "type": "number"},
        {"name": "amount", "type": "number"},
        {"name": "status", "type": "string"},
    ],
    "joins": [
        {
            "to": "customers",
            "on": "customer_id = customers.id",
            "relationship": "many_to_one",
        }
    ],
    "segments": [
        {"name": "paid", "expr": "status = 'paid'"},
        {"name": "large", "expr": "amount >= 50"},
    ],
    "measures": [
        {"name": "revenue", "expr": "sum(amount)"},
        {"name": "rows", "expr": "count(id)"},
        {"name": "large_rows", "expr": "count(id)", "filter": "amount >= 50"},
        {"name": "average", "expr": "revenue / rows"},
        {"name": "paid_average", "expr": "revenue / rows", "filter": "status = 'paid'"},
        {"name": "paid_average_segment", "expr": "average", "segments": ["paid"]},
        {"name": "paid_average_doubled", "expr": "paid_average * 2"},
        {"name": "large_paid_average", "expr": "paid_average", "segments": ["large"]},
        {
            "name": "paid_large_share",
            "expr": "1.0 * large_rows / rows",
            "filter": "status = 'paid'",
        },
        {"name": "eu_average", "expr": "revenue / rows", "filter": "region = 'eu'"},
        {"name": "sum_per_row", "expr": "sum(amount) / rows"},
        {
            "name": "paid_per_row",
            "expr": "count(id) * 1.0 / rows",
            "segments": ["paid"],
        },
    ],
}


@pytest.fixture
def run():
    engine = make_engine({"customers": CUSTOMERS, "orders": ORDERS}, dialect="sqlite")
    db = sqlite3.connect(":memory:")
    db.execute("CREATE TABLE customers (id, region)")
    db.executemany("INSERT INTO customers VALUES (?, ?)", [(1, "eu"), (2, "us")])
    db.execute("CREATE TABLE orders (id, customer_id, amount REAL, status)")
    db.executemany(
        "INSERT INTO orders VALUES (?, ?, ?, ?)",
        [
            (1, 1, 100, "paid"),
            (2, 1, 20, "paid"),
            (3, 1, 90, "refunded"),
            (4, 2, 30, "refunded"),
            (5, 2, 10, None),
        ],
    )

    def execute(*measures, column, **query):
        dimensions = ["customers.region"]
        result = engine.query(
            {"measures": list(measures), "dimensions": dimensions, **query}
        )
        cursor = db.execute(result.sql)
        value = [c[0] for c in cursor.description].index(column)
        return {row[0]: row[value] for row in cursor}

    yield execute
    db.close()


@pytest.mark.parametrize("other", [[], ["customers.customer_count"]])
@pytest.mark.parametrize(
    ("measure", "eu", "us"),
    [
        ("average", 70, 20),
        ("paid_average", 60, None),
        ("paid_average_segment", 60, None),
        ("paid_average_doubled", 120, None),
        ("large_paid_average", 100, None),
        ("paid_large_share", 0.5, None),
        ("eu_average", 70, None),
        ("sum_per_row", 70, 20),
        ("paid_per_row", 1, None),
    ],
)
def test_filter_reaches_the_measures_it_is_built_from(run, measure, eu, us, other):
    # A second source makes the engine aggregate each source on its own first.
    result = run(f"orders.{measure}", *other, column=measure)
    assert result == {"eu": eu, "us": us}


def test_measures_it_is_built_from_keep_their_own_value(run):
    assert run("orders.paid_average", "orders.rows", column="rows") == {
        "eu": 3,
        "us": 2,
    }


@pytest.mark.parametrize("other", [[], ["customers.customer_count"]])
def test_query_segment_reaches_an_aggregate_next_to_a_measure(run, other):
    query = {"column": "sum_per_row", "segments": ["orders.large"]}
    assert run("orders.sum_per_row", *other, **query) == {"eu": 95, "us": None}


@pytest.mark.parametrize("other", [[], ["customers.customer_count"]])
def test_query_can_filter_on_a_filtered_ratio(run, other):
    query = {"column": "paid_average", "filters": ["orders.paid_average >= 60"]}
    assert run("orders.paid_average", *other, **query) == {"eu": 60}


@pytest.mark.parametrize("dialect", ["postgres", "mysql", "clickhouse"])
def test_no_matching_rows_is_not_a_division_by_zero(dialect):
    engine = make_engine({"customers": CUSTOMERS, "orders": ORDERS}, dialect=dialect)
    sql = engine.query({"measures": ["orders.paid_average"]}).sql
    case = "case when orders.status = 'paid' then orders.{} end"
    divisor = f"/ nullif(count({case.format('id')}), 0) as paid_average"
    assert divisor in " ".join(sql.lower().split())
