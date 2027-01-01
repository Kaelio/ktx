"""Execute queries on two tables with at most one row for each other's row."""

import itertools
import sqlite3

import pytest
from conftest import make_engine


@pytest.fixture(params=["one_to_one", "many_to_one"])
def ask(request):
    """Customers 3 and 4 have no score, and one score has no customer."""
    db = sqlite3.connect(":memory:")
    db.executescript("""
        create table customers (id, plan);
        insert into customers values (1, 'pro'), (2, 'pro'), (3, 'pro'), (4, 'free');
        create table scores (customer_id, score);
        insert into scores values (1, 10), (2, 20), (9, 90);
        create table orders (id, customer_id);
        insert into orders values (1, 1), (2, 1), (3, 4);
    """)

    def source(name: str, grain: str, columns: list[str], relationship: str) -> dict:
        join = {"to": "customers", "on": "customer_id = customers.id"}
        return {
            "name": name,
            "table": name,
            "grain": [grain],
            "columns": [{"name": c, "type": "string"} for c in columns],
            "joins": [join | {"relationship": relationship}] if relationship else [],
            "measures": [{"name": "n", "expr": "count(*)"}],
        }

    engine = make_engine(
        {
            "customers": source("customers", "id", ["id", "plan"], ""),
            "scores": source(
                "scores", "customer_id", ["customer_id", "score"], request.param
            ),
            "orders": source("orders", "id", ["id", "customer_id"], "many_to_one"),
        },
        dialect="sqlite",
    )

    def execute(measures: list[str], **query) -> list[tuple]:
        return db.execute(engine.query({"measures": measures, **query}).sql).fetchall()

    return execute


COUNTS = {"customers.n": 4, "scores.n": 3, "orders.n": 3, "avg(scores.score)": 40}


@pytest.mark.parametrize("size", [2, 3])
def test_every_table_counts_its_own_rows(ask, size):
    for measures in itertools.permutations(COUNTS, size):
        [totals] = ask(list(measures))
        assert sorted(totals) == sorted(COUNTS[m] for m in measures)


def test_counts_by_a_shared_column(ask):
    for measures in (["customers.n", "scores.n"], ["scores.n", "customers.n"]):
        rows = ask(measures, dimensions=["customers.plan"])
        counts = {plan: dict(zip(measures, n)) for plan, *n in rows}
        assert counts["pro"] == {"customers.n": 3, "scores.n": 2}
        assert counts["free"]["customers.n"] == 1
