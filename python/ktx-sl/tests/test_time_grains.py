"""Time grains per dialect (#435).

A grain a dialect can't truncate used to come back as the raw timestamp, so
the query grouped by every distinct value under a column still named
`ts_minute`. Grains now either work or fail with an error naming the dialect.
"""

from __future__ import annotations

import sqlite3

import pytest

from conftest import make_engine

EVENTS = {
    "events": {
        "name": "events",
        "table": "events",
        "grain": ["id"],
        "columns": [
            {"name": "id", "type": "number"},
            {"name": "ts", "type": "time", "role": "time"},
        ],
        "measures": [{"name": "n", "expr": "count(id)"}],
    }
}


def _sql(dialect: str, *grains: str) -> str:
    dims = [{"field": "events.ts", "granularity": g} for g in grains]
    return (
        make_engine(EVENTS, dialect)
        .query({"measures": ["events.n"], "dimensions": dims})
        .sql
    )


def test_grain_case_gives_one_column():
    sql = _sql("postgres", "month", "Month")
    assert "ts_Month" not in sql
    # once in SELECT, once in GROUP BY
    assert sql.count("DATE_TRUNC('month', events.ts)") == 2


ROWS = [
    (1, "2026-01-05 09:10:12"),
    (2, "2026-01-05 09:10:12"),
    (3, "2026-01-05 09:10:48"),
    (4, "2026-01-05 09:11:30"),
]


def _run_sqlite(grain: str) -> list[tuple]:
    db = sqlite3.connect(":memory:")
    db.execute("create table events(id integer, ts text)")
    db.executemany("insert into events values (?, ?)", ROWS)
    return db.execute(_sql("sqlite", grain)).fetchall()


def test_sqlite_minute_buckets():
    assert _run_sqlite("minute") == [
        ("2026-01-05 09:10:00", 3),
        ("2026-01-05 09:11:00", 1),
    ]


def test_sqlite_second_buckets():
    assert _run_sqlite("second") == [
        ("2026-01-05 09:10:12", 2),
        ("2026-01-05 09:10:48", 1),
        ("2026-01-05 09:11:30", 1),
    ]


def test_mysql_minute_and_second_keep_time_of_day():
    # CI has no MySQL; the PR shows the same SQL run on MySQL 8.
    minute = _sql("mysql", "minute")
    second = _sql("mysql", "second")
    assert "DATE_FORMAT(events.ts, '%Y-%m-%d %H:%i:00')" in minute
    # sqlglot writes %H:%i:%s as the equivalent %T
    assert "DATE_FORMAT(events.ts, '%Y-%m-%d %T')" in second
    assert "DATE(DATE_FORMAT" not in minute + second


@pytest.mark.parametrize(
    ("dialect", "grain"),
    [
        ("sqlite", "week_monday"),
        ("sqlite", "millisecond"),
        ("mysql", "week_monday"),
        ("postgres", "week_monday"),
        ("duckdb", "week_sunday"),
    ],
)
def test_unsupported_grain_names_grain_and_dialect(dialect, grain):
    with pytest.raises(ValueError, match=f"'{grain}' is not supported on {dialect}"):
        _sql(dialect, grain)


def test_bigquery_keeps_weekday_weeks():
    assert "WEEK(MONDAY)" in _sql("bigquery", "week_monday")
