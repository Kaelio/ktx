import { describe, expect, it, vi } from 'vitest';
import type {
  ContentResultCache,
  ContentResultCacheCompleted,
  ContentResultCacheLookup,
  ContentResultCacheRecord,
} from '../../../src/context/cache/content-result-cache.js';
import { stableContentHash } from '../../../src/context/cache/content-result-cache.js';
import { buildDefaultKtxProjectConfig } from '../../../src/context/project/config.js';
import { ContentAddressedDescriptionCache } from '../../../src/context/scan/description-content-cache.js';
import { KtxDescriptionGenerator } from '../../../src/context/scan/description-generation.js';
import type { KtxScanLlmIdentity } from '../../../src/context/scan/enrichment-state.js';
import {
  createDeterministicLocalScanEnrichmentProviders,
  runLocalScanEnrichment,
} from '../../../src/context/scan/local-enrichment.js';
import { SqliteLocalScanEnrichmentStateStore } from '../../../src/context/scan/sqlite-local-enrichment-state-store.js';
import {
  createKtxConnectorCapabilities,
  type KtxScanConnector,
  type KtxSchemaSnapshot,
  type KtxTableRef,
} from '../../../src/context/scan/types.js';

const llmIdentity: KtxScanLlmIdentity = { model: 'test-model', baseUrlConfigured: false };

function tableRef(name: string): KtxTableRef {
  return { catalog: null, db: 'public', name };
}

function snapshot(columnComment = 'Order status'): KtxSchemaSnapshot {
  return {
    connectionId: 'warehouse',
    driver: 'postgres',
    extractedAt: '2026-12-01T00:00:00.000Z',
    scope: { schemas: ['public'] },
    metadata: {},
    tables: [
      {
        catalog: null,
        db: 'public',
        name: 'orders',
        kind: 'table',
        comment: 'Customer orders',
        estimatedRows: 2,
        foreignKeys: [],
        columns: [
          {
            name: 'status',
            nativeType: 'text',
            normalizedType: 'text',
            dimensionType: 'string',
            nullable: false,
            primaryKey: false,
            comment: columnComment,
          },
          {
            name: 'amount',
            nativeType: 'numeric',
            normalizedType: 'numeric',
            dimensionType: 'number',
            nullable: false,
            primaryKey: false,
            comment: 'Order total',
          },
        ],
      },
    ],
  };
}

function memoryContentCache(): ContentResultCache {
  const records = new Map<string, ContentResultCacheRecord>();
  const key = (input: ContentResultCacheLookup): string =>
    stableContentHash({ namespace: input.namespace, scopeKey: input.scopeKey, inputHash: input.inputHash });
  return {
    async findCompletedResult<T>(input: ContentResultCacheLookup) {
      const record = records.get(key(input));
      return record?.status === 'completed' ? (record as ContentResultCacheCompleted<T>) : null;
    },
    async findLatestCompletedResult() {
      return null;
    },
    async saveCompletedResult<T>(input: Omit<ContentResultCacheCompleted<T>, 'status' | 'errorMessage'>) {
      records.set(key(input), { ...input, status: 'completed', errorMessage: null });
    },
    async saveFailedResult() {},
    async deleteResult(input: ContentResultCacheLookup) {
      records.delete(key(input));
    },
    async listRunResults(): Promise<ContentResultCacheRecord[]> {
      return [...records.values()];
    },
  };
}

function createConnector(): KtxScanConnector {
  return {
    id: 'test-connector',
    driver: 'postgres',
    capabilities: createKtxConnectorCapabilities({ tableSampling: true, columnSampling: true }),
    introspect: vi.fn(async () => snapshot()),
    listSchemas: vi.fn(async () => []),
    listTables: vi.fn(async () => []),
    sampleTable: vi.fn(async () => ({
      headers: ['status', 'amount'],
      rows: [
        ['paid', 10],
        ['refunded', 5],
      ],
      totalRows: 2,
    })),
  };
}

function createCache(
  backend: ContentResultCache,
  options: { snapshot?: KtxSchemaSnapshot; llmIdentity?: KtxScanLlmIdentity; connectionId?: string } = {},
) {
  return new ContentAddressedDescriptionCache({
    cache: backend,
    snapshot: options.snapshot ?? snapshot(),
    llmIdentity: options.llmIdentity ?? llmIdentity,
    connectionId: options.connectionId ?? 'warehouse',
    runId: 'run-1',
    now: () => new Date('2026-12-01T00:00:00.000Z'),
  });
}

describe('ContentAddressedDescriptionCache', () => {
  it('keys tables and columns by content and llm identity', () => {
    const cache = createCache(memoryContentCache());
    const tableKey = cache.buildTableKey(tableRef('orders'));
    const columnKey = cache.buildColumnKey(tableRef('orders'), 'status');

    expect(cache.buildTableKey(tableRef('orders'))).toBe(tableKey);
    expect(cache.buildColumnKey(tableRef('orders'), 'status')).toBe(columnKey);
    expect(cache.buildTableKey(tableRef('customers'))).toBe('');
    expect(cache.buildColumnKey(tableRef('orders'), 'missing')).toBe('');

    const changedColumn = createCache(memoryContentCache(), { snapshot: snapshot('Changed status') });
    expect(changedColumn.buildTableKey(tableRef('orders'))).not.toBe(tableKey);
    expect(changedColumn.buildColumnKey(tableRef('orders'), 'status')).not.toBe(columnKey);
    expect(changedColumn.buildColumnKey(tableRef('orders'), 'amount')).toBe(
      cache.buildColumnKey(tableRef('orders'), 'amount'),
    );

    const changedModel = createCache(memoryContentCache(), {
      llmIdentity: { model: 'other-model', baseUrlConfigured: false },
    });
    expect(changedModel.buildTableKey(tableRef('orders'))).not.toBe(tableKey);
    expect(changedModel.buildColumnKey(tableRef('orders'), 'status')).not.toBe(columnKey);

    const connectionKey = cache.buildConnectionKey('Warehouse');
    expect(changedColumn.buildConnectionKey('Warehouse')).not.toBe(connectionKey);
    const expandedSnapshot = snapshot();
    expandedSnapshot.tables.push({
      catalog: null,
      db: 'public',
      name: 'customers',
      kind: 'table',
      comment: 'Customers',
      estimatedRows: 1,
      foreignKeys: [],
      columns: [],
    });
    expect(createCache(memoryContentCache(), { snapshot: expandedSnapshot }).buildConnectionKey('Warehouse')).not.toBe(
      connectionKey,
    );
  });

  it('reuses descriptions across table-set changes but not after a column change', async () => {
    const backend = memoryContentCache();
    const first = createCache(backend);
    const tableKey = first.buildTableKey(tableRef('orders'));
    const columnKey = first.buildColumnKey(tableRef('orders'), 'status');
    await first.set(tableKey, 'Orders table description');
    await first.set(columnKey, 'Order status description');

    const expandedSnapshot = snapshot();
    expandedSnapshot.tables.push({
      catalog: null,
      db: 'public',
      name: 'customers',
      kind: 'table',
      comment: 'Customers',
      estimatedRows: 1,
      foreignKeys: [],
      columns: [
        {
          name: 'id',
          nativeType: 'integer',
          normalizedType: 'integer',
          dimensionType: 'number',
          nullable: false,
          primaryKey: true,
          comment: null,
        },
      ],
    });
    const expanded = createCache(backend, { snapshot: expandedSnapshot });
    expect(await expanded.get(expanded.buildTableKey(tableRef('orders')))).toBe('Orders table description');
    expect(await expanded.get(expanded.buildColumnKey(tableRef('orders'), 'status'))).toBe(
      'Order status description',
    );

    const changed = createCache(backend, { snapshot: snapshot('Changed status') });
    expect(await changed.get(changed.buildTableKey(tableRef('orders')))).toBeNull();
    expect(await changed.get(changed.buildColumnKey(tableRef('orders'), 'status'))).toBeNull();
    expect(await changed.get(changed.buildColumnKey(tableRef('orders'), 'amount'))).toBeNull();
  });
});

describe('batched description cache', () => {
  it('skips table sampling and the LLM when the table description and columns are cached', async () => {
    const backend = memoryContentCache();
    const cache = createCache(backend);
    const connector = createConnector();
    const generateObject = vi.fn(async () => ({
      tableDescription: 'Customer orders',
      columns: [
        { name: 'status', description: 'Order status' },
        { name: 'amount', description: 'Order total' },
      ],
    }));
    const generator = new KtxDescriptionGenerator({
      llmRuntime: {
        generateObject,
        generateText: vi.fn(),
        runAgentLoop: vi.fn(),
        subprocessForkSpec: () => null,
      } as never,
      cache,
      settings: { columnMaxWords: 12, tableMaxWords: 18, dataSourceMaxWords: 24 },
    });
    const input = {
      connectionId: 'warehouse',
      connector,
      context: { runId: 'run-1' },
      dataSourceType: 'postgres',
      supportsNestedAnalysis: false,
      table: {
        catalog: null,
        db: 'public',
        name: 'orders',
        columns: [
          { name: 'status', type: 'text' },
          { name: 'amount', type: 'numeric' },
        ],
      },
    };

    const first = await generator.generateBatchedTableDescriptions(input);
    const second = await generator.generateBatchedTableDescriptions(input);

    expect(first.tableDescription).toBe('Customer orders');
    expect(second.tableDescription).toBe('Customer orders');
    expect(Object.fromEntries(second.columnDescriptions)).toEqual({
      status: 'Order status',
      amount: 'Order total',
    });
    expect(generateObject).toHaveBeenCalledTimes(1);
    expect(connector.sampleTable).toHaveBeenCalledTimes(1);
  });

  it('keeps all columns in the prompt when the table description is uncached', async () => {
    const backend = memoryContentCache();
    const generateObject = vi
      .fn()
      .mockResolvedValueOnce({
        tableDescription: 'Customer orders',
        columns: [
          { name: 'status', description: 'Order status' },
          { name: 'amount', description: 'Order total' },
        ],
      })
      .mockResolvedValueOnce({
        tableDescription: 'Customer orders with currency',
        columns: [
          { name: 'status', description: 'Order status' },
          { name: 'amount', description: 'Order total' },
          { name: 'currency', description: 'Currency code' },
        ],
      });
    const llmRuntime = {
      generateObject,
      generateText: vi.fn(),
      runAgentLoop: vi.fn(),
      subprocessForkSpec: () => null,
    } as never;
    const settings = { columnMaxWords: 12, tableMaxWords: 18, dataSourceMaxWords: 24 };
    const initialInput = {
      connectionId: 'warehouse',
      connector: createConnector(),
      context: { runId: 'run-1' },
      dataSourceType: 'postgres',
      supportsNestedAnalysis: false,
      table: {
        catalog: null,
        db: 'public',
        name: 'orders',
        columns: [
          { name: 'status', type: 'text' },
          { name: 'amount', type: 'numeric' },
        ],
      },
    };
    await new KtxDescriptionGenerator({ llmRuntime, cache: createCache(backend), settings })
      .generateBatchedTableDescriptions(initialInput);

    const changedSnapshot = snapshot();
    changedSnapshot.tables[0].columns.push({
      name: 'currency',
      nativeType: 'text',
      normalizedType: 'text',
      dimensionType: 'string',
      nullable: false,
      primaryKey: false,
      comment: 'Currency code',
    });
    const changedCache = createCache(backend, { snapshot: changedSnapshot });
    const updated = await new KtxDescriptionGenerator({ llmRuntime, cache: changedCache, settings })
      .generateBatchedTableDescriptions({
        ...initialInput,
        context: { runId: 'run-2' },
        table: {
          ...initialInput.table,
          columns: [...initialInput.table.columns, { name: 'currency', type: 'text' }],
        },
      });

    expect(generateObject).toHaveBeenCalledTimes(2);
    const secondPrompt = String((generateObject.mock.calls[1][0] as { prompt: string }).prompt);
    expect(secondPrompt).toContain('- status');
    expect(secondPrompt).toContain('- amount');
    expect(secondPrompt).toContain('- currency');
    expect(updated.tableDescription).toBe('Customer orders with currency');
    expect(Object.fromEntries(updated.columnDescriptions)).toEqual({
      status: 'Order status',
      amount: 'Order total',
      currency: 'Currency code',
    });
  });

  it('reuses descriptions when an unrelated table is added to the scan', async () => {
    const backend = memoryContentCache();
    const providers = createDeterministicLocalScanEnrichmentProviders();
    const generateObject = vi.spyOn(providers.llmRuntime, 'generateObject');
    const relationshipSettings = {
      ...buildDefaultKtxProjectConfig().scan.relationships,
      enabled: false,
    };

    await runLocalScanEnrichment({
      connectionId: 'warehouse',
      mode: 'enriched',
      detectRelationships: false,
      connector: createConnector(),
      context: { runId: 'run-1' },
      providers,
      descriptionCache: backend,
      llmIdentity,
      relationshipSettings,
      now: () => new Date('2026-12-01T00:00:00.000Z'),
    });
    expect(generateObject).toHaveBeenCalledTimes(1);

    const expanded = snapshot();
    expanded.tables.push({
      catalog: null,
      db: 'public',
      name: 'customers',
      kind: 'table',
      comment: 'Customers',
      estimatedRows: 1,
      foreignKeys: [],
      columns: [
        {
          name: 'id',
          nativeType: 'integer',
          normalizedType: 'integer',
          dimensionType: 'number',
          nullable: false,
          primaryKey: true,
          comment: null,
        },
      ],
    });
    const expandedConnector: KtxScanConnector = {
      ...createConnector(),
      introspect: vi.fn(async () => expanded),
      sampleTable: vi.fn(async (input) =>
        input.table.name === 'customers'
          ? { headers: ['id'], rows: [[1]], totalRows: 1 }
          : {
              headers: ['status', 'amount'],
              rows: [
                ['paid', 10],
                ['refunded', 5],
              ],
              totalRows: 2,
            },
      ),
    };

    const result = await runLocalScanEnrichment({
      connectionId: 'warehouse',
      mode: 'enriched',
      detectRelationships: false,
      connector: expandedConnector,
      context: { runId: 'run-2' },
      providers,
      descriptionCache: backend,
      llmIdentity,
      relationshipSettings,
      now: () => new Date('2026-12-01T00:00:00.000Z'),
    });

    expect(result.descriptionUpdates).toHaveLength(2);
    // Only the new customers table reaches the LLM; orders is a full cache hit.
    expect(generateObject).toHaveBeenCalledTimes(2);
  });
});

describe('enrichment stage listing', () => {
  it('ignores description cache rows stored in the shared content cache', async () => {
    const backend = memoryContentCache();
    const stateStore = new SqliteLocalScanEnrichmentStateStore({ dbPath: 'unused', cache: backend });
    const cache = createCache(backend);
    await cache.set(cache.buildTableKey(tableRef('orders')), 'Orders table description');
    await stateStore.saveCompletedStage({
      runId: 'run-1',
      connectionId: 'warehouse',
      syncId: 'sync-1',
      mode: 'enriched',
      stage: 'descriptions',
      inputHash: 'hash-1',
      output: [],
      updatedAt: '2026-12-01T00:00:00.000Z',
    });

    const stages = await stateStore.listRunStages('run-1');
    expect(stages.map((stage) => stage.stage)).toEqual(['descriptions']);
  });
});
