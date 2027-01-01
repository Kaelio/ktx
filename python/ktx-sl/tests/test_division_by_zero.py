"""A group that divides by zero has an empty ratio, and the other groups keep theirs."""

import pytest
from conftest import make_engine

REFUNDED = "case when status = 'refunded' then amount end"
ORDERS = {
    "name": "orders",
    "table": "orders",
    "grain": ["id"],
    "columns": [
        {"name": "id", "type": "number"},
        {"name": "region", "type": "string"},
        {"name": "amount", "type": "number"},
        {"name": "status", "type": "string"},
    ],
    "measures": [
        {"name": "revenue", "expr": "sum(amount)"},
        {"name": "refunds", "expr": "count(id)", "filter": "status = 'refunded'"},
        {"name": "per_refund", "expr": "revenue / refunds"},
        {"name": "half_per_refund", "expr": "per_refund / 2"},
        {"name": "inverse", "expr": "refunds / (revenue - 30)"},
        {"name": "inline", "expr": f"sum(amount) / count({REFUNDED})"},
    ],
}


REFUNDS = "NULLIF(COUNT(CASE WHEN orders.status = 'refunded' THEN orders.id END), 0)"


@pytest.mark.parametrize(
    ("measure", "divisor"),
    [
        ("orders.per_refund", REFUNDS),
        ("orders.half_per_refund", REFUNDS),
        ("orders.inverse", "NULLIF(SUM(orders.amount) - 30, 0)"),
        (
            "orders.inline",
            "NULLIF(COUNT(CASE WHEN orders.status = 'refunded' "
            "THEN orders.amount END), 0)",
        ),
        ({"name": "ratio", "expr": "orders.revenue / orders.refunds"}, REFUNDS),
    ],
)
def test_ratio_guards_its_divisor(measure, divisor):
    engine = make_engine({"orders": ORDERS})
    query = {"measures": [measure], "dimensions": ["orders.region"]}
    assert f"/ {divisor}" in " ".join(engine.query(query).sql.split())


@pytest.mark.parametrize(
    "condition", ["orders.per_refund > 1", "orders.revenue / orders.refunds > 1"]
)
def test_filter_guards_its_divisor(condition):
    engine = make_engine({"orders": ORDERS})
    query = {"measures": ["orders.revenue"], "filters": [condition]}
    having = " ".join(engine.query(query).sql.split()).partition("HAVING")[2]
    assert f"/ {REFUNDS}" in having


@pytest.fixture
def ask():
    duckdb = pytest.importorskip("duckdb")
    db = duckdb.connect()
    db.execute("""
        CREATE TABLE orders (id INTEGER, region TEXT, amount INTEGER, status TEXT);
        INSERT INTO orders VALUES
            (1, 'eu', 10, 'paid'), (2, 'eu', 20, 'refunded'), (3, 'us', 40, 'paid');
    """)
    engine = make_engine({"orders": ORDERS}, dialect="duckdb")

    def _ask(measure, filters=()):
        query = {
            "measures": [measure],
            "dimensions": ["orders.region"],
            "filters": list(filters),
        }
        name = measure["name"] if isinstance(measure, dict) else measure.split(".")[1]
        cursor = db.execute(engine.query(query).sql)
        columns = [column[0] for column in cursor.description]
        rows = [dict(zip(columns, row)) for row in cursor.fetchall()]
        return {row["region"]: row[name] for row in rows}

    yield _ask
    db.close()


@pytest.mark.parametrize(
    ("measure", "expected"),
    [
        ("orders.per_refund", {"eu": 30, "us": None}),
        ("orders.half_per_refund", {"eu": 15, "us": None}),
        ("orders.inverse", {"eu": None, "us": 0}),
        ("orders.inline", {"eu": 30, "us": None}),
        (
            {"name": "ratio", "expr": "orders.revenue / orders.refunds"},
            {"eu": 30, "us": None},
        ),
        (
            {"name": "rest", "expr": "orders.revenue % orders.refunds"},
            {"eu": 0, "us": None},
        ),
    ],
)
def test_ratio_is_empty_where_the_divisor_is_zero(ask, measure, expected):
    assert ask(measure) == expected


@pytest.mark.parametrize(
    "condition", ["orders.per_refund > 1", "orders.revenue / orders.refunds > 1"]
)
def test_filter_on_a_ratio_leaves_out_a_division_by_zero(ask, condition):
    assert ask("orders.revenue", [condition]) == {"eu": 30}


@pytest.mark.parametrize(
    ("expr", "expected"),
    [
        ("sum(amount) / 100", "/ 100 AS"),
        ("sum(amount) / nullif(count(id), 0)", "/ NULLIF(COUNT(orders.id), 0) AS"),
        ("sum(amount / id)", "SUM(orders.amount / orders.id) AS"),
    ],
)
def test_other_divisions_stay_as_written(expr, expected):
    measures = [{"name": "value", "expr": expr}]
    engine = make_engine({"orders": {**ORDERS, "measures": measures}})
    sql = engine.query({"measures": ["orders.value"]}).sql
    assert expected in sql.replace("nullif", "NULLIF").replace("count", "COUNT")
