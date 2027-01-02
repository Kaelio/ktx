"""Rolling windows and period-to-date totals: their units, dates and time filters.

Each day that a query shows reads the rows of its own window, so the SQL needs a list
of days, and the filters on the time column apply to that list instead of to the rows.
"""

from __future__ import annotations

import datetime as dt
import re
from collections.abc import Sequence

from sqlglot import exp

from semantic_layer.models import MeasureWindow
from semantic_layer.parser import parse_predicate

# The longest that a unit can be.
_MAX_DAYS = {"day": 1, "week": 7, "month": 31, "quarter": 92, "year": 366}
_MONTHS = {"month": 1, "quarter": 3, "year": 12}

# How far after the end of a time filter to look for rows. If there are some, the
# days before them without rows are gaps, and not the end of the data.
_GAP_DAYS = 31

_ISO_DAY = re.compile(r"^(\d{4}-\d{2}-\d{2})(?![\d-])")
_MIDNIGHT = re.compile(r"^(\d{4}-\d{2}-\d{2})[ T]00:00(:00(\.0+)?)?$")


def add_days(date: str, days: str | int, dialect: str) -> str:
    """`date` moved by a number of days, in the type of `date` where possible."""
    if dialect in ("postgres", "duckdb"):
        return f"({date} + ({days}) * INTERVAL '1' DAY)"
    if dialect == "bigquery":
        # DATE_ADD is only for dates, and TIMESTAMP_ADD only for timestamps.
        return f"({date} + INTERVAL ({days}) DAY)"
    if dialect == "mysql":
        return f"DATE_ADD({date}, INTERVAL ({days}) DAY)"
    if dialect == "sqlite":
        return f"DATE({date}, ({days}) || ' days')"
    if dialect == "clickhouse":
        return f"addDays({date}, {days})"
    if dialect == "athena":
        return f"DATE_ADD('day', {days}, {date})"
    return f"DATEADD(DAY, {days}, {date})"


def _months_before(date: str, months: int, dialect: str) -> str:
    """The same day `months` earlier, or the last day of a month that is too short."""
    if dialect in ("postgres", "duckdb"):
        return f"({date} - INTERVAL '{months}' MONTH)"
    if dialect == "bigquery":
        # A timestamp can't be moved by months, so count the days.
        day = f"CAST({date} AS DATE)"
        earlier = f"DATE_SUB({day}, INTERVAL ({months}) MONTH)"
        return add_days(date, f"-DATE_DIFF({day}, {earlier}, DAY)", dialect)
    if dialect == "mysql":
        return f"DATE_SUB({date}, INTERVAL {months} MONTH)"
    if dialect == "sqlite":
        # SQLite turns February 31 into March 3.
        last_day = f"'start of month', '-{months - 1} months', '-1 day'"
        return f"MIN(DATE({date}, '-{months} months'), DATE({date}, {last_day}))"
    if dialect == "clickhouse":
        return f"addMonths({date}, -{months})"
    if dialect == "athena":
        return f"DATE_ADD('month', -{months}, {date})"
    return f"DATEADD(MONTH, -{months}, {date})"


def months_start(window: MeasureWindow, day: str, dialect: str) -> str:
    """The first day of a window of months, quarters or years that ends on `day`."""
    months = window.count * _MONTHS[window.unit]
    return add_days(_months_before(day, months, dialect), 1, dialect)


def max_days(window: MeasureWindow) -> int:
    """The most days that a window can have."""
    return window.count * _MAX_DAYS[window.unit]


def column_ref(expr: str, dialect: str) -> tuple[str, str] | None:
    """The (source, column) that `expr` names, if it is only a name."""
    node = parse_predicate(expr, dialect).unnest()
    return (node.table, node.name) if isinstance(node, exp.Column) else None


def is_column(node: exp.Expression, source: str, name: str) -> bool:
    """Whether `node` is this column. A name without quotes can have any case."""
    if not isinstance(node, exp.Column) or node.table not in ("", source):
        return False
    if node.this.args.get("quoted"):
        return node.name == name
    return node.name.lower() == name.lower()


class TimeFilters:
    """The filters of a query that read the time column of a window."""

    def __init__(self, filters: Sequence[str], time_column: str, dialect: str):
        self.dialect = dialect
        self._time = column_ref(time_column, dialect)
        self.days: list[str] = []
        self.rows: list[str] = []
        for f in filters:
            tree = parse_predicate(f, dialect)
            on_time = {self._is_time(c) for c in tree.find_all(exp.Column)}
            if True not in on_time:
                self.rows.append(f)
            elif False in on_time or tree.find(exp.Query):
                raise ValueError(
                    f"Filter '{f}' can't be used with a measure that has a window on "
                    f"'{time_column}': it chooses the days to show, so it can't also "
                    f"read other columns."
                )
            else:
                self.days.append(f)

    def _is_time(self, node: exp.Expression) -> bool:
        return self._time is not None and is_column(node, *self._time)

    def on_day(self, day: str) -> list[str]:
        """The time filters, applied to a day of the list."""
        value = parse_predicate(day, self.dialect)

        def _replace(node: exp.Expression) -> exp.Expression:
            if self._is_time(node):
                return value.copy()
            if self.dialect == "sqlite" and node.is_string:
                # Dates are text here, and '2026-01-18' sorts before its own midnight.
                return exp.Literal.string(_MIDNIGHT.sub(r"\1", node.name))
            return node

        return [
            parse_predicate(f, self.dialect).transform(_replace).sql(self.dialect)
            for f in self.days
        ]

    def has_start(self) -> bool:
        """Whether a filter says from which day on."""
        return any(operator == ">=" for _, operator, _ in self._limits())

    def near_days(self) -> list[str]:
        """Conditions on the rows that tell which is the last day to show."""
        return self._conditions(before=1, after=_GAP_DAYS + 1)

    def near_rows(self, window: MeasureWindow) -> list[str]:
        """Conditions that only rule out rows of no window, for a partitioned table."""
        return self._conditions(before=max_days(window) + 1, after=1)

    def _conditions(self, before: int, after: int) -> list[str]:
        return [
            f"{side.sql(self.dialect)} {operator} "
            f"{self._moved(value, -before if operator == '>=' else after)}"
            for side, operator, value in self._limits()
        ]

    def _limits(self) -> list[tuple[exp.Expression, str, exp.Expression]]:
        """The first and last times in the filters, as (time, '>=' or '<=', value)."""
        limits = []
        for f in self.days:
            tree = parse_predicate(f, self.dialect).unnest()
            for part in tree.flatten() if isinstance(tree, exp.And) else [tree]:
                part = part.unnest()
                if isinstance(part, exp.Between):
                    sides = [(">=", part.args["low"]), ("<=", part.args["high"])]
                    time = part.this
                elif isinstance(part, exp.EQ | exp.GT | exp.GTE | exp.LT | exp.LTE):
                    time, value = part.left, part.right
                    swapped = not self._is_time_or_date(time)
                    if swapped:
                        time, value = value, time
                    is_start = isinstance(part, exp.GT | exp.GTE) != swapped
                    operators = (
                        [">=", "<="]
                        if isinstance(part, exp.EQ)
                        else [">=" if is_start else "<="]
                    )
                    sides = [(operator, value) for operator in operators]
                else:
                    continue
                if self._is_time_or_date(time):
                    limits += [
                        (time, operator, value)
                        for operator, value in sides
                        if self._can_move(value)
                    ]
        return limits

    @staticmethod
    def _can_move(value: exp.Expression) -> bool:
        """Whether a limit is a date: text such as '01/18/2026' could be in any order."""
        if value.is_string:
            return bool(_ISO_DAY.match(value.name))
        return not value.is_number and not value.find(exp.Column)

    def _is_time_or_date(self, node: exp.Expression) -> bool:
        """Whether `node` is the time column, or its date."""
        if isinstance(node, exp.Cast) and node.to.is_type("date"):
            node = node.this
        elif isinstance(node, exp.Date | exp.TsOrDsToDate):
            node = node.this
        elif isinstance(node, exp.Anonymous) and node.name.lower() == "todate":
            node = node.expressions[0]
        return self._is_time(node)

    def _moved(self, value: exp.Expression, days: int) -> str:
        """`value` moved by some days, in the type that the filter gave it."""
        literals = [n for n in value.find_all(exp.Literal) if n.is_string]
        others = [
            n
            for n in value.find_all(exp.Func, exp.Binary, exp.Interval)
            if not isinstance(
                n, exp.Cast | exp.Date | exp.Timestamp | exp.TsOrDsToDate | exp.Datetime
            )
        ]
        if len(literals) == 1 and not others:
            # Text can be a date, a timestamp or only text, so it has to stay text.
            if match := _ISO_DAY.match(literals[0].name):
                try:
                    moved = dt.date.fromisoformat(match[1]) + dt.timedelta(days)
                except (ValueError, OverflowError):
                    return value.sql(self.dialect)
                text = exp.Literal.string(moved.isoformat() + literals[0].name[10:])
                if literals[0] is value:
                    return text.sql(self.dialect)
                value = value.copy()
                next(n for n in value.find_all(exp.Literal) if n.is_string).replace(
                    text
                )
                return value.sql(self.dialect)
        text = value.sql(self.dialect)
        if self.dialect == "bigquery" and isinstance(
            value.unnest(), exp.CurrentDate | exp.Date | exp.DateAdd | exp.DateSub
        ):
            return f"DATE_ADD({text}, INTERVAL ({days}) DAY)"  # stays a date
        return add_days(f"({text})", days, self.dialect)
