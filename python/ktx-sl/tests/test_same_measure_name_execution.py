"""Execute queries over sources that use the same measure names."""

import sqlite3

import pytest
from conftest import make_engine


def _source(name: str) -> dict:
    return {
        "name": name,
        "table": name,
        "grain": ["id"],
        "columns": [
            {"name": "id", "type": "number"},
            {"name": "amount", "type": "number"},
        ],
        "joins": [{"to": "days", "on": "id = days.id", "relationship": "many_to_one"}],
        "measures": [
            {"name": "total", "expr": "sum(amount)"},
            {"name": "rows", "expr": "count(id)"},
            {"name": "average", "expr": "total / rows"},
            {"name": "average_pct", "expr": "average * 100"},
        ],
    }


@pytest.fixture
def run():
    days = {
        "name": "days",
        "table": "days",
        "grain": ["id"],
        "columns": [{"name": "id", "type": "number"}],
    }
    # `orders` sorts first, so a lookup by bare measure name finds it for `tickets`.
    engine = make_engine(
        {"days": days, "orders": _source("orders"), "tickets": _source("tickets")},
        dialect="sqlite",
    )
    db = sqlite3.connect(":memory:")
    for name, amounts in {"orders": [100, 50, 30], "tickets": [2, 4, 1, 5]}.items():
        db.execute(f"CREATE TABLE {name} (id, amount REAL)")
        db.executemany(f"INSERT INTO {name} VALUES (?, ?)", enumerate(amounts))

    def execute(*measures):
        cursor = db.execute(engine.query({"measures": list(measures)}).sql)
        return dict(zip([c[0] for c in cursor.description], cursor.fetchone()))

    yield execute
    db.close()


@pytest.mark.parametrize(
    ("expr", "expected"),
    [
        ("tickets.total * 2", 24),
        ("tickets.total / tickets.rows", 3),
        ("tickets.average * 2", 6),
        ("tickets.average_pct", 300),
        ("orders.total / tickets.rows", 45),
        ("orders.average - tickets.average", 57),
    ],
)
def test_expression_reads_the_source_it_names(run, expr, expected):
    assert run({"expr": expr, "name": "result"})["result"] == expected


def test_measure_keeps_its_value_next_to_another_source(run):
    alone = run("orders.average")
    assert alone == {"total": 180, "rows": 3, "average": 60}

    row = run("orders.average", "tickets.rows")
    assert (row["average"], row["tickets_rows"]) == (60, 4)


def test_same_derived_measure_on_two_sources(run):
    row = run("orders.average_pct", "tickets.average_pct")
    assert row["orders_average_pct"] == 6000
    assert row["tickets_average_pct"] == 300


def test_query_measure_named_like_a_dependency(run):
    row = run("orders.average", {"expr": "count(tickets.id)", "name": "rows"})
    assert (row["average"], row["rows"]) == (60, 4)


@pytest.mark.parametrize("name", ["total", "tickets_total"])
def test_measure_renamed_to_a_name_the_engine_uses(run, name):
    row = run({"expr": "tickets.total", "name": name}, "orders.total")
    assert row[name] == 12
