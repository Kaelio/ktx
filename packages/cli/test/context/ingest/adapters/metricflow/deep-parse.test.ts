import { beforeEach, describe, expect, it } from 'vitest';
import { parseMetricflowFiles, translateMetricflowJinjaFilter } from '../../../../../src/context/ingest/adapters/metricflow/deep-parse.js';
import { mapSemanticModelToSource } from '../../../../../src/context/ingest/adapters/metricflow/semantic-models.js';

function yaml(strings: TemplateStringsArray, ...values: unknown[]): string {
  return String.raw(strings, ...values);
}

function parseOne(content: string) {
  return parseMetricflowFiles([{ content, path: 'test.yml' }]);
}

describe('parseMetricflowFiles', () => {
  beforeEach(() => {
    // Keep this hook so the copied tests keep their grouping shape while the parser stays pure.
  });

  // ============ Semantic Model Parsing ============

  describe('parseFiles — semantic models', () => {
    it('extracts name, description, modelRef, and defaultTimeDimension', () => {
      const result = parseOne(yaml`
semantic_models:
  - name: orders
    description: All completed orders
    model: ref('stg_orders')
    defaults:
      agg_time_dimension: order_date
    dimensions: []
    measures: []
`,
      );

      expect(result.semanticModels).toHaveLength(1);
      const sm = result.semanticModels[0];
      expect(sm.name).toBe('orders');
      expect(sm.description).toBe('All completed orders');
      expect(sm.modelRef).toBe('stg_orders');
      expect(sm.defaultTimeDimension).toBe('order_date');
    });

    it('extracts modelRef from source()', () => {
      const result = parseOne(yaml`
semantic_models:
  - name: raw_events
    model: source('analytics', 'events')
    dimensions: []
    measures: []
`,
      );

      expect(result.semanticModels[0].modelRef).toBe('events');
    });

    it.each([
      ["ref('platform', 'dim_customers')", 'dim_customers'],
      ["ref('dim_customers', v=2)", 'dim_customers_v2'],
      ["ref('platform', 'dim_customers', version='1.5')", 'dim_customers_v1_5'],
    ])('extracts modelRef from %s', (model, expected) => {
      const result = parseOne(yaml`
semantic_models:
  - name: customers
    model: ${model}
    entities:
      - name: customer
        type: primary
        expr: id
  - name: orders
    model: ref('orders')
    entities:
      - name: customer
        type: foreign
        expr: customer_id
`,
      );

      expect(result.semanticModels[0].modelRef).toBe(expected);
      expect(result.relationships).toMatchObject([{ fromTable: 'orders', toTable: expected }]);
    });

    it('uses raw string when model is not ref() or source()', () => {
      const result = parseOne(yaml`
semantic_models:
  - name: custom
    model: my_table
    dimensions: []
    measures: []
`,
      );

      expect(result.semanticModels[0].modelRef).toBe('my_table');
    });

    it('sets description to null when missing', () => {
      const result = parseOne(yaml`
semantic_models:
  - name: orders
    model: ref('orders')
    dimensions: []
    measures: []
`,
      );

      expect(result.semanticModels[0].description).toBeNull();
    });
  });

  // ============ Dimensions ============

  describe('parseFiles — dimensions', () => {
    it('maps categorical to string and time to time', () => {
      const result = parseOne(yaml`
semantic_models:
  - name: orders
    model: ref('orders')
    dimensions:
      - name: status
        type: categorical
        description: Order status
      - name: created_at
        type: time
        description: When the order was placed
    measures: []
`,
      );

      const dims = result.semanticModels[0].dimensions;
      expect(dims).toHaveLength(2);
      expect(dims[0]).toEqual({
        name: 'status',
        column: 'status',
        type: 'string',
        label: 'Status',
        description: 'Order status',
      });
      expect(dims[1]).toEqual({
        name: 'created_at',
        column: 'created_at',
        type: 'time',
        label: 'Created At',
        description: 'When the order was placed',
      });
    });

    it('uses expr as column when provided', () => {
      const result = parseOne(yaml`
semantic_models:
  - name: orders
    model: ref('orders')
    dimensions:
      - name: order_status
        type: categorical
        expr: status_code
    measures: []
`,
      );

      expect(result.semanticModels[0].dimensions[0].column).toBe('status_code');
    });

    it('uses explicit label over auto-generated one', () => {
      const result = parseOne(yaml`
semantic_models:
  - name: orders
    model: ref('orders')
    dimensions:
      - name: order_status_code
        type: categorical
        label: Status
    measures: []
`,
      );

      expect(result.semanticModels[0].dimensions[0].label).toBe('Status');
    });
  });

  // ============ Measures ============

  describe('parseFiles — measures', () => {
    it('maps all standard aggregation types', () => {
      const result = parseOne(yaml`
semantic_models:
  - name: orders
    model: ref('orders')
    dimensions: []
    measures:
      - name: total_amount
        agg: sum
        expr: amount
      - name: order_count
        agg: count
        expr: '1'
      - name: unique_customers
        agg: count_distinct
        expr: customer_id
      - name: avg_amount
        agg: average
        expr: amount
      - name: max_amount
        agg: max
        expr: amount
      - name: min_amount
        agg: min
        expr: amount
      - name: median_amount
        agg: median
        expr: amount
`,
      );

      const measures = result.semanticModels[0].measures;
      expect(measures).toHaveLength(7);
      expect(measures.map((m) => m.type === 'simple' && m.aggregation)).toEqual([
        'sum',
        'count',
        'count_distinct',
        'avg',
        'max',
        'min',
        'median',
      ]);
    });

    function importedMeasureExprs(measuresYaml: string, metricsYaml = ''): Record<string, string> {
      const result = parseOne(`semantic_models:
  - name: orders
    model: ref('orders')
    dimensions: []
    measures:
${measuresYaml}
${metricsYaml}`);
      const source = mapSemanticModelToSource(result.semanticModels[0]);
      return Object.fromEntries(source.measures.map((m) => [m.name, m.expr]));
    }

    it('imports sum_boolean as a sum of a case expression', () => {
      expect(
        importedMeasureExprs(`      - name: active_users
        agg: sum_boolean
        expr: is_active
      - name: paid_orders
        agg: sum_boolean
        expr: status = 'paid'`),
      ).toEqual({
        active_users: 'sum(case when is_active then 1 else 0 end)',
        paid_orders: "sum(case when status = 'paid' then 1 else 0 end)",
      });
    });

    it('imports percentiles with the exact percentile from the YAML', () => {
      expect(
        importedMeasureExprs(`      - name: median_delivery_time
        agg: percentile
        expr: delivery_hours
        agg_params:
          percentile: 0.5
      - name: p95_delivery_time
        agg: percentile
        expr: delivery_hours
        agg_params:
          percentile: 0.95
      - name: p999_delivery_time
        agg: percentile
        expr: delivery_hours
        agg_params:
          percentile: 0.999
      - name: discrete_median
        agg: percentile
        expr: delivery_hours
        agg_params:
          percentile: 0.5
          use_discrete_percentile: true
      - name: discrete_p90
        agg: percentile
        expr: delivery_hours
        agg_params:
          percentile: 0.9
          use_discrete_percentile: true`),
      ).toEqual({
        median_delivery_time: 'median(delivery_hours)',
        p95_delivery_time: 'percentile(delivery_hours, 0.95)',
        p999_delivery_time: 'percentile(delivery_hours, 0.999)',
        discrete_median: 'percentile_disc(0.5) within group (order by delivery_hours)',
        discrete_p90: 'percentile_disc(0.9) within group (order by delivery_hours)',
      });
    });

    it('keeps the aggregation of a percentile or sum_boolean measure in a filtered simple metric', () => {
      expect(
        importedMeasureExprs(
          `      - name: p95_delivery_time
        agg: percentile
        expr: delivery_hours
        agg_params:
          percentile: 0.95
      - name: active_users
        agg: sum_boolean
        expr: is_active`,
          `metrics:
  - name: web_p95_delivery_time
    type: simple
    type_params:
      measure: p95_delivery_time
    filter: "{{ Dimension('orders__channel') }} = 'web'"
  - name: web_active_users
    type: simple
    type_params:
      measure: active_users
    filter: "{{ Dimension('orders__channel') }} = 'web'"`,
        ),
      ).toMatchObject({
        web_p95_delivery_time: 'percentile(delivery_hours, 0.95)',
        web_active_users: 'sum(case when is_active then 1 else 0 end)',
      });
    });

    it('skips unsupported aggregation types', () => {
      const result = parseOne(yaml`
semantic_models:
  - name: orders
    model: ref('orders')
    dimensions: []
    measures:
      - name: total_amount
        agg: sum
        expr: amount
      - name: weird_measure
        agg: hyperloglog
        expr: user_id
`,
      );

      expect(result.semanticModels[0].measures).toHaveLength(1);
      expect(result.semanticModels[0].measures[0].name).toBe('total_amount');
    });

    it('uses measure name as column when expr is missing', () => {
      const result = parseOne(yaml`
semantic_models:
  - name: orders
    model: ref('orders')
    dimensions: []
    measures:
      - name: amount
        agg: sum
`,
      );

      const m = result.semanticModels[0].measures[0];
      expect(m.type).toBe('simple');
      if (m.type === 'simple') {
        expect(m.column).toBe('amount');
      }
    });
  });

  // ============ Jinja Filter Translation ============

  describe('translateJinjaFilter', () => {
    it('translates Dimension references', () => {
      expect(translateMetricflowJinjaFilter("{{ Dimension('orders__status') }} = 'completed'")).toBe(
        "status = 'completed'",
      );
    });

    it('translates TimeDimension references', () => {
      expect(translateMetricflowJinjaFilter("{{ TimeDimension('orders__created_at', 'day') }} > '2024-01-01'")).toBe(
        "DATE_TRUNC('day', created_at) > '2024-01-01'",
      );
    });

    it('translates TimeDimension without granularity arg', () => {
      expect(translateMetricflowJinjaFilter("{{ TimeDimension('orders__created_at') }} IS NOT NULL")).toBe(
        'created_at IS NOT NULL',
      );
    });

    it('translates Entity references', () => {
      expect(translateMetricflowJinjaFilter("{{ Entity('orders__customer_id') }} IS NOT NULL")).toBe(
        'customer_id IS NOT NULL',
      );
    });

    it('handles combined filter with multiple Jinja references', () => {
      const filter =
        "{{ Dimension('orders__status') }} = 'active' AND {{ TimeDimension('orders__created_at', 'day') }} >= '2024-01-01'";
      expect(translateMetricflowJinjaFilter(filter)).toBe(
        "status = 'active' AND DATE_TRUNC('day', created_at) >= '2024-01-01'",
      );
    });

    it('passes through plain SQL unchanged', () => {
      expect(translateMetricflowJinjaFilter("status = 'active'")).toBe("status = 'active'");
    });
  });

  // ============ Entity Relationships ============

  describe('parseFiles — relationships', () => {
    it('creates FK relationship when foreign entity matches primary entity by name', () => {
      const result = parseOne(yaml`
semantic_models:
  - name: customers
    model: ref('dim_customers')
    entities:
      - name: customer_id
        type: primary
        expr: id
    dimensions: []
    measures: []
  - name: orders
    model: ref('fct_orders')
    entities:
      - name: order_id
        type: primary
      - name: customer_id
        type: foreign
    dimensions: []
    measures: []
`,
      );

      expect(result.relationships).toHaveLength(1);
      expect(result.relationships[0]).toEqual({
        fromTable: 'fct_orders',
        fromColumn: 'customer_id',
        toTable: 'dim_customers',
        toColumn: 'id',
      });
    });

    it('uses primary_entity shorthand for FK matching', () => {
      const result = parseOne(yaml`
semantic_models:
  - name: products
    model: ref('dim_products')
    primary_entity: product_id
    dimensions: []
    measures: []
  - name: order_items
    model: ref('fct_order_items')
    entities:
      - name: item_id
        type: primary
      - name: product_id
        type: foreign
    dimensions: []
    measures: []
`,
      );

      expect(result.relationships).toHaveLength(1);
      expect(result.relationships[0]).toEqual({
        fromTable: 'fct_order_items',
        fromColumn: 'product_id',
        toTable: 'dim_products',
        toColumn: 'product_id',
      });
    });

    it('does not create self-referencing relationships', () => {
      const result = parseOne(yaml`
semantic_models:
  - name: orders
    model: ref('orders')
    entities:
      - name: order_id
        type: primary
      - name: order_id
        type: foreign
    dimensions: []
    measures: []
`,
      );

      expect(result.relationships).toHaveLength(0);
    });

    it('deduplicates relationships across models in the same file', () => {
      const result = parseOne(yaml`
semantic_models:
  - name: customers
    model: ref('customers')
    entities:
      - name: customer_id
        type: primary
    dimensions: []
    measures: []
  - name: orders
    model: ref('orders')
    entities:
      - name: order_id
        type: primary
      - name: customer_id
        type: foreign
    dimensions: []
    measures: []
  - name: returns
    model: ref('returns')
    entities:
      - name: return_id
        type: primary
      - name: customer_id
        type: foreign
    dimensions: []
    measures: []
`,
      );

      // orders→customers and returns→customers (2 unique relationships)
      expect(result.relationships).toHaveLength(2);
    });

    it('creates relationships when primary and foreign entities are split across files', () => {
      const result = parseMetricflowFiles([
        {
          content: yaml`
semantic_models:
  - name: salesforce_calls
    model: ref('fct_salesforce_calls')
    entities:
      - name: task_id
        type: primary
    dimensions: []
    measures: []
`,
          path: 'sem_fct_salesforce_calls.yml',
        },
        {
          content: yaml`
semantic_models:
  - name: daily_flash
    model: ref('rpt_daily_flash')
    entities:
      - name: rpt_daily_flash_uuid
        type: primary
      - name: task_id
        type: foreign
    dimensions: []
    measures: []
`,
          path: 'sem_rpt_daily_flash.yml',
        },
      ]);

      expect(result.relationships).toHaveLength(1);
      expect(result.relationships[0]).toEqual({
        fromTable: 'rpt_daily_flash',
        fromColumn: 'task_id',
        toTable: 'fct_salesforce_calls',
        toColumn: 'task_id',
      });
    });

    it('skips foreign entity with no matching primary', () => {
      const result = parseOne(yaml`
semantic_models:
  - name: orders
    model: ref('orders')
    entities:
      - name: order_id
        type: primary
      - name: nonexistent_id
        type: foreign
    dimensions: []
    measures: []
`,
      );

      expect(result.relationships).toHaveLength(0);
    });
  });

  // ============ Metric Resolution ============

  describe('parseFiles — metric resolution', () => {
    it('absorbs simple metric label/description onto parent measure', () => {
      const result = parseOne(yaml`
semantic_models:
  - name: orders
    model: ref('orders')
    dimensions: []
    measures:
      - name: total_revenue
        agg: sum
        expr: amount
metrics:
  - name: revenue
    label: Total Revenue
    description: Sum of all order amounts
    type: simple
    type_params:
      measure: total_revenue
`,
      );

      const measure = result.semanticModels[0].measures[0];
      expect(measure.label).toBe('Total Revenue');
      expect(measure.description).toBe('Sum of all order amounts');
    });

    it('handles measure as object with name property', () => {
      const result = parseOne(yaml`
semantic_models:
  - name: orders
    model: ref('orders')
    dimensions: []
    measures:
      - name: total_revenue
        agg: sum
        expr: amount
metrics:
  - name: revenue
    label: Revenue (Filtered)
    type: simple
    type_params:
      measure:
        name: total_revenue
        filter:
          - "status = 'completed'"
`,
      );

      const [total, revenue] = result.semanticModels[0].measures;
      expect(total).toMatchObject({ name: 'total_revenue', label: 'Total Revenue' });
      expect(total).not.toHaveProperty('filter');
      expect(revenue).toMatchObject({ name: 'revenue', label: 'Revenue (Filtered)', filter: "status = 'completed'" });
    });

    it('applies metric-level filter to measure with Jinja translation', () => {
      const result = parseOne(yaml`
semantic_models:
  - name: orders
    model: ref('orders')
    dimensions: []
    measures:
      - name: order_count
        agg: count
        expr: '1'
metrics:
  - name: completed_orders
    type: simple
    type_params:
      measure: order_count
    filter:
      - "{{ Dimension('orders__status') }} = 'completed'"
`,
      );

      // Filtered metric creates a new measure; base measure stays clean
      expect(result.semanticModels[0].measures).toHaveLength(2);
      const baseMeasure = result.semanticModels[0].measures[0] as { filter?: string };
      expect(baseMeasure.filter).toBeUndefined();
      const filteredMeasure = result.semanticModels[0].measures[1] as { name: string; filter?: string };
      expect(filteredMeasure.name).toBe('completed_orders');
      expect(filteredMeasure.filter).toBe("status = 'completed'");
    });

    it('creates derived measure for single-model derived metric', () => {
      const result = parseOne(yaml`
semantic_models:
  - name: orders
    model: ref('orders')
    dimensions: []
    measures:
      - name: total_revenue
        agg: sum
        expr: amount
      - name: order_count
        agg: count
        expr: '1'
metrics:
  - name: metric_revenue
    type: simple
    type_params:
      measure: total_revenue
  - name: metric_count
    type: simple
    type_params:
      measure: order_count
  - name: avg_order_value
    label: Average Order Value
    type: derived
    type_params:
      expr: SAFE_DIVIDE(rev, cnt)
      metrics:
        - name: metric_revenue
          alias: rev
        - name: metric_count
          alias: cnt
`,
      );

      const measures = result.semanticModels[0].measures;
      expect(measures).toHaveLength(3);
      const derived = measures[2];
      expect(derived.type).toBe('derived');
      if (derived.type === 'derived') {
        expect(derived.name).toBe('avg_order_value');
        expect(derived.label).toBe('Average Order Value');
        expect(derived.expr).toBe('SAFE_DIVIDE(total_revenue, order_count)');
        expect(derived.dependsOn).toEqual(['total_revenue', 'order_count']);
      }
    });

    it('auto-generates ratio metric expression from numerator/denominator', () => {
      const result = parseOne(yaml`
semantic_models:
  - name: orders
    model: ref('orders')
    dimensions: []
    measures:
      - name: completed_count
        agg: count
        expr: '1'
      - name: total_count
        agg: count
        expr: '1'
metrics:
  - name: metric_completed
    type: simple
    type_params:
      measure: completed_count
  - name: metric_total
    type: simple
    type_params:
      measure: total_count
  - name: completion_rate
    type: ratio
    type_params:
      numerator:
        name: metric_completed
      denominator:
        name: metric_total
`,
      );

      const measures = result.semanticModels[0].measures;
      const ratio = measures[2];
      expect(ratio.type).toBe('derived');
      if (ratio.type === 'derived') {
        expect(ratio.name).toBe('completion_rate');
        expect(ratio.expr).toBe('completed_count / NULLIF(total_count, 0)');
        expect(ratio.dependsOn).toEqual(['completed_count', 'total_count']);
      }
    });

    it('skips conversion metrics gracefully', () => {
      const result = parseOne(yaml`
semantic_models:
  - name: events
    model: ref('events')
    dimensions: []
    measures:
      - name: event_count
        agg: count
        expr: '1'
metrics:
  - name: signup_conversion
    type: conversion
    type_params:
      conversion_type_params:
        entity: user_id
        base_measure: page_views
        conversion_measure: signups
  - name: simple_metric
    type: simple
    type_params:
      measure: event_count
`,
      );

      // Conversion metric skipped, simple metric processed
      const measures = result.semanticModels[0].measures;
      expect(measures).toHaveLength(1);
    });

    it('leaves a metric whose inputs span models to the importer, naming inputs by model', () => {
      const result = parseMetricflowFiles([
        {
          content: yaml`
semantic_models:
  - name: orders
    model: ref('orders')
    dimensions: []
    measures:
      - name: total_revenue
        agg: sum
        expr: amount
`,
          path: 'orders.yml',
        },
        {
          content: yaml`
semantic_models:
  - name: campaigns
    model: ref('campaigns')
    dimensions: []
    measures:
      - name: total_spend
        agg: sum
        expr: spend
`,
          path: 'campaigns.yml',
        },
        {
          content: yaml`
metrics:
  - name: metric_revenue
    type: simple
    type_params:
      measure: total_revenue
  - name: metric_spend
    type: simple
    type_params:
      measure: total_spend
  - name: roas
    label: Return on Ad Spend
    description: Revenue per dollar spent
    type: derived
    type_params:
      expr: SAFE_DIVIDE(revenue, spend)
      metrics:
        - name: metric_revenue
          alias: revenue
        - name: metric_spend
          alias: spend
`,
          path: 'metrics.yml',
        },
      ]);

      expect(result.crossModelMetrics).toEqual([
        {
          name: 'roas',
          description: 'Revenue per dollar spent',
          expr: 'SAFE_DIVIDE(ktx_input_0, ktx_input_1)',
          inputs: [
            { model: 'orders', measure: 'total_revenue' },
            { model: 'campaigns', measure: 'total_spend' },
          ],
          ownMeasures: [],
        },
      ]);
      // Only the importer knows the names of the sources, so it adds the measure.
      expect(result.semanticModels.flatMap((model) => model.measures).some((m) => m.name === 'roas')).toBe(false);
    });

    it('resolves a derived metric listed before its single-model input', () => {
      const result = parseOne(yaml`
semantic_models:
  - name: orders
    model: ref('orders')
    dimensions: []
    measures:
      - name: order_count
        agg: count
        expr: '1'
      - name: order_total
        agg: sum
        expr: amount
metrics:
  - name: twice_avg
    type: derived
    type_params:
      expr: avg_order * 2
      metrics:
        - name: avg_order
  - name: avg_order
    type: ratio
    type_params:
      numerator: tot
      denominator: cnt
  - name: tot
    type: simple
    type_params:
      measure: order_total
  - name: cnt
    type: simple
    type_params:
      measure: order_count
`);

      // twice_avg is listed before avg_order (its input) but must still land on orders, not skip.
      const measures = result.semanticModels[0].measures;
      expect(measures.some((m) => m.name === 'twice_avg')).toBe(true);
      expect(measures.some((m) => m.name === 'avg_order')).toBe(true);
      expect(result.warnings).toEqual([]);
    });

    it('leaves a metric built on a cross-model metric to the importer, after that one', () => {
      const result = parseMetricflowFiles([
        {
          content: yaml`
semantic_models:
  - name: orders
    model: ref('orders')
    dimensions: []
    measures:
      - name: total_revenue
        agg: sum
        expr: amount
`,
          path: 'orders.yml',
        },
        {
          content: yaml`
semantic_models:
  - name: campaigns
    model: ref('campaigns')
    dimensions: []
    measures:
      - name: total_spend
        agg: sum
        expr: spend
`,
          path: 'campaigns.yml',
        },
        {
          content: yaml`
metrics:
  - name: metric_revenue
    type: simple
    type_params:
      measure: total_revenue
  - name: metric_spend
    type: simple
    type_params:
      measure: total_spend
  - name: roas
    type: ratio
    type_params:
      numerator: metric_revenue
      denominator: metric_spend
  - name: roas_scaled
    type: derived
    type_params:
      expr: roas * 100
      metrics:
        - name: roas
`,
          path: 'metrics.yml',
        },
      ]);

      expect(result.warnings).toEqual([]);
      expect(result.crossModelMetrics).toMatchObject([
        { name: 'roas' },
        { name: 'roas_scaled', expr: 'ktx_input_0 * 100', inputs: [{ model: 'orders', measure: 'roas' }] },
      ]);
      expect(result.semanticModels.flatMap((model) => model.measures).some((m) => m.name === 'roas_scaled')).toBe(
        false,
      );
    });

    it('resolves an input that is a bare measure (dbt create_metric), not only a listed metric', () => {
      const result = parseOne(yaml`
semantic_models:
  - name: orders
    model: ref('orders')
    dimensions: []
    measures:
      - name: order_total
        agg: sum
        expr: amount
      - name: order_count
        agg: count
        expr: '1'
metrics:
  - name: revenue
    type: simple
    type_params:
      measure: order_total
  - name: avg_order_value
    type: ratio
    type_params:
      numerator: revenue
      denominator: order_count
`);

      // order_count is not listed under metrics: but create_metric makes it usable as an input;
      // both inputs live on orders, so the ratio imports rather than being skipped.
      const measure = result.semanticModels[0].measures.find((m) => m.name === 'avg_order_value');
      expect(measure).toBeDefined();
      expect(measure).toMatchObject({ type: 'derived', expr: 'order_total / NULLIF(order_count, 0)' });
      expect(result.warnings).toEqual([]);
    });

    it('does not take a measure that shares the name of a cross-model metric as the input', () => {
      const result = parseMetricflowFiles([
        {
          content: yaml`
semantic_models:
  - name: orders
    model: ref('orders')
    dimensions: []
    measures:
      - name: total_revenue
        agg: sum
        expr: amount
`,
          path: 'orders.yml',
        },
        {
          content: yaml`
semantic_models:
  - name: campaigns
    model: ref('campaigns')
    dimensions: []
    measures:
      - name: total_spend
        agg: sum
        expr: spend
      - name: ok
        agg: count
        expr: '1'
`,
          path: 'campaigns.yml',
        },
        {
          content: yaml`
metrics:
  - name: metric_revenue
    type: simple
    type_params:
      measure: total_revenue
  - name: metric_spend
    type: simple
    type_params:
      measure: total_spend
  - name: ok
    type: ratio
    type_params:
      numerator: metric_revenue
      denominator: metric_spend
  - name: twice
    type: derived
    type_params:
      expr: ok * 2
      metrics:
        - name: ok
`,
          path: 'metrics.yml',
        },
      ]);

      // 'ok' is a metric on orders; it must NOT bind to the measure named 'ok' on campaigns, or
      // twice would silently compute a wrong number.
      expect(result.crossModelMetrics).toMatchObject([
        { name: 'ok' },
        { name: 'twice', inputs: [{ model: 'orders', measure: 'ok' }] },
      ]);
      expect(result.semanticModels.flatMap((model) => model.measures).some((m) => m.name === 'twice')).toBe(false);
    });

    it('resolves derived-of-derived metrics within the same model', () => {
      const result = parseOne(yaml`
semantic_models:
  - name: financials
    model: ref('financials')
    dimensions: []
    measures:
      - name: gross_revenue
        agg: sum
        expr: revenue
      - name: cost_of_goods
        agg: sum
        expr: cogs
      - name: operating_expenses
        agg: sum
        expr: opex
metrics:
  - name: metric_gross_revenue
    type: simple
    type_params:
      measure: gross_revenue
  - name: metric_cogs
    type: simple
    type_params:
      measure: cost_of_goods
  - name: metric_opex
    type: simple
    type_params:
      measure: operating_expenses
  - name: gross_profit
    type: derived
    type_params:
      expr: rev - cogs
      metrics:
        - name: metric_gross_revenue
          alias: rev
        - name: metric_cogs
          alias: cogs
  - name: net_profit_margin
    type: derived
    type_params:
      expr: SAFE_DIVIDE(gp - opex, gp)
      metrics:
        - name: gross_profit
          alias: gp
        - name: metric_opex
          alias: opex
`,
      );

      const measures = result.semanticModels[0].measures;
      // 3 original + gross_profit derived + net_profit_margin derived-of-derived
      expect(measures).toHaveLength(5);

      const netProfit = measures.find((m) => m.name === 'net_profit_margin');
      expect(netProfit).toBeDefined();
      expect(netProfit!.type).toBe('derived');
      if (netProfit!.type === 'derived') {
        expect(netProfit!.dependsOn).toContain('gross_profit');
      }
    });
  });

  // ============ Edge Cases ============

  describe('parseFiles — edge cases', () => {
    it('handles empty YAML gracefully', () => {
      const result = parseOne('');
      expect(result.semanticModels).toHaveLength(0);
      expect(result.relationships).toHaveLength(0);
    });

    it('handles invalid YAML gracefully', () => {
      const result = parseOne('{{{{invalid yaml!!!!');
      expect(result.semanticModels).toHaveLength(0);
    });

    it('handles file with only metrics and no semantic models', () => {
      const result = parseOne(yaml`
metrics:
  - name: orphan_metric
    type: simple
    type_params:
      measure: nonexistent
`,
      );

      expect(result.semanticModels).toHaveLength(0);
    });

    it('handles multiple files', () => {
      const result = parseMetricflowFiles([
        {
          content: yaml`
semantic_models:
  - name: orders
    model: ref('orders')
    dimensions:
      - name: status
        type: categorical
    measures:
      - name: order_count
        agg: count
        expr: '1'
`,
          path: 'orders.yml',
        },
        {
          content: yaml`
semantic_models:
  - name: products
    model: ref('products')
    dimensions:
      - name: category
        type: categorical
    measures:
      - name: product_count
        agg: count
        expr: '1'
`,
          path: 'products.yml',
        },
      ]);

      expect(result.semanticModels).toHaveLength(2);
      expect(result.semanticModels[0].name).toBe('orders');
      expect(result.semanticModels[1].name).toBe('products');
    });

    it('returns empty warnings for valid files', () => {
      const result = parseOne(yaml`
semantic_models:
  - name: orders
    model: ref('orders')
    dimensions: []
    measures:
      - name: total
        agg: sum
        expr: amount
`,
      );

      expect(result.warnings).toHaveLength(0);
    });

    it('handles filter as object with where_filters', () => {
      const result = parseOne(yaml`
semantic_models:
  - name: orders
    model: ref('orders')
    dimensions: []
    measures:
      - name: order_count
        agg: count
        expr: '1'
metrics:
  - name: active_orders
    type: simple
    type_params:
      measure: order_count
    filter:
      where_filters:
        - where_sql_template: "status = 'active'"
        - where_sql_template: "amount > 0"
`,
      );

      // Filtered metric creates a new measure
      expect(result.semanticModels[0].measures).toHaveLength(2);
      const filteredMeasure = result.semanticModels[0].measures[1] as { name: string; filter?: string };
      expect(filteredMeasure.name).toBe('active_orders');
      expect(filteredMeasure.filter).toBe("status = 'active' AND amount > 0");
    });

    it('creates separate measures for multiple filtered metrics on the same base', () => {
      const result = parseOne(yaml`
semantic_models:
  - name: intakes
    model: ref('intakes')
    dimensions: []
    measures:
      - name: count_intakes
        agg: count
        expr: '1'
metrics:
  - name: count_first_intakes
    label: First Intakes
    type: simple
    type_params:
      measure: count_intakes
    filter:
      - "is_first_intake = TRUE"
  - name: count_new_intakes
    label: New Intakes
    type: simple
    type_params:
      measure: count_intakes
    filter:
      - "new_refill = 'New'"
  - name: count_refill_intakes
    label: Refill Intakes
    type: simple
    type_params:
      measure: count_intakes
    filter:
      - "new_refill = 'Refill'"
`,
      );

      const measures = result.semanticModels[0].measures;
      // 1 base + 3 filtered
      expect(measures).toHaveLength(4);

      // Base measure stays clean
      expect(measures[0].name).toBe('count_intakes');
      expect((measures[0] as { filter?: string }).filter).toBeUndefined();

      // Each filtered metric creates its own measure
      expect(measures[1].name).toBe('count_first_intakes');
      expect((measures[1] as { filter?: string }).filter).toBe('is_first_intake = TRUE');
      expect(measures[1].label).toBe('First Intakes');

      expect(measures[2].name).toBe('count_new_intakes');
      expect((measures[2] as { filter?: string }).filter).toBe("new_refill = 'New'");

      expect(measures[3].name).toBe('count_refill_intakes');
      expect((measures[3] as { filter?: string }).filter).toBe("new_refill = 'Refill'");
    });

    it('mixed filtered and unfiltered metrics work together', () => {
      const result = parseOne(yaml`
semantic_models:
  - name: orders
    model: ref('orders')
    dimensions: []
    measures:
      - name: order_count
        agg: count
        expr: '1'
metrics:
  - name: order_count
    label: All Orders
    type: simple
    type_params:
      measure: order_count
  - name: completed_orders
    label: Completed Orders
    type: simple
    type_params:
      measure: order_count
    filter:
      - "status = 'completed'"
`,
      );

      const measures = result.semanticModels[0].measures;
      expect(measures).toHaveLength(2);

      // Unfiltered metric updates base measure label
      expect(measures[0].name).toBe('order_count');
      expect(measures[0].label).toBe('All Orders');
      expect((measures[0] as { filter?: string }).filter).toBeUndefined();

      // Filtered metric creates new measure
      expect(measures[1].name).toBe('completed_orders');
      expect(measures[1].label).toBe('Completed Orders');
      expect((measures[1] as { filter?: string }).filter).toBe("status = 'completed'");
    });

    it('derived metric referencing a filtered metric resolves to the new measure name', () => {
      const result = parseOne(yaml`
semantic_models:
  - name: orders
    model: ref('orders')
    dimensions: []
    measures:
      - name: order_count
        agg: count
        expr: '1'
      - name: order_total
        agg: sum
        expr: amount
metrics:
  - name: all_orders
    type: simple
    type_params:
      measure: order_count
  - name: large_orders
    type: simple
    type_params:
      measure: order_count
    filter:
      - "amount > 100"
  - name: pct_large_orders
    type: derived
    label: "% Large Orders"
    type_params:
      expr: large_orders / all_orders
      metrics:
        - name: large_orders
        - name: all_orders
`,
      );

      const measures = result.semanticModels[0].measures;
      // order_count (base) + order_total (base) + large_orders (filtered) + pct_large_orders (derived)
      expect(measures).toHaveLength(4);

      const derived = measures[3] as { name: string; dependsOn: string[]; expr: string };
      expect(derived.name).toBe('pct_large_orders');
      // large_orders resolves to its own name (the new filtered measure)
      // all_orders resolves to order_count (unfiltered metric → base measure)
      expect(derived.dependsOn).toEqual(['large_orders', 'order_count']);
      expect(derived.expr).toBe('large_orders / order_count');
    });
  });

  describe('parseFiles — metrics over time', () => {
    const orders = yaml`
semantic_models:
  - name: orders
    model: ref('orders')
    dimensions: []
    measures:
      - name: order_total
        agg: sum
        expr: amount
        description: Revenue
metrics:
  - name: revenue
    type: simple
    type_params:
      measure: order_total
`;
    const orderTotal = {
      type: 'simple',
      name: 'order_total',
      column: 'amount',
      aggregation: 'sum',
      label: 'Order Total',
      description: 'Revenue',
    };

    it.each([
      ['offset_window: 1 month', 'its time dimension is not known'],
      ['offset_to_grain: month', "the time offset of 'revenue' is not supported"],
    ])('does not compare a period with itself for %s', (offset, reason) => {
      const result = parseOne(
        orders +
          yaml`
  - name: revenue_growth
    type: derived
    type_params:
      expr: (revenue - earlier) * 100.0 / earlier
      metrics:
        - { name: revenue }
        - { name: revenue, alias: earlier, ${offset} }
`,
      );

      expect(result.semanticModels[0].measures).toEqual([orderTotal]);
      expect(result.warnings).toEqual([`Metric 'revenue_growth': ${reason}, skipped`]);
    });

    it('skips every metric built on one, in any order, and keeps the others', () => {
      const result = parseOne(
        orders +
          yaml`
  - name: share_of_target
    type: ratio
    type_params:
      numerator: { name: revenue_to_date_net }
      denominator: { name: revenue }
  - name: revenue_to_date_net
    type: derived
    type_params:
      expr: revenue_to_date * 0.8
      metrics: [{ name: revenue_to_date }]
  - name: revenue_to_date
    type: cumulative
    type_params: { measure: order_total }
  - name: revenue_net
    type: derived
    type_params:
      expr: revenue * 0.8
      metrics: [{ name: revenue }]
`,
      );

      expect(result.semanticModels[0].measures.map((measure) => measure.name)).toEqual(['order_total', 'revenue_net']);
      expect(result.warnings).toEqual([
        "Metric 'revenue_to_date': a running total without a window is not supported, skipped",
        "Metric 'revenue_to_date_net': it uses 'revenue_to_date', which is not supported, skipped",
        "Metric 'share_of_target': it uses 'revenue_to_date_net', which is not supported, skipped",
      ]);
    });
  });

  describe('parseFiles — cumulative metrics', () => {
    const parseMetrics = (metrics: string) =>
      parseOne(`
semantic_models:
  - name: orders
    model: ref('orders')
    defaults: { agg_time_dimension: ordered_at }
    entities:
      - { name: order, type: primary, expr: order_id }
    dimensions:
      - { name: status, type: categorical }
      - { name: region, type: categorical }
      - { name: ordered_at, type: time, expr: created, type_params: { time_granularity: day } }
      - { name: shipped_at, type: time, type_params: { time_granularity: hour } }
      - { name: paid_at, type: time, expr: "date_trunc('day', paid)", type_params: { time_granularity: day } }
      - { name: week, type: time, type_params: { time_granularity: week } }
      - { name: month, type: time, type_params: { time_granularity: month } }
    measures:
      - { name: order_total, agg: sum, expr: amount, description: Revenue }
      - { name: order_count, agg: count, expr: order_id }
      - { name: shipped_total, agg: sum, expr: amount, agg_time_dimension: shipped_at }
      - { name: paid_total, agg: sum, expr: amount, agg_time_dimension: paid_at }
      - { name: weekly_total, agg: sum, expr: amount, agg_time_dimension: week }
      - { name: monthly_total, agg: sum, expr: amount, agg_time_dimension: month }
metrics:
  - { name: revenue, type: simple, type_params: { measure: order_total } }
  - { name: revenue_7d, type: cumulative, type_params: { measure: order_total, cumulative_type_params: { window: 7 days } } }
  - { name: orders_7d, type: cumulative, type_params: { measure: order_count, cumulative_type_params: { window: 7 days } } }
${metrics}`);
    const added = (metrics: string) => parseMetrics(metrics).semanticModels[0].measures.slice(8);
    const sum7d = {
      type: 'simple',
      column: 'amount',
      aggregation: 'sum',
      window: { time_column: 'created', window: '7 days' },
    };

    it('imports the window, the time column and the filters', () => {
      const result = parseMetrics(`
  - name: paid_mtd
    label: Paid MTD
    type: cumulative
    filter: "{{ Dimension('order__status') }} = 'paid'"
    type_params:
      measure: { name: shipped_total, filter: "{{ Dimension('order__region') }} = 'EU' or amount > 5" }
      cumulative_type_params: { grain_to_date: Month, period_agg: last }
  - { name: legacy, type: cumulative, type_params: { measure: order_total, window: 1 Month } }
`);

      expect(result.warnings).toEqual([]);
      expect(result.semanticModels[0].measures.slice(6)).toEqual([
        { ...sum7d, name: 'revenue_7d', label: 'Revenue 7d', description: 'Revenue' },
        expect.objectContaining({ name: 'orders_7d', aggregation: 'count', window: sum7d.window }),
        {
          type: 'simple',
          name: 'paid_mtd',
          column: 'amount',
          aggregation: 'sum',
          label: 'Paid MTD',
          filter: "(region = 'EU' or amount > 5) AND status = 'paid'",
          window: { time_column: 'shipped_at', grain_to_date: 'month' },
        },
        expect.objectContaining({ name: 'legacy', window: { time_column: 'created', window: '1 month' } }),
      ]);
      // The measure and the metrics on it keep their value.
      expect(result.semanticModels[0].measures[0]).not.toHaveProperty('window');
    });

    it.each([
      ['order_total', '{}', 'a running total without a window is not supported'],
      ['order_total', '{ window: 7 days, period_agg: first }', '`period_agg: first` is not supported'],
      ['order_total', '{ window: 7 days, period_agg: average }', '`period_agg: average` is not supported'],
      ['order_total', '{ window: 24 hours }', 'its window of 24 hours is not supported'],
      ['order_total', '{ window: 3 fiscal_weeks }', 'its window of 3 fiscal_weeks is not supported'],
      ['order_total', '{ grain_to_date: hour }', "its grain_to_date 'hour' is not supported"],
      ['paid_total', '{ window: 7 days }', "its time dimension 'paid_at' is an expression, which is not supported"],
      ['monthly_total', '{ window: 40 days }', 'its window of 40 days is not supported with one date per month'],
      ['weekly_total', '{ grain_to_date: month }', "its grain_to_date 'month' is not supported with one date per week"],
    ])('skips one on %s with %s', (measure, params, reason) => {
      const result = parseMetrics(`
  - { name: skipped, type: cumulative, type_params: { measure: ${measure}, cumulative_type_params: ${params} } }
  - { name: share, type: ratio, type_params: { numerator: skipped, denominator: revenue } }
`);

      expect(result.semanticModels[0].measures).toHaveLength(8);
      expect(result.warnings).toEqual([
        `Metric 'skipped': ${reason}, skipped`,
        "Metric 'share': it uses 'skipped', which is not supported, skipped",
      ]);
    });

    it.each([
      ['weekly_total', '{ window: 2 weeks }', { time_column: 'week', window: '2 weeks' }],
      ['monthly_total', '{ window: 3 months }', { time_column: 'month', window: '3 months' }],
      ['monthly_total', '{ grain_to_date: year }', { time_column: 'month', grain_to_date: 'year' }],
    ])('imports one on %s with %s', (measure, params, window) => {
      expect(
        added(`  - { name: m, type: cumulative, type_params: { measure: ${measure}, cumulative_type_params: ${params} } }`),
      ).toMatchObject([{ name: 'm', window }]);
    });

    // dbt shows the days that pass, each with its whole window. A measure's filter would cut the window.
    it.each([
      "{{ TimeDimension('metric_time', 'day') }}",
      "{{ Dimension('metric_time__day') }}",
      "{{ Dimension('order__ordered_at') }}",
      "{{ TimeDimension('order__ordered_at', 'month') }}",
    ])('skips one with %s in a filter', (template) => {
      const filter = `filter: "${template} >= '2026-02-01'"`;
      const result = parseMetrics(`
  - { name: own, type: cumulative, ${filter}, type_params: { measure: order_total, window: 7 days } }
  - { name: on_measure, type: cumulative, type_params: { measure: { name: order_total, ${filter} }, window: 7 days } }
  - { name: on_ratio, type: ratio, ${filter}, type_params: { numerator: revenue_7d, denominator: orders_7d } }
  - { name: on_input, type: ratio, type_params: { numerator: { name: aov_7d, ${filter} }, denominator: revenue } }
  - { name: aov_7d, type: ratio, type_params: { numerator: revenue_7d, denominator: orders_7d } }
  - { name: plain, type: ratio, ${filter}, type_params: { numerator: revenue, denominator: order_count } }
`);

      expect(result.semanticModels[0].measures.slice(8).map(({ name }) => name)).toEqual(['aov_7d', 'plain']);
      expect(result.warnings).toEqual(
        ['own', 'on_measure', 'on_ratio', 'on_input'].map(
          (name) => `Metric '${name}': \`${template}\` in its filter chooses the days to show, which is not supported, skipped`,
        ),
      );
    });

    it('imports a filter on another time dimension', () => {
      expect(
        added(`
  - { name: shipped_7d, type: cumulative, filter: "{{ Dimension('order__shipped_at') }} is not null", type_params: { measure: order_total, window: 7 days } }
`),
      ).toMatchObject([{ name: 'shipped_7d', filter: 'shipped_at is not null', window: sum7d.window }]);
    });

    it('imports ratio and derived metrics that use one, in any order', () => {
      expect(
        added(`
  - { name: double, type: derived, type_params: { expr: aov * 2, metrics: [{ name: aov_7d, alias: aov }] } }
  - { name: aov_7d, type: ratio, type_params: { numerator: revenue_7d, denominator: orders_7d } }
  - { name: share, type: ratio, type_params: { numerator: revenue, denominator: revenue_7d } }
`),
      ).toMatchObject([
        { name: 'aov_7d', expr: 'revenue_7d / NULLIF(orders_7d, 0)' },
        { name: 'share', expr: 'order_total / NULLIF(revenue_7d, 0)' },
        { name: 'double', expr: 'aov_7d * 2' },
      ]);
    });

    it('filters the rows of a window, not its value', () => {
      const eu = `filter: "{{ Dimension('order__region') }} = 'EU'"`;
      const paid = `filter: "{{ Dimension('order__status') }} = 'paid'"`;
      const measures = added(`
  - { name: eu_share, type: ratio, ${paid}, type_params: { numerator: { name: revenue_7d, ${eu} }, denominator: revenue_7d } }
  - { name: aov_7d, type: ratio, type_params: { numerator: revenue_7d, denominator: orders_7d } }
  - { name: eu_aov, type: derived, type_params: { expr: aov * 2, metrics: [{ name: aov_7d, alias: aov, ${eu} }] } }
  - { name: week_rate, type: ratio, ${eu}, type_params: { numerator: revenue_7d, denominator: revenue } }
`);

      expect(measures).toMatchObject([
        { ...sum7d, name: 'eu_share__numerator', filter: "region = 'EU' AND status = 'paid'" },
        { ...sum7d, name: 'eu_share__denominator', filter: "status = 'paid'" },
        { name: 'eu_share', expr: 'eu_share__numerator / NULLIF(eu_share__denominator, 0)' },
        { name: 'aov_7d', expr: 'revenue_7d / NULLIF(orders_7d, 0)' },
        { ...sum7d, name: 'eu_aov__aov__revenue_7d', filter: "region = 'EU'" },
        { name: 'eu_aov__aov__orders_7d', filter: "region = 'EU'", window: sum7d.window },
        { name: 'eu_aov__aov', expr: 'eu_aov__aov__revenue_7d / NULLIF(eu_aov__aov__orders_7d, 0)' },
        { name: 'eu_aov', expr: 'eu_aov__aov * 2' },
        { ...sum7d, name: 'week_rate__numerator', filter: "region = 'EU'" },
        { name: 'week_rate__denominator', expr: 'order_total', filter: "region = 'EU'" },
        { name: 'week_rate', expr: 'week_rate__numerator / NULLIF(week_rate__denominator, 0)' },
      ]);
      // A filter here as well would be one on the value of a window.
      for (const measure of measures.filter(({ name }) => /^(eu_share|eu_aov|eu_aov__aov|week_rate)$/.test(name))) {
        expect(measure).not.toHaveProperty('filter');
      }
    });

    describe('with a time offset', () => {
      const growth = (input: string, metric = '') =>
        `  - { name: growth, type: derived, ${metric} type_params: { expr: now / prior - 1, metrics: [{ name: revenue, alias: now }, { alias: prior, ${input} }] } }\n`;
      const earlier = { time_column: 'created', offset: '1 month' };
      const eu = `filter: "{{ Dimension('order__region') }} = 'EU'"`;

      it('imports an earlier copy of the input', () => {
        expect(parseMetrics(growth('name: revenue, offset_window: 1 Month')).warnings).toEqual([]);
        expect(added(growth('name: revenue, offset_window: 1 Month'))).toMatchObject([
          { name: 'growth__prior', expr: 'order_total', window: earlier, description: 'revenue 1 month earlier' },
          { name: 'growth', expr: 'order_total / growth__prior - 1' },
        ]);
      });

      it('filters the earlier rows too', () => {
        expect(added(growth(`name: revenue, offset_window: 1 month, ${eu}`))).toMatchObject([
          { name: 'growth__prior', expr: 'order_total', filter: "region = 'EU'", window: earlier },
          { name: 'growth' },
        ]);
        const measures = added(growth('name: revenue, offset_window: 1 month', `${eu},`));
        expect(measures).toMatchObject([
          { name: 'growth__now', expr: 'order_total', filter: "region = 'EU'" },
          { name: 'growth__prior', expr: 'order_total', filter: "region = 'EU'", window: earlier },
          { name: 'growth', expr: 'growth__now / growth__prior - 1' },
        ]);
        expect(measures[2]).not.toHaveProperty('filter');
      });

      it('moves the window of a cumulative metric', () => {
        expect(added(growth(`name: revenue_7d, offset_window: 1 month, ${eu}`))).toMatchObject([
          { ...sum7d, name: 'growth__prior', filter: "region = 'EU'", window: { ...sum7d.window, offset: '1 month' } },
          { name: 'growth' },
        ]);
      });

      it('moves every measure of a formula with a window, and a plain formula as a whole', () => {
        const formulas = `
  - { name: aov, type: ratio, type_params: { numerator: revenue, denominator: order_count } }
  - { name: aov_7d, type: ratio, type_params: { numerator: revenue_7d, denominator: order_count } }
`;
        expect(added(formulas + growth('name: aov, offset_window: 1 month')).slice(2)).toMatchObject([
          { name: 'growth__prior', expr: 'aov', window: earlier },
          { name: 'growth' },
        ]);
        expect(added(formulas + growth('name: aov_7d, offset_window: 1 month')).slice(2)).toMatchObject([
          { ...sum7d, name: 'growth__prior__revenue_7d', window: { ...sum7d.window, offset: '1 month' } },
          { name: 'growth__prior__order_count', expr: 'order_count', window: earlier },
          { name: 'growth__prior', expr: 'growth__prior__revenue_7d / NULLIF(growth__prior__order_count, 0)' },
          { name: 'growth' },
        ]);
      });

      it('imports metrics that use and filter one that has an offset', () => {
        const measures = added(
          `${growth('name: revenue, offset_window: 1 month')}
  - { name: eu_growth, type: derived, type_params: { expr: g * 100, metrics: [{ name: growth, alias: g, ${eu} }] } }
`,
        );
        expect(measures.slice(2)).toMatchObject([
          { name: 'eu_growth__g__order_total', expr: 'order_total', filter: "region = 'EU'" },
          { name: 'eu_growth__g__growth__prior', expr: 'order_total', filter: "region = 'EU'", window: earlier },
          { name: 'eu_growth__g', expr: 'eu_growth__g__order_total / eu_growth__g__growth__prior - 1' },
          { name: 'eu_growth', expr: 'eu_growth__g * 100' },
        ]);
      });

      it.each([
        ['name: revenue, offset_to_grain: month', "the time offset of 'revenue' is not supported"],
        ['name: revenue, offset_window: 24 hours', "the time offset of 'revenue' is not supported"],
        ['name: paid, offset_window: 1 month', "its time dimension 'paid_at' is an expression, which is not supported"],
        ['name: monthly, offset_window: 7 days', "the time offset of 'monthly' is not supported with one date per month"],
        ['name: earlier, offset_window: 1 month', "a second time offset for 'earlier' is not supported"],
        [
          `name: revenue, offset_window: 1 month, filter: "{{ TimeDimension('metric_time', 'day') }} > '2026-02-01'"`,
          "`{{ TimeDimension('metric_time', 'day') }}` in its filter chooses the days to show, which is not supported",
        ],
      ])('skips one with %s', (input, reason) => {
        const result = parseMetrics(`
  - { name: paid, type: simple, type_params: { measure: paid_total } }
  - { name: monthly, type: simple, type_params: { measure: monthly_total } }
  - { name: earlier, type: derived, type_params: { expr: x, metrics: [{ name: revenue, alias: x, offset_window: 1 month }] } }
${growth(input)}`);

        expect(result.semanticModels[0].measures.map(({ name }) => name)).not.toContain('growth');
        expect(result.warnings).toEqual([`Metric 'growth': ${reason}, skipped`]);
      });

      // dbt applies the filter of a simple metric to the days that it shows, and not to the earlier rows.
      it.each([
        ['metric', (filter: string) => `${filter}, type_params: { measure: order_total }`],
        ['measure input', (filter: string) => `type_params: { measure: { name: order_total, ${filter} } }`],
      ])('skips one on a simple metric with a time filter on its %s', (_place, settings) => {
        const template = "{{ TimeDimension('metric_time', 'day') }}";
        const result = parseMetrics(`
  - { name: late, type: simple, ${settings(`filter: "${template} >= '2026-01-10'"`)} }
  - { name: late_aov, type: ratio, type_params: { numerator: late, denominator: order_count } }
  - { name: aov_earlier, type: derived, type_params: { expr: x, metrics: [{ name: late_aov, alias: x, offset_window: 1 month }] } }
${growth('name: late, offset_window: 1 month')}`);

        expect(result.warnings).toEqual([
          `Metric 'growth': \`${template}\` in its filter chooses the days to show, which is not supported, skipped`,
        ]);
        // The earlier rows of a formula are filtered, as in dbt.
        expect(result.semanticModels[0].measures.slice(8)).toMatchObject([
          { name: 'late', filter: "DATE_TRUNC('day', created) >= '2026-01-10'" },
          { name: 'late_aov' },
          { name: 'aov_earlier__x', expr: 'late_aov', window: earlier },
          { name: 'aov_earlier' },
        ]);
      });

      it('skips one with a filter on the time of the metric', () => {
        const filter = `filter: "{{ Dimension('order__ordered_at') }} > '2026-02-01'",`;
        expect(parseMetrics(growth('name: revenue, offset_window: 1 month', filter)).warnings).toEqual([
          "Metric 'growth': `{{ Dimension('order__ordered_at') }}` in its filter chooses the days to show, which is not supported, skipped",
        ]);
      });
    });

    it('keeps the measure of the same name for other metrics', () => {
      const result = parseMetrics(`
  - { name: shipped_total, type: cumulative, type_params: { measure: shipped_total, window: 7 days } }
  - { name: shipped_mtd, type: cumulative, type_params: { measure: shipped_total, grain_to_date: month } }
`);

      expect(result.semanticModels[0].measures.filter(({ name }) => name.startsWith('shipped'))).toMatchObject([
        { name: 'shipped_total__unfiltered', column: 'amount' },
        { name: 'shipped_total', column: 'amount', window: { window: '7 days' } },
        { name: 'shipped_mtd', column: 'amount', window: { grain_to_date: 'month' } },
      ]);
    });
  });

  describe('parseFiles — measures that must not be added up over time', () => {
    const balances = yaml`
semantic_models:
  - name: balances
    model: ref('daily_balances')
    dimensions:
      - { name: day, type: time, type_params: { time_granularity: day } }
    measures:
      - name: total_balance
        agg: sum
        expr: balance
        non_additive_dimension: { name: day, window_choice: max }
      - name: deposits
        agg: sum
        expr: deposit
metrics:
  - name: deposited
    type: simple
    type_params: { measure: deposits }
`;

    it('does not import one as a plain total', () => {
      const result = parseOne(balances);

      expect(result.semanticModels[0].measures.map((measure) => measure.name)).toEqual(['deposits']);
      expect(result.warnings).toEqual(["Measure 'total_balance': non_additive_dimension is not yet supported, skipped"]);
    });

    it('skips every metric built on one, in any order, and keeps the others', () => {
      const result = parseOne(
        balances +
          yaml`
  - name: deposit_share
    type: ratio
    type_params: { numerator: deposited, denominator: balance }
  - name: balance
    type: simple
    type_params: { measure: total_balance }
  - name: large_balance
    type: simple
    type_params: { measure: { name: total_balance } }
    filter: "{{ Dimension('account__tier') }} = 'gold'"
  - name: balance_in_thousands
    type: derived
    type_params: { expr: total_balance / 1000.0, metrics: [total_balance] }
  - name: deposits_in_thousands
    type: derived
    type_params: { expr: deposited / 1000.0, metrics: [deposited] }
`,
      );

      expect(result.semanticModels[0].measures.map((measure) => measure.name)).toEqual([
        'deposits',
        'deposits_in_thousands',
      ]);
      expect(result.warnings).toEqual([
        "Measure 'total_balance': non_additive_dimension is not yet supported, skipped",
        "Metric 'balance': it uses 'total_balance', which is not supported, skipped",
        "Metric 'large_balance': it uses 'total_balance', which is not supported, skipped",
        "Metric 'balance_in_thousands': it uses 'total_balance', which is not supported, skipped",
        "Metric 'deposit_share': it uses 'balance', which is not supported, skipped",
      ]);
    });
  });

  describe('parseFiles — measures without a ktx equivalent', () => {
    it.each([
      ['agg: percentile', "Measure 'skipped': percentile is not set, skipped"],
      ['agg: hyperloglog', "Measure 'skipped': unsupported aggregation 'hyperloglog', skipped"],
    ])('skips one with %s, and the metrics that use it', (agg, warning) => {
      const result = parseOne(`
semantic_models:
  - name: orders
    model: ref('orders')
    measures:
      - { name: skipped, ${agg}, expr: hours }
      - { name: order_count, agg: count, expr: 1 }
metrics:
  - { name: skipped, type: simple, type_params: { measure: skipped } }
  - { name: hours, type: simple, type_params: { measure: skipped } }
  - { name: hours_per_order, type: ratio, type_params: { numerator: hours, denominator: order_count } }
  - { name: order_count, type: simple, type_params: { measure: order_count } }
`);

      expect(result.semanticModels[0].measures.map((measure) => measure.name)).toEqual(['order_count']);
      expect(result.warnings).toEqual([
        warning,
        "Metric 'hours': it uses 'skipped', which is not supported, skipped",
        "Metric 'hours_per_order': it uses 'hours', which is not supported, skipped",
      ]);
    });
  });

  describe('parseFiles — disabled definitions', () => {
    it('leaves out a disabled metric and keeps its measure', () => {
      const result = parseOne(`
semantic_models:
  - name: orders
    model: ref('orders')
    measures:
      - { name: revenue, agg: sum, expr: amount }
metrics:
  - name: big_revenue
    type: simple
    type_params: { measure: revenue }
    filter: amount > 100
    config: { enabled: false }
  - { name: revenue_x2, type: derived, type_params: { expr: revenue * 2, metrics: [revenue] }, config: { enabled: false } }
  - { name: revenue, label: Sales, type: simple, type_params: { measure: revenue }, config: { enabled: true } }
`);

      expect(result.semanticModels[0].measures).toMatchObject([{ name: 'revenue', label: 'Sales' }]);
      expect(result.semanticModels[0].measures).toHaveLength(1);
      expect(result.warnings).toEqual([]);
    });

    it('leaves out a disabled semantic model and its relationships', () => {
      const result = parseOne(`
semantic_models:
  - name: orders
    model: ref('orders')
    entities: [{ name: customer, type: foreign, expr: customer_id }]
  - name: customers
    model: ref('customers')
    config: { enabled: false }
    entities: [{ name: customer, type: primary, expr: id }]
    measures: [{ name: customer_count, agg: count, expr: id }]
`);

      expect(result.semanticModels.map((model) => model.name)).toEqual(['orders']);
      expect(result.relationships).toEqual([]);
    });
  });

  describe('parseFiles — names in filters', () => {
    function parseFilter(filter: string) {
      const { semanticModels } = parseOne(yaml`
semantic_models:
  - name: orders
    model: ref('orders')
    defaults: { agg_time_dimension: ordered_at }
    entities:
      - { name: order, type: primary, expr: id }
      - { name: customer, type: foreign, expr: customer_id }
    dimensions:
      - { name: channel, type: categorical }
      - { name: ordered_at, type: time, expr: created_at }
      - { name: size, type: categorical, expr: "case when amount >= 10 then '$&' else 'small' end" }
    measures:
      - { name: order_total, agg: sum, expr: amount }
metrics:
  - name: some_revenue
    type: simple
    type_params: { measure: order_total }
    filter: ${JSON.stringify(filter)}
`);
      return semanticModels[0].measures.find((m) => m.name === 'some_revenue')?.filter;
    }

    it.each([
      ["{{ Dimension('order__channel') }} = 'paid'", "channel = 'paid'"],
      ["{{ TimeDimension('order__ordered_at', 'day') }} >= '2026-12-01'", "DATE_TRUNC('day', created_at) >= '2026-12-01'"],
      ["{{ Dimension('order__size') }} = 'small'", "(case when amount >= 10 then '$&' else 'small' end) = 'small'"],
      ["{{ Entity('customer') }} = 7", 'customer_id = 7'],
      ["{{ Dimension('customer__size') }} = 'small'", "size = 'small'"],
      ["{{ Dimension('order__size', entity_path=['customer']) }} = 'small'", "size = 'small'"],
      [`{{ Dimension("order__channel") }} = 'paid'`, "channel = 'paid'"],
      [`{{Entity("customer")}} = 7`, 'customer_id = 7'],
      [`{{ TimeDimension("order__ordered_at", "DAY") }} > '2026-12-01'`, "DATE_TRUNC('day', created_at) > '2026-12-01'"],
      [
        "{{ TimeDimension('order__ordered_at', time_granularity_name='month') }} > '2026-12-01'",
        "DATE_TRUNC('month', created_at) > '2026-12-01'",
      ],
      ["{{ TimeDimension('order__ordered_at__month') }} > '2026-12-01'", "DATE_TRUNC('month', created_at) > '2026-12-01'"],
      ["{{ Dimension('order__ordered_at').grain('month') }} > '2026-12-01'", "DATE_TRUNC('month', created_at) > '2026-12-01'"],
      ["{{ TimeDimension('metric_time', 'month') }} > '2026-12-01'", "DATE_TRUNC('month', created_at) > '2026-12-01'"],
      ["{{ Dimension('metric_time').grain('month') }} > '2026-12-01'", "DATE_TRUNC('month', created_at) > '2026-12-01'"],
      ["{{ TimeDimension('metric_time') }} > '2026-12-01'", "created_at > '2026-12-01'"],
    ])('translates %s', (filter, expected) => {
      expect(parseFilter(filter)).toBe(expected);
    });

    const TWO_TIMES = `
semantic_models:
  - name: orders
    model: ref('orders')
    defaults: { agg_time_dimension: ordered_at }
    dimensions:
      - { name: ordered_at, type: time }
      - { name: shipped_at, type: time, expr: shipped_on }
    measures:
      - { name: ordered, agg: sum, expr: amount }
      - { name: shipped, agg: sum, expr: amount, agg_time_dimension: shipped_at }
metrics:
  - { name: ordered, type: simple, type_params: { measure: ordered } }
  - { name: shipped, type: simple, type_params: { measure: shipped } }
`;
    const THIS_YEAR = `"{{ TimeDimension('metric_time') }} >= '2026-01-01'"`;

    it('reads metric_time as the time dimension of the measure', () => {
      const result = parseOne(`${TWO_TIMES}
  - { name: shipped_this_year, type: simple, type_params: { measure: shipped }, filter: ${THIS_YEAR} }
  - { name: double_shipped, type: derived, filter: ${THIS_YEAR}, type_params: { expr: shipped * 2, metrics: [shipped] } }
  - name: share_this_year
    type: ratio
    type_params: { numerator: { name: ordered, filter: ${THIS_YEAR} }, denominator: ordered }
`);

      const filters = new Map(result.semanticModels[0].measures.map((measure) => [measure.name, measure.filter]));
      expect(filters.get('shipped_this_year')).toBe("shipped_on >= '2026-01-01'");
      expect(filters.get('double_shipped')).toBe("shipped_on >= '2026-01-01'");
      expect(filters.get('share_this_year__numerator')).toBe("ordered_at >= '2026-01-01'");
      expect(result.warnings).toEqual([]);
    });

    it('skips a metric whose inputs have different time dimensions for metric_time', () => {
      const result = parseOne(`${TWO_TIMES}
  - { name: shipped_share, type: ratio, filter: ${THIS_YEAR}, type_params: { numerator: shipped, denominator: ordered } }
`);

      expect(result.semanticModels[0].measures.map((measure) => measure.name)).toEqual(['ordered', 'shipped']);
      expect(result.warnings).toEqual([
        "Metric 'shipped_share': `{{ TimeDimension('metric_time') }}` in its filter is not supported, skipped",
      ]);
    });

    it.each([
      "{{ Dimension('ordered_at').date_part('month') }}",
      "{{ TimeDimension('ordered_at', 'fiscal_year') }}",
      "{{ var('first_day') }}",
      "{{ Metric('orders_n', group_by=['customer']) }}",
    ])('skips a metric with %s in its filter, and the metrics that use it', (template) => {
      const result = parseOne(`${TWO_TIMES}
  - { name: some, type: simple, type_params: { measure: ordered }, filter: ${JSON.stringify(`${template} = 1`)} }
  - { name: some_x2, type: derived, type_params: { expr: some * 2, metrics: [some] } }
`);

      expect(result.semanticModels[0].measures.map((measure) => measure.name)).toEqual(['ordered', 'shipped']);
      expect(result.warnings).toEqual([
        `Metric 'some': \`${template}\` in its filter is not supported, skipped`,
        "Metric 'some_x2': it uses 'some', which is not supported, skipped",
      ]);
    });

    it('skips a ratio whose input filter uses Metric(), naming the template', () => {
      const template = "{{ Metric('orders_n', group_by=['customer']) }}";
      const result = parseOne(`${TWO_TIMES}
  - { name: repeat_share, type: ratio, type_params: { numerator: { name: ordered, filter: ${JSON.stringify(`${template} > 1`)} }, denominator: shipped } }
`);

      expect(result.semanticModels[0].measures.map((measure) => measure.name)).toEqual(['ordered', 'shipped']);
      expect(result.warnings).toEqual([
        `Metric 'repeat_share': \`${template}\` in its filter is not supported, skipped`,
      ]);
    });
  });

  describe('parseFiles — metrics named like a measure', () => {
    const model = yaml`
semantic_models:
  - name: orders
    model: ref('orders')
    measures:
      - { name: gross, agg: sum, expr: amount }
      - { name: orders_n, agg: count, expr: id }
metrics:
  - { name: us_only, type: derived, type_params: { expr: gross * 2, metrics: [{ name: gross }] } }
  - { name: value, type: ratio, type_params: { numerator: gross_all, denominator: orders_all } }
  - { name: gross, type: simple, type_params: { measure: gross }, filter: "region = 'us'" }
  - { name: orders_all, type: simple, type_params: { measure: orders_n } }
`;

    it('keeps the unfiltered measure for other metrics', () => {
      const { semanticModels } = parseOne(
        `${model}\n  - { name: gross_all, label: Gross, type: simple, type_params: { measure: gross } }\n`,
      );
      const measures = Object.fromEntries(semanticModels[0].measures.map((m) => [m.name, m]));
      expect(measures.gross).toMatchObject({ column: 'amount', filter: "region = 'us'" });
      expect(measures.gross__unfiltered).toMatchObject({ column: 'amount', label: 'Gross' });
      expect(measures.gross__unfiltered).not.toHaveProperty('filter');
      expect(measures.value).toMatchObject({ expr: 'gross__unfiltered / NULLIF(orders_n, 0)' });
      expect(measures.us_only).toMatchObject({ expr: 'gross * 2' });
    });

    it('replaces the measure when no other metric uses it', () => {
      const { semanticModels } = parseOne(model);
      const names = semanticModels[0].measures.map((m) => m.name);
      expect(names.filter((name) => name.startsWith('gross'))).toEqual(['gross']);
    });
  });

  describe('parseFiles — filters of ratio and derived metrics', () => {
    const orders = yaml`
semantic_models:
  - name: orders
    model: ref('orders')
    dimensions: []
    measures:
      - name: order_total
        agg: sum
        expr: amount
      - name: order_count
        agg: count
        expr: id
metrics:
  - name: revenue
    type: simple
    type_params:
      measure: order_total
  - name: order_total
    type: simple
    type_params:
      measure: order_count
`;

    function parseMetrics(metrics: string) {
      const { semanticModels, warnings } = parseOne(orders + metrics);
      expect(warnings).toEqual([]);
      return semanticModels[0].measures.slice(2).map((measure) => ({
        name: measure.name,
        ...(measure.type === 'derived' ? { expr: measure.expr, dependsOn: measure.dependsOn } : {}),
        ...(measure.filter ? { filter: measure.filter } : {}),
      }));
    }

    it('gives a filtered numerator a measure of its own', () => {
      expect(
        parseMetrics(yaml`
  - name: paid_share
    type: ratio
    type_params:
      numerator:
        name: revenue
        filter: "{{ Dimension('order__channel') }} = 'paid'"
      denominator: { name: revenue }
`),
      ).toEqual([
        { name: 'paid_share__numerator', expr: 'order_total', dependsOn: ['order_total'], filter: "channel = 'paid'" },
        {
          name: 'paid_share',
          expr: 'paid_share__numerator / NULLIF(order_total, 0)',
          dependsOn: ['paid_share__numerator', 'order_total'],
        },
      ]);
    });

    it('filters each input of a derived metric on its own', () => {
      expect(
        parseMetrics(yaml`
  - name: paid_less_organic
    type: derived
    type_params:
      expr: paid - organic + revenue
      metrics:
        - { name: revenue, alias: paid, filter: "channel = 'paid'" }
        - { name: revenue, alias: organic, filter: ["channel = 'organic' OR channel IS NULL", "amount > 0"] }
        - { name: revenue }
`),
      ).toEqual([
        {
          name: 'paid_less_organic__paid',
          expr: 'order_total',
          dependsOn: ['order_total'],
          filter: "channel = 'paid'",
        },
        {
          name: 'paid_less_organic__organic',
          expr: 'order_total',
          dependsOn: ['order_total'],
          filter: "(channel = 'organic' OR channel IS NULL) AND amount > 0",
        },
        {
          name: 'paid_less_organic',
          expr: 'paid_less_organic__paid - paid_less_organic__organic + order_total',
          dependsOn: ['paid_less_organic__paid', 'paid_less_organic__organic', 'order_total'],
        },
      ]);
    });

    it('keeps the filter of the metric itself', () => {
      expect(
        parseMetrics(yaml`
  - name: paid_order_value
    type: ratio
    type_params:
      numerator: { name: revenue }
      denominator: { name: order_total }
    filter: "{{ Dimension('order__channel') }} = 'paid'"
`),
      ).toEqual([
        {
          name: 'paid_order_value',
          expr: 'order_total / NULLIF(order_count, 0)',
          dependsOn: ['order_total', 'order_count'],
          filter: "channel = 'paid'",
        },
      ]);
    });

    it('combines the filters of a simple metric and its measure', () => {
      expect(
        parseMetrics(yaml`
  - name: large_paid_revenue
    type: simple
    type_params:
      measure: { name: order_total, filter: "amount >= 1000" }
    filter: "channel = 'paid'"
`),
      ).toEqual([{ name: 'large_paid_revenue', filter: "amount >= 1000 AND channel = 'paid'" }]);
    });

    it('reads inputs written as plain metric names', () => {
      expect(
        parseMetrics(yaml`
  - name: order_value
    type: ratio
    type_params: { numerator: revenue, denominator: order_total }
  - name: double_revenue
    type: derived
    type_params: { expr: revenue * 2, metrics: [revenue] }
`),
      ).toEqual([
        {
          name: 'order_value',
          expr: 'order_total / NULLIF(order_count, 0)',
          dependsOn: ['order_total', 'order_count'],
        },
        { name: 'double_revenue', expr: 'order_total * 2', dependsOn: ['order_total'] },
      ]);
    });

    it('skips a metric whose plain-name input is not supported', () => {
      const { semanticModels, warnings } = parseOne(
        orders +
          yaml`
  - name: revenue_mtd
    type: cumulative
    type_params: { measure: order_total }
  - name: mtd_share
    type: ratio
    type_params: { numerator: revenue_mtd, denominator: revenue }
`,
      );
      expect(semanticModels[0].measures.map((m) => m.name)).toEqual(['order_total', 'order_count']);
      expect(warnings).toContain("Metric 'mtd_share': it uses 'revenue_mtd', which is not supported, skipped");
    });

    it('replaces input names all at once when a measure has the name of another metric', () => {
      expect(
        parseMetrics(yaml`
  - name: order_value
    type: derived
    type_params:
      expr: revenue / order_total
      metrics: [{ name: revenue }, { name: order_total }]
`),
      ).toEqual([{ name: 'order_value', expr: 'order_total / order_count', dependsOn: ['order_total', 'order_count'] }]);
    });
  });

  // ============ Warnings Collection ============

  describe('parseFiles — warnings', () => {
    it('collects warning for unsupported aggregation type', () => {
      const result = parseOne(yaml`
semantic_models:
  - name: orders
    model: ref('orders')
    dimensions: []
    measures:
      - name: weird_measure
        agg: hyperloglog
        expr: user_id
`,
      );

      expect(result.warnings).toHaveLength(1);
      expect(result.warnings[0]).toContain("unsupported aggregation 'hyperloglog'");
      expect(result.warnings[0]).toContain('weird_measure');
    });

    it('collects warning for skipped conversion metrics', () => {
      const result = parseOne(yaml`
semantic_models:
  - name: events
    model: ref('events')
    dimensions: []
    measures:
      - name: event_count
        agg: count
        expr: '1'
metrics:
  - name: signup_conversion
    type: conversion
    type_params:
      conversion_type_params:
        entity: user_id
        base_measure: page_views
        conversion_measure: signups
`,
      );

      expect(result.warnings).toHaveLength(1);
      expect(result.warnings[0]).toContain('conversion metrics are not yet supported');
      expect(result.warnings[0]).toContain('signup_conversion');
    });

    it('imports a non-median percentile without warnings', () => {
      const result = parseOne(yaml`
semantic_models:
  - name: orders
    model: ref('orders')
    dimensions: []
    measures:
      - name: p95_time
        agg: percentile
        expr: delivery_hours
        agg_params:
          percentile: 0.95
`,
      );

      expect(result.warnings).toEqual([]);
    });

    it('collects warning for unparseable YAML', () => {
      const result = parseOne('{{{{invalid yaml!!!!');
      expect(result.warnings).toHaveLength(1);
      expect(result.warnings[0]).toContain('Failed to parse YAML');
    });

    it('collects multiple warnings from different sources', () => {
      const result = parseOne(yaml`
semantic_models:
  - name: orders
    model: ref('orders')
    dimensions: []
    measures:
      - name: weird_one
        agg: hyperloglog
        expr: x
      - name: weird_two
        agg: custom_agg
        expr: y
metrics:
  - name: funnel
    type: conversion
    type_params:
      conversion_type_params:
        entity: user_id
        base_measure: a
        conversion_measure: b
`,
      );

      expect(result.warnings).toHaveLength(3);
    });
  });

  // ============ Entity Description Passthrough ============

  describe('parseFiles — entity description on relationships', () => {
    it('passes entity description to relationship', () => {
      const result = parseOne(yaml`
semantic_models:
  - name: customers
    model: ref('dim_customers')
    entities:
      - name: customer_id
        type: primary
        expr: id
    dimensions: []
    measures: []
  - name: orders
    model: ref('fct_orders')
    entities:
      - name: order_id
        type: primary
      - name: customer_id
        type: foreign
        description: Links order to the purchasing customer
    dimensions: []
    measures: []
`,
      );

      expect(result.relationships).toHaveLength(1);
      expect(result.relationships[0].description).toBe('Links order to the purchasing customer');
    });

    it('omits description when entity has no description', () => {
      const result = parseOne(yaml`
semantic_models:
  - name: customers
    model: ref('dim_customers')
    entities:
      - name: customer_id
        type: primary
        expr: id
    dimensions: []
    measures: []
  - name: orders
    model: ref('fct_orders')
    entities:
      - name: order_id
        type: primary
      - name: customer_id
        type: foreign
    dimensions: []
    measures: []
`,
      );

      expect(result.relationships).toHaveLength(1);
      expect(result.relationships[0].description).toBeUndefined();
    });
  });
});
