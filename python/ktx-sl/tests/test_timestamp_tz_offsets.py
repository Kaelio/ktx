"""Time columns whose rows have different UTC offsets, as in Snowflake TIMESTAMP_TZ."""

from __future__ import annotations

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
        "measures": [
            {"name": "n", "expr": "count(id)"},
            {"name": "n_mtd", "expr": "count(id)", "grain_to_date": "month"},
        ],
    }
}


def _sql(dialect: str, measure: str) -> str:
    return (
        make_engine(EVENTS, dialect)
        .query(
            {
                "measures": [f"events.{measure}"],
                "dimensions": [{"field": "events.ts", "granularity": "month"}],
            }
        )
        .sql
    )


def test_snowflake_plain_grouping_strips_the_offset():
    sql = _sql("snowflake", "n")
    assert "DATE_TRUNC('MONTH', CAST(events.ts AS TIMESTAMPNTZ))" in sql
    assert "DATE_TRUNC('MONTH', events.ts)" not in sql


def test_sqlserver_plain_grouping_strips_the_offset():
    sql = _sql("tsql", "n")
    assert "DATETRUNC(MONTH, CAST(events.ts AS DATETIME2))" in sql
    assert "DATETRUNC(MONTH, events.ts)" not in sql


def test_snowflake_window_day_list_and_row_match_share_one_space():
    sql = _sql("snowflake", "n_mtd")
    # The last moment isn't always the last local day.
    assert "MAX(CAST(events.ts AS TIMESTAMPNTZ))" in sql
    assert "MIN(CAST(events.ts AS TIMESTAMPNTZ))" in sql
    # The row's day, matched against the list, is stripped the same way.
    assert "DATE_TRUNC('DAY', CAST(events.ts AS TIMESTAMPNTZ)) = " in sql
    # The rows are read from two days before, as offsets differ by up to 26 hours.
    assert "DATEADD(DAY, -2, (SELECT" in " ".join(sql.split()).replace("( ", "(")
    # No truncation reads the raw offset-bearing column.
    assert "DATE_TRUNC('DAY', events.ts)" not in sql


@pytest.mark.parametrize("dialect", ["postgres", "duckdb", "mysql"])
def test_offset_free_dialects_are_unchanged(dialect):
    sql = _sql(dialect, "n")
    assert "TIMESTAMPNTZ" not in sql.upper().replace("_", "")
    assert "DATETIME2" not in sql.upper()
