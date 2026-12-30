"""A measure filter must reach the values that the aggregate reads."""

import sqlite3

import pytest
from conftest import make_engine

PAID = "CASE WHEN orders.status = 'paid' THEN orders.{} END"


def _paid_sql(expr: str, dialect: str = "postgres") -> str:
    orders = {
        "name": "orders",
        "table": "orders",
        "grain": ["id"],
        "columns": [
            {"name": "id", "type": "number"},
            {"name": "amount", "type": "number"},
            {"name": "item", "type": "string"},
            {"name": "status", "type": "string"},
        ],
        "measures": [{"name": "paid", "expr": expr, "filter": "status = 'paid'"}],
    }
    engine = make_engine({"orders": orders}, dialect=dialect)
    return engine.query({"measures": ["orders.paid"]}).sql


@pytest.mark.parametrize(
    ("expr", "function", "column", "direction"),
    [
        ("median(amount)", "PERCENTILE_CONT(0.5)", "amount", ""),
        ("percentile(amount, 0.9)", "PERCENTILE_CONT(0.9)", "amount", ""),
        (
            "percentile_disc(0.5) within group (order by amount desc)",
            "PERCENTILE_DISC(0.5)",
            "amount",
            " DESC",
        ),
        ("mode() within group (order by item)", "MODE()", "item", ""),
    ],
)
def test_ordered_set_aggregate_filters_the_ordered_values(
    expr, function, column, direction
):
    ordered = PAID.format(column) + direction
    assert f"{function} WITHIN GROUP (ORDER BY {ordered}) AS paid" in _paid_sql(expr)


@pytest.mark.parametrize(
    ("expr", "dialect", "expected"),
    [
        (
            "string_agg(item, ',' order by amount)",
            "postgres",
            f"STRING_AGG({PAID.format('item')}, ',' ORDER BY orders.amount)",
        ),
        (
            "string_agg(distinct item, ',' order by item)",
            "postgres",
            f"STRING_AGG(DISTINCT {PAID.format('item')}, ',' "
            f"ORDER BY {PAID.format('item')})",
        ),
        (
            "string_agg(item, ',' order by amount)",
            "mysql",
            f"GROUP_CONCAT({PAID.format('item')} ORDER BY orders.amount SEPARATOR ',')",
        ),
        (
            "count(distinct item, amount)",
            "mysql",
            f"COUNT(DISTINCT {PAID.format('item')}, orders.amount)",
        ),
        (
            "count(distinct item, amount)",
            "clickhouse",
            f"count(DISTINCT {PAID.format('item')}, orders.amount)",
        ),
        (
            "array_agg(distinct item) within group (order by item)",
            "snowflake",
            f"ARRAY_AGG(DISTINCT {PAID.format('item')}) "
            f"WITHIN GROUP (ORDER BY {PAID.format('item')})",
        ),
        (
            "array_agg(object_construct(*)) within group (order by id)",
            "snowflake",
            "ARRAY_AGG(CASE WHEN orders.status = 'paid' THEN OBJECT_CONSTRUCT(*) END) "
            "WITHIN GROUP (ORDER BY orders.id)",
        ),
    ],
)
def test_filter_goes_inside_order_by_and_distinct(expr, dialect, expected):
    assert expected in _paid_sql(expr, dialect)


@pytest.mark.parametrize(
    ("expr", "expected"),
    [
        ("sum(distinct amount)", 70),
        ("avg(distinct amount)", 70 / 3),
        ("sum(distinct amount) / count(*)", 17.5),
        ("count(distinct item)", 3),
    ],
)
def test_filtered_distinct_aggregate_runs(expr, expected):
    db = sqlite3.connect(":memory:")
    db.execute("CREATE TABLE orders (id, amount REAL, item, status)")
    db.executemany(
        "INSERT INTO orders VALUES (?, ?, ?, ?)",
        [
            (1, 10, "a", "paid"),
            (2, 20, "b", "paid"),
            (3, 20, "b", "paid"),
            (4, 40, "c", "paid"),
            (5, 1000, "d", "cancelled"),
        ],
    )
    [(value,)] = db.execute(_paid_sql(expr, "sqlite"))
    assert value == pytest.approx(expected)


@pytest.mark.parametrize(
    ("expr", "expected"),
    [
        ("count()", "count(CASE WHEN orders.status = 'paid' THEN 1 END)"),
        ("uniqExact(item)", f"uniqExact({PAID.format('item')})"),
        ("sumIf(amount, id > 5)", f"sumIf({PAID.format('amount')}, orders.id > 5)"),
        ("topK(3)(item)", f"topK(3)({PAID.format('item')})"),
    ],
)
def test_filter_reaches_the_values_of_clickhouse_aggregates(expr, expected):
    assert f"{expected} AS paid" in _paid_sql(expr, "clickhouse")
