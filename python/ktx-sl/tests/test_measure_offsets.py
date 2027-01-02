"""An offset compares a measure with its value one or more periods earlier."""

import datetime as dt
import sqlite3

import pytest
import sqlglot
from conftest import make_engine
from pydantic import ValidationError
from semantic_layer.duplicate_check import validate_measure_duplicates
from semantic_layer.models import MeasureDefinition

TIME = "orders.ordered_at"
REGION = "orders.region"
DAY, WEEK, MONTH, QUARTER = (
    {"field": TIME, "granularity": grain}
    for grain in ("day", "week", "month", "quarter")
)


def _sources(*extra, **orders):
    total = {"expr": "sum(amount)"}
    measures = [
        {"name": "revenue", **total},
        {"name": "order_count", "expr": "count(*)"},
        {"name": "revenue_7d", **total, "window": "7 days"},
        {"name": "orders_7d", "expr": "count(*)", "window": "7 days"},
        {"name": "revenue_mtd", **total, "grain_to_date": "month"},
        {"name": "last_month", "expr": "revenue", "offset": "1 month"},
        {"name": "orders_last_month", "expr": "count(*)", "offset": "1 month"},
        {"name": "growth", "expr": "revenue / last_month - 1"},
        {"name": "last_week", **total, "offset": "7 days"},
        {"name": "mtd_last_month", "expr": "revenue_mtd", "offset": "1 month"},
        *extra,
    ]
    columns = {
        "id": "number",
        "ordered_at": "time",
        "region": "string",
        "amount": "number",
    }
    return {
        "orders": {
            "name": "orders",
            "table": "orders",
            "grain": ["id"],
            "columns": [{"name": n, "type": t} for n, t in columns.items()],
            "measures": measures,
            **orders,
        }
    }


@pytest.fixture
def ask():
    """10 a day from Jan 1 to Apr 10: EU 7, US 3. None on Jan 20, no US on Jan 25."""
    db = sqlite3.connect(":memory:")
    db.execute(
        "CREATE TABLE orders (id INTEGER, ordered_at TEXT, region TEXT, amount INTEGER)"
    )
    for n in range(100):
        day = dt.date(2026, 1, 1) + dt.timedelta(n)
        for region, amount in (("EU", 7), ("US", 3)):
            if day == dt.date(2026, 1, 20):
                continue
            if day == dt.date(2026, 1, 25) and region == "US":
                continue
            row = (n, f"{day} 10:30:00", region, amount)
            db.execute("INSERT INTO orders VALUES (?, ?, ?, ?)", row)

    def _ask(measures, *dimensions, filters=(), extra=(), **query):
        engine = make_engine(_sources(*extra), dialect="sqlite")
        result = engine.query(
            {
                "measures": [f"orders.{m}" for m in measures],
                "dimensions": list(dimensions),
                "filters": list(filters),
                **query,
            }
        )
        cursor = db.execute(result.sql)
        names = [column[0] for column in cursor.description]
        keys = range(len(dimensions))
        places = [*keys, *(names.index(m) for m in measures)]
        return [tuple(row[i] for i in places) for row in cursor.fetchall()]

    _ask.db = db
    yield _ask
    db.close()


def test_by_month_is_the_whole_earlier_month(ask):
    assert ask(["revenue", "last_month"], MONTH) == [
        ("2026-01-01", 297, None),  # before the first day there is nothing, and not 0
        ("2026-02-01", 280, 297),
        ("2026-03-01", 310, 280),
        ("2026-04-01", 100, 310),  # no row for May, which has no data yet
    ]


def test_by_quarter_counts_every_day_once(ask):
    # March 31 has no day of its own in April.
    assert ask(["revenue", "last_month"], QUARTER) == [
        ("2026-01-01", 887, 577),
        ("2026-04-01", 100, 410),
    ]


def test_by_day_is_the_same_date_or_the_last_one(ask):
    ask.db.execute("UPDATE orders SET amount = 20 WHERE ordered_at LIKE '2026-02-28%'")
    rows = dict(ask(["last_month"], DAY))
    assert rows["2026-03-27"] == 10
    assert [rows[f"2026-03-{day}"] for day in (28, 29, 30, 31)] == [40] * 4
    assert rows["2026-02-20"] is None  # nothing on January 20
    assert max(rows) == "2026-04-10"


def test_by_week(ask):
    rows = ask(["revenue", "last_week"], WEEK, filters=[f"{TIME} < '2026-02-02'"])
    assert rows == [
        ("2025-12-29", 40, None),
        ("2026-01-05", 70, 40),
        ("2026-01-12", 70, 70),
        ("2026-01-19", 57, 70),
        ("2026-01-26", 70, 57),
    ]


def test_follows_the_dimensions(ask):
    rows = {row[:2]: row[2:] for row in ask(["revenue", "last_month"], MONTH, REGION)}
    assert rows["2026-02-01", "EU"] == (196, 210)
    assert rows["2026-02-01", "US"] == (84, 87)


def test_group_with_rows_only_in_the_earlier_period(ask):
    ask.db.execute(
        "DELETE FROM orders WHERE region = 'US' AND ordered_at >= '2026-03-01'"
    )
    rows = {row[:2]: row[2:] for row in ask(["last_month", "growth"], MONTH, REGION)}
    assert rows["2026-03-01", "US"] == (84, -1)
    assert ("2026-04-01", "US") not in rows


@pytest.mark.parametrize(
    ("filters", "expected"),
    [
        (
            [f"{TIME} >= '2026-03-01'"],
            [("2026-03-01", 310, 280), ("2026-04-01", 100, 310)],
        ),
        (
            [f"{TIME} >= '2026-02-01'", f"{TIME} < '2026-03-01'"],
            [("2026-02-01", 280, 297)],
        ),
        # Part of a month is compared with the same part.
        (
            [f"{TIME} < '2026-03-11'", f"{TIME} >= '2026-03-01'"],
            [("2026-03-01", 100, 100)],
        ),
    ],
)
def test_time_filters_choose_the_periods(ask, filters, expected):
    assert ask(["revenue", "last_month"], MONTH, filters=filters) == expected


def test_other_filters_apply_to_the_earlier_rows(ask):
    extra = [
        {
            "name": "eu_last_month",
            "expr": "revenue",
            "filter": "region = 'EU'",
            "offset": "1 month",
        }
    ]
    measures = ["last_month", "eu_last_month"]
    assert ask(measures, MONTH, extra=extra)[-1] == ("2026-04-01", 310, 217)
    rows = ask(measures, MONTH, extra=extra, filters=[f"{REGION} = 'US'"])
    assert rows[-1] == ("2026-04-01", 93, None)


def test_windows_move_as_a_whole(ask):
    # The end of a month is compared with the end of the earlier one.
    assert ask(["revenue_mtd", "mtd_last_month"], MONTH) == [
        ("2026-01-01", 297, None),
        ("2026-02-01", 280, 297),
        ("2026-03-01", 310, 280),
        ("2026-04-01", 100, 100),
    ]
    by_day = dict(ask(["mtd_last_month"], DAY))
    assert by_day["2026-02-28"] == 267  # January 28
    assert ask(["revenue_mtd", "mtd_last_month"]) == [(100, 100)]


def test_formulas_of_windows(ask):
    extra = [
        {"name": "per_order_7d", "expr": "revenue_7d / orders_7d"},
        {"name": "per_order_earlier", "expr": "per_order_7d", "offset": "1 month"},
        {
            "name": "per_order_last_month",
            "expr": "revenue / order_count",
            "offset": "1 month",
        },
        {
            "name": "share_earlier",
            "expr": "revenue_7d / revenue_mtd",
            "offset": "1 month",
        },
    ]
    measures = ["per_order_earlier", "per_order_last_month", "share_earlier"]
    rows = ask(measures, MONTH, extra=extra)
    assert rows[1] == ("2026-02-01", 67 / 13, 297 / 59, 67 / 297)
    assert rows[3] == ("2026-04-01", 5, 5, 0.7)


def test_without_time_dimension(ask):
    filters = [f"{TIME} >= '2026-04-01'"]
    assert ask(["revenue", "last_month"], filters=filters) == [(100, 100)]
    # Nothing is not the same as 0 orders.
    filters = [f"{TIME} < '2026-02-01'", f"{TIME} >= '2026-01-01'"]
    assert ask(["order_count", "orders_last_month"], filters=filters) == [(59, None)]


def test_filter_and_order_by_an_offset(ask):
    filters = ["orders.last_month > 290"]
    assert [row[0] for row in ask(["last_month"], MONTH, filters=filters)] == [
        "2026-02-01",
        "2026-04-01",
    ]
    order = [{"field": "orders.last_month"}]
    rows = ask(["last_month"], MONTH, order_by=order, limit=1)
    assert rows == [("2026-03-01", 280)]


def test_says_how_far_the_last_period_goes(ask):
    engine = make_engine(_sources(), dialect="sqlite")

    def _query(dimension, **query):
        measures = ["orders.revenue", "orders.last_month"]
        return engine.query({"measures": measures, "dimensions": [dimension], **query})

    result = _query(MONTH)
    assert [c.name for c in result.columns][-1] == "ordered_at_as_of"
    assert ask.db.execute(result.sql).fetchall()[-1][-1] == "2026-04-10"
    [note] = result.resolved_plan.window_notes
    assert "The last month has data up to the day in ordered_at_as_of" in note
    assert "compared with all of the earlier one" in note

    march = [f"{TIME} >= '2026-03-01' and {TIME} < '2026-04-01'"]
    rows = ask.db.execute(_query(MONTH, filters=march).sql).fetchall()
    assert rows == [("2026-03-01", 310, 280, "2026-03-31")]

    by_day = _query(DAY)
    assert "as_of" not in by_day.sql
    assert by_day.resolved_plan.window_notes == []


def test_reads_only_the_rows_that_the_periods_need():
    query = {
        "measures": ["orders.last_month"],
        "dimensions": [MONTH],
        "filters": [f"{TIME} >= '2026-03-01'", f"{TIME} < '2026-04-01'"],
    }
    sql = " ".join(make_engine(_sources()).query(query).sql.split())
    rows = sql.split("orders_1_month_earlier_agg AS (")[1]
    assert f"AND {TIME} >= '2026-01-27' AND {TIME} <= '2026-03-05'" in rows


@pytest.mark.parametrize(
    ("measure", "query", "message"),
    [
        ("last_month", {"dimensions": [WEEK]}, "such as '4 weeks' or '52 weeks'"),
        ("mtd_last_month", {"dimensions": [WEEK]}, "such as '4 weeks' or '52 weeks'"),
        ("last_week", {"dimensions": [MONTH]}, "months, quarters or years"),
        ("last_week", {"dimensions": [QUARTER]}, "months, quarters or years"),
        ("last_10_days", {"dimensions": [WEEK]}, "10 days earlier isn't a whole week"),
        ("last_month", {}, "needs a period to compare with the one 1 month earlier"),
        ("last_month", {"dimensions": [TIME]}, "an offset moves a whole day"),
        (
            "last_month",
            {"dimensions": [f"date_trunc('month', {TIME})"]},
            "a measure that has an offset .* with a granularity",
        ),
        (
            "last_month",
            {
                "dimensions": [MONTH],
                "filters": [f"{TIME} > '2026-03-01' or {REGION} = 'US'"],
            },
            "a measure that has an offset .* can't also read other columns",
        ),
    ],
)
def test_rejects_what_can_not_be_compared(measure, query, message):
    extra = {"name": "last_10_days", "expr": "revenue", "offset": "10 days"}
    with pytest.raises(ValueError, match=message):
        make_engine(_sources(extra)).query({"measures": [f"orders.{measure}"], **query})


@pytest.mark.parametrize(
    "measure",
    [
        {"expr": "last_month", "offset": "1 month"},
        {"expr": "last_month", "filter": "region = 'EU'"},
        {"expr": "last_month", "window": "7 days"},
        {"expr": "revenue_7d", "offset": "1 month", "filter": "region = 'EU'"},
        {"expr": "revenue_7d / sum(amount)", "offset": "1 month"},
    ],
)
def test_rejects_an_offset_that_it_can_not_apply(measure):
    engine = make_engine(_sources({"name": "other", **measure}))
    engine.query({"measures": ["orders.last_month"], "dimensions": [MONTH]})
    with pytest.raises(ValueError, match="a window or an offset of its own"):
        engine.query({"measures": ["orders.other"], "dimensions": [MONTH]})


def test_broken_offset_only_fails_its_own_queries(ask):
    broken = {"name": "broken", "expr": "revenue_7d /", "offset": "1 month"}
    assert ask(["revenue"], extra=[broken]) == [(987,)]


def test_fields():
    measure = MeasureDefinition(
        name="m", expr="n", offset=" 1  Month ", time_column="t"
    )
    assert measure.offset == "1 month"
    for offset in ("1", "0 days", "12 hours", "-1 month"):
        with pytest.raises(ValidationError, match="offset"):
            MeasureDefinition(name="m", expr="n", offset=offset)


def test_finds_the_time_column():
    sources = _sources()
    sources["orders"]["columns"].append({"name": "shipped_at", "type": "time"})
    errors = make_engine(sources).validate().errors
    assert any("'last_month'" in e and "has an offset, so" in e for e in errors)
    sources["orders"]["default_time_dimension"] = {"dbt": "ordered_at"}
    assert make_engine(sources).validate().errors == []


def test_same_aggregate_with_another_offset_is_no_duplicate():
    total = {"expr": "sum(amount)"}
    measures = [
        {"name": "revenue", **total},
        {"name": "last_month", **total, "offset": "1 month"},
        {"name": "last_year", **total, "offset": "1 year"},
    ]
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
    measures = ["orders.last_month", "orders.mtd_last_month", "orders.growth"]
    sql = engine.query({"measures": measures, "dimensions": [MONTH]}).sql
    assert sqlglot.parse_one(sql, read=dialect)
