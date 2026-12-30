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
    return make_engine(EVENTS, dialect).query({"measures": ["events.n"], "dimensions": dims}).sql


def test_grain_case_gives_one_column():
    sql = _sql("postgres", "month", "Month")
    assert "ts_Month" not in sql
    # once in SELECT, once in GROUP BY
    assert sql.count("DATE_TRUNC('month', events.ts)") == 2
