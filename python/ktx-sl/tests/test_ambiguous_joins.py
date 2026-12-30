"""Two keys between the same tables need an alias to tell them apart."""

import pytest
from conftest import make_engine

ORIGIN, DEST = "origin_id = airports.id", "dest_id = airports.id"
MANY = "many_to_one"


def _engine(joins: list[dict], back: list[dict] | None = None):
    def source(name: str, columns: list[str], joins: list[dict]) -> dict:
        return {
            "name": name,
            "table": name,
            "grain": ["id"],
            "columns": [{"name": c, "type": "number"} for c in columns],
            "joins": joins,
        }

    return make_engine(
        {
            "flights": source(
                "flights", ["id", "origin_id", "dest_id", "seats"], joins
            ),
            "airports": source("airports", ["id", "city"], back or []),
            "bags": source(
                "bags",
                ["id", "flight_id"],
                [
                    {
                        "to": "flights",
                        "on": "flight_id = flights.id",
                        "relationship": MANY,
                    }
                ],
            ),
        }
    )


BOTH = [{"to": "airports", "on": on, "relationship": MANY} for on in (ORIGIN, DEST)]
SEATS = "sum(flights.seats)"


@pytest.mark.parametrize(
    "query",
    [
        {"measures": [SEATS], "dimensions": ["airports.city"]},
        {"measures": [SEATS], "filters": ["airports.city = 1"]},
        {"measures": [SEATS, "count(bags.id)"], "dimensions": ["airports.city"]},
        {"measures": [], "dimensions": ["airports.city", "flights.seats"]},
    ],
)
def test_join_with_two_keys_is_rejected(query):
    with pytest.raises(ValueError, match="joined in 2 ways.*origin_id.*dest_id"):
        _engine(BOTH).query(query)


def test_query_that_needs_neither_key_works():
    engine = _engine(BOTH)
    plan = engine.query({"measures": [SEATS, "count(bags.id)"]}).resolved_plan
    assert plan.sources_used == ["bags", "flights"]


def test_aliases_tell_the_keys_apart():
    joins = [
        {"to": "airports", "on": f"{key} = {alias}.id", "relationship": MANY}
        | {"alias": alias}
        for key, alias in (("origin_id", "origin"), ("dest_id", "dest"))
    ]
    query = {"measures": [SEATS], "dimensions": ["dest.city"]}
    assert "flights.dest_id = dest.id" in _engine(joins).query(query).sql


@pytest.mark.parametrize("on", ["id = flights.origin_id", "flights.origin_id = id"])
def test_join_declared_by_both_sources_is_one_join(on):
    back = [{"to": "flights", "on": on, "relationship": "one_to_many"}]
    engine = _engine(BOTH[:1], back)
    assert engine.query({"measures": [SEATS], "dimensions": ["airports.city"]}).sql
