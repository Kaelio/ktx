import { describe, expect, it, vi } from 'vitest';
import {
  parseMetricflowFiles,
  type MetricFlowParseResult,
} from '../../../../../src/context/ingest/adapters/metricflow/deep-parse.js';
import { importMetricflowSemanticModels } from '../../../../../src/context/ingest/adapters/metricflow/import-semantic-models.js';

const DBT_SYSTEM_EMAIL = ['system@kae', 'lio.dev'].join('');

function parseResult(): MetricFlowParseResult {
  return {
    semanticModels: [
      {
        name: 'orders',
        description: 'Orders',
        modelRef: 'orders',
        dimensions: [{ name: 'status', column: 'status', type: 'string', label: 'Status' }],
        measures: [{ type: 'simple', name: 'order_count', column: 'id', aggregation: 'count' }],
        entities: [{ name: 'customer', type: 'foreign', expr: 'customer_id' }],
        defaultTimeDimension: null,
      },
    ],
    relationships: [{ fromTable: 'orders', fromColumn: 'customer_id', toTable: 'customers', toColumn: 'id' }],
    crossModelSkips: [],
    warnings: ['parser warning'],
  };
}

describe('importMetricflowSemanticModels', () => {
  it('writes semantic models through a worktree-scoped semantic layer service and returns touched sources', async () => {
    const scoped = {
      findManifestEntryByTableRef: vi.fn().mockResolvedValue(null),
      getManifestEntry: vi.fn().mockResolvedValue(null),
      isManifestBacked: vi.fn().mockResolvedValue(false),
      loadAllSources: vi.fn().mockResolvedValue({ sources: [], loadErrors: [] }),
      loadSource: vi.fn().mockResolvedValue(null),
      writeSource: vi.fn().mockResolvedValue({ warnings: [] }),
    };
    const semanticLayerService = {
      forWorktree: vi.fn().mockReturnValue(scoped),
      findManifestEntryByTableRef: vi.fn().mockResolvedValue(null),
      getManifestEntry: vi.fn(),
      isManifestBacked: vi.fn(),
      loadAllSources: vi.fn(),
      loadSource: vi.fn(),
      writeSource: vi.fn(),
    };

    const result = await importMetricflowSemanticModels(
      { semanticLayerService },
      {
        connectionId: 'warehouse-1',
        parseResult: parseResult(),
        targetSchema: null,
        hostTables: [
          { id: 'orders-table', name: 'orders', catalog: null, db: null, columns: [{ id: 'c1', name: 'customer_id' }] },
          { id: 'customers-table', name: 'customers', catalog: null, db: null, columns: [{ id: 'c2', name: 'id' }] },
        ],
        workdir: '/tmp/session-worktree',
      },
    );

    expect(semanticLayerService.forWorktree).toHaveBeenCalledWith('/tmp/session-worktree');
    expect(scoped.writeSource).toHaveBeenCalledTimes(1);
    expect(scoped.writeSource).toHaveBeenNthCalledWith(
      1,
      'warehouse-1',
      expect.objectContaining({ name: 'orders' }),
      'dbt MetricFlow',
      DBT_SYSTEM_EMAIL,
      'dbt MetricFlow sync: create source orders',
      { skipValidation: true },
    );
    expect(result).toEqual({
      sourcesCreated: 1,
      sourcesUpdated: 0,
      sourcesSkipped: 0,
      relationshipsImported: 0,
      warnings: ['parser warning'],
      errors: [],
      touchedSources: [{ connectionId: 'warehouse-1', sourceName: 'orders' }],
    });
  });

  it('names cross-model skip inputs by their real source names, keeping underscores', async () => {
    const scoped = {
      findManifestEntryByTableRef: vi.fn().mockResolvedValue(null),
      getManifestEntry: vi.fn().mockResolvedValue(null),
      isManifestBacked: vi.fn().mockResolvedValue(false),
      loadAllSources: vi.fn().mockResolvedValue({ sources: [], loadErrors: [] }),
      loadSource: vi.fn().mockResolvedValue(null),
      writeSource: vi.fn().mockResolvedValue({ warnings: [] }),
    };
    const semanticLayerService = {
      forWorktree: vi.fn().mockReturnValue(scoped),
      findManifestEntryByTableRef: vi.fn().mockResolvedValue(null),
      getManifestEntry: vi.fn(),
      isManifestBacked: vi.fn(),
      loadAllSources: vi.fn(),
      loadSource: vi.fn(),
      writeSource: vi.fn(),
    };

    const model = (name: string, modelRef: string): MetricFlowParseResult['semanticModels'][number] => ({
      name,
      description: name,
      modelRef,
      dimensions: [],
      measures: [],
      entities: [],
      defaultTimeDimension: null,
    });

    const result = await importMetricflowSemanticModels(
      { semanticLayerService },
      {
        connectionId: 'warehouse-1',
        parseResult: {
          semanticModels: [model('fct_orders', 'fct_orders'), model('dim_campaigns', 'dim_campaigns')],
          relationships: [],
          crossModelSkips: [
            {
              name: 'roas',
              inputs: [
                { modelRef: 'fct_orders', measure: 'total_revenue' },
                { modelRef: 'dim_campaigns', measure: 'total_spend' },
              ],
              filtered: true,
            },
          ],
          warnings: [],
        },
        targetSchema: null,
        hostTables: [],
        workdir: '/tmp/session-worktree',
      },
    );

    expect(result.warnings).toEqual([
      "Metric 'roas': inputs span multiple semantic models (fct_orders.total_revenue, dim_campaigns.total_spend), which ktx does not support; skipped. Query those inputs together, with their filters, to get the numbers.",
    ]);
  });

  it('updates count when an existing semantic model source exists', async () => {
    const scoped = {
      findManifestEntryByTableRef: vi.fn().mockResolvedValue(null),
      getManifestEntry: vi.fn().mockResolvedValue(null),
      isManifestBacked: vi.fn().mockResolvedValue(false),
      loadAllSources: vi.fn().mockResolvedValue({ sources: [], loadErrors: [] }),
      loadSource: vi.fn().mockImplementation((connectionId: string, sourceName: string) =>
        Promise.resolve(sourceName === 'orders' ? { name: 'orders' } : null),
      ),
      writeSource: vi.fn().mockResolvedValue({ warnings: [] }),
    };
    const semanticLayerService = {
      forWorktree: vi.fn().mockReturnValue(scoped),
      findManifestEntryByTableRef: vi.fn().mockResolvedValue(null),
      getManifestEntry: vi.fn(),
      isManifestBacked: vi.fn(),
      loadAllSources: vi.fn(),
      loadSource: vi.fn(),
      writeSource: vi.fn(),
    };

    const result = await importMetricflowSemanticModels(
      { semanticLayerService },
      {
        connectionId: 'warehouse-1',
        parseResult: { ...parseResult(), relationships: [] },
        targetSchema: null,
        hostTables: [],
        workdir: '/tmp/session-worktree',
      },
    );

    expect(result.sourcesCreated).toBe(0);
    expect(result.sourcesUpdated).toBe(1);
  });

  it.each([
    { scanned: 'b.main.orders', writtenTo: 'b_main_orders' },
    { scanned: 'main.orders', writtenTo: 'b_main_orders' },
    { scanned: 'a.main.orders', writtenTo: 'orders' },
  ])('for a model on b.main.orders, writes to $writtenTo when $scanned was scanned', async ({ scanned, writtenTo }) => {
    const source = { name: 'b_main_orders', table: scanned, grain: ['id'], columns: [], joins: [], measures: [] };
    const service = {
      findManifestEntryByTableRef: vi.fn(async (_connectionId: string, ref: string) =>
        scanned === ref || scanned.endsWith(`.${ref}`) ? source : null,
      ),
      getManifestEntry: vi.fn().mockResolvedValue({ ...source, name: 'orders', table: 'main.orders' }),
      isManifestBacked: vi.fn().mockResolvedValue(true),
      loadAllSources: vi.fn().mockResolvedValue({ sources: [], loadErrors: [] }),
      loadSource: vi.fn().mockResolvedValue(null),
      writeSource: vi.fn().mockResolvedValue({ warnings: [] }),
    };

    await importMetricflowSemanticModels(
      { semanticLayerService: { ...service, forWorktree: () => service } },
      {
        connectionId: 'warehouse-1',
        parseResult: { ...parseResult(), relationships: [] },
        targetSchema: 'main',
        hostTables: [{ id: 'b-orders', name: 'orders', catalog: 'b', db: 'main', columns: [] }],
        workdir: '/tmp/session-worktree',
      },
    );

    expect(service.writeSource.mock.calls.map(([, written]) => written.name)).toEqual([writtenTo]);
  });

  it('writes to the renamed source of a table that shares its name with another schema', async () => {
    const crmOrders = { name: 'crm_orders', table: 'crm.orders', grain: ['id'], columns: [], joins: [], measures: [] };
    const service = {
      findManifestEntryByTableRef: vi.fn(async (_connectionId: string, ref: string) =>
        ref === 'crm.orders' ? crmOrders : null,
      ),
      getManifestEntry: vi.fn().mockResolvedValue({ ...crmOrders, name: 'orders', table: 'ops.orders' }),
      isManifestBacked: vi.fn().mockResolvedValue(true),
      loadAllSources: vi.fn().mockResolvedValue({ sources: [], loadErrors: [] }),
      loadSource: vi.fn().mockResolvedValue(null),
      writeSource: vi.fn().mockResolvedValue({ warnings: [] }),
    };

    await importMetricflowSemanticModels(
      { semanticLayerService: { ...service, forWorktree: () => service } },
      {
        connectionId: 'warehouse-1',
        parseResult: { ...parseResult(), relationships: [] },
        targetSchema: 'crm',
        hostTables: ['ops', 'crm'].map((db) => ({ id: `${db}-orders`, name: 'orders', catalog: null, db, columns: [] })),
        workdir: '/tmp/session-worktree',
      },
    );

    const written = service.writeSource.mock.calls.map(([, source]) => source);
    expect(written).toEqual([expect.objectContaining({ name: 'crm_orders' })]);
    expect(written[0]).not.toHaveProperty('table');
  });

  it('keeps domain write failures structured and continues processing', async () => {
    const scoped = {
      findManifestEntryByTableRef: vi.fn().mockResolvedValue(null),
      getManifestEntry: vi.fn().mockResolvedValue(null),
      isManifestBacked: vi.fn().mockResolvedValue(false),
      loadAllSources: vi.fn().mockResolvedValue({ sources: [], loadErrors: [] }),
      loadSource: vi.fn().mockResolvedValue(null),
      writeSource: vi.fn().mockRejectedValueOnce(new Error('cannot write orders')).mockResolvedValue({ warnings: [] }),
    };
    const semanticLayerService = {
      forWorktree: vi.fn().mockReturnValue(scoped),
      findManifestEntryByTableRef: vi.fn().mockResolvedValue(null),
      getManifestEntry: vi.fn(),
      isManifestBacked: vi.fn(),
      loadAllSources: vi.fn(),
      loadSource: vi.fn(),
      writeSource: vi.fn(),
    };

    const result = await importMetricflowSemanticModels(
      { semanticLayerService },
      {
        connectionId: 'warehouse-1',
        parseResult: parseResult(),
        targetSchema: null,
        hostTables: [],
        workdir: '/tmp/session-worktree',
      },
    );

    expect(result.errors).toEqual(["Failed to import semantic model 'orders': cannot write orders"]);
    expect(result.touchedSources).toEqual([]);
  });

  it('writes manifest-backed semantic models as overlays', async () => {
    const manifestOrders = {
      name: 'orders',
      table: 'analytics.orders',
      grain: ['id'],
      columns: [
        { name: 'id', type: 'string' },
        { name: 'customer_id', type: 'string' },
      ],
      joins: [],
      measures: [],
      descriptions: { db: 'Orders table from scan' },
    };
    const written: Array<{ name: string; table?: string; columns?: unknown[]; joins?: unknown[] }> = [];
    const scoped = {
      findManifestEntryByTableRef: vi.fn().mockResolvedValue(null),
      getManifestEntry: vi.fn().mockImplementation(async (_connectionId: string, sourceName: string) => {
        return sourceName === 'orders' ? manifestOrders : null;
      }),
      isManifestBacked: vi.fn().mockImplementation(async (_connectionId: string, sourceName: string) => {
        return sourceName === 'orders';
      }),
      loadAllSources: vi.fn().mockResolvedValue({ sources: [], loadErrors: [] }),
      loadSource: vi.fn().mockResolvedValue(null),
      writeSource: vi.fn().mockImplementation(async (_connectionId: string, source: (typeof written)[number]) => {
        written.push(source);
        return { warnings: [] };
      }),
    };
    const semanticLayerService = {
      forWorktree: vi.fn().mockReturnValue(scoped),
      findManifestEntryByTableRef: vi.fn().mockResolvedValue(null),
      getManifestEntry: vi.fn(),
      isManifestBacked: vi.fn(),
      loadAllSources: vi.fn(),
      loadSource: vi.fn(),
      writeSource: vi.fn(),
    };

    const result = await importMetricflowSemanticModels(
      { semanticLayerService },
      {
        connectionId: 'warehouse-1',
        parseResult: {
          ...parseResult(),
          semanticModels: [
            parseResult().semanticModels[0],
            {
              name: 'customers',
              description: null,
              modelRef: 'customers',
              dimensions: [{ name: 'id', column: 'id', type: 'string' }],
              measures: [],
              entities: [],
              defaultTimeDimension: null,
            },
          ],
        },
        targetSchema: null,
        hostTables: [
          {
            id: 'orders-table',
            name: 'orders',
            catalog: null,
            db: null,
            columns: [
              { id: 'c1', name: 'customer_id' },
              { id: 'c2', name: 'id' },
            ],
          },
          { id: 'customers-table', name: 'customers', catalog: null, db: null, columns: [{ id: 'c3', name: 'id' }] },
        ],
        workdir: '/tmp/session-worktree',
      },
    );

    expect(written[0]).toMatchObject({
      name: 'orders',
      joins: [{ to: 'customers', on: 'orders.customer_id = customers.id', relationship: 'many_to_one' }],
      descriptions: { dbt: 'Orders' },
    });
    expect(written[0]).not.toHaveProperty('table');
    expect(written[0]).not.toHaveProperty('columns');
    expect(result.sourcesUpdated).toBe(1);
    expect(result.relationshipsImported).toBe(1);
  });

  describe('time columns of cumulative metrics', () => {
    const project = `
semantic_models:
  - name: orders
    model: ref('orders')
    defaults: { agg_time_dimension: ordered_at }
    dimensions:
      - { name: region, type: categorical }
      - { name: ordered_at, type: time, type_params: { time_granularity: day } }
      - { name: shipped_at, type: time, type_params: { time_granularity: day } }
    measures:
      - { name: total, agg: sum, expr: amount }
      - { name: shipped_total, agg: sum, expr: amount, agg_time_dimension: shipped_at }
  - name: visits
    model: ref('visits')
    measures: [{ name: visit_count, agg: count, expr: id }]
metrics:
  - { name: share, type: ratio, type_params: { numerator: eu_share, denominator: shipped_7d } }
  - { name: revenue_7d, type: cumulative, type_params: { measure: total, window: 7 days } }
  - { name: shipped_7d, type: cumulative, type_params: { measure: shipped_total, window: 7 days } }
  - name: eu_share
    type: ratio
    type_params:
      numerator: { name: revenue_7d, filter: "{{ Dimension('order__region') }} = 'EU'" }
      denominator: revenue_7d
  - { name: visits, type: simple, type_params: { measure: visit_count } }
  - { name: total_last_month, type: derived, type_params: { expr: earlier, metrics: [{ name: total, alias: earlier, offset_window: 1 month }] } }
  - { name: revenue_per_visit, type: ratio, type_params: { numerator: revenue_7d, denominator: visits } }
`;

    async function importWithColumns(columns: Array<{ name: string; type: string }>) {
      const manifest = { name: 'orders', table: 'orders', grain: [], columns, measures: [], joins: [] };
      const semanticLayerService = {
        forWorktree: vi.fn(),
        findManifestEntryByTableRef: vi.fn().mockResolvedValue(null),
        getManifestEntry: vi.fn().mockResolvedValue(manifest),
        isManifestBacked: vi.fn().mockImplementation(async (_connectionId, name) => name === 'orders'),
        loadAllSources: vi.fn().mockResolvedValue({ sources: [manifest], loadErrors: [] }),
        loadSource: vi.fn().mockResolvedValue(null),
        writeSource: vi.fn().mockResolvedValue({ warnings: [] }),
      };
      const result = await importMetricflowSemanticModels(
        { semanticLayerService },
        {
          connectionId: 'warehouse-1',
          parseResult: parseMetricflowFiles([{ path: 'orders.yml', content: project }]),
          hostTables: [],
        },
      );
      const measures: Array<{ name: string; time_column?: string }> = semanticLayerService.writeSource.mock.calls[0][1].measures;
      return { warnings: result.warnings, measures };
    }

    it('uses the name from the scanned table', async () => {
      const { warnings, measures } = await importWithColumns([
        { name: 'ORDERED_AT', type: 'time' },
        { name: 'SHIPPED_AT', type: 'string' },
        { name: 'shipped_at', type: 'time' },
      ]);

      expect(measures.filter((measure) => measure.time_column)).toMatchObject([
        { name: 'revenue_7d', time_column: 'ORDERED_AT' },
        { name: 'shipped_7d', time_column: 'shipped_at' },
        { name: 'eu_share__numerator', time_column: 'ORDERED_AT' },
        { name: 'total_last_month__earlier', time_column: 'ORDERED_AT', offset: '1 month' },
      ]);
      expect(measures.map(({ name }) => name)).toEqual(expect.arrayContaining(['eu_share', 'share']));
      expect(warnings).toEqual([expect.stringContaining("Metric 'revenue_per_visit': inputs span multiple semantic models")]);
    });

    it.each([
      ['a text column', [{ name: 'ORDERED_AT', type: 'string' }], "was scanned as string, not as time"],
      ['a missing column', [], 'is not in the scanned table'],
    ])('skips the metric, and the ones that use it, for %s', async (_case, columns, problem) => {
      const { warnings, measures } = await importWithColumns([{ name: 'shipped_at', type: 'time' }, ...columns]);

      expect(measures.map(({ name }) => name)).toEqual(['total', 'shipped_total', 'shipped_7d']);
      expect(warnings).toEqual([
        `Metric 'revenue_7d': its time column 'ordered_at' ${problem}, skipped`,
        `Metric 'eu_share': its time column 'ordered_at' ${problem}, skipped`,
        `Metric 'total_last_month': its time column 'ordered_at' ${problem}, skipped`,
        `Metric 'share': its time column 'ordered_at' ${problem}, skipped`,
        "Metric 'revenue_per_visit': it uses 'revenue_7d', which is not supported, skipped",
      ]);
    });
  });

  it('drops joins whose keys are absent from manifest-backed source columns', async () => {
    const scoped = {
      findManifestEntryByTableRef: vi.fn().mockResolvedValue(null),
      getManifestEntry: vi.fn().mockResolvedValue({
        name: 'orders',
        table: 'analytics.orders',
        grain: ['id'],
        columns: [{ name: 'id', type: 'string' }],
        joins: [],
        measures: [],
      }),
      isManifestBacked: vi.fn().mockImplementation(async (_connectionId: string, sourceName: string) => {
        return sourceName === 'orders';
      }),
      loadAllSources: vi.fn().mockResolvedValue({ sources: [], loadErrors: [] }),
      loadSource: vi.fn().mockResolvedValue(null),
      writeSource: vi.fn().mockResolvedValue({ warnings: [] }),
    };
    const semanticLayerService = {
      forWorktree: vi.fn().mockReturnValue(scoped),
      findManifestEntryByTableRef: vi.fn().mockResolvedValue(null),
      getManifestEntry: vi.fn(),
      isManifestBacked: vi.fn(),
      loadAllSources: vi.fn(),
      loadSource: vi.fn(),
      writeSource: vi.fn(),
    };

    const result = await importMetricflowSemanticModels(
      { semanticLayerService },
      {
        connectionId: 'warehouse-1',
        parseResult: { ...parseResult() },
        targetSchema: null,
        hostTables: [
          { id: 'orders-table', name: 'orders', catalog: null, db: null, columns: [{ id: 'c1', name: 'id' }] },
          { id: 'customers-table', name: 'customers', catalog: null, db: null, columns: [{ id: 'c2', name: 'id' }] },
        ],
        workdir: '/tmp/session-worktree',
      },
    );

    expect(scoped.writeSource).toHaveBeenCalledWith(
      'warehouse-1',
      expect.not.objectContaining({ joins: expect.anything() }),
      expect.any(String),
      expect.any(String),
      expect.any(String),
      { skipValidation: true },
    );
    expect(result.relationshipsImported).toBe(0);
  });

  it('repairs earlier sources when a later related model fails to write', async () => {
    const written: Array<{ name: string; joins?: unknown[] }> = [];
    const scoped = {
      findManifestEntryByTableRef: vi.fn().mockResolvedValue(null),
      getManifestEntry: vi.fn().mockResolvedValue(null),
      isManifestBacked: vi.fn().mockResolvedValue(false),
      loadAllSources: vi.fn().mockResolvedValue({ sources: [], loadErrors: [] }),
      loadSource: vi.fn().mockResolvedValue(null),
      writeSource: vi
        .fn()
        .mockImplementationOnce(async (_connectionId: string, source: (typeof written)[number]) => {
          written.push(source);
          return { warnings: [] };
        })
        .mockRejectedValueOnce(new Error('disk full'))
        .mockImplementation(async (_connectionId: string, source: (typeof written)[number]) => {
          written.push(source);
          return { warnings: [] };
        }),
    };
    const semanticLayerService = {
      forWorktree: vi.fn().mockReturnValue(scoped),
      findManifestEntryByTableRef: vi.fn().mockResolvedValue(null),
      getManifestEntry: vi.fn(),
      isManifestBacked: vi.fn(),
      loadAllSources: vi.fn(),
      loadSource: vi.fn(),
      writeSource: vi.fn(),
    };

    const result = await importMetricflowSemanticModels(
      { semanticLayerService },
      {
        connectionId: 'warehouse-1',
        parseResult: {
          ...parseResult(),
          semanticModels: [
            parseResult().semanticModels[0],
            {
              name: 'customers',
              description: null,
              modelRef: 'customers',
              dimensions: [{ name: 'id', column: 'id', type: 'string' }],
              measures: [],
              entities: [],
              defaultTimeDimension: null,
            },
          ],
        },
        targetSchema: null,
        hostTables: [
          {
            id: 'orders-table',
            name: 'orders',
            catalog: null,
            db: null,
            columns: [
              { id: 'c1', name: 'customer_id' },
              { id: 'c2', name: 'id' },
            ],
          },
          { id: 'customers-table', name: 'customers', catalog: null, db: null, columns: [{ id: 'c3', name: 'id' }] },
        ],
        workdir: '/tmp/session-worktree',
      },
    );

    expect(result.sourcesCreated).toBe(1);
    expect(result.sourcesSkipped).toBe(1);
    expect(result.relationshipsImported).toBe(0);
    expect(result.errors).toContain("Failed to import semantic model 'customers': disk full");
    expect(written.filter((source) => source.name === 'orders')).toHaveLength(2);
    expect(written[written.length - 1]).toMatchObject({ name: 'orders', joins: [] });
  });
});
