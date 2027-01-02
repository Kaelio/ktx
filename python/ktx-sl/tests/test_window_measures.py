"""Rolling windows and totals to date follow the query's dimensions and filters."""

import datetime as dt
import sqlite3

import pytest
import sqlglot
from conftest import make_engine
from pydantic import ValidationError
from semantic_layer.duplicate_check import validate_measure_duplicates
from semantic_layer.models import MeasureDefinition

TIME = "orders.ordered_at"
DAY = {"field": TIME, "granularity": "day"}
MONTH = {"field": TIME, "granularity": "month"}


def _sources(**orders):
    columns = {
        "id": "number",
        "ordered_at": "time",
        "region": "string",
        "amount": "number",
        "customer_id": "number",
    }
    measures = [
        {"name": "revenue", "expr": "sum(amount)"},
        {"name": "order_count", "expr": "count(*)"},
        {"name": "revenue_7d", "expr": "sum(amount)", "window": "7 days"},
        {"name": "revenue_mtd", "expr": "sum(amount)", "grain_to_date": "month"},
        {"name": "orders_7d", "expr": "count(*)", "window": "1 week"},
        {
            "name": "buyers_7d",
            "expr": "count(distinct customer_id)",
            "window": "7 days",
        },
        {"name": "average_7d", "expr": "avg(amount)", "window": "7 days"},
        {
            "name": "eu_7d",
            "expr": "sum(amount)",
            "filter": "region = 'EU'",
            "window": "7 days",
        },
        {"name": "per_order_7d", "expr": "revenue_7d / orders_7d"},
        {"name": "per_order", "expr": "revenue / order_count", "window": "7 days"},
        {"name": "month_share", "expr": "revenue_7d / revenue"},
    ]
    return {
        "orders": {
            "name": "orders",
            "table": "orders",
            "grain": ["id"],
            "columns": [{"name": n, "type": t} for n, t in columns.items()],
            "joins": [
                {
                    "to": "customers",
                    "on": "customer_id = customers.id",
                    "relationship": "many_to_one",
                }
            ],
            "measures": measures,
            **orders,
        },
        "customers": {
            "name": "customers",
            "table": "customers",
            "grain": ["id"],
            "columns": [
                {"name": "id", "type": "number"},
                {"name": "segment", "type": "string"},
            ],
        },
    }


@pytest.fixture
def ask():
    """10 a day from Jan 1 to Feb 10: EU 7, US 3. None on Jan 20, no US on Jan 25."""
    db = sqlite3.connect(":memory:")
    db.executescript("""
        CREATE TABLE orders (
            id INTEGER, ordered_at TEXT, region TEXT, amount INTEGER, customer_id INTEGER
        );
        CREATE TABLE customers (id INTEGER, segment TEXT);
        INSERT INTO customers VALUES (1, 'big'), (2, 'small');
    """)
    for n in range(41):
        day = dt.date(2026, 1, 1) + dt.timedelta(n)
        for region, amount, customer in (("EU", 7, 1), ("US", 3, 2)):
            if day == dt.date(2026, 1, 20):
                continue
            if day == dt.date(2026, 1, 25) and region == "US":
                continue
            db.execute(
                "INSERT INTO orders VALUES (?, ?, ?, ?, ?)",
                (n, f"{day} 10:30:00", region, amount, customer),
            )

    def _ask(measures, *dimensions, filters=(), sources=None, **query):
        engine = make_engine(sources or _sources(), dialect="sqlite")
        cursor = db.execute(
            engine.query(
                {
                    "measures": [
                        f"orders.{m}" if isinstance(m, str) else m for m in measures
                    ],
                    "dimensions": list(dimensions),
                    "filters": list(filters),
                    **query,
                }
            ).sql
        )
        names = [column[0] for column in cursor.description]
        keys = len(dimensions)
        asked = [m if isinstance(m, str) else m["name"] for m in measures]
        return [
            (*row[:keys], *(row[names.index(m)] for m in asked), *row[len(names) :])
            for row in cursor.fetchall()
        ]

    _ask.db = db
    yield _ask
    db.close()


def test_by_day(ask):
    rows = dict(ask(["revenue_7d"], DAY))
    assert len(rows) == 41
    assert rows["2026-01-01"] == 10  # the first days have a shorter window
    assert rows["2026-01-07"] == 70
    assert rows["2026-01-20"] == 60  # a day without rows
    assert rows["2026-02-10"] == 70


def test_follows_the_dimensions(ask):
    rows = {row[:2]: row[2] for row in ask(["revenue_7d"], DAY, "orders.region")}
    assert rows["2026-02-10", "EU"] == 49
    assert rows["2026-02-10", "US"] == 21
    assert rows["2026-01-25", "US"] == 15
    by_segment = ask(["revenue_7d"], "customers.segment")
    assert by_segment == [("big", 49), ("small", 21)]


def test_longer_grain_takes_the_last_day(ask):
    assert ask(["revenue_7d", "revenue_mtd", "revenue"], MONTH) == [
        ("2026-01-01", 67, 297, 297),
        ("2026-02-01", 70, 100, 100),
    ]


def test_without_time_dimension_says_which_day(ask):
    engine = make_engine(_sources(), dialect="sqlite")
    result = engine.query({"measures": ["orders.revenue_7d", "orders.revenue"]})
    assert ask.db.execute(result.sql).fetchall() == [(70, 397, "2026-02-10")]
    assert [c.name for c in result.columns][-1] == "ordered_at_as_of"
    [note] = result.resolved_plan.window_notes
    assert "the last day that has data, which is in ordered_at_as_of" in note


def test_notes_only_where_the_day_is_not_shown():
    engine = make_engine(_sources())

    def _notes(*dimensions):
        query = {"measures": ["orders.revenue_7d"], "dimensions": list(dimensions)}
        return engine.query(query).resolved_plan.window_notes

    assert _notes(DAY) == []
    assert "the last day of each month" in _notes(MONTH)[0]


def test_hidden_time_column_is_not_returned():
    sources = _sources()
    sources["orders"]["columns"][1]["visibility"] = "hidden"
    result = make_engine(sources).query({"measures": ["orders.revenue_7d"]})
    assert "as_of" not in result.sql
    assert "ordered_at_as_of" not in result.resolved_plan.window_notes[0]


@pytest.mark.parametrize(
    ("filters", "expected"),
    [
        (
            [f"{TIME} >= '2026-01-18'", f"{TIME} < '2026-01-21'"],
            {"2026-01-18": 70, "2026-01-19": 70, "2026-01-20": 60},
        ),
        (
            [f"{TIME} between '2026-01-19' and '2026-01-20'"],
            {"2026-01-19": 70, "2026-01-20": 60},
        ),
        ([f"date({TIME}) = '2026-01-20'"], {"2026-01-20": 60}),
        (["ORDERED_AT >= '2026-02-10'"], {"2026-02-10": 70}),
        ([f"'2026-02-09 00:00:00' <= {TIME}"], {"2026-02-09": 70, "2026-02-10": 70}),
        # No day after the last one with rows.
        (
            [f"{TIME} >= '2026-02-10' and {TIME} < '2027-01-01'"],
            {"2026-02-10": 70},
        ),
        (
            [f"{TIME} < '2026-01-02' or {TIME} > '2026-02-09'"],
            {"2026-01-01": 10, "2026-02-10": 70},
        ),
    ],
)
def test_time_filters_choose_the_days(ask, filters, expected):
    assert dict(ask(["revenue_7d"], DAY, filters=filters)) == expected


def test_text_that_is_no_iso_date_stays_as_written():
    query = {
        "measures": ["orders.revenue_7d"],
        "dimensions": [DAY],
        "filters": [f"{TIME} >= '01/18/2026'"],
    }
    sql = make_engine(_sources()).query(query).sql
    assert sql.count("'01/18/2026'") == 1
    assert "ktx_list.ktx_day >= '01/18/2026'" in sql


def test_other_filters_apply_to_the_rows(ask):
    filters = [f"{TIME} >= '2026-02-10'", "orders.region = 'US'"]
    assert ask(["revenue_7d", "eu_7d"], DAY, filters=filters) == [
        ("2026-02-10", 21, None)
    ]


def test_group_without_recent_rows_is_not_shown_as_current(ask):
    ask.db.execute(
        "DELETE FROM orders WHERE region = 'US' AND ordered_at >= '2026-02-01'"
    )
    assert ask(["revenue_7d"], "orders.region") == [("EU", 49)]
    assert ask(["revenue_7d"], filters=["orders.region = 'US'"]) == [(None,)]


def test_aggregates_read_the_rows_of_the_window(ask):
    ask.db.execute(
        "UPDATE orders SET customer_id = 3 WHERE ordered_at LIKE '2026-02-05%'"
    )
    [row] = ask(["buyers_7d", "average_7d", "orders_7d"])
    assert row == (3, 5, 14)


def test_measures_built_from_windows(ask):
    assert ask(["per_order_7d", "per_order"]) == [(5, 5)]
    assert ask(["month_share"], MONTH)[1] == ("2026-02-01", 0.7)
    ratio = {"name": "ratio", "expr": "orders.revenue_7d / sum(orders.amount)"}
    assert ask([ratio], MONTH)[1] == ("2026-02-01", 0.7)


def test_filter_and_order_by_a_window(ask):
    rows = ask(["revenue_7d"], DAY, filters=["orders.revenue_7d < 30"])
    assert rows == [("2026-01-01", 10), ("2026-01-02", 20)]
    order = [{"field": "orders.revenue_7d"}]
    assert ask(["revenue_7d"], DAY, order_by=order, limit=1) == [("2026-01-01", 10)]
    # The total that a filter writes out is not the one of the window.
    rows = ask(["revenue_7d"], MONTH, filters=["sum(orders.amount) > 200"])
    assert rows == [("2026-01-01", 67)]


@pytest.mark.parametrize(
    ("window", "last_day", "first_day"),
    [
        ("1 month", "2026-03-31", "2026-03-01"),
        ("1 month", "2026-03-15", "2026-02-16"),
        ("1 month", "2026-02-28", "2026-01-29"),
        ("1 quarter", "2026-05-31", "2026-03-01"),
        ("1 year", "2028-02-29", "2027-03-01"),
        ("2 weeks", "2026-03-14", "2026-03-01"),
    ],
)
def test_start_of_a_window(ask, window, last_day, first_day):
    day_before = dt.date.fromisoformat(first_day) - dt.timedelta(1)
    ask.db.execute("DELETE FROM orders")
    ask.db.executemany(
        "INSERT INTO orders VALUES (1, ?, 'EU', ?, 1)",
        [(str(day_before), 1000), (first_day, 20), (last_day, 3)],
    )
    measures = [{"name": "total", "expr": "sum(amount)", "window": window}]
    assert ask(["total"], sources=_sources(measures=measures)) == [(23,)]


def test_days_of_several_years(ask):
    ask.db.execute("INSERT INTO orders VALUES (1, '2001-06-01', 'EU', 5, 1)")
    rows = ask(["revenue_7d"], DAY)
    # A day is left out if its whole window is empty.
    assert rows[:7] == [(f"2001-06-0{day}", 5) for day in range(1, 8)]
    assert rows[7] == ("2026-01-01", 10)
    assert len(rows) == 48


def test_reads_only_the_rows_that_the_days_need():
    query = {
        "measures": ["orders.revenue_7d"],
        "dimensions": [DAY],
        "filters": [f"{TIME} >= '2026-01-18'", f"{TIME} < DATE '2026-01-21'"],
    }
    sql = " ".join(make_engine(_sources()).query(query).sql.split())
    days, rows = sql.split("orders_7_days_agg AS (")
    # Up to 31 days further, to tell days without rows from the end of the data.
    assert (
        f"WHERE {TIME} >= '2026-01-17' AND {TIME} <= CAST('2026-02-22' AS DATE)" in days
    )
    assert (
        f"AND {TIME} >= '2026-01-10' AND {TIME} <= CAST('2026-01-22' AS DATE)" in rows
    )


@pytest.mark.parametrize(
    ("query", "message"),
    [
        ({"dimensions": [TIME]}, "a window ends on a whole day"),
        (
            {"dimensions": [{"field": TIME, "granularity": "hour"}]},
            "a window ends on a whole day",
        ),
        (
            {"filters": [f"{TIME} > '2026-01-18' or orders.region = 'US'"]},
            "can't also read other columns",
        ),
        ({"filters": ["orders.day >= '2026-01-18'"]}, "Use 'orders.ordered_at'."),
        ({"dimensions": ["orders.day"]}, "with a granularity"),
        ({"dimensions": [f"date_trunc('month', {TIME})"]}, "with a granularity"),
        ({"dimensions": ["date_trunc('month', ORDERED_AT)"]}, "with a granularity"),
        ({"dimensions": [f"cast({TIME} as date)"]}, "with a granularity"),
        (
            {
                "dimensions": [
                    {"field": f"cast({TIME} as date)", "granularity": "month"}
                ]
            },
            "with a granularity",
        ),
        (
            {"dimensions": [DAY, f"orders.region || extract(year from {TIME})"]},
            "with a granularity",
        ),
    ],
)
def test_rejects_what_can_not_choose_days(query, message):
    sources = _sources()
    sources["orders"]["columns"].append(
        {"name": "day", "type": "string", "expr": "date(ORDERED_AT)"}
    )
    engine = make_engine(sources)
    with pytest.raises(ValueError, match=message):
        engine.query({"measures": ["orders.revenue_7d"], **query})


@pytest.mark.parametrize("extra", [{"filter": "region = 'EU'"}, {"window": "3 days"}])
def test_rejects_a_second_window_or_filter(extra):
    measures = [
        {"name": "revenue_7d", "expr": "sum(amount)", "window": "7 days"},
        {"name": "other", "expr": "revenue_7d", **extra},
    ]
    with pytest.raises(ValueError, match="which has a window or an offset of its own"):
        make_engine(_sources(measures=measures)).query({"measures": ["orders.other"]})


@pytest.mark.parametrize(
    "fields",
    [
        {"window": "7"},
        {"window": "0 days"},
        {"window": "12 hours"},
        {"window": "7 days", "grain_to_date": "month"},
        {"grain_to_date": "day"},
        {"time_column": "ordered_at"},
    ],
)
def test_rejects_invalid_fields(fields):
    with pytest.raises(ValidationError):
        MeasureDefinition(name="total", expr="sum(amount)", **fields)


def test_finds_the_time_column(ask):
    def _errors(sources):
        return make_engine(sources).validate().errors

    shipped = {"name": "shipped_at", "type": "time", "expr": "'2026-01-01'"}
    sources = _sources()
    sources["orders"]["columns"].append(shipped)
    assert (
        "must name one of its time columns: ordered_at, shipped_at"
        in _errors(sources)[0]
    )

    sources["orders"]["default_time_dimension"] = {"dbt": "ordered_at"}
    assert _errors(sources) == []
    assert ask(["revenue_7d"], sources=sources) == [(70,)]

    del sources["orders"]["default_time_dimension"]
    sources["orders"]["columns"][1]["role"] = "time"
    assert _errors(sources) == []

    sources["orders"]["measures"][2]["time_column"] = "region"
    assert "which is not one of its time columns" in _errors(sources)[0]


def test_same_aggregate_with_another_window_is_no_duplicate():
    measures = _sources()["orders"]["measures"][:4]
    engine = make_engine(_sources(measures=measures))
    assert validate_measure_duplicates(engine.sources) == []


@pytest.mark.parametrize(
    "dialect",
    [
        "athena",
        "bigquery",
        "clickhouse",
        "databricks",
        "mysql",
        "postgres",
        "snowflake",
        "tsql",
    ],
)
def test_sql_parses_in_each_dialect(dialect):
    engine = make_engine(_sources(), dialect=dialect)
    sql = engine.query(
        {"measures": ["orders.revenue_7d", "orders.revenue_mtd"], "dimensions": [MONTH]}
    ).sql
    assert sqlglot.parse_one(sql, read=dialect)
    assert "RECURSIVE" not in sql.upper()
