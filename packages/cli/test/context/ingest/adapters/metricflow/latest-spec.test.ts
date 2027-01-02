import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseMetricflowFiles } from '../../../../../src/context/ingest/adapters/metricflow/deep-parse.js';
import { detectMetricFlowStagedDir } from '../../../../../src/context/ingest/adapters/metricflow/detect.js';
import { parseMetricFlowStagedDir } from '../../../../../src/context/ingest/adapters/metricflow/parse.js';

const LATEST = `
models:
  - name: fct_orders
    description: One row per order
    semantic_model:
      enabled: true
      name: orders
    agg_time_dimension: ordered_at
    columns:
      - name: order_id
        entity: { type: primary, name: order }
      - name: customer_id
        entity: { type: foreign, name: customer, description: The buyer }
      - name: ordered_at
        description: Time of the order
        granularity: day
        dimension: { type: time }
      - name: order_status
        dimension: { type: categorical, name: status, label: State }
      - name: amount
    derived_semantics:
      entities:
        - { name: order_day, type: foreign, expr: date(ordered_at) }
      dimensions:
        - { name: is_large, type: categorical, expr: amount > 100 }
    metrics:
      - { name: revenue, type: simple, label: Total revenue, description: All orders, agg: sum, expr: amount }
      - name: paid_revenue
        type: simple
        agg: sum
        expr: amount
        filter: "{{ Dimension('order__status') }} = 'paid'"
      - { name: order_count, agg: count, expr: 1 }
      - { name: p90_amount, type: simple, agg: percentile, expr: amount, percentile: 0.9, percentile_type: discrete }
      - { name: aov, type: ratio, numerator: revenue, denominator: order_count }
  - name: dim_customers
    semantic_model: true
    agg_time_dimension: signed_up_at
    columns:
      - { name: customer_id, entity: { type: primary, name: customer } }
      - { name: region, dimension: categorical }
      - { name: signed_up_at, granularity: day, dimension: time }
    metrics:
      - { name: customers, type: simple, agg: count, expr: customer_id }
metrics:
  - name: paid_share
    type: derived
    expr: paid / revenue
    input_metrics:
      - { name: paid_revenue, alias: paid }
      - revenue
  - name: aov_cents
    type: derived
    expr: aov * 100
    input_metrics:
      - { name: aov }
  - name: large_share
    type: ratio
    numerator: { name: revenue, filter: "{{ Dimension('order__is_large') }}" }
    denominator: revenue
  - { name: orders_per_customer, type: ratio, numerator: order_count, denominator: customers }
  - { name: revenue_to_date, type: cumulative, input_metric: revenue, grain_to_date: month }
  - name: paid_conversion
    type: conversion
    entity: customer
    base_metric: customers
    conversion_metric: order_count
    calculation: conversion_rate
    window: 7 days
`;

// What dbt's migration guide gives for the same project.
const LEGACY = `
semantic_models:
  - name: orders
    description: One row per order
    model: ref('fct_orders')
    defaults: { agg_time_dimension: ordered_at }
    entities:
      - { name: order, type: primary, expr: order_id }
      - { name: customer, type: foreign, expr: customer_id, description: The buyer }
      - { name: order_day, type: foreign, expr: date(ordered_at) }
    dimensions:
      - { name: ordered_at, type: time, description: Time of the order, type_params: { time_granularity: day } }
      - { name: status, type: categorical, label: State, expr: order_status }
      - { name: is_large, type: categorical, expr: amount > 100 }
    measures:
      - { name: revenue, agg: sum, expr: amount }
      - { name: paid_revenue, agg: sum, expr: amount }
      - { name: order_count, agg: count, expr: 1 }
      - name: p90_amount
        agg: percentile
        expr: amount
        agg_params: { percentile: 0.9, use_discrete_percentile: true }
  - name: dim_customers
    model: ref('dim_customers')
    defaults: { agg_time_dimension: signed_up_at }
    entities:
      - { name: customer, type: primary, expr: customer_id }
    dimensions:
      - { name: region, type: categorical }
      - { name: signed_up_at, type: time, type_params: { time_granularity: day } }
    measures:
      - { name: customers, agg: count, expr: customer_id }
metrics:
  - name: revenue
    type: simple
    label: Total revenue
    description: All orders
    type_params: { measure: revenue }
  - name: paid_revenue
    type: simple
    type_params: { measure: paid_revenue }
    filter: "{{ Dimension('order__status') }} = 'paid'"
  - { name: order_count, type: simple, type_params: { measure: order_count } }
  - { name: p90_amount, type: simple, type_params: { measure: p90_amount } }
  - { name: aov, type: ratio, type_params: { numerator: revenue, denominator: order_count } }
  - { name: customers, type: simple, type_params: { measure: customers } }
  - name: paid_share
    type: derived
    type_params:
      expr: paid / revenue
      metrics:
        - { name: paid_revenue, alias: paid }
        - revenue
  - name: aov_cents
    type: derived
    type_params:
      expr: aov * 100
      metrics:
        - { name: aov }
  - name: large_share
    type: ratio
    type_params:
      numerator: { name: revenue, filter: "{{ Dimension('order__is_large') }}" }
      denominator: revenue
  - { name: orders_per_customer, type: ratio, type_params: { numerator: order_count, denominator: customers } }
  - name: revenue_to_date
    type: cumulative
    type_params: { measure: revenue, cumulative_type_params: { grain_to_date: month } }
  - name: paid_conversion
    type: conversion
    type_params:
      conversion_type_params:
        entity: customer
        base_measure: customers
        conversion_measure: order_count
        calculation: conversion_rate
        window: 7 days
`;

const parse = (content: string) => parseMetricflowFiles([{ path: 'models/orders.yml', content }]);

describe("dbt's latest semantic layer spec", () => {
  let stagedDir: string;
  beforeEach(async () => {
    stagedDir = await mkdtemp(join(tmpdir(), 'mf-latest-'));
  });
  afterEach(async () => {
    await rm(stagedDir, { recursive: true, force: true });
  });

  const stage = (content: string) => writeFile(join(stagedDir, 'orders.yml'), content, 'utf-8');

  it('imports the same as the legacy spec', () => {
    const latest = parse(LATEST);

    expect(latest.semanticModels.map((model) => [model.name, model.modelRef, model.measures.length])).toEqual([
      ['orders', 'fct_orders', 10],
      ['dim_customers', 'dim_customers', 1],
    ]);
    expect(latest.relationships).toHaveLength(1);
    expect(latest).toEqual(parse(LEGACY));
  });

  it('groups the same files into work units as the legacy spec', async () => {
    await stage(LATEST);
    const latest = await parseMetricFlowStagedDir(stagedDir);
    await stage(LEGACY);
    const legacy = await parseMetricFlowStagedDir(stagedDir);

    expect(latest.semanticModels).toEqual(legacy.semanticModels);
    expect(latest.metrics).toEqual(legacy.metrics);
    expect(latest.metrics.find((metric) => metric.name === 'paid_share')?.dependsOn).toEqual(['paid_revenue', 'revenue']);
  });

  it('reads metric_time in a filter as the time dimension of the metric', () => {
    const result = parse(`
models:
  - name: orders
    semantic_model: true
    agg_time_dimension: ordered_at
    columns:
      - { name: ordered_at, granularity: day, dimension: { type: time } }
      - { name: shipped_on, granularity: day, dimension: { type: time, name: shipped_at } }
    metrics:
      - { name: shipped, type: simple, agg: sum, expr: amount, agg_time_dimension: shipped_at, filter: "{{ Dimension('metric_time') }} > '2026-01-01'" }
      - { name: ordered, type: simple, agg: sum, expr: amount, filter: "{{ Dimension('metric_time') }} > '2026-01-01'" }
`);

    expect(result.semanticModels[0].measures).toMatchObject([
      { name: 'shipped', filter: "shipped_on > '2026-01-01'" },
      { name: 'ordered', filter: "ordered_at > '2026-01-01'" },
    ]);
  });

  it('reads the input metric of a cumulative metric with its filters', () => {
    const result = parse(`
models:
  - name: orders
    semantic_model: true
    agg_time_dimension: ordered_at
    columns:
      - { name: ordered_at, granularity: day, dimension: time }
      - { name: month, granularity: month, dimension: time }
    metrics:
      - { name: eu_paid_7d, type: cumulative, window: 7 days, input_metric: { name: paid, filter: region = 'EU' } }
      - { name: paid_ytd, type: cumulative, grain_to_date: year, input_metric: paid }
      - { name: monthly_7d, type: cumulative, window: 7 days, input_metric: monthly }
      - { name: paid, type: simple, agg: sum, expr: amount, filter: status = 'paid' }
      - { name: monthly, type: simple, agg: sum, expr: amount, agg_time_dimension: month }
`);

    expect(result.semanticModels[0].measures.filter(({ type }) => type === 'simple')).toMatchObject([
      { name: 'paid__unfiltered' },
      { name: 'monthly' },
      { name: 'eu_paid_7d', filter: "status = 'paid' AND region = 'EU'", window: { window: '7 days' } },
      { name: 'paid_ytd', filter: "status = 'paid'", window: { time_column: 'ordered_at', grain_to_date: 'year' } },
      { name: 'paid', filter: "status = 'paid'" },
    ]);
    expect(result.warnings).toEqual([
      "Metric 'monthly_7d': its window of 7 days is not supported with one date per month, skipped",
    ]);
  });

  it('reads the time offset of an input metric', () => {
    const result = parse(`
models:
  - name: orders
    semantic_model: true
    agg_time_dimension: ordered_at
    columns:
      - { name: ordered_at, granularity: day, dimension: time }
    metrics:
      - { name: revenue, type: simple, agg: sum, expr: amount }
      - { name: change, type: derived, expr: revenue - earlier, input_metrics: [{ name: revenue }, { name: revenue, alias: earlier, offset_window: 1 year }] }
`);

    expect(result.warnings).toEqual([]);
    expect(result.semanticModels[0].measures).toMatchObject([
      { name: 'revenue' },
      { name: 'change__earlier', expr: 'revenue', window: { time_column: 'ordered_at', offset: '1 year' } },
      { name: 'change', expr: 'revenue - change__earlier' },
    ]);
  });

  it('skips a metric that must not be added up over time, and metrics that use it', () => {
    const result = parse(`
models:
  - name: accounts
    semantic_model: true
    metrics:
      - { name: accounts, type: simple, agg: count, expr: 1 }
      - name: balance
        type: simple
        agg: sum
        non_additive_dimension: { name: date_day, window_agg: max }
      - { name: average_balance, type: ratio, numerator: balance, denominator: accounts }
`);

    expect(result.semanticModels[0].measures.map((measure) => measure.name)).toEqual(['accounts']);
    expect(result.warnings).toEqual([
      "Measure 'balance': non_additive_dimension is not yet supported, skipped",
      "Metric 'average_balance': it uses 'balance', which is not supported, skipped",
    ]);
  });

  it('skips a percentile metric without a percentile instead of importing the median', () => {
    const result = parse(`
models:
  - name: orders
    semantic_model: true
    metrics:
      - { name: p95_hours, type: simple, agg: percentile, expr: hours }
      - { name: p95_days, type: derived, expr: p95_hours / 24, input_metrics: [p95_hours] }
`);

    expect(result.semanticModels[0].measures).toEqual([]);
    expect(result.warnings).toEqual([
      "Measure 'p95_hours': percentile is not set, skipped",
      "Metric 'p95_days': it uses 'p95_hours', which is not supported, skipped",
    ]);
  });

  it.each([
    ['discrete', 'percentile_disc'],
    ['Discrete', 'percentile_disc'],
    ['continuous', 'percentile'],
  ])('reads percentile_type: %s as %s', (type, aggregation) => {
    const result = parse(`
models:
  - name: orders
    semantic_model: true
    metrics:
      - { name: p95, type: simple, agg: percentile, expr: hours, percentile: 0.95, percentile_type: ${type} }
`);

    expect(result.semanticModels[0].measures).toMatchObject([{ aggregation, percentile: 0.95 }]);
  });

  it('leaves out disabled metrics', async () => {
    const content = `
models:
  - name: orders
    semantic_model: true
    metrics:
      - { name: revenue, type: simple, agg: sum, expr: amount, config: { enabled: false } }
      - { name: order_count, type: simple, agg: count, expr: 1, config: { enabled: true } }
metrics:
  - { name: orders_x2, type: derived, expr: order_count * 2, input_metrics: [order_count], config: { enabled: false } }
`;
    await stage(content);

    const result = parse(content);
    expect(result.semanticModels[0].measures.map((measure) => measure.name)).toEqual(['order_count']);
    expect(result.warnings).toEqual([]);
    const project = await parseMetricFlowStagedDir(stagedDir);
    expect(project.semanticModels[0].measureNames).toEqual(['order_count']);
    expect(project.metrics.map((metric) => metric.name)).toEqual(['order_count']);
  });

  it.each(['semantic_model: true', 'semantic_model: { name: orders }'])('detects a model with %s', async (setting) => {
    await stage(`models:\n  - name: fct_orders\n    ${setting}\n`);
    expect(await detectMetricFlowStagedDir(stagedDir)).toBe(true);
  });

  it.each(['semantic_model: false', 'semantic_model: { enabled: false }', 'semantic_model:', 'description: Orders'])(
    'ignores a model with %s',
    async (setting) => {
      const content = `models:\n  - name: fct_orders\n    ${setting}\n`;
      await stage(content);
      expect(await detectMetricFlowStagedDir(stagedDir)).toBe(false);
      expect(parse(content).semanticModels).toEqual([]);
    },
  );
});
