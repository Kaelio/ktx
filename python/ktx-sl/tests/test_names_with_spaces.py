"""Table and column names that SQL only accepts in quotes, such as `order notes`."""

from __future__ import annotations

import sqlite3

import pytest
import sqlglot
from sqlglot import exp

from semantic_layer.engine import SemanticEngine
from semantic_layer.generator import _table_ref
from semantic_layer.models import SourceDefinition


def _engine(
    dialect: str = "sqlite",
    *,
    notes: str = "order notes",
    key: str = "order id",
    schema: str = "",
) -> SemanticEngine:
    """Two joined tables, with `on` unquoted as the live-database ingest writes it."""
    sources = [
        {
            "name": "orders",
            "table": f"{schema}orders",
            "grain": ["id"],
            "columns": [
                {"name": "id", "type": "number"},
                {"name": "status", "type": "string"},
                {"name": "amount", "type": "number"},
            ],
            "joins": [
                {
                    "to": notes,
                    "on": f"orders.id = {notes}.{key}",
                    "relationship": "one_to_many",
                }
            ],
            "measures": [{"name": "revenue", "expr": "sum(amount)"}],
        },
        {
            "name": notes,
            "table": f"{schema}{notes}",
            "grain": ["id"],
            "columns": [
                {"name": "id", "type": "number"},
                {"name": key, "type": "number"},
                {"name": "length", "type": "number"},
                {"name": "is_long", "type": "boolean", "expr": "length > 10"},
            ],
            "joins": [
                {
                    "to": "orders",
                    "on": f"{notes}.{key} = orders.id",
                    "relationship": "many_to_one",
                }
            ],
            "measures": [
                {"name": "written", "expr": "count(id)"},
                {"name": "long", "expr": "count(id)", "filter": f"{notes}.length > 10"},
            ],
            "segments": [{"name": "short", "expr": f"{notes}.length <= 10"}],
        },
    ]
    return SemanticEngine.from_sources(
        {s["name"]: SourceDefinition.model_validate(s) for s in sources},
        dialect=dialect,
    )


def _rows(query: dict, **names: str) -> list[tuple]:
    notes = names.get("notes", "order notes")
    key = names.get("key", "order id")
    db = sqlite3.connect(":memory:")
    db.executescript(f"""
        create table orders (id integer, status text, amount integer);
        insert into orders values (1, 'open', 10), (2, 'open', 20), (3, 'closed', 40);
        create table "{notes}" (id integer, "{key}" integer, length integer);
        insert into "{notes}" values (1, 1, 5), (2, 1, 50), (3, 3, 8);
    """)
    return db.execute(_engine(**names).query(query).sql).fetchall()


@pytest.mark.parametrize(
    ("query", "expected"),
    [
        pytest.param(
            {"measures": ["count(orders.id)"], "dimensions": ["orders.status"]},
            [("closed", 1), ("open", 2)],
            id="query-on-another-table",
        ),
        pytest.param(
            {"measures": [], "dimensions": ["order notes.id"]},
            [(1,), (2,), (3,)],
            id="dimension",
        ),
        pytest.param(
            {"measures": [], "dimensions": ["order notes.order id"]},
            [(1,), (3,)],
            id="dimension-on-column",
        ),
        pytest.param(
            {"measures": [], "dimensions": ['"order notes"."order id"']},
            [(1,), (3,)],
            id="already-quoted",
        ),
        pytest.param(
            {"measures": [], "dimensions": ["order notes.is_long"]},
            [(0,), (1,)],
            id="computed-column",
        ),
        pytest.param(
            {"measures": ["count(order notes.id)"], "dimensions": ["orders.status"]},
            [("closed", 1), ("open", 2)],
            id="measure",
        ),
        pytest.param(
            {"measures": ["order notes.long"], "dimensions": ["orders.status"]},
            [("closed", 0), ("open", 1)],
            id="predefined-measure-with-filter",
        ),
        pytest.param(
            {
                "measures": ["order notes.written"],
                "dimensions": ["orders.status"],
                "segments": ["order notes.short"],
            },
            [("closed", 1), ("open", 1)],
            id="segment",
        ),
        pytest.param(
            {
                "measures": ["count(order notes.id)"],
                "dimensions": ["orders.status"],
                "filters": [
                    "order notes.length > 5",
                    "orders.status != 'order notes.id'",
                ],
            },
            [("closed", 1), ("open", 1)],
            id="filter",
        ),
        pytest.param(
            {
                "measures": ["order notes.written"],
                "dimensions": ["orders.status"],
                "filters": ["order notes.written > 1"],
            },
            [("open", 2)],
            id="having",
        ),
        pytest.param(
            {"measures": [], "dimensions": ["orders.id", "order notes.id"]},
            [(1, 1), (1, 2), (2, None), (3, 3)],
            id="dimensions-with-the-same-column-name",
        ),
        pytest.param(
            {
                "measures": ["orders.revenue", "order notes.written"],
                "dimensions": ["orders.status"],
            },
            [("closed", 40, 1), ("open", 30, 2)],
            id="two-facts",
        ),
        pytest.param(
            {
                "measures": ["order notes.written"],
                "dimensions": ["order notes.id"],
                "order_by": [{"field": "order notes.id", "direction": "desc"}],
            },
            [(3, 1), (2, 1), (1, 1)],
            id="order-by-dimension",
        ),
        pytest.param(
            {
                "measures": ["order notes.written"],
                "dimensions": ["orders.status"],
                "order_by": [{"field": "order notes.written", "direction": "desc"}],
            },
            [("open", 2), ("closed", 1)],
            id="order-by-measure",
        ),
    ],
)
def test_table_and_column_with_a_space(query: dict, expected: list[tuple]) -> None:
    assert _rows(query) == expected


@pytest.mark.parametrize(
    "notes", ["order-notes", "2024 notes", "order's", "Notes (old)"]
)
def test_other_names_that_need_quotes(notes: str) -> None:
    query = {"measures": [f"{notes}.written"], "dimensions": ["orders.status"]}
    assert _rows(query, notes=notes, key="2024") == [("closed", 1), ("open", 2)]


@pytest.mark.parametrize(
    ("dialect", "table", "expected"),
    [
        ("postgres", "order notes", '"order notes"'),
        ("postgres", "my shop.order-notes", '"my shop"."order-notes"'),
        ("mysql", "shop.2024 notes", "shop.`2024 notes`"),
        ("tsql", "shop..order notes", "shop..[order notes]"),
        ("bigquery", "my-project.shop.notes", "my-project.shop.notes"),
        ("postgres", "shop.notes", "shop.notes"),
        ("postgres", 'shop."order notes"', 'shop."order notes"'),
        ("postgres", "shop.notes /* a b */", "shop.notes /* a b */"),
        ("postgres", "generate_series(1, 3)", "generate_series(1, 3)"),
        ("snowflake", "@stage/notes.csv", "@stage/notes.csv"),
    ],
)
def test_table_with_another_name_than_the_source(
    dialect: str, table: str, expected: str
) -> None:
    source = SourceDefinition.model_validate(
        {
            "name": "notes",
            "table": table,
            "grain": ["id"],
            "columns": [{"name": "id", "type": "number"}],
        }
    )
    assert _table_ref(source, dialect) == expected


def test_numbers_are_not_read_as_names() -> None:
    query = {
        "measures": [],
        "dimensions": ["2024.id"],
        "filters": ["2024.length > 2024.5 * 0.2024 / 60"],
    }
    assert _rows(query, notes="2024", key="2024") == [(2,), (3,)]


@pytest.mark.parametrize(
    "dialect",
    ["postgres", "bigquery", "snowflake", "mysql", "tsql", "clickhouse", "duckdb"],
)
def test_names_are_quoted_for_the_dialect(dialect: str) -> None:
    sql = (
        _engine(dialect, schema="shop.")
        .query({"measures": ["count(order notes.id)"], "dimensions": ["orders.status"]})
        .sql
    )
    tree = sqlglot.parse_one(sql, read=dialect)

    tables = {(t.db, t.name, t.alias) for t in tree.find_all(exp.Table) if t.db}
    assert tables == {
        ("shop", "orders", "orders"),
        ("shop", "order notes", "order notes"),
    }
    on = tree.find(exp.Join).args["on"]
    assert {(c.table, c.name) for c in on.find_all(exp.Column)} == {
        ("orders", "id"),
        ("order notes", "order id"),
    }


def test_validation_accepts_the_joins() -> None:
    assert _engine().validate().errors == []


def test_granularity_on_a_column_with_a_space() -> None:
    query = {
        "measures": [],
        "dimensions": [{"field": "order notes.order id", "granularity": "year"}],
    }
    assert 'AS "order id_year"' in _engine("postgres").query(query).sql
