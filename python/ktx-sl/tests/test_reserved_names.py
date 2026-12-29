"""Tables, columns and measures named after SQL keywords, such as `Order`."""

from __future__ import annotations

import sqlite3

import pytest
import sqlglot
from sqlglot import exp

from semantic_layer.engine import SemanticEngine
from semantic_layer.models import SourceDefinition
from semantic_layer.parser import quote_path, quote_reserved_identifiers

DIALECTS = [
    "sqlite",
    "postgres",
    "mysql",
    "tsql",
    "snowflake",
    "bigquery",
    "clickhouse",
    "duckdb",
    "athena",
]


def _engine(order: str, user: str, dialect: str, schema: str = "") -> SemanticEngine:
    sources = [
        {
            "name": order,
            "table": f"{schema}{order}",
            "grain": ["id"],
            "columns": [
                {"name": "id", "type": "number"},
                {"name": "user_id", "type": "number"},
                {"name": "amount", "type": "number"},
                {"name": "group", "type": "string"},
            ],
            "joins": [
                {
                    "to": user,
                    "on": f"{order}.user_id = {user}.id",
                    "relationship": "many_to_one",
                }
            ],
            "measures": [
                {"name": "revenue", "expr": "sum(amount)"},
                {"name": "limit", "expr": "max(amount)"},
            ],
            "segments": [{"name": "large", "expr": "amount > 40"}],
        },
        {
            "name": user,
            "table": f"{schema}{user}",
            "grain": ["id"],
            "columns": [
                {"name": "id", "type": "number"},
                {"name": "name", "type": "string"},
            ],
            "measures": [{"name": "users", "expr": "count(id)"}],
        },
    ]
    return SemanticEngine.from_sources(
        {s["name"]: SourceDefinition.model_validate(s) for s in sources},
        dialect=dialect,
    )


@pytest.mark.parametrize(
    ("order", "user"),
    [("Order", "User"), ("group", "case"), ("select", "from"), ("index", "table")],
)
@pytest.mark.parametrize(
    ("query", "expected"),
    [
        pytest.param(
            {"measures": ["{order}.revenue"], "dimensions": ["{user}.name"]},
            [("Ann", 150), ("Bob", 30)],
            id="join",
        ),
        pytest.param(
            {"measures": ["sum({order}.amount)"], "dimensions": ["{order}.group"]},
            [("x", 130), ("y", 50)],
            id="reserved-column",
        ),
        pytest.param(
            {
                "measures": ["{order}.revenue"],
                "dimensions": ["{user}.name"],
                "filters": ["{order}.revenue > 50", "{order}.amount > 60"],
            },
            [("Ann", 100)],
            id="filters",
        ),
        pytest.param(
            {
                "measures": ["{order}.limit", "{user}.users"],
                "dimensions": ["{user}.name"],
                "filters": ["{order}.limit > 50"],
            },
            [("Ann", 100, 1)],
            id="two-facts-and-reserved-measure",
        ),
        pytest.param(
            {
                "measures": ["{order}.limit"],
                "dimensions": ["{order}.group"],
                "segments": ["{order}.large"],
                "order_by": [{"field": "{order}.limit", "direction": "desc"}],
            },
            [("x", 100), ("y", 50)],
            id="order-by-reserved-measure",
        ),
    ],
)
def test_reserved_names_on_sqlite(
    order: str, user: str, query: dict, expected: list[tuple]
) -> None:
    def fill(value):
        if isinstance(value, dict):
            return {k: fill(v) for k, v in value.items()}
        if isinstance(value, list):
            return [fill(v) for v in value]
        return value.replace("{order}", order).replace("{user}", user)

    db = sqlite3.connect(":memory:")
    db.executescript(f"""
        create table "{user}" (id integer, name text);
        insert into "{user}" values (1, 'Ann'), (2, 'Bob');
        create table "{order}" (id integer, user_id integer, amount integer, "group" text);
        insert into "{order}" values (1, 1, 100, 'x'), (2, 1, 50, 'y'), (3, 2, 30, 'x');
    """)
    sql = _engine(order, user, "sqlite").query(fill(query)).sql
    assert db.execute(sql).fetchall() == expected


@pytest.mark.parametrize("dialect", DIALECTS)
def test_reserved_names_are_quoted_for_the_dialect(dialect: str) -> None:
    query = {"measures": ["Order.revenue"], "dimensions": ["Order.group"]}
    query["filters"] = ["User.name != 'Order.id'"]
    sql = _engine("Order", "User", dialect, schema="shop.").query(query).sql
    tree = sqlglot.parse_one(sql, read=dialect)

    tables = {t.name: t for t in tree.find_all(exp.Table)}
    assert tables.keys() == {"Order", "User"}
    assert tables["Order"].this.quoted
    assert all(
        c.args["table"].quoted for c in tree.find_all(exp.Column) if c.table == "Order"
    )
    assert "'Order.id'" in sql


@pytest.mark.parametrize(
    ("dialect", "path", "expected"),
    [
        ("postgres", "public.User", 'public."User"'),
        ("postgres", "public.index", 'public."index"'),
        # Not reserved there, so without quotes it is the table `index` or `USER`.
        ("postgres", "public.Index", "public.Index"),
        ("snowflake", "SHOP.PUBLIC.user", "SHOP.PUBLIC.user"),
        ("snowflake", "SHOP.PUBLIC.ORDER", 'SHOP.PUBLIC."ORDER"'),
        ("tsql", "shop..Order", "shop..[Order]"),
        ("mysql", "shop.`Order`", "shop.`Order`"),
        ("sqlite", '"my shop".Order', '"my shop"."Order"'),
        ("bigquery", "my-order.shop.Order", "my-order.shop.`Order`"),
        ("postgres", "Order /* a.group */", '"Order" /* a.group */'),
        ("postgres", "shop.order notes", "shop.order notes"),
        ("postgres", "shop.orders", "shop.orders"),
        ("postgres", "unnest(array[1]) with ordinality", None),
    ],
)
def test_reserved_words_in_a_table_path(
    dialect: str, path: str, expected: str | None
) -> None:
    assert quote_path(path, dialect) == (expected or path)


def test_brackets_are_closed_on_sql_server() -> None:
    quoted = quote_reserved_identifiers("Order.key = c.id", "tsql")
    assert quoted == "[Order].[key] = c.id"
