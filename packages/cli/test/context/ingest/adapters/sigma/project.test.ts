import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { projectSigmaDataModels } from '../../../../../src/context/ingest/adapters/sigma/project.js';
import type { DeterministicProjectionContext } from '../../../../../src/context/ingest/types.js';
import { initKtxProject } from '../../../../../src/context/project/project.js';
import {
  manifestIdentifierQuoterForConnectionType,
  SemanticLayerService,
} from '../../../../../src/context/sl/semantic-layer.service.js';
import type { SemanticLayerSource } from '../../../../../src/context/sl/types.js';

function makeCtx(
  stagedDir: string,
  writeSource: (connectionId: string, source: SemanticLayerSource, ...rest: string[]) => Promise<{ warnings: string[] }>,
): DeterministicProjectionContext {
  const writer = {
    writeSource,
    findManifestEntryByTableRef: () => Promise.resolve(null),
    manifestQuoterFor: () => Promise.resolve(manifestIdentifierQuoterForConnectionType('POSTGRES')),
  };
  const svc = { ...writer, forWorktree: () => writer } as unknown as SemanticLayerService;

  return {
    connectionId: 'sigma-prod',
    sourceKey: 'sigma-prod',
    syncId: 'sync-1',
    jobId: 'job-1',
    runId: 'run-1',
    stagedDir,
    workdir: '',
    semanticLayerService: svc,
  };
}

// Column ids as Sigma's API returns them for a warehouse table.
const inode = (column: string) => `inode-4exq8bsACBpDyQUvKGGTO0/${column}`;

function makeSpec(elements: unknown[]) {
  return {
    schemaVersion: 1,
    name: 'Test Model',
    pages: [{ id: 'p1', name: 'Main', elements }],
  };
}

function makeStagedModel(id: string, name: string, spec: unknown) {
  return JSON.stringify({
    sigmaId: id,
    name,
    path: 'Finance/Models',
    latestVersion: 1,
    updatedAt: '2026-01-15T00:00:00Z',
    isArchived: false,
    spec,
  });
}

/** Write a projection config that maps the given sigma connection IDs to 'warehouse-main'. */
async function writeProjectionConfig(stagedDir: string, sigmaConnectionIds: string[]): Promise<void> {
  const mappings = Object.fromEntries(sigmaConnectionIds.map((id) => [id, 'warehouse-main']));
  await writeFile(
    join(stagedDir, 'sigma-projection-config.json'),
    JSON.stringify({ connectionMappings: mappings }),
    'utf-8',
  );
}

describe('projectSigmaDataModels', () => {
  let stagedDir: string;

  beforeEach(async () => {
    stagedDir = await mkdtemp(join(tmpdir(), 'sigma-project-'));
    await mkdir(join(stagedDir, 'data-models'), { recursive: true });
  });

  afterEach(async () => {
    await rm(stagedDir, { recursive: true, force: true });
  });

  it('returns empty result when data-models directory is missing', async () => {
    const emptyDir = await mkdtemp(join(tmpdir(), 'sigma-project-empty-'));
    try {
      const writeSource = vi.fn().mockResolvedValue({ warnings: [] });
      const result = await projectSigmaDataModels(makeCtx(emptyDir, writeSource), makeCtx(emptyDir, writeSource).semanticLayerService as never);
      expect(result.touchedSources).toHaveLength(0);
      expect(writeSource).not.toHaveBeenCalled();
    } finally {
      await rm(emptyDir, { recursive: true, force: true });
    }
  });

  it('converts a warehouse-table element to a semantic-layer source', async () => {
    await writeProjectionConfig(stagedDir, ['sigma-conn-uuid']);
    const spec = makeSpec([
      {
        id: 'elem1',
        kind: 'table',
        name: 'Opportunities',
        source: { kind: 'warehouse-table', connectionId: 'sigma-conn-uuid', path: ['FIVETRAN', 'SALESFORCE', 'OPPORTUNITIES'] },
        columns: [
          { id: inode('AMOUNT'), formula: '[OPPORTUNITIES/Amount]', name: 'Deal Amount' },
          { id: 'c2', formula: 'Sum([OPPORTUNITIES/Amount])', name: 'Total Amount' },
        ],
      },
    ]);
    await writeFile(join(stagedDir, 'data-models', 'dm-1.json'), makeStagedModel('dm-1', 'Revenue Model', spec));

    const written: Array<{ connectionId: string; source: SemanticLayerSource }> = [];
    const writeSource = vi.fn().mockImplementation((connectionId: string, source: SemanticLayerSource) => {
      written.push({ connectionId, source });
      return Promise.resolve({ warnings: [] });
    });

    const result = await projectSigmaDataModels(makeCtx(stagedDir, writeSource), makeCtx(stagedDir, writeSource).semanticLayerService as never);

    expect(writeSource).toHaveBeenCalledOnce();
    expect(written[0]!.connectionId).toBe('warehouse-main');
    const source = written[0]!.source;
    expect(source.table).toBe('FIVETRAN.SALESFORCE.OPPORTUNITIES');
    expect(source.columns.some((c) => c.name === 'deal_amount')).toBe(true);
    expect(source.columns.some((c) => c.name === 'total_amount')).toBe(false);
    expect(source.measures).toEqual([]);
    expect(result.touchedSources).toHaveLength(1);
    expect(result.errors).toHaveLength(0);
  });

  it('skips elements whose source kind is not warehouse-table', async () => {
    const spec = makeSpec([
      {
        id: 'elem1',
        kind: 'table',
        name: 'Derived',
        source: { kind: 'data-model', dataModelId: 'dm-other', elementId: 'e1' },
        columns: [{ id: 'c1', formula: '[Derived/Revenue]' }],
      },
    ]);
    await writeFile(join(stagedDir, 'data-models', 'dm-1.json'), makeStagedModel('dm-1', 'Derived Model', spec));

    const writeSource = vi.fn().mockResolvedValue({ warnings: [] });
    const result = await projectSigmaDataModels(makeCtx(stagedDir, writeSource), makeCtx(stagedDir, writeSource).semanticLayerService as never);

    expect(writeSource).not.toHaveBeenCalled();
    expect(result.touchedSources).toHaveLength(0);
  });

  it('skips hidden elements', async () => {
    const spec = makeSpec([
      {
        id: 'elem1',
        kind: 'table',
        name: 'Hidden',
        hidden: true,
        source: { kind: 'warehouse-table', connectionId: 'c', path: ['DB', 'SCHEMA', 'TABLE'] },
        columns: [{ id: 'c1', formula: '[TABLE/Col]' }],
      },
    ]);
    await writeFile(join(stagedDir, 'data-models', 'dm-1.json'), makeStagedModel('dm-1', 'Hidden Model', spec));

    const writeSource = vi.fn().mockResolvedValue({ warnings: [] });
    const result = await projectSigmaDataModels(makeCtx(stagedDir, writeSource), makeCtx(stagedDir, writeSource).semanticLayerService as never);
    expect(writeSource).not.toHaveBeenCalled();
    expect(result.touchedSources).toHaveLength(0);
  });

  it('keeps hidden columns hidden', async () => {
    await writeProjectionConfig(stagedDir, ['c']);
    const spec = makeSpec([
      {
        id: 'elem1',
        kind: 'table',
        name: 'Revenue',
        source: { kind: 'warehouse-table', connectionId: 'c', path: ['DB', 'S', 'T'] },
        columns: [
          { id: 'c1', formula: '[T/Visible]', name: 'Visible' },
          { id: 'c2', formula: '[T/Hidden]', name: 'Hidden', hidden: true },
        ],
      },
    ]);
    await writeFile(join(stagedDir, 'data-models', 'dm-1.json'), makeStagedModel('dm-1', 'Revenue', spec));

    const written: SemanticLayerSource[] = [];
    const writeSource = vi.fn().mockImplementation((_: string, source: SemanticLayerSource) => {
      written.push(source);
      return Promise.resolve({ warnings: [] });
    });
    await projectSigmaDataModels(makeCtx(stagedDir, writeSource), makeCtx(stagedDir, writeSource).semanticLayerService as never);
    const source = written[0]!;
    expect(source.columns.some((c) => c.name === 'visible')).toBe(true);
    expect(source.columns.find((c) => c.name === 'hidden')?.visibility).toBe('hidden');
  });

  it('silently skips aggregation formula columns and never emits measures', async () => {
    await writeProjectionConfig(stagedDir, ['c']);
    const spec = makeSpec([
      {
        id: 'e1',
        kind: 'table',
        name: 'Sales',
        source: { kind: 'warehouse-table', connectionId: 'c', path: ['DB', 'S', 'ORDERS'] },
        columns: [
          { id: 'c1', formula: 'Sum([ORDERS/Revenue])', name: 'Total Revenue' },
          { id: 'c2', formula: 'CountDistinct([ORDERS/CustomerId])', name: 'Unique Customers' },
          { id: inode('OrderDate'), formula: '[ORDERS/OrderDate]', name: 'Order Date' },
        ],
      },
    ]);
    await writeFile(join(stagedDir, 'data-models', 'dm-1.json'), makeStagedModel('dm-1', 'Sales', spec));

    const written: SemanticLayerSource[] = [];
    const writeSource = vi.fn().mockImplementation((_: string, source: SemanticLayerSource) => {
      written.push(source);
      return Promise.resolve({ warnings: [] });
    });
    await projectSigmaDataModels(makeCtx(stagedDir, writeSource), makeCtx(stagedDir, writeSource).semanticLayerService as never);

    const source = written[0]!;
    expect(source.measures).toEqual([]);
    expect(source.columns.map((c) => c.name)).toContain('order_date');
    expect(source.columns.map((c) => c.name)).not.toContain('total_revenue');
    expect(source.columns.map((c) => c.name)).not.toContain('unique_customers');
  });

  it('skips models with null spec', async () => {
    await writeFile(join(stagedDir, 'data-models', 'dm-1.json'), makeStagedModel('dm-1', 'No Spec Model', null));

    const writeSource = vi.fn().mockResolvedValue({ warnings: [] });
    const result = await projectSigmaDataModels(makeCtx(stagedDir, writeSource), makeCtx(stagedDir, writeSource).semanticLayerService as never);
    expect(writeSource).not.toHaveBeenCalled();
    expect(result.touchedSources).toHaveLength(0);
  });

  it('routes to the mapped warehouse connection when connectionMappings is set', async () => {
    // Write a projection config that maps the Sigma internal connection UUID to a ktx warehouse.
    await writeFile(
      join(stagedDir, 'sigma-projection-config.json'),
      JSON.stringify({ connectionMappings: { 'sigma-internal-uuid': 'snowflake-prod' } }),
      'utf-8',
    );

    const spec = makeSpec([
      {
        id: 'e1',
        kind: 'table',
        name: 'Accounts',
        source: { kind: 'warehouse-table', connectionId: 'sigma-internal-uuid', path: ['PROD', 'SF', 'ACCOUNTS'] },
        columns: [{ id: 'c1', formula: '[ACCOUNTS/Name]', name: 'Account Name' }],
      },
    ]);
    await writeFile(join(stagedDir, 'data-models', 'dm-1.json'), makeStagedModel('dm-1', 'Accounts', spec));

    const written: Array<{ connectionId: string }> = [];
    const writeSource = vi.fn().mockImplementation((connectionId: string) => {
      written.push({ connectionId });
      return Promise.resolve({ warnings: [] });
    });

    await projectSigmaDataModels(makeCtx(stagedDir, writeSource), makeCtx(stagedDir, writeSource).semanticLayerService as never);

    expect(written[0]!.connectionId).toBe('snowflake-prod');
  });

  it('skips SL source and emits a warning when no connectionMappings entry exists for the element', async () => {
    await writeFile(
      join(stagedDir, 'sigma-projection-config.json'),
      JSON.stringify({ connectionMappings: { 'other-uuid': 'snowflake-prod' } }),
      'utf-8',
    );

    const spec = makeSpec([
      {
        id: 'e1',
        kind: 'table',
        name: 'Orders',
        source: { kind: 'warehouse-table', connectionId: 'unmapped-uuid', path: ['DB', 'S', 'ORDERS'] },
        columns: [{ id: 'c1', formula: '[ORDERS/Id]', name: 'Order Id' }],
      },
    ]);
    await writeFile(join(stagedDir, 'data-models', 'dm-1.json'), makeStagedModel('dm-1', 'Orders', spec));

    const writeSource = vi.fn().mockResolvedValue({ warnings: [] });
    const result = await projectSigmaDataModels(
      makeCtx(stagedDir, writeSource),
      makeCtx(stagedDir, writeSource).semanticLayerService as never,
    );

    expect(writeSource).not.toHaveBeenCalled();
    expect(result.touchedSources).toHaveLength(0);
    expect(result.warnings.some((w) => w.includes('no connectionMappings entry'))).toBe(true);
  });

  it('surfaces writeSource warnings in result', async () => {
    await writeProjectionConfig(stagedDir, ['c']);
    const spec = makeSpec([
      {
        id: 'e1',
        kind: 'table',
        name: 'Revenue',
        source: { kind: 'warehouse-table', connectionId: 'c', path: ['DB', 'S', 'T'] },
        columns: [{ id: 'c1', formula: '[T/Amount]', name: 'Amount' }],
      },
    ]);
    await writeFile(join(stagedDir, 'data-models', 'dm-1.json'), makeStagedModel('dm-1', 'Revenue', spec));

    const writeSource = vi.fn().mockResolvedValue({ warnings: ['schema: some warning'] });
    const result = await projectSigmaDataModels(makeCtx(stagedDir, writeSource), makeCtx(stagedDir, writeSource).semanticLayerService as never);
    expect(result.warnings).toContain('schema: some warning');
  });
});

const SCANNED_ORDERS = `tables:
  ORDERS:
    table: DB.SALES.ORDERS
    columns:
      - { name: ORDER_NUMBER, type: number, pk: true }
      - { name: PRICE, type: number }
      - { name: COST, type: number }
      - { name: ORDER_DATE, type: time }
      - { name: storeRegion, type: string }
`;

describe('sources from Sigma in the semantic layer', () => {
  let tempDir: string;
  let service: SemanticLayerService;
  let addScan: (content: string) => Promise<unknown>;
  let warehouse: { id: string; name: string; connectionType: string };

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'sigma-sources-'));
    const { fileStore } = await initKtxProject({ projectDir: join(tempDir, 'project') });
    warehouse = { id: 'warehouse-main', name: 'warehouse-main', connectionType: 'SNOWFLAKE' };
    service = new SemanticLayerService(
      fileStore,
      {
        listEnabledConnections: vi.fn().mockResolvedValue([warehouse]),
        getConnectionById: vi.fn().mockResolvedValue(warehouse),
        executeQuery: vi.fn(),
      },
      { validateSources: vi.fn(), query: vi.fn() },
    );
    addScan = (content) =>
      fileStore.writeFile('semantic-layer/warehouse-main/_schema/sales.yaml', content, 'ktx', 'ktx@example.com', 'Scan');
    await mkdir(join(tempDir, 'staged', 'data-models'), { recursive: true });
    await writeProjectionConfig(join(tempDir, 'staged'), ['c']);
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  async function importColumns(columns: unknown[], path = ['DB', 'SALES', 'ORDERS']) {
    const stagedDir = join(tempDir, 'staged');
    const source = { kind: 'warehouse-table', connectionId: 'c', path };
    const spec = makeSpec([{ id: 'e1', kind: 'table', source, columns }]);
    await writeFile(join(stagedDir, 'data-models', 'dm-1.json'), makeStagedModel('dm-1', 'Orders Model', spec));
    const result = await projectSigmaDataModels({ ...makeCtx(stagedDir, vi.fn()), semanticLayerService: service }, service);
    const { sources, loadErrors } = await service.loadAllSources('warehouse-main');
    expect(loadErrors).toEqual([]);
    return { result, source: sources.find((s) => s.name === 'orders_model') };
  }

  it('takes the names, types and grain of the scanned table', async () => {
    await addScan(SCANNED_ORDERS);
    const { result, source } = await importColumns([
      { id: inode('ORDER_NUMBER'), formula: '[ORDERS/Order Number]' },
      { id: inode('PRICE'), formula: '[ORDERS/Price]', name: 'List Price', description: 'Before discounts' },
      { id: inode('ORDER_DATE'), formula: '[ORDERS/Order Date]' },
      { id: inode('storeRegion'), formula: '[ORDERS/Store Region]' },
    ]);
    expect(result.warnings).toEqual([]);
    expect(source?.grain).toEqual(['ORDER_NUMBER']);
    expect(source?.columns).toEqual([
      { name: 'ORDER_NUMBER', type: 'number' },
      { name: 'list_price', type: 'number', expr: '"PRICE"', descriptions: { user: 'Before discounts' } },
      { name: 'ORDER_DATE', type: 'time' },
      { name: 'storeRegion', type: 'string', expr: '"storeRegion"' },
    ]);
  });

  it('adds a key that Sigma hides as a hidden column', async () => {
    await addScan(SCANNED_ORDERS);
    const { source } = await importColumns([
      { id: inode('ORDER_NUMBER'), formula: '[ORDERS/Order Number]', hidden: true },
      { id: inode('PRICE'), formula: '[ORDERS/Price]' },
    ]);
    expect(source?.grain).toEqual(['ORDER_NUMBER']);
    expect(source?.columns).toEqual([
      { name: 'PRICE', type: 'number' },
      { name: 'ORDER_NUMBER', type: 'number', visibility: 'hidden' },
    ]);
  });

  it('leaves out calculated columns, also if the table has a column with that name', async () => {
    await addScan(SCANNED_ORDERS);
    const { source } = await importColumns([
      { id: inode('ORDER_NUMBER'), formula: '[ORDERS/Order Number]' },
      { id: 'a1', formula: '[Price] - [Cost]', name: 'Profit' },
      { id: 'a2', formula: '[Cost] * 1.2', name: 'Cost' },
      { id: 'a3', formula: '[Trips to Stores/Name]', name: 'Store' },
    ]);
    expect(source?.columns.map((c) => c.name)).toEqual(['ORDER_NUMBER']);
  });

  it('keeps the warehouse name if the new one belongs to another column', async () => {
    await addScan(SCANNED_ORDERS);
    const { source } = await importColumns([
      { id: inode('ORDER_NUMBER'), formula: '[ORDERS/Order Number]' },
      { id: inode('PRICE'), formula: '[ORDERS/Price]', name: 'Cost' },
    ]);
    expect(source?.columns.map((c) => c.name)).toEqual(['ORDER_NUMBER', 'PRICE']);
  });

  it('names the columns that the scanned table no longer has', async () => {
    await addScan(SCANNED_ORDERS);
    const { result, source } = await importColumns([
      { id: inode('ORDER_NUMBER'), formula: '[ORDERS/Order Number]' },
      { id: inode('COUPON'), formula: '[ORDERS/Coupon]' },
    ]);
    expect(source?.columns.map((c) => c.name)).toEqual(['ORDER_NUMBER']);
    expect(result.warnings).toEqual([expect.stringContaining("DB.SALES.ORDERS doesn't have: COUPON")]);
  });

  it('can be loaded without a scan of the table', async () => {
    const { source } = await importColumns([
      { id: inode('ORDER_NUMBER'), formula: '[ORDERS/Order Number]', format: { kind: 'number' } },
      { id: inode('PRICE'), formula: '[ORDERS/Price]', name: 'List Price', format: { kind: 'number' } },
      { id: 'a1', formula: '[ORDERS/Order Date]', name: 'Bought On', format: { kind: 'datetime' } },
    ]);
    expect(source?.grain).toEqual(['ORDER_NUMBER', 'list_price', 'order_date']);
    expect(source?.columns).toEqual([
      { name: 'ORDER_NUMBER', type: 'number' },
      { name: 'list_price', type: 'number', expr: '"PRICE"' },
      // Its exact name isn't known, so it can't be quoted and keeps that name.
      { name: 'order_date', type: 'time' },
    ]);
  });

  it('adds hidden columns to the grain without a scan of the table', async () => {
    const { source } = await importColumns([
      { id: inode('ORDER_NUMBER'), formula: '[ORDERS/Order Number]', hidden: true },
      { id: inode('PRICE'), formula: '[ORDERS/Price]' },
    ]);
    expect(source?.grain).toEqual(['PRICE', 'ORDER_NUMBER']);
    expect(source?.columns).toEqual([
      { name: 'PRICE', type: 'string' },
      { name: 'ORDER_NUMBER', type: 'string', visibility: 'hidden' },
    ]);
  });

  it.each([
    { connectionType: 'POSTGRES', expr: '"order"' },
    { connectionType: 'BIGQUERY', expr: '`order`' },
    { connectionType: 'SQLSERVER', expr: '[order]' },
  ])('quotes a renamed column for $connectionType, with and without a scan', async ({ connectionType, expr }) => {
    warehouse.connectionType = connectionType;
    const columns = [{ id: inode('order'), formula: '[ORDERS/Order]', name: 'Sort Key', format: { kind: 'number' } }];
    const sortKey = { name: 'sort_key', type: 'number', expr };
    expect((await importColumns(columns)).source?.columns).toEqual([sortKey]);
    await addScan('tables: { ORDERS: { table: DB.SALES.ORDERS, columns: [{ name: order, type: number }] } }');
    expect((await importColumns(columns)).source?.columns).toEqual([sortKey]);
  });

  it('finds a table that was scanned without its database', async () => {
    warehouse.connectionType = 'POSTGRES';
    await addScan(`tables:
  plugs:
    table: shop.plugs
    columns:
      - { name: id, type: number, pk: true }
      - { name: sold_at, type: time }
`);
    const { result, source } = await importColumns(
      [
        { id: inode('id'), formula: '[plugs/Id]' },
        { id: inode('sold_at'), formula: '[plugs/Sold At]' },
        { id: inode('coupon'), formula: '[plugs/Coupon]' },
      ],
      ['postgres', 'shop', 'plugs'],
    );
    expect(source).toMatchObject({ table: 'shop.plugs', grain: ['id'] });
    expect(source?.columns).toEqual([
      { name: 'id', type: 'number' },
      { name: 'sold_at', type: 'time' },
    ]);
    expect(result.warnings).toEqual([expect.stringContaining("doesn't have: coupon")]);
  });

  it('skips an element that shows only calculated columns', async () => {
    const { result, source } = await importColumns([{ id: 'a1', formula: 'Sum([Price])', name: 'Sales' }]);
    expect(source).toBeUndefined();
    expect(result.warnings).toEqual([expect.stringContaining('it shows no columns of DB.SALES.ORDERS')]);
  });
});
