"""Execute totals of a table that is joined under two names."""

import sqlite3

import pytest
from conftest import make_engine


def _source(name: str, columns: list[str], joins: dict[str, str]) -> dict:
    return {
        "name": name,
        "table": name,
        "grain": ["id"],
        "columns": [{"name": c, "type": "number"} for c in columns],
        "joins": [
            {
                "to": "people",
                "on": f"{key} = {alias}.id",
                "relationship": "many_to_one",
                "alias": alias,
            }
            for alias, key in joins.items()
        ],
    }


@pytest.fixture
def run():
    db = sqlite3.connect(":memory:")
    db.executescript("""
        create table people (id, manager_id, team, credit);
        insert into people values
            (1, null, 'board', 10), (2, 1, 'sales', 20), (3, 1, 'sales', 30);
        create table sales (id, buyer_id, seller_id, amount);
        insert into sales values (1, 1, 3, 5), (2, 1, 3, 7), (3, 2, 3, 9);
    """)
    people = ["id", "manager_id", "team", "credit"]
    engine = make_engine(
        {
            "people": _source("people", people, {"managers": "manager_id"}),
            "sales": _source(
                "sales",
                ["id", "buyer_id", "seller_id", "amount"],
                {"buyer": "buyer_id", "seller": "seller_id"},
            ),
        },
        dialect="sqlite",
    )

    def execute(measures: list[str], **query) -> list[tuple]:
        return list(db.execute(engine.query({"measures": measures, **query}).sql))

    return execute


@pytest.mark.parametrize(
    "measures",
    [
        ["sum(buyer.credit)", "sum(seller.credit)"],
        ["sum(people.credit)", "sum(managers.credit)"],
    ],
)
def test_two_names_of_a_table_are_totalled_separately(run, measures):
    assert run(measures) == [(60, 60)]


@pytest.mark.parametrize(
    ("measure", "dimension"),
    [
        ("sum(buyer.credit)", "seller.team"),
        ("sum(managers.credit)", "people.team"),
    ],
)
def test_total_that_would_repeat_rows_is_rejected(run, measure, dimension):
    with pytest.raises(ValueError, match="can't be split by"):
        run([measure], dimensions=[dimension])


def test_filter_that_would_repeat_rows_is_rejected(run):
    with pytest.raises(ValueError, match="one_to_many join"):
        run(["sum(buyer.credit)"], filters=["seller.team = 'sales'"])


def test_rows_are_grouped_by_two_names_of_a_table(run):
    rows = run(["sum(sales.amount)"], dimensions=["buyer.team", "seller.team"])
    assert ("board", "sales", 12) in rows and ("sales", "sales", 9) in rows
    rows = run(["sum(people.credit)"], dimensions=["managers.team"])
    assert ("board", 50) in rows
