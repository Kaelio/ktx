"""Predefined measures that read another source, such as `revenue - tickets.cost`."""

from __future__ import annotations

import sqlite3

import pytest

from .conftest import make_engine


def _source(name, columns, measures=(), joins=("customers",)):
    return {
        "name": name,
        "table": name,
        "grain": ["id"],
        "columns": [{"name": c, "type": "number"} for c in ["id", *columns]],
        "joins": [
            {
                "to": to,
                "on": f"customer_id = {to}.id",
                "relationship": "many_to_one",
            }
            for to in joins
        ],
        "measures": [{"name": n, "expr": e, **extra} for n, e, extra in measures],
    }


SPENT = ("spent", "sum(cost)", {})


def _query(expr, dimensions=(), filters=(), measures=(), tickets=(), **extra):
    """Each row of `orders.m`, a measure with this expression, with its dimensions."""
    sources = {
        "orders": _source(
            "orders",
            ["customer_id", "amount", "day"],
            [("revenue", "sum(amount)", {}), *measures, ("m", expr, extra)],
        ),
        "tickets": _source(
            "tickets", ["customer_id", "cost", "day"], [SPENT, *tickets]
        ),
        "items": _source("items", ["customer_id"], [("units", "count(id) * 100", {})]),
        "customers": _source("customers", ["region"], joins=()),
    }
    for name in ("orders", "tickets"):
        sources[name]["columns"][-1]["type"] = "time"
    query = {
        "measures": ["orders.m"],
        "dimensions": list(dimensions),
        "filters": list(filters),
    }
    sql = make_engine(sources, dialect="sqlite").query(query).sql
    db = sqlite3.connect(":memory:")
    db.executescript("""
        create table customers (id, region);
        create table orders (id, customer_id, amount, day);
        create table tickets (id, customer_id, cost, day);
        create table items (id, customer_id);
        insert into items values (1, 2);
        insert into customers values (1, 7), (2, 8), (3, 9);
        insert into orders values
          (1, 1, 10.0, '2026-01-01'), (2, 1, 20.0, '2026-01-02'),
          (3, 2, 5.0, '2026-01-02');
        insert into tickets values
          (1, 1, 3.0, '2026-01-01'), (2, 2, 1.0, '2026-01-01'),
          (3, 2, 1.0, '2026-01-02'), (4, 3, 4.0, '2026-01-02');
    """)
    cursor = db.execute(sql)
    names = [column[0] for column in cursor.description]
    wanted = [names.index(d.split(".")[1]) for d in dimensions] + [names.index("m")]
    return [tuple(row[i] for i in wanted) for row in cursor]


@pytest.mark.parametrize(
    ("expr", "total"),
    [
        ("revenue - tickets.spent", 26),
        ("orders.revenue - tickets.spent", 26),
        ("sum(amount) - tickets.spent", 26),
        ("revenue - sum(tickets.cost)", 26),
        ("sum(amount) - sum(tickets.cost)", 26),
        ("case when tickets.spent > 5 then revenue else 0 end", 35),
        ("orders.revenue * 2", 70),
        ("tickets.spent", 9),
        ("sum(tickets.cost)", 9),
        ("count(tickets.id)", 4),
        ("count(*) - tickets.spent", -6),
        ("tickets.spent / count(*)", 3),
        ("count(1) - tickets.spent", -6),
        ("sum(1) - tickets.spent", -6),
        ("count(*) - sum(tickets.cost)", -6),
        ("count(*) - tickets.spent - items.units", -106),
    ],
)
def test_total(expr, total):
    assert _query(expr) == [(total,)]


@pytest.mark.parametrize(
    ("expr", "rows"),
    [
        ("revenue - tickets.spent", [(7, 27), (8, 3), (9, -4)]),
        ("revenue / tickets.spent", [(7, 10), (8, 2.5), (9, 0)]),
        ("sum(tickets.cost)", [(7, 3), (8, 2), (9, 4)]),
        ("count(*) - tickets.spent", [(7, -1), (8, -1), (9, -4)]),
        ("tickets.spent / count(*)", [(7, 1.5), (8, 2), (9, None)]),
    ],
)
def test_per_dimension_of_a_shared_source(expr, rows):
    assert _query(expr, ["customers.region"]) == rows


def test_measure_built_from_a_measure_of_two_sources():
    margin = ("margin", "revenue - tickets.spent", {})
    assert _query("margin * 2", measures=[margin]) == [(52,)]


def test_measure_built_from_an_aggregate_of_another_source():
    spent = ("ticket_cost", "sum(tickets.cost)", {})
    assert _query("sum(amount) - ticket_cost", measures=[spent]) == [(26,)]


def test_measure_built_from_aggregates_of_two_sources():
    margin = ("margin", "sum(amount) - sum(tickets.cost)", {})
    assert _query("sum(amount) + margin", measures=[margin]) == [(61,)]
    assert _query("margin - count(*)", measures=[margin]) == [(23,)]


def test_same_measure_name_in_both_sources():
    revenue = ("revenue", "count(id)", {})
    assert _query("revenue - tickets.revenue", tickets=[revenue]) == [(31,)]


def test_measures_keep_their_own_filters():
    large = ("large", "sum(amount)", {"filter": "amount > 15"})
    cheap = ("cheap", "sum(cost)", {"filter": "cost < 3"})
    rows = _query("large - tickets.cheap", measures=[large], tickets=[cheap])
    assert rows == [(18,)]


def test_filter_on_the_measure():
    rows = _query(
        "revenue - tickets.spent", ["customers.region"], filters=["orders.m > 0"]
    )
    assert rows == [(7, 27), (8, 3)]


def test_filter_does_not_join_the_source_that_declares_the_measure():
    assert _query("tickets.spent", filters=["orders.m < 100"]) == [(9,)]


def test_filter_on_a_shared_source_applies_to_both():
    rows = _query("revenue - tickets.spent", filters=["customers.region = 8"])
    assert rows == [(3,)]


def test_measure_with_a_window_of_another_source():
    rolling = ("rolling", "sum(cost)", {"window": "1 day", "time_column": "day"})
    assert _query("revenue - tickets.rolling", tickets=[rolling]) == [(30,)]


@pytest.mark.parametrize(
    "extra", [{"filter": "amount > 5"}, {"window": "7 days", "time_column": "day"}]
)
def test_rejects_a_filter_or_window_over_two_sources(extra):
    with pytest.raises(ValueError, match="'tickets.spent', which reads another source"):
        _query("revenue - tickets.spent", **extra)


def test_rejects_a_dimension_that_only_one_source_has():
    with pytest.raises(ValueError, match="'tickets' can't be split by amount"):
        _query("revenue - tickets.spent", ["orders.amount"])


def test_rejects_a_measure_that_the_other_source_does_not_have():
    with pytest.raises(ValueError, match="'lost' does not exist in source 'tickets'"):
        _query("revenue - tickets.lost")


@pytest.mark.parametrize("expr", ["revenue - lost.cost", "revenue - sum(lost.cost)"])
def test_rejects_a_source_that_does_not_exist(expr):
    with pytest.raises(ValueError, match="Source 'lost' in .* does not exist"):
        _query(expr)


def test_rows_joined_without_repeats_are_still_counted_together():
    # Once for each order: 3 orders, and regions 7 + 7 + 8.
    assert _query("count(*) - sum(customers.region)") == [(-19,)]


def test_rejects_measures_that_need_each_other():
    circular = ("circular", "orders.m + 1", {})
    with pytest.raises(ValueError, match="Circular dependency"):
        _query("tickets.circular + 1", tickets=[circular])


def test_count_of_rows_stays_with_the_source_that_declares_it():
    with pytest.raises(ValueError, match="'m' would be wrong: it joins 'tickets'"):
        _query("count(*)", filter="tickets.cost > 1")
