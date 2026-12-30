"""Execute queries on `sql:` sources whose names or CTEs repeat a table's name."""

import sqlite3

from conftest import make_engine


def _orders(name: str, **source) -> dict:
    return {
        "name": name,
        "grain": ["id"],
        "columns": [
            {"name": c, "type": "number"} for c in ("id", "customer_id", "amount")
        ],
        "measures": [{"name": "revenue", "expr": "sum(amount)"}],
        **source,
    }


CUSTOMERS = {
    "name": "customers",
    "sql": "select * from raw_customers where id < 3",
    "grain": ["id"],
    "columns": [{"name": "id", "type": "number"}, {"name": "plan", "type": "string"}],
}


def _join(to: str, key: str, **alias) -> dict:
    on = f"{key} = {alias.get('alias', to)}.id"
    return {"to": to, "on": on, "relationship": "many_to_one", **alias}


def _run(sources: list[dict], query: dict) -> list[tuple]:
    db = sqlite3.connect(":memory:")
    db.executescript("""
        create table raw_customers (id, plan);
        insert into raw_customers values (1, 'Pro'), (2, 'Team'), (3, 'Free');
        create table orders (id, customer_id, amount);
        insert into orders values (1, 1, 10), (2, 2, 200), (3, 1, -3000);
        create table orders_agg (id, customer_id, amount);
        insert into orders_agg values (1, 1, 7);
    """)
    engine = make_engine({s["name"]: s for s in sources}, dialect="sqlite")
    return db.execute(engine.query(query).sql).fetchall()


def test_sql_source_does_not_hide_the_table_that_others_read():
    joins = [_join("customers", "customer_id")]
    sales = _orders("orders", sql="select * from orders where amount > 0", joins=joins)
    query = {"measures": ["orders.revenue", "ledger.revenue"]}
    for reads in ({"table": "orders"}, {"sql": "select * from orders"}):
        ledger = _orders("ledger", joins=joins, **reads)
        assert _run([CUSTOMERS, sales, ledger], query) == [(210, -2790)]


def test_step_of_the_query_does_not_hide_a_table():
    joins = [_join("customers", "customer_id")]
    sources = [
        CUSTOMERS,
        _orders("orders", table="orders", joins=joins),
        _orders("rollup", table="orders_agg", joins=joins),
    ]
    query = {"measures": ["orders.revenue", "rollup.revenue"]}
    assert _run(sources, query) == [(-2790, 7)]


def test_sql_source_joined_under_an_alias():
    joins = [_join("customers", "customer_id", alias="buyer")]
    orders = _orders("orders", table="orders", joins=joins)
    query = {"measures": ["orders.revenue"], "dimensions": ["buyer.plan"]}
    assert _run([CUSTOMERS, orders], query) == [("Pro", -2990), ("Team", 200)]


def test_recursive_sql_source():
    sql = """
        with recursive days (id) as (
            select 1 union all select id + 1 from days where id < 4
        )
        select id, 1 as customer_id, id * 10 as amount from days
    """
    assert _run([_orders("plan", sql=sql)], {"measures": ["plan.revenue"]}) == [(100,)]


def test_sql_sources_with_similar_names_are_kept_apart():
    sources = [
        CUSTOMERS,
        _orders("big orders", sql="select * from orders where amount > 50"),
        _orders("big_orders", sql="select * from orders where amount < 50"),
    ]
    for name, revenue in (("big orders", 200), ("big_orders", -2990)):
        assert _run(sources, {"measures": [f"{name}.revenue"]}) == [(revenue,)]
    joined = [
        CUSTOMERS,
        _orders("big orders", sql=sources[1]["sql"], joins=[_join("customers", "id")]),
        _orders("big_orders", sql=sources[2]["sql"], joins=[_join("customers", "id")]),
    ]
    query = {"measures": ["big orders.revenue", "big_orders.revenue"]}
    assert _run(joined, query) == [(200, -2990)]
