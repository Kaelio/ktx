---
name: metricflow_ingest
description: Map a MetricFlow semantic_model or metric into ktx semantic layer sources. Covers the MetricFlow to ktx primitive table, `extends:` inheritance flattening, metric-type handling (simple / derived / ratio / cumulative / conversion), `model: ref('x')` resolution, and four worked examples. Load when the turn contains `.yml`/`.yaml` files with top-level `semantic_models:` or `metrics:`, or dbt `models:` with a `semantic_model:`.
callers: [memory_agent]
---

# MetricFlow to ktx Semantic Layer

A MetricFlow `semantic_model` maps to an SL source; MetricFlow `measures` map to ktx measures; MetricFlow `entities` map to ktx `joins`; a top-level MetricFlow `metric` maps to a ktx measure when all its inputs live in one semantic model. Files in one WorkUnit are ALWAYS part of the same logical entity (a connected component, possibly spanning `extends:` + cross-model metric refs). Flatten inheritance and cross-file references at write time.

## Mapping table

| MetricFlow | ktx form | Notes |
|---|---|---|
| `semantic_model: X { model: ref('t') }` with measures + dimensions | **Overlay** named `X` with `measures`, computed-only `columns`, `column_overrides`, `joins` | The `model:` ref resolves to a manifest table. |
| `semantic_model: X { model: source('s','t') }` | **Overlay** named `X` over table `t`. | Same shape; `source()` still resolves to a physical table. |
| `semantic_model: X { model: <literal> }` with no manifest entry | **Standalone** with explicit `sql:`, `grain:`, `columns:` | Happens when the dbt manifest isn't available. |
| `semantic_model: Y { extends: X }` | **Merge** Y's measures/dimensions/entities into X's overlay, or write a single overlay named for the most-derived child (Y) containing both X's and Y's primitives | Do not emit a second overlay for X - flatten. |
| `measures: [{ name, agg, expr }]` | `measures: [{ name, expr: "<agg>(<expr>)" }]` | Aggregation inlined. `agg: count_distinct` → `count(distinct ...)`. |
| `entities: [{ name, type: primary }]` | `grain: [<entity_name-or-expr>]` on the overlay/standalone | Primary/unique entities drive grain. |
| `entities: [{ name, type: foreign }]` | `joins:` entry joining to the primary-entity's semantic_model | Only when a matching primary is discoverable. |
| `metrics: [{ type: simple, type_params: { measure: X } }]` | If the base measure is labeled/described by the metric: in-place edit to the existing measure. Otherwise leave as-is. | Same-name metrics can absorb metadata. |
| `metrics: [{ type: simple, filter: <jinja> }]` | **New measure** on the same source, with the filter translated to SQL and attached via `filter:` | Translate Jinja `{{ Dimension('x__y') }}` to the column name `y`. `metric_time` is the `agg_time_dimension` of the measure, or else of its semantic model. `.grain('month')` is `DATE_TRUNC('month', y)`. |
| `metrics: [{ type: derived, type_params: { expr, metrics } }]` | **Derived measure** on the source that owns the referenced measures, with `expr:` referencing measure names | All inputs must resolve to ONE semantic model. If they span models, ktx import skips the metric with a warning; write a standalone SQL source instead (Example 3), never a derived measure on one source. |
| `metrics: [{ type: ratio, type_params: { numerator, denominator } }]` | Same as derived; `expr: "numerator / NULLIF(denominator, 0)"` if no explicit expr | Safe-division by default. |
| `filter:` on an input (`numerator: { name, filter }`, `metrics: [{ name, filter }]`) | **Extra measure** `<metric>__<numerator\|denominator\|alias>` with `expr: <input measure>` and `filter:`; the metric's `expr:` uses it | Without it, a filtered share reads 100%. If the input is a cumulative metric, the extra measure is a copy of it with the filter added, because ktx can't filter a measure that has a window. The import already writes these; keep them. |
| `filter:` on a derived or ratio metric | `filter:` on the derived measure | It applies to every input. If one is a cumulative metric, put the filter on an extra measure for each input instead. |
| `{{ Metric('x', ...) }}` inside a `filter:` | **Standalone** source that first computes the referenced metric (e.g. a count per entity), then filters on it; never write the bare metric name | ktx cannot evaluate a metric inside a measure filter. The import skips the metric, and the metrics that use it, with a warning. |
| `non_additive_dimension: { name, window_choice, window_groupings }` on a measure | **Standalone** source that keeps every row and adds a boolean flag per period you need — `is_last = day = MAX(day) OVER (PARTITION BY <window_groupings>)` for the latest overall, `is_last_in_month = day = MAX(day) OVER (PARTITION BY <window_groupings>, DATE_TRUNC('month', day))` for per month (use `MIN` when `window_choice` is `min`) — then one measure per period, filtered on its flag, whose description says which period to group by. One measure cannot serve day, week and month at once. | `window_choice` is required; dbt refuses the measure without it. Never write it as a plain measure: a daily balance would be added up once for every day. The import skips it and the metrics that use it. |
| `agg: percentile` without a `percentile` | **Do not write** it, nor the metrics that use it | dbt refuses to run it. Never guess the median. The import skips it with a warning. |
| `metrics: [{ type: cumulative, type_params: { window, grain_to_date } }]` | **New measure** on the same source: the `expr:` of the input measure, plus `window:` or `grain_to_date:`, and `time_column:` set to the column of the `agg_time_dimension` | The import already writes these; keep them. It skips the ones that ktx can't express, see [Cumulative metrics](#cumulative-metrics). |
| `offset_window:` on an input of a derived metric | **Extra measure** `<metric>__<alias>` with `expr: <input measure>`, `offset:` and `time_column:`; the metric's `expr:` uses it | Never drop the offset: `(revenue - revenue) / revenue` is always 0. The import already writes these; keep them. If the input is a cumulative metric, the extra measure is a copy of it with the `offset:` added. |
| `offset_to_grain:`, an `offset_window:` in hours, a second offset on a metric that has one, or a filter on the metric's own time dimension next to an offset, also if the filter is on the simple metric that the offset is for | **Standalone** source with SQL that puts each period and the earlier one it is compared with on the same row | The import skips these, and the metrics that use them, with a warning. |
| `metrics: [{ type: conversion }]` | **Flag for human** - do NOT write. Emit a wiki note describing the intended semantics. | No ktx equivalent in v1. |
| Metric not mappable | Wiki page `<metric_name>-definition.md` with the full YAML body quoted | Capture the intent even if we can't emit SL. |

Skip semantic models and metrics with `config: { enabled: false }`. dbt leaves them out too. In the legacy spec, the measure of a disabled metric stays.

Type map: MetricFlow `time` to ktx `time`; `categorical` to `string`; `number` to `number`; `boolean` to `boolean`. Follow `expr` over `name` when both differ - `expr` is the physical column.

Verify each MetricFlow model source table with entity_details before producing
the corresponding sl_write_source.

## Latest dbt spec

The table and the examples use dbt's legacy spec. In the latest spec (dbt 1.12 and later) a semantic model is part of its dbt model. Read it as the legacy form and apply the same rules:

| Latest spec | Legacy spec |
|---|---|
| `models: [{ name: t, semantic_model: true }]`, or `semantic_model: { name: X }` | `semantic_models: [{ name: X, model: ref('t') }]`; the name defaults to `t`. `false` and `enabled: false` mean no semantic model. |
| `entity: { type, name }` or `dimension: { type, name }` on a column | An item of `entities` or `dimensions` with the column as `expr`. The name defaults to the column. |
| `derived_semantics: { entities, dimensions }` | Items of `entities` and `dimensions` with an `expr` |
| `agg_time_dimension` on the model | `defaults.agg_time_dimension` |
| `metrics: [{ type: simple, agg, expr }]` on the model | A measure, and a simple metric with the same name |
| `percentile`, `percentile_type: discrete` | `agg_params: { percentile, use_discrete_percentile: true }` |
| `non_additive_dimension: { name, window_agg, group_by }` | `non_additive_dimension: { name, window_choice, window_groupings }` |
| `numerator`, `denominator`, `expr`, `window`, `grain_to_date` on the metric | The same keys under `type_params` |
| `input_metrics`, `input_metric`, `base_metric`, `conversion_metric` | `type_params.metrics`, `type_params.measure`, `base_measure`, `conversion_measure` |

## Identifier Verification Protocol

Before writing a wiki page or SL source on any topic:

1. `discover_data({query: "<topic>"})` - see what wikis, SL sources, and raw
   tables already exist. Prefer updating existing pages over creating new ones.

Before emitting any `schema.table` or `schema.table.column` into a wiki body,
SL source, `tables:` frontmatter, `sl_refs`, or `emit_unmapped_fallback`:

2. `entity_details({connectionId, targets: [{display: "<identifier>"}]})` -
   confirm the identifier resolves; inspect native types, FK/PK, and
   sampleValues.
3. For literal values from the source, such as status codes or plan tiers,
   check whether they appear in `entity_details` sampleValues for the relevant
   column. If sampleValues is short or the sample may have missed real values,
   run a `sql_execution` probe with the same warehouse connection id:
   `sql_execution({connectionId, sql: "SELECT DISTINCT <col> FROM <ref> LIMIT 50"})`.
4. If the candidate identifier still does not resolve, do one of:
   - Use `sql_execution({connectionId, sql: "SELECT 1 FROM <ref> LIMIT 0"})`.
     If it errors, the identifier is fictional.
   - Wrap the identifier in `[unverified - from <rawPath>]` in the wiki body,
     citing the exact raw path that mentioned it.
   - When recording `emit_unmapped_fallback` with `no_physical_table`, include
     the failing probe error in `clarification`.
5. Never copy `<schema>.<table>` placeholder strings from these instructions
   into output.

## Flattening `extends:`

Within one WorkUnit, multiple semantic_models linked by `extends:` are guaranteed to be present (the chunker groups them). Resolve inheritance **before** writing:

1. Start with the most-derived child (the one that no other semantic_model extends).
2. Walk the `extends:` chain upward, accumulating measures, dimensions, entities.
3. Write ONE overlay/standalone, named for the most-derived child's SL-appropriate name (not the base).
4. Parents that lack their own distinctive content should NOT get a separate overlay. If a parent has unique measures a child doesn't inherit, consider whether the base is used elsewhere - if yes, write both; if no, still one overlay.
5. Measure/dimension name collisions: child wins, but note the overridden parent in the overlay's description or in a sibling wiki page.

The spec's worked example has `orders`, `orders_ext` (extends orders), and `metrics/orders_final.yml` (defines `revenue` referencing both). The right output is ONE overlay named `orders_ext` (or `orders` if the team's naming favors the base) containing `order_count`, `gross_amount`, `refund_amount`, and a derived `revenue` measure. Provenance tags point to all three source files.

## `model:` ref resolution

The `model:` field on a semantic_model is a string like `ref('table_name')`, `source('src','table_name')`, or a literal. Resolve:

- `ref('x')` or `ref('project', 'x')` → table name `x`. Verify via `sl_discover(x)`.
- `ref('x', v=2)` or `ref('x', version=2)` → table name `x_v2`, dbt's default name for version 2 of `x`.
- `source('s','t')` → table name `t`. Verify via `sl_discover(t)`.
- Literal (no `ref(...)` / `source(...)`) → treat as the table name directly.

If `sl_discover` errors because no such table exists, use `discover_data` and
`entity_details` to find the warehouse target. If a SQL probe is still needed,
call `sql_execution` with the same warehouse connection id, for example:
`sql_execution({connectionId: "warehouse", sql: "SELECT 1 FROM analytics.orders LIMIT 0"})`.
**Never invent column names** - every column in computed `columns:`, `column_overrides:`, `grain:`, and
`sql:` must be sourced from raw files, `entity_details`, or a successful SQL
probe.

After every `sl_write_source`, call `sl_validate`. The warehouse will reject invented columns with `Unrecognized name: <name>` - treat as a hard failure and re-read the schema.

## Cumulative metrics

A cumulative metric with a `window` or `grain_to_date` is a measure. The import already writes it, with its filters:

```yaml
# MetricFlow input:
metrics:
  - name: revenue_7d
    type: cumulative
    type_params:
      measure: gross_amount
      cumulative_type_params: { window: 7 days }
```

```yaml
# ktx measure on the source of gross_amount:
- {name: revenue_7d, expr: "sum(amount)", time_column: ordered_at, window: 7 days}
```

By week, month, quarter or year, ktx gives the value of the last day of each period. dbt gives the value of the first day unless the metric sets `period_agg: last`. Say so in the measure's description if the metric doesn't set `period_agg`.

### What still needs a SQL source

The import skips these with a warning, and the metrics that use them:

- No `window` and no `grain_to_date`: a running total since the start.
- A window in hours or in a custom granularity.
- `period_agg: first` or `period_agg: average`.
- A time dimension whose `expr` is not a column, or whose column is missing in the scanned table or wasn't scanned as `time`, such as a date stored as text.
- A window in a shorter unit than the grain of the time dimension, such as 40 days of monthly rows.
- A filter on the metric's own time dimension or `metric_time`. dbt uses it to choose the days to show, each with its whole window. In a measure's `filter:` it would leave rows out of the window.

Translate them to a standalone SL source that calculates the value of each day on a day-by-dimension grid, so it is right per day and per dimension even when a dimension has no rows on a day. For a running total:

```yaml
name: revenue_to_date
source_type: sql
sql: |
  SELECT d.day AS day, r.region AS region, SUM(o.amount) AS revenue_to_date
  FROM (SELECT DISTINCT CAST(ordered_at AS DATE) AS day FROM analytics.orders) d
  CROSS JOIN (SELECT DISTINCT region FROM analytics.orders) r
  LEFT JOIN analytics.orders o
    ON (o.region = r.region OR (o.region IS NULL AND r.region IS NULL))
   AND CAST(o.ordered_at AS DATE) <= d.day
  GROUP BY d.day, r.region
grain: [day, region]
columns:
  - {name: day, type: time, role: time}
  - {name: region, type: string}
  - {name: revenue_to_date, type: number}
measures:
  - {name: revenue_to_date, expr: "sum(revenue_to_date)"}
```

For a window, also give the join a start. A `7 days` window is the current day plus the 6 before it, so the start is `d.day - INTERVAL '6' DAY`, not 7. The day-by-dimension grid keeps a dimension value with no rows on a day from dropping out of its window. Always group a query by `day` or filter it to one day: summing across days counts the same orders in every window they fall into. Days with no orders in any dimension are missing unless the day list comes from a calendar table. Match a dimension's NULLs in the join (`o.region = r.region OR (o.region IS NULL AND r.region IS NULL)`), or rows with a null value drop out. The source answers correctly only along the dimensions in its grid (here `region`) and its `day` grain.

Pick the time column based on the semantic_model's `defaults.agg_time_dimension` (e.g. `ordered_at`). If the MetricFlow config omits it, probe the base table for time-typed columns and choose the most obvious. After writing the standalone SQL source, call `emit_unmapped_fallback` with `rawPath` set to the MetricFlow file path, `reason: "cumulative_metric_unsupported"`, and `fallback: "sql_standalone"`.

## Conversion metrics - flag for human

```yaml
metrics:
  - name: signup_to_first_order
    type: conversion
    type_params:
      conversion_type_params:
        entity: customer
        base_measure: signup_count
        conversion_measure: first_order_count
        window: 30 days
```

Do NOT emit SL for this. Instead:
- Write a wiki page at `wiki/global/<metric_name>-intent.md` quoting the full YAML body and a one-line explanation of the intended semantics (base event → conversion event within window).
- Call `emit_unmapped_fallback` with `rawPath` set to the MetricFlow file path, `reason: "conversion_metric_unsupported"`, and `fallback: "flagged"`.

When ktx SL gains conversion primitives, re-ingesting will find the prior wiki note (via `priorProvenance`) and replace it with an SL source.

## Provenance markers

Every overlay/standalone/wiki page emitted from a MetricFlow source carries HTML-comment provenance tags. When one overlay derives from multiple files (e.g. an extends chain), emit one tag per contributing file:

```yaml
# <!-- from: raw-sources/conn-1/metricflow/<syncId>/models/orders.yml#L1-20 -->
# <!-- from: raw-sources/conn-1/metricflow/<syncId>/models/orders_ext.yml#L1-12 -->
# <!-- from: raw-sources/conn-1/metricflow/<syncId>/metrics/orders_final.yml#L1-10 -->
name: orders_ext
...
```

Line ranges (`#L<start>-<end>`) point to the exact YAML span within the file (the `semantic_models:` entry for its own `name`). Use `read_raw_span` to identify those ranges before writing.

## Example 1 - single semantic_model to overlay

```yaml
# MetricFlow:
semantic_models:
  - name: orders
    model: ref('orders')
    entities:
      - {name: order_id, type: primary}
    measures:
      - {name: order_count, agg: count, expr: order_id}
      - {name: gross_amount, agg: sum, expr: amount}
```

```yaml
# ktx overlay at <connId>/orders.yaml:
# <!-- from: raw-sources/.../models/orders.yml#L1-10 -->
name: orders
descriptions:
  user: Order fact table.
measures:
  - {name: order_count, expr: "count(order_id)"}
  - {name: gross_amount, expr: "sum(amount)"}
grain: [order_id]
```

## Example 2 - extends chain → one flattened overlay

```yaml
# MetricFlow:
# models/orders.yml
semantic_models:
  - name: orders
    model: ref('orders')
    measures:
      - {name: order_count, agg: count, expr: order_id}
      - {name: gross_amount, agg: sum, expr: amount}

# models/orders_ext.yml
semantic_models:
  - name: orders_ext
    model: ref('orders_ext')
    extends: orders
    measures:
      - {name: refund_amount, agg: sum, expr: refund_amt}

# metrics/orders_final.yml
metrics:
  - name: revenue
    type: derived
    type_params:
      expr: gross_amount - refund_amount
      metrics:
        - {name: gross_amount}
        - {name: refund_amount}
```

```yaml
# ktx overlay at <connId>/orders_ext.yaml (one file; inheritance flattened):
# <!-- from: raw-sources/.../models/orders.yml#L1-10 -->
# <!-- from: raw-sources/.../models/orders_ext.yml#L1-8 -->
# <!-- from: raw-sources/.../metrics/orders_final.yml#L1-10 -->
name: orders_ext
descriptions:
  user: Extended order fact including refund handling; `revenue` = gross - refund.
measures:
  - {name: order_count, expr: "count(order_id)"}
  - {name: gross_amount, expr: "sum(amount)"}
  - {name: refund_amount, expr: "sum(refund_amt)"}
  - {name: revenue, expr: "gross_amount - refund_amount"}
grain: [order_id]
```

## Example 3 - derived metric spanning two semantic_models

```yaml
# models/sales.yml
semantic_models:
  - name: sales
    model: ref('sales')
    measures:
      - {name: revenue, agg: sum, expr: revenue_cents}
# models/costs.yml
semantic_models:
  - name: costs
    model: ref('costs')
    measures:
      - {name: cost, agg: sum, expr: cost_cents}
# metrics/margin.yml
metrics:
  - name: margin
    type: derived
    type_params:
      expr: revenue - cost
      metrics: [{name: revenue}, {name: cost}]
```

Cross-source references aren't native in ktx SL: a bare `other_source.measure` in a measure `expr` does not resolve and produces invalid SQL, so never write the metric as a derived measure on one of the two sources. (ktx's dbt import skips such a metric with a warning for the same reason.) Instead, emit ONE standalone SQL source that aggregates each table to the shared grain in its own subquery first, then joins the pre-aggregated results, so a one-to-many join cannot fan out and double-count:

```yaml
# <connId>/margin.yaml - standalone because it spans two tables
# <!-- from: .../models/sales.yml#L1-8 -->
# <!-- from: .../models/costs.yml#L1-8 -->
# <!-- from: .../metrics/margin.yml#L1-8 -->
name: margin
source_type: sql
sql: |
  SELECT s.period_id, s.revenue_cents, COALESCE(c.cost_cents, 0) AS cost_cents
  FROM (SELECT period_id, SUM(revenue_cents) AS revenue_cents FROM analytics.sales GROUP BY period_id) s
  LEFT JOIN (SELECT period_id, SUM(cost_cents) AS cost_cents FROM analytics.costs GROUP BY period_id) c
    ON c.period_id = s.period_id
grain: [period_id]
columns:
  - {name: period_id, type: string}
  - {name: revenue_cents, type: number}
  - {name: cost_cents, type: number}
measures:
  - {name: revenue, expr: "sum(revenue_cents)"}
  - {name: cost, expr: "sum(cost_cents)"}
  - {name: margin, expr: "sum(revenue_cents) - sum(cost_cents)"}
```

Also write a wiki page at `wiki/global/margin-metric.md` explaining the cross-source origin.

## Example 4 - filtered metric creates a new measure

```yaml
metrics:
  - name: paid_order_count
    type: simple
    type_params:
      measure: order_count
    filter: "{{ Dimension('orders__status') }} = 'paid'"
```

```yaml
# <connId>/orders.yaml
measures:
  - {name: order_count, expr: "count(order_id)"}
  - {name: paid_order_count, expr: "count(order_id)", filter: "status = 'paid'"}
```

Translate `{{ Dimension('orders__status') }}` to the bare column name `status` (the table alias prefix is implicit within the SL source's scope).
