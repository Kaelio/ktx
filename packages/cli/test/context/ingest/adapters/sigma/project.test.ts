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
    return { result, source: sources.find((s) => s.name.startsWith('orders_model')) };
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

  describe('metrics', () => {
    const SCANNED_SALES = `tables:
  ORDERS:
    table: DB.SALES.ORDERS
    columns:
      - { name: ORDER_ID, type: number, pk: true }
      - { name: PRICE, type: number }
      - { name: COST, type: number }
      - { name: QUANTITY, type: number }
      - { name: STATE, type: string }
      - { name: PAID, type: boolean }
`;
    const COLUMNS = [
      { id: inode('ORDER_ID'), formula: '[ORDERS/Order Id]' },
      { id: inode('PRICE'), formula: '[ORDERS/Price]', name: 'List Price' },
      { id: inode('COST'), formula: '[ORDERS/Cost]', hidden: true },
      { id: inode('QUANTITY'), formula: '[ORDERS/Quantity]' },
      { id: inode('STATE'), formula: '[ORDERS/State]' },
      { id: inode('PAID'), formula: '[ORDERS/Paid]' },
      { id: 'c1', formula: '([List Price] - [Cost]) * [Quantity]', name: 'Profit' },
      { id: 'c2', formula: '[Quantity] / [ORDERS/Order Id]', name: 'Share' },
      { id: 'c3', formula: 'If([Quantity] > 5, "big", "small")', name: 'Size' },
      { id: 'c4', formula: 'Sum([Quantity])', name: 'Total' },
    ];

    async function importMetrics(metrics: unknown, extra = {}, scan = SCANNED_SALES) {
      if (scan) await addScan(scan);
      const stagedDir = join(tempDir, 'staged');
      const source = { kind: 'warehouse-table', connectionId: 'c', path: ['DB', 'SALES', 'ORDERS'] };
      const spec = makeSpec([{ id: 'e1', kind: 'table', name: 'Orders', source, columns: COLUMNS, metrics, ...extra }]);
      await writeFile(join(stagedDir, 'data-models', 'dm-1.json'), makeStagedModel('dm-1', 'Shop', spec));
      const { warnings } = await projectSigmaDataModels(
        { ...makeCtx(stagedDir, vi.fn()), semanticLayerService: service },
        service,
      );
      const { sources, loadErrors } = await service.loadAllSources('warehouse-main');
      expect(loadErrors).toEqual([]);
      return { warnings, source: sources.find((candidate) => candidate.name === 'shop_orders') };
    }

    it.each([
      ['Sum([List Price])', 'sum(list_price)'],
      ['sum([ORDERS/Price])', 'sum(list_price)'],
      ['Count()', 'count(*)'],
      ['Count([Quantity])', 'count(QUANTITY)'],
      // Sigma's counts leave out empty text.
      ['CountDistinct([state])', "count(distinct NULLIF(STATE, ''))"],
      ['Median([Cost])', 'median(COST)'],
      ['SumIf([Cost], [Paid])', 'sum(COST)', 'PAID'],
      ['CountIf([State] = "TX" or [State] = "CA", Not [Paid])', 'count(*)', "(STATE = 'TX' OR STATE = 'CA') AND NOT PAID"],
      ['CountIf(In([State], "TX", "CA"))', 'count(*)', "STATE IN ('TX', 'CA')"],
      ['CountDistinctIf([Order Id], IsNotNull([Cost]))', 'count(distinct ORDER_ID)', 'COST IS NOT NULL'],
      ['Sum([Profit])', 'sum((list_price - COST) * QUANTITY)'],
      // A database could round this down, or stop at a zero.
      ['Sum([Share])', 'sum(QUANTITY * 1.0 / NULLIF(ORDER_ID, 0))'],
      ['MaxIf([Cost] / 2, [Size] = "big")', 'max(COST * 1.0 / 2)', "CASE WHEN QUANTITY > 5 THEN 'big' ELSE 'small' END = 'big'"],
      ['Sum(Zn([Cost]))', 'sum(COALESCE(COST, 0))'],
      ['SumIf([Cost], [Paid]) / (Sum([Cost]) + 1) * 100', 'sum(CASE WHEN PAID THEN COST END) / (sum(COST) + 1) * 100'],
      ['CountIf([Paid]) - -Count()', 'count(CASE WHEN PAID THEN 1 END) - -count(*)'],
      ['If(Count() >= 10, Avg([Cost]))', 'CASE WHEN count(*) >= 10 THEN avg(COST) END'],
    ])('turns %s into a measure', async (formula, expr, filter?: string) => {
      const { source, warnings } = await importMetrics([{ id: 'm1', name: 'Metric', formula, description: 'What it means' }]);
      expect(warnings).toEqual([]);
      expect(source?.measures).toEqual([
        { name: 'metric', expr, ...(filter ? { filter } : {}), description: 'What it means' },
      ]);
    });

    it('uses the measure of another metric, also one that comes later', async () => {
      const { source } = await importMetrics([
        { id: 'm1', name: 'Price per Order', formula: '[Metrics/2026 Sales] / [orders]' },
        { id: 'm2', name: '2026 Sales', formula: 'Sum([List Price])' },
        { id: 'm3', name: 'Orders', formula: 'Count()' },
        { id: 'm4', name: 'Orders!', formula: 'Count([Order Id])' },
      ]);
      expect(source?.measures).toEqual([
        { name: 'price_per_order', expr: 'metric_2026_sales / orders' },
        { name: 'metric_2026_sales', expr: 'sum(list_price)' },
        { name: 'orders', expr: 'count(*)' },
        { name: 'orders_2', expr: 'count(ORDER_ID)' },
      ]);
    });

    it('keeps a column that Sigma hides if a measure reads it', async () => {
      const metric = { id: 'm1', name: 'Profit', formula: 'Sum([Profit])' };
      const hidden = { name: 'COST', type: 'number', visibility: 'hidden' };
      expect((await importMetrics([metric])).source?.columns).toContainEqual(hidden);
      expect((await importMetrics([])).source?.columns).not.toContainEqual(hidden);
    });

    it('counts values without empty text if the type of the column is not known', async () => {
      const { source } = await importMetrics([{ id: 'm1', name: 'States', formula: 'CountDistinct([State])' }], {}, '');
      expect(source?.measures[0]?.expr).toBe("count(distinct CASE WHEN CAST(STATE AS VARCHAR) != '' THEN STATE END)");
    });

    it.each([
      ['RunningTotal([Cost])', "RunningTotal() isn't supported"],
      ['[List Price]', "it doesn't aggregate its rows"],
      ['Sum([Cost]) / [Quantity]', 'it combines an aggregate with the values of single rows'],
      ['Sum(Avg([Cost]))', 'Sum() contains another aggregate'],
      ['Max([Total])', 'the calculated column [Total] aggregates rows itself'],
      ['Sum([CUSTOMERS/Age])', "[CUSTOMERS/Age] isn't a column or metric of the table"],
      ['CountIf([State] = Null)', 'it compares a value with Null'],
      ['CountIf([State] = "O\'Fallon")', `the ' in "O'Fallon" isn't supported`],
      ['Max([State] & "x")', `the "&" in "Max([State] & "x")" isn't supported`],
      ['Sum([Cost]', '"Sum([Cost]" has no ) where one is expected'],
      ['Sum([Cost]) +', '"Sum([Cost]) +" is incomplete'],
      ['[Metrics/Metric] + 1', 'it refers to itself'],
      ['[Metrics/Broken] / Count()', 'the metric "Broken" that it uses is left out'],
      [undefined, undefined],
    ])('leaves out %s with a warning', async (formula, reason) => {
      const { source, warnings } = await importMetrics([
        { id: 'm1', name: 'Metric', formula },
        { id: 'm2', name: 'Broken', formula: 'Rank([Cost])' },
        { id: 'm3', name: 'Orders', formula: 'Count()' },
      ]);
      expect(source?.measures.map(({ name }) => name)).toEqual(['orders']);
      expect(warnings[0]).toBe(
        reason
          ? `"Shop" / "Orders": left out the metric "Metric", because ${reason}.`
          : '"Shop" / "Orders": left out metric 1, because it has no formula.',
      );
      expect(warnings).toHaveLength(2);
    });

    it.each([
      [{ state: 'disabled' }, 1],
      [{ state: 'enabled' }, 0],
      [{}, 0],
    ])('leaves out the metrics of a filtered table, %j', async (state, count) => {
      const filters = [{ id: 'f1', columnId: inode('STATE'), kind: 'list', mode: 'include', values: ['TX'], ...state }];
      const { source, warnings } = await importMetrics([{ id: 'm1', name: 'Orders', formula: 'Count()' }], { filters });
      expect(source?.measures).toHaveLength(count);
      expect(warnings).toEqual(
        count ? [] : ['"Shop" / "Orders": left out its metrics, because the table has a filter in Sigma.'],
      );
    });
  });

  describe('joins', () => {
    const TRIP_COLUMNS = ['ID', 'START_STATION_ID', 'END_STATION_ID', 'CITY', 'ZONE'];
    const SCANNED_BIKES = `tables:
  TRIP:
    table: FUN.BIKES.TRIP
    columns:
      - { name: ID, type: number, pk: true }
      - { name: START_STATION_ID, type: number }
      - { name: END_STATION_ID, type: number }
      - { name: CITY, type: string }
      - { name: ZONE, type: number }
  STATIONS:
    table: FUN.BIKES.STATIONS
    columns:
      - { name: ID, type: number, pk: true }
      - { name: NAME, type: string }
  ZONES:
    table: FUN.BIKES.ZONES
    columns:
      - { name: CITY, type: string, pk: true }
      - { name: ZONE, type: number, pk: true }
  EVENTS:
    table: FUN.BIKES.EVENTS
    columns:
      - { name: STATION_ID, type: number }
      - { name: KIND, type: string }
`;

    const column = (table: string, name: string, extra = {}) => ({
      id: `inode-${table}/${name}`,
      formula: `[${table}/${name}]`,
      ...extra,
    });
    const element = (table: string, columns: unknown[], relationships?: unknown[], extra = {}) => ({
      id: table,
      kind: 'table',
      source: { kind: 'warehouse-table', connectionId: 'c', path: ['FUN', 'BIKES', table] },
      columns,
      relationships,
      ...extra,
    });
    const relationship = (name: string, target: string, keys: Array<[string, string]>) => ({
      id: name,
      name,
      targetElementId: target,
      keys: keys.map(([from, to]) => ({ sourceColumnId: `inode-TRIP/${from}`, targetColumnId: `inode-${target}/${to}` })),
    });
    const trip = (...relationships: unknown[]) =>
      element('TRIP', TRIP_COLUMNS.map((name) => column('TRIP', name)), relationships);
    const stations = element('STATIONS', [column('STATIONS', 'ID'), column('STATIONS', 'NAME')]);
    const toStart = relationship('Start Station', 'STATIONS', [['START_STATION_ID', 'ID']]);

    async function importElements(...elements: unknown[]) {
      const stagedDir = join(tempDir, 'staged');
      await writeFile(join(stagedDir, 'data-models', 'dm-1.json'), makeStagedModel('dm-1', 'Bikes', makeSpec(elements)));
      const result = await projectSigmaDataModels(
        { ...makeCtx(stagedDir, vi.fn()), semanticLayerService: service },
        service,
      );
      const { sources, loadErrors } = await service.loadAllSources('warehouse-main');
      expect(loadErrors).toEqual([]);
      const named = (name: string) => sources.find((source) => source.name === name);
      return { errors: result.errors, warnings: result.warnings, trip: named('bikes_trip'), stations: named('bikes_stations'), named };
    }

    it('turns a relationship into a join from the element that has it', async () => {
      await addScan(SCANNED_BIKES);
      const { errors, warnings, ...sources } = await importElements(trip(toStart), stations);
      expect([...errors, ...warnings]).toEqual([]);
      expect(sources.stations?.joins).toEqual([]);
      expect(sources.trip?.joins).toEqual([
        { to: 'bikes_stations', on: 'bikes_trip.START_STATION_ID = bikes_stations.ID', relationship: 'many_to_one' },
      ]);
    });

    it('finds a target that comes first', async () => {
      await addScan(SCANNED_BIKES);
      const { trip: source } = await importElements(stations, trip(toStart));
      expect(source?.joins).toHaveLength(1);
    });

    it('keeps two relationships to one table apart', async () => {
      await addScan(SCANNED_BIKES);
      const toEnd = relationship('End Station', 'STATIONS', [['END_STATION_ID', 'ID']]);
      const { trip: source } = await importElements(trip(toStart, toEnd), stations);
      expect(source?.joins).toEqual([
        {
          to: 'bikes_stations',
          alias: 'bikes_trip_start_station',
          on: 'bikes_trip.START_STATION_ID = bikes_trip_start_station.ID',
          relationship: 'many_to_one',
        },
        {
          to: 'bikes_stations',
          alias: 'bikes_trip_end_station',
          on: 'bikes_trip.END_STATION_ID = bikes_trip_end_station.ID',
          relationship: 'many_to_one',
        },
      ]);
    });

    it('gives every source and alias of a data model its own name', async () => {
      await addScan(SCANNED_BIKES);
      const station = (name: string) => ({ ...stations, id: name, name });
      const toStation = (name: string, target: string) => ({
        ...relationship(name, 'STATIONS', [['START_STATION_ID', 'ID']]),
        targetElementId: target,
      });
      const { named, trip: source } = await importElements(
        trip(toStation('Start', 'STATIONS'), toStation('A B', 'STATIONS')),
        { ...trip(toStation('B', 'STATIONS'), toStation('C', 'STATIONS')), id: 'TRIP A', name: 'trip a' },
        stations,
        station('trip start'),
      );
      expect(named('bikes_trip_start')?.table).toBe('FUN.BIKES.STATIONS');
      expect(source?.joins.map((join) => join.alias)).toEqual(['bikes_trip_start_2', 'bikes_trip_a_b']);
      expect(named('bikes_trip_a')?.joins.map((join) => join.alias)).toEqual(['bikes_trip_a_b_2', 'bikes_trip_a_c']);
    });

    it('imports the other tables if one fails', async () => {
      await addScan(SCANNED_BIKES);
      const findTable = service.findManifestEntryByTableRef.bind(service);
      vi.spyOn(service, 'findManifestEntryByTableRef').mockImplementation(async (connectionId, ref) => {
        if (ref.endsWith('STATIONS')) throw new Error('unreadable scan');
        return findTable(connectionId, ref);
      });
      const { errors, warnings, ...sources } = await importElements(trip(toStart), stations);
      expect(errors).toEqual(['Failed to import "Bikes" / "STATIONS": unreadable scan']);
      expect(warnings).toEqual([expect.stringContaining("its target isn't imported")]);
      expect(sources.trip?.joins).toEqual([]);
      expect(sources.stations).toBeUndefined();
    });

    it('joins a table to itself under another name', async () => {
      await addScan(SCANNED_BIKES);
      const { trip: source } = await importElements(trip(relationship('Return', 'TRIP', [['END_STATION_ID', 'ID']])));
      expect(source?.joins).toMatchObject([
        { to: 'bikes_trip', alias: 'bikes_trip_return', on: 'bikes_trip.END_STATION_ID = bikes_trip_return.ID' },
      ]);
    });

    it('makes one join of several keys', async () => {
      await addScan(SCANNED_BIKES);
      const keys: Array<[string, string]> = [
        ['CITY', 'CITY'],
        ['ZONE', 'ZONE'],
      ];
      const zones = element('ZONES', [column('ZONES', 'CITY'), column('ZONES', 'ZONE')]);
      const { trip: source } = await importElements(trip(relationship('Zone', 'ZONES', keys)), zones);
      expect(source?.joins.map((join) => join.on)).toEqual([
        'bikes_trip.CITY = bikes_zones.CITY AND bikes_trip.ZONE = bikes_zones.ZONE',
      ]);
    });

    it('reads the warehouse column of a key that Sigma hides or renames', async () => {
      await addScan(SCANNED_BIKES);
      const { trip: source, stations: target } = await importElements(
        element('TRIP', [column('TRIP', 'ID'), column('TRIP', 'START_STATION_ID', { hidden: true })], [toStart]),
        element('STATIONS', [column('STATIONS', 'ID', { name: 'Station Key' }), column('STATIONS', 'NAME')]),
      );
      expect(source?.joins[0]?.on).toBe('bikes_trip.START_STATION_ID = bikes_stations.station_key');
      expect(source?.columns).toContainEqual({ name: 'START_STATION_ID', type: 'number', visibility: 'hidden' });
      expect(target?.columns).toContainEqual({ name: 'station_key', type: 'number', expr: '"ID"' });
      expect(target?.grain).toEqual(['station_key']);
    });

    const events = element('EVENTS', [column('EVENTS', 'STATION_ID'), column('EVENTS', 'KIND')]);
    const zonesByCity = relationship('Zone', 'ZONES', [['CITY', 'CITY']]);
    it.each([
      ['part of the key', [trip(zonesByCity), element('ZONES', [column('ZONES', 'CITY')])], 'CITY isn\'t the primary key'],
      [
        'a table without a primary key',
        [trip(relationship('Event', 'EVENTS', [['START_STATION_ID', 'STATION_ID']])), events],
        "STATION_ID isn't the primary key of FUN.BIKES.EVENTS",
      ],
      ['a hidden table', [trip(toStart), { ...stations, hidden: true }], "its target isn't imported"],
      [
        'a calculated column',
        [
          trip({ ...toStart, keys: [{ sourceColumnId: 'calc', targetColumnId: 'inode-STATIONS/ID' }] }),
          stations,
        ],
        "compares a column that isn't a column of the warehouse table",
      ],
      ['missing keys', [trip({ name: 'Start Station', targetElementId: 'STATIONS' }), stations], 'keys are missing'],
    ])('leaves out a join on %s with a warning', async (_, elements, warning) => {
      await addScan(SCANNED_BIKES);
      const { warnings, trip: source } = await importElements(...elements);
      expect(source?.joins).toEqual([]);
      expect(warnings).toEqual([expect.stringContaining(warning)]);
    });

    it('leaves out a join if the target is not scanned', async () => {
      const { warnings, trip: source } = await importElements(trip(toStart), stations);
      expect(source?.joins).toEqual([]);
      expect(warnings).toEqual([expect.stringContaining("FUN.BIKES.STATIONS isn't scanned")]);
    });
  });
});
