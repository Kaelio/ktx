"""Measures whose own filter or expression joins a source that repeats their rows."""

from __future__ import annotations

import sqlite3

import pytest

from .conftest import make_engine


def _source(name, columns, joins=(), measures=()):
    return {
        "name": name,
        "table": name,
        "grain": ["id"],
        "columns": [{"name": c, "type": "number"} for c in ["id", *columns]],
        "joins": [
            {"to": to, "on": f"{key} = {to}.id", "relationship": relationship}
            for to, key, relationship in joins
        ],
        "measures": [dict(zip(("name", "expr", "filter"), m)) for m in measures],
    }


HW = "items.category = 'hw'"
SOURCES = {
    "orders": _source(
        "orders",
        ["amount"],
        measures=[
            ("revenue", "sum(amount)"),
            ("hw_revenue", "sum(amount)", HW),
            ("hw_average", "avg(amount)", HW),
            ("hw_rows", "count(*)", HW),
            ("hw_case", f"sum(case when {HW} then orders.amount end)"),
            ("hw_orders", "count(distinct id)", HW),
            ("hw_orders_alt", "count_distinct(id)", HW),
            ("hw_largest", "max(amount)", HW),
            ("weighted", "sum(items.qty * orders.amount)", HW),
            ("hw_quantity", f"sum(case when {HW} then items.qty end)"),
        ],
    ),
    "invoices": _source(
        "invoices",
        ["order_id", "total"],
        joins=[("orders", "order_id", "one_to_one")],
        measures=[("billed", "sum(total)")],
    ),
    "items": _source(
        "items",
        ["order_id", "category", "qty"],
        joins=[("orders", "order_id", "many_to_one")],
        measures=[("large", "sum(qty)", "orders.amount > 900")],
    ),
}


def _run(measures, dimensions=(), filters=()):
    query = {
        "measures": measures,
        "dimensions": list(dimensions),
        "filters": list(filters),
    }
    sql = make_engine(SOURCES, dialect="sqlite").query(query).sql
    db = sqlite3.connect(":memory:")
    db.executescript(
        """
        create table orders(id, amount);
        create table invoices(id, order_id, total);
        create table items(id, order_id, category, qty);
        insert into orders values (1, 1000), (2, 500), (3, 800);
        insert into invoices values (11, 1, 1100), (12, 2, 550), (13, 3, 880);
        insert into items values
          (1, 1, 'hw', 1), (2, 1, 'hw', 2), (3, 1, 'hw', 3),
          (4, 2, 'sw', 1), (5, 3, 'hw', 5);
        """
    )
    return db.execute(sql).fetchall()


@pytest.mark.parametrize("measure", ["hw_revenue", "hw_average", "hw_rows", "hw_case"])
def test_rejects_a_measure_that_reads_its_rows_repeatedly(measure):
    with pytest.raises(
        ValueError, match=f"'{measure}' would be wrong: it joins 'items'"
    ):
        _run([f"orders.{measure}"])


@pytest.mark.parametrize(
    ("measure", "expected"),
    [
        ("orders.hw_orders", 2),
        ("orders.hw_orders_alt", 2),
        ("orders.hw_largest", 1000),
        ("orders.weighted", 10000),
        ("orders.hw_quantity", 11),
        ("items.large", 6),
    ],
)
def test_keeps_measures_that_repeated_rows_do_not_change(measure, expected):
    assert _run([measure]) == [(expected,)]


@pytest.mark.parametrize("measure", ["orders.revenue", "invoices.billed"])
def test_rejects_a_measure_next_to_one_that_repeats_its_rows(measure):
    with pytest.raises(ValueError, match="'hw_orders' joins 'items'.*separately"):
        _run(["orders.hw_orders", measure])


@pytest.mark.parametrize(
    "on",
    [
        "customer_id = customers.id",
        "customer_id = customers.id and tenant = customers.tenant",
    ],
)
def test_joins_a_source_that_has_one_row_per_key(on):
    sources = {
        "customers": _source("customers", ["tenant"]),
        "scores": {
            **_source("scores", ["customer_id", "tenant", "score"]),
            "grain": ["customer_id"],
            "joins": [
                {
                    "to": "customers",
                    "on": on,
                    "relationship": "many_to_one",
                }
            ],
        },
    }
    query = {"measures": ["count(customers.id)", "avg(scores.score)"]}
    assert "JOIN" in make_engine(sources).query(query).sql


def test_filter_has_to_reach_every_measure():
    measures = ["orders.revenue", "invoices.billed", "items.large"]
    with pytest.raises(ValueError, match="can't be applied to revenue, billed,"):
        _run(measures, filters=[HW])
    assert _run(measures, filters=["orders.amount > 900"]) == [(1000, 1100, 6)]
