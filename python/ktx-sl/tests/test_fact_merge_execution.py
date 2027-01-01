"""Execute multi-fact queries, since the merge must match NULL dimension values."""

import sqlite3

import pytest
from conftest import make_engine

FACTS = ("orders", "refunds", "credits")


def _source(name: str) -> dict:
    return {
        "name": name,
        "table": name,
        "grain": ["id"],
        "columns": [
            {"name": "id", "type": "number"},
            {"name": "customer_id", "type": "number"},
            {"name": "amount", "type": "number"},
        ],
        "joins": [
            {
                "to": "customers",
                "on": "customer_id = customers.id",
                "relationship": "many_to_one",
            }
        ],
    }


@pytest.fixture
def run():
    customers = {
        "name": "customers",
        "table": "customers",
        "grain": ["id"],
        "columns": [
            {"name": "id", "type": "number"},
            {"name": "segment", "type": "string"},
            {"name": "region", "type": "string"},
        ],
    }
    engine = make_engine(
        {"customers": customers, **{name: _source(name) for name in FACTS}},
        dialect="sqlite",
    )
    db = sqlite3.connect(":memory:")
    db.execute("CREATE TABLE customers (id, segment, region)")
    db.executemany(
        "INSERT INTO customers VALUES (?, ?, ?)",
        [
            (1, None, "EU"),
            (2, "Retail", "EU"),
            (3, None, "US"),
            (4, "Orders only", "US"),
            (5, "Credits only", "US"),
        ],
    )
    rows = {
        "orders": [(1, 1, 100), (2, 1, 50), (3, 2, 80), (4, 3, 7), (5, 4, 5)],
        "refunds": [(1, 1, 20), (2, 2, 10), (3, 3, 3)],
        "credits": [(1, 1, 1), (2, 2, 2), (3, 5, 9)],
    }
    for name, values in rows.items():
        db.execute(f"CREATE TABLE {name} (id, customer_id, amount)")
        db.executemany(f"INSERT INTO {name} VALUES (?, ?, ?)", values)

    def execute(facts, dimensions, **query):
        measures = [f"sum({fact}.amount)" for fact in facts]
        result = engine.query({"measures": measures, "dimensions": dimensions, **query})
        return set(db.execute(result.sql).fetchall())

    yield execute
    db.close()


@pytest.mark.parametrize(
    ("include_empty", "one_sided"),
    [(True, {("Orders only", 5, None), ("Credits only", None, None)}), (False, set())],
)
def test_null_dimension_group_is_merged(run, include_empty, one_sided):
    rows = run(
        ["orders", "refunds"], ["customers.segment"], include_empty=include_empty
    )
    assert rows == {("Retail", 80, 10), (None, 157, 23)} | one_sided


@pytest.mark.parametrize("include_empty", [True, False])
def test_null_in_one_of_two_keys_keeps_groups_apart(run, include_empty):
    rows = run(
        ["orders", "refunds"],
        ["customers.segment", "customers.region"],
        include_empty=include_empty,
    )
    assert {row for row in rows if row[0] is None} == {
        (None, "EU", 150, 20),
        (None, "US", 7, 3),
    }


def test_three_facts_with_null_dimension(run):
    dimensions = ["customers.segment"]
    assert run(FACTS, dimensions, include_empty=True) == {
        ("Retail", 80, 10, 2),
        (None, 157, 23, 1),
        ("Orders only", 5, None, None),
        ("Credits only", None, None, 9),
    }
    assert run(FACTS, dimensions, include_empty=False) == {
        ("Retail", 80, 10, 2),
        (None, 157, 23, 1),
    }


def test_facts_without_dimensions(run):
    assert run(FACTS, []) == {(242, 33, 12)}


def test_measure_filter_applies_to_merged_null_group(run):
    rows = run(
        ["orders", "refunds"],
        ["customers.segment"],
        filters=["sum(refunds.amount) > 20"],
    )
    assert rows == {(None, 157, 23)}


def test_include_empty_keeps_dimension_group_without_any_fact():
    customers = {
        "name": "customers",
        "table": "customers",
        "grain": ["id"],
        "columns": [
            {"name": "id", "type": "number"},
            {"name": "segment", "type": "string"},
        ],
    }
    engine = make_engine(
        {"customers": customers, **{name: _source(name) for name in FACTS[:2]}},
        dialect="sqlite",
    )
    db = sqlite3.connect(":memory:")
    db.execute("CREATE TABLE customers (id, segment)")
    db.executemany("INSERT INTO customers VALUES (?, ?)", [(1, "Retail"), (2, "Empty")])
    for name in FACTS[:2]:
        db.execute(f"CREATE TABLE {name} (id, customer_id, amount)")
    db.execute("INSERT INTO orders VALUES (1, 1, 100)")
    db.execute("INSERT INTO refunds VALUES (1, 1, 20)")

    query = {
        "measures": ["sum(orders.amount)", "sum(refunds.amount)"],
        "dimensions": ["customers.segment"],
    }
    rows = set(db.execute(engine.query(query).sql).fetchall())
    assert rows == {("Retail", 100, 20), ("Empty", None, None)}

    rows = set(
        db.execute(engine.query({**query, "include_empty": False}).sql).fetchall()
    )
    assert rows == {("Retail", 100, 20)}
    db.close()
