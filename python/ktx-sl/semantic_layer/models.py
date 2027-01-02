from __future__ import annotations

import re
from enum import Enum
from typing import Any, Literal

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    ValidationInfo,
    field_validator,
    model_validator,
)


# ── Source Definition Models ──────────────────────────────────────────


class ColumnVisibility(str, Enum):
    PUBLIC = "public"
    INTERNAL = "internal"
    HIDDEN = "hidden"


class ColumnRole(str, Enum):
    TIME = "time"
    DEFAULT = "default"


class ColumnDbtConstraints(BaseModel):
    not_null: bool | None = None
    unique: bool | None = None


class DbtDataTestRef(BaseModel):
    name: str
    package: str
    kwargs: dict[str, Any] | None = None


class SourceColumnTests(BaseModel):
    dbt: list[DbtDataTestRef] | None = None
    dbt_by_package: dict[str, list[str]] | None = None


_DEFAULT_DESCRIPTION_PRIORITY = ["user", "ai", "dbt", "db"]


def _resolve_description_map(descriptions: dict[str, str] | None) -> str | None:
    if not descriptions:
        return None
    for source in _DEFAULT_DESCRIPTION_PRIORITY:
        text = descriptions.get(source)
        if text:
            return text
    for text in descriptions.values():
        if text:
            return text
    return None


class FreshnessDbt(BaseModel):
    raw: Any | None = None
    loaded_at_field: str | None = None


class SourceColumn(BaseModel):
    name: str
    type: Literal["string", "number", "time", "boolean"]
    visibility: ColumnVisibility = ColumnVisibility.PUBLIC
    role: ColumnRole = ColumnRole.DEFAULT
    description: str | None = None
    descriptions: dict[str, str] | None = None
    expr: str | None = None
    natural_granularity: str | None = None
    constraints: dict[str, ColumnDbtConstraints] | None = None
    enum_values: dict[str, list[str]] | None = None
    tests: SourceColumnTests | None = None

    @model_validator(mode="after")
    def resolve_description(self) -> SourceColumn:
        if self.description is None:
            self.description = _resolve_description_map(self.descriptions)
        return self


class JoinDeclaration(BaseModel):
    to: str
    on: str  # e.g. "customer_id = customers.id"
    relationship: Literal["many_to_one", "one_to_many", "one_to_one"]
    alias: str | None = None


_WINDOW = re.compile(r"^([1-9]\d{0,3}) (day|week|month|quarter|year)s?$")


def _time_span(value: str, field: str) -> str:
    """A number of days, weeks, months, quarters or years, in one way of writing it."""
    normalized = " ".join(value.lower().split())
    if not _WINDOW.match(normalized):
        raise ValueError(
            f"{field} '{value}' must be a number of days, weeks, months, quarters "
            f"or years, such as '7 days'"
        )
    return normalized


def _label(count: int, unit: str) -> str:
    return f"{count} {unit}{'' if count == 1 else 's'}"


class Offset(BaseModel):
    """How much earlier the rows of a measure are than the period that it is shown for."""

    model_config = ConfigDict(frozen=True)

    unit: str
    count: int

    @property
    def label(self) -> str:
        return _label(self.count, self.unit)


class MeasureWindow(BaseModel):
    """The days whose rows a measure reads for the day or period that it is shown for."""

    model_config = ConfigDict(frozen=True)

    time_column: str  # e.g. "orders.ordered_at"
    unit: str | None = None  # None reads the same days as a measure without a window
    count: int = 1
    to_date: bool = False  # from the start of the unit, instead of `count` units
    offset: Offset | None = None

    @property
    def label(self) -> str:
        labels = []
        if self.unit:
            to_date = f"{self.unit} to date"
            labels.append(to_date if self.to_date else _label(self.count, self.unit))
        if self.offset:
            labels.append(f"{self.offset.label} earlier")
        return ", ".join(labels)

    @property
    def kind(self) -> str:
        """What to call it in a message."""
        return "a window" if self.unit else "an offset"


class MeasureDefinition(BaseModel):
    name: str
    expr: str  # e.g. "sum(amount)"
    filter: str | None = None  # e.g. "status != 'refunded'"
    segments: list[str] = []  # bare segment names defined on the measure's own source
    description: str | None = None
    window: str | None = None  # e.g. "7 days", the shown day and the 6 before it
    grain_to_date: Literal["week", "month", "quarter", "year"] | None = None
    offset: str | None = None  # e.g. "1 month", the value one month earlier
    time_column: str | None = None  # of `window`, `grain_to_date` or `offset`

    @field_validator("window", "offset")
    @classmethod
    def _validate_time_span(cls, value: str | None, info: ValidationInfo) -> str | None:
        return None if value is None else _time_span(value, info.field_name or "")

    @model_validator(mode="after")
    def _validate_window_fields(self) -> MeasureDefinition:
        if self.window and self.grain_to_date:
            raise ValueError("'window' and 'grain_to_date' are mutually exclusive")
        if self.time_column and not self.reads_other_days:
            raise ValueError(
                "'time_column' needs a 'window', 'grain_to_date' or 'offset'"
            )
        return self

    @property
    def reads_other_days(self) -> bool:
        """Whether the rows come from other days than the ones that are shown."""
        return bool(self.window or self.grain_to_date or self.offset)

    def window_on(self, time_column: str) -> MeasureWindow:
        """The measure's window and offset, given its qualified time column."""
        fields: dict[str, Any] = {}
        if self.grain_to_date:
            fields = {"unit": self.grain_to_date, "to_date": True}
        elif match := _WINDOW.match(self.window or ""):
            fields = {"unit": match[2], "count": int(match[1])}
        if match := _WINDOW.match(self.offset or ""):
            fields["offset"] = Offset(unit=match[2], count=int(match[1]))
        return MeasureWindow(time_column=time_column, **fields)


class Segment(BaseModel):
    """A named, reusable boolean predicate scoped to a single source."""

    name: str
    expr: str  # e.g. "is_paid = true and is_refunded = '0'"
    description: str | None = None


class DefaultTimeDimensionDbt(BaseModel):
    dbt: str | None = None


class SourceDefinition(BaseModel):
    model_config = ConfigDict(extra="forbid")

    name: str
    description: str | None = None
    descriptions: dict[str, str] | None = None
    table: str | None = None
    sql: str | None = None
    grain: list[str]
    columns: list[SourceColumn]
    joins: list[JoinDeclaration] = []
    measures: list[MeasureDefinition] = []
    segments: list[Segment] = []
    default_time_dimension: DefaultTimeDimensionDbt | None = None
    tags: dict[str, list[str]] | None = None
    freshness: dict[str, FreshnessDbt] | None = None

    @model_validator(mode="after")
    def validate_source(self) -> SourceDefinition:
        if self.description is None:
            self.description = _resolve_description_map(self.descriptions)
        if not self.table and not self.sql:
            raise ValueError("resolved source must have 'table' or 'sql'")
        if self.table and self.sql:
            raise ValueError("'table' and 'sql' are mutually exclusive")
        if not self.grain:
            raise ValueError("grain must be non-empty")
        return self

    @property
    def is_sql_source(self) -> bool:
        return self.sql is not None

    @property
    def is_table_source(self) -> bool:
        return self.table is not None


# ── Query Models ──────────────────────────────────────────────────────


class QueryMeasure(BaseModel):
    """Either a pre-defined name ('orders.revenue') or runtime expr."""

    ref: str | None = None
    expr: str | None = None
    name: str | None = None


class QueryDimension(BaseModel):
    """Either a column ref or a time granularity."""

    field: str
    granularity: str | None = None

    @field_validator("granularity")
    @classmethod
    def _lowercase_granularity(cls, value: str | None) -> str | None:
        # "Month" and "month" must give the same column, not two.
        return value.lower() if value else value


class SemanticQuery(BaseModel):
    measures: list[str | dict[str, Any]]
    dimensions: list[str | dict[str, Any]] = []
    filters: list[str] = []
    # dotted "source.segment" names; AND-ed into matching measures
    segments: list[str] = []
    order_by: list[str | dict[str, Any]] = []
    limit: int = 1000
    include_empty: bool = True
    # Set by ktx from the connection's query_policy, never by agent input:
    # reject runtime-composed measures so only predefined measures execute.
    predefined_measures_only: bool = False

    @model_validator(mode="after")
    def _validate_limit(self) -> SemanticQuery:
        if self.limit is not None and self.limit < 0:
            raise ValueError(f"limit must be non-negative, got {self.limit}")
        return self


# ── Plan & Result Models ──────────────────────────────────────────────


class Provenance(str, Enum):
    VERIFIED = "verified"
    COMPOSED = "composed"
    DIMENSION = "dimension"


class ResolvedColumn(BaseModel):
    name: str
    provenance: Provenance
    expr: str | None = None
    description: str | None = None
    granularity: str | None = None


class ResolvedMeasure(BaseModel):
    name: str
    expr: str  # the aggregate expression, e.g. "sum(amount)"
    source_name: str
    original_name: str | None = None
    original_expr: str | None = None  # as requested, if the planner changed `expr`
    qualified_ref: str | None = None
    filter: str | None = None
    provenance: Provenance = Provenance.COMPOSED
    is_derived: bool = False
    depends_on: list[str] = []  # names of other measures this depends on
    description: str | None = None
    window: MeasureWindow | None = None


class ResolvedJoin(BaseModel):
    from_source: str
    to_source: str
    on: str
    relationship: str


class MeasureGroup(BaseModel):
    """A group of measures from the same source, for aggregate locality."""

    source_name: str
    measures: list[ResolvedMeasure]
    # the paths from this source to every other source of the query
    joins: list[ResolvedJoin] = []
    window: MeasureWindow | None = None

    @property
    def key(self) -> tuple[str, MeasureWindow | None]:
        """What tells the groups of a query apart."""
        return self.source_name, self.window


class OrderByClause(BaseModel):
    field: str
    direction: str = "asc"

    @field_validator("direction")
    @classmethod
    def _only_asc_or_desc(cls, value: str) -> str:
        # direction is interpolated into ORDER BY, so only the two keywords are
        # allowed; anything else (e.g. "desc, (SELECT ...)") is injection.
        normalized = value.strip().lower()
        if normalized not in {"asc", "desc"}:
            raise ValueError("order_by direction must be 'asc' or 'desc'")
        return normalized


class ResolvedPlan(BaseModel):
    sources_used: list[str]
    join_paths: list[str]  # human-readable descriptions
    joins: list[ResolvedJoin] = []  # structured join info for generator
    anchor_source: str | None = None  # the primary FROM source
    anchor_grain: list[str]
    fan_out_description: str
    has_fan_out: bool = False
    measure_groups: list[MeasureGroup] = []
    # reads the dimension groups that have no rows to measure
    empty_groups: MeasureGroup | None = None
    aggregate_locality: list[str]  # human-readable CTE descriptions
    where_filters: list[str]
    having_filters: list[str]
    columns: list[ResolvedColumn]
    measures: list[ResolvedMeasure] = []
    # aggregates that only filters read, left out of the result
    filter_measures: list[ResolvedMeasure] = []
    dimensions: list[QueryDimension] = []
    order_by: list[OrderByClause] = []
    limit: int | None = None
    include_empty: bool = True
    # result columns with the day that windows end on, by time column
    as_of_columns: dict[str, str] = {}
    # what a reader of the result should know about the windows
    window_notes: list[str] = []


class QueryResult(BaseModel):
    resolved_plan: ResolvedPlan
    sql: str
    dialect: str
    columns: list[ResolvedColumn]


class ValidationReport(BaseModel):
    errors: list[str] = Field(default_factory=list)
    warnings: list[str] = Field(default_factory=list)
    per_source_warnings: dict[str, list[str]] = Field(default_factory=dict)

    @property
    def valid(self) -> bool:
        return len(self.errors) == 0
