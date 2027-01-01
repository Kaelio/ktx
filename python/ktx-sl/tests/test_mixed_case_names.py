"""Scanned names with capitals, which reach the engine quoted in `table` and `expr`."""

from __future__ import annotations

import pytest
import sqlglot
from sqlglot import exp

from .conftest import make_engine


def _quoted(name: str, type_: str = "number") -> dict:
    return {"name": name, "type": type_, "expr": f'"{name}"'}


def _engine():
    orders = {
        "name": "Orders",
        "table": '"Shop"."Orders"',
        "grain": ["Id"],
        "columns": [
            _quoted("Id"),
            _quoted("customerId"),
            _quoted("Amount"),
            _quoted("createdAt", "time"),
            {"name": "doubled", "type": "number", "expr": "Amount * 2"},
            {"name": "tripled", "type": "number", "expr": "Orders.Amount * 3"},
        ],
        "joins": [
            {
                "to": "Customers",
                "on": "Orders.customerId = Customers.Id",
                "relationship": "many_to_one",
            },
            {
                "to": "Customers",
                "alias": "Payer",
                "on": "Orders.customerId = Payer.Id",
                "relationship": "many_to_one",
            },
        ],
        "measures": [
            {"name": "revenue", "expr": "sum(Amount)"},
            {"name": "large", "expr": "sum(Amount)", "filter": "Amount > 5"},
            {"name": "twice", "expr": "sum(doubled) + sum(tripled)"},
        ],
    }
    customers = {
        "name": "Customers",
        "table": '"Shop"."Customers"',
        "grain": ["Id"],
        "columns": [_quoted("Id"), _quoted("Name", "string")],
        "measures": [{"name": "customers", "expr": "count(Id)"}],
    }
    return make_engine({"Orders": orders, "Customers": customers})


@pytest.mark.parametrize(
    "query",
    [
        {
            "measures": ["Orders.revenue", "Orders.large"],
            "dimensions": ["Customers.Name"],
            "filters": ["Orders.Amount > 1"],
        },
        {
            "measures": ["count(Orders.Id)", "sum(Orders.Amount)"],
            "dimensions": ["Payer.Name"],
        },
        {
            "measures": ["Orders.twice"],
            "dimensions": [{"field": "Orders.createdAt", "granularity": "month"}],
        },
        {
            "measures": ["Orders.revenue", "Customers.customers"],
            "dimensions": ["Customers.Name"],
        },
    ],
    ids=["join", "aliased join", "computed columns", "two fact tables"],
)
def test_every_physical_name_is_quoted(query):
    tree = sqlglot.parse_one(_engine().query(query).sql, read="postgres")

    physical = {"Id", "customerId", "Amount", "createdAt", "Name"}
    columns = [
        c
        for c in tree.find_all(exp.Column)
        if c.table in ("Orders", "Customers", "Payer")
    ]
    assert columns
    assert [c.sql() for c in columns if c.name in physical and not c.this.quoted] == []
    tables = [t for t in tree.find_all(exp.Table) if t.db]
    assert tables
    assert all(t.this.quoted and t.args["db"].quoted for t in tables)


def test_computed_column_reads_a_physical_column_that_shares_a_name():
    engine = make_engine(
        {
            "orders": {
                "name": "orders",
                "table": "orders",
                "grain": ["id"],
                "columns": [
                    {"name": "id", "type": "number"},
                    {"name": "status", "type": "string", "expr": "upper(status)"},
                    {"name": "paid", "type": "boolean", "expr": "status = 'paid'"},
                ],
            }
        }
    )
    sql = engine.query(
        {"measures": ["count(orders.id)"], "dimensions": ["orders.paid"]}
    ).sql
    assert "orders.status = 'paid'" in sql
    assert "UPPER" not in sql.upper()


@pytest.mark.parametrize("expr", ["upper(name)", "upper(employees.name)"])
def test_computed_column_of_a_join_alias_reads_the_alias(expr):
    engine = make_engine(
        {
            "employees": {
                "name": "employees",
                "table": "employees",
                "grain": ["id"],
                "columns": [
                    {"name": "id", "type": "number"},
                    {"name": "manager_id", "type": "number"},
                    {"name": "name", "type": "string"},
                    {"name": "label", "type": "string", "expr": expr},
                ],
                "joins": [
                    {
                        "to": "employees",
                        "alias": "manager",
                        "on": "employees.manager_id = manager.id",
                        "relationship": "many_to_one",
                    }
                ],
            }
        }
    )
    query = {"measures": ["count(employees.id)"], "dimensions": ["manager.label"]}
    sql = engine.query(query).sql
    assert "UPPER(manager.name)" in sql
    assert "employees.name" not in sql
