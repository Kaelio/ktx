import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initKtxProject, type KtxLocalProject } from '../../../src/context/project/project.js';
import { readLocalSlSource, validateLocalSlSource } from '../../../src/context/sl/local-sl.js';
import { SemanticLayerService } from '../../../src/context/sl/semantic-layer.service.js';
import type { SemanticLayerSource } from '../../../src/context/sl/types.js';
import { seedSlSourceFile } from './sl-source-seeding.test-utils.js';

// Shaped like a scan manifest: every relationship is declared once per direction.
const MANIFEST = `tables:
  orders:
    table: public.orders
    columns:
      - { name: id, type: number, pk: true }
      - { name: customer_id, type: number }
      - { name: region_id, type: number }
    joins:
      - { to: customers, "on": orders.customer_id = customers.id, relationship: many_to_one, source: inferred }
      - { to: regions, "on": orders.region_id = regions.id, relationship: many_to_one, source: inferred }
  customers:
    table: public.customers
    columns:
      - { name: id, type: number, pk: true }
    joins:
      - { to: orders, "on": customers.id = orders.customer_id, relationship: one_to_many, source: inferred }
  regions:
    table: public.regions
    columns:
      - { name: id, type: number, pk: true }
    joins:
      - { to: orders, "on": regions.id = orders.region_id, relationship: one_to_many, source: inferred }
`;

const pythonPort = {
  validateSources: vi.fn().mockResolvedValue({ data: { errors: [], warnings: [] } }),
  generateSources: vi.fn(),
  query: vi.fn(),
};
const connections = {
  listEnabledConnections: vi.fn().mockResolvedValue([]),
  getConnectionById: vi.fn().mockResolvedValue({ id: 'warehouse', name: 'warehouse', connectionType: 'POSTGRES' }),
  executeQuery: vi.fn(),
};

describe('disable_joins', () => {
  let tempDir: string;
  let project: KtxLocalProject;
  let service: SemanticLayerService;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'ktx-join-suppression-'));
    project = await initKtxProject({ projectDir: tempDir });
    await project.fileStore.writeFile(
      'semantic-layer/warehouse/_schema/public.yaml',
      MANIFEST,
      'ktx',
      'ktx@example.com',
      'Seed manifest',
    );
    service = new SemanticLayerService(project.fileStore, connections, pythonPort);
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  async function joinTargets(): Promise<Record<string, string[]>> {
    const { sources } = await service.loadAllSources('warehouse');
    return Object.fromEntries(sources.map((source) => [source.name, source.joins.map((j) => j.to).sort()]));
  }


  it('removes the disabled relationship from both endpoints and leaves the rest', async () => {
    await seedSlSourceFile(project, {
      connectionId: 'warehouse',
      sourceName: 'orders',
      yaml: 'name: orders\ndisable_joins:\n  - orders.customer_id = customers.id\n',
    });

    expect(await joinTargets()).toEqual({ orders: ['regions'], customers: [], regions: ['orders'] });
    const orders = await readLocalSlSource(project, { connectionId: 'warehouse', sourceName: 'orders' });
    expect(orders?.joinCount).toBe(1);
    expect(orders?.yaml).not.toContain('customers');
    const customers = await readLocalSlSource(project, { connectionId: 'warehouse', sourceName: 'customers' });
    expect(customers?.joinCount).toBe(0);
    expect(customers?.yaml).not.toContain('orders.customer_id');
  });

  it.each([
    ['operands swapped', 'customers.id = orders.customer_id'],
    ['local column unqualified', 'customer_id = customers.id'],
    ['irregular whitespace', 'orders.customer_id=customers.id'],
    ['rewritten values', "REPLACE(LOWER(orders.customer_id), '=', '') = REPLACE(LOWER(customers.id), '=', '')"],
  ])('matches the join with %s', async (_label, entry) => {
    await seedSlSourceFile(project, {
      connectionId: 'warehouse',
      sourceName: 'orders',
      yaml: `name: orders\ndisable_joins:\n  - ${entry}\n`,
    });

    expect(await joinTargets()).toEqual({ orders: ['regions'], customers: [], regions: ['orders'] });
  });

  it('replaces a bad join when the overlay disables it and declares the corrected one', async () => {
    await seedSlSourceFile(project, {
      connectionId: 'warehouse',
      sourceName: 'orders',
      yaml: [
        'name: orders',
        'disable_joins:',
        '  - orders.customer_id = customers.id',
        'joins:',
        '  - to: customers',
        '    on: orders.region_id = customers.id',
        '    relationship: many_to_one',
        '',
      ].join('\n'),
    });

    const { sources } = await service.loadAllSources('warehouse');
    const orders = sources.find((source) => source.name === 'orders');
    expect(orders?.joins.filter((j) => j.to === 'customers').map((j) => j.on)).toEqual([
      'orders.region_id = customers.id',
    ]);
    expect(sources.find((source) => source.name === 'customers')?.joins).toEqual([]);
  });

  it('keeps a redeclared join with the same condition and corrected relationship', async () => {
    await seedSlSourceFile(project, {
      connectionId: 'warehouse',
      sourceName: 'orders',
      yaml: [
        'name: orders',
        'disable_joins:',
        '  - orders.customer_id = customers.id',
        'joins:',
        '  - to: customers',
        '    on: orders.customer_id = customers.id',
        '    relationship: one_to_one',
        '',
      ].join('\n'),
    });

    const { sources } = await service.loadAllSources('warehouse');
    expect(sources.find((source) => source.name === 'orders')?.joins.filter((j) => j.to === 'customers')).toEqual([
      { to: 'customers', on: 'orders.customer_id = customers.id', relationship: 'one_to_one' },
    ]);
    expect(sources.find((source) => source.name === 'customers')?.joins).toEqual([]);
    const orders = await readLocalSlSource(project, { connectionId: 'warehouse', sourceName: 'orders' });
    expect(orders?.yaml).toContain('one_to_one');
    expect(orders?.joinCount).toBe(2);
  });

  it('does not read a quoted column name as a function call', async () => {
    await seedSlSourceFile(project, {
      connectionId: 'warehouse',
      sourceName: 'orders',
      yaml: `name: orders\ndisable_joins:\n  - 'orders."LOWER(customer_id)" = customers.id'\n`,
    });

    expect((await joinTargets()).orders).toEqual(['customers', 'regions']);
  });

  it('matches quoted and schema-qualified identifiers', async () => {
    await seedSlSourceFile(project, {
      connectionId: 'warehouse',
      sourceName: 'orders',
      yaml: 'name: orders\ndisable_joins:\n  - \'public.customers."id" = "orders".customer_id\'\n',
    });

    expect(await joinTargets()).toEqual({ orders: ['regions'], customers: [], regions: ['orders'] });
  });

  it('rejects a proposed overlay whose disable_joins entry matches no join', async () => {
    const result = await service.validateWithProposedSource('warehouse', {
      name: 'orders',
      disable_joins: ['orders.customer_id = customers.customer_id'],
    } as never);

    expect(result.errors.join('\n')).toMatch(/orders: disable_joins entry ".*" matches no join/);
    expect(result.errors.join('\n')).toContain('"orders.customer_id = customers.id"');
  });

  it('ktx sl validate reports an on-disk disable_joins entry that matches no join', async () => {
    await seedSlSourceFile(project, {
      connectionId: 'warehouse',
      sourceName: 'orders',
      yaml: 'name: orders\ndisable_joins:\n  - orders.customer_id = customers.customer_id\n',
    });
    const orders = await readLocalSlSource(project, { connectionId: 'warehouse', sourceName: 'orders' });

    const result = await validateLocalSlSource(orders?.yaml ?? '', {
      project,
      connectionId: 'warehouse',
      sourceName: 'orders',
    });

    expect(result.valid).toBe(false);
    expect(result.errors.join('\n')).toMatch(/orders: disable_joins entry ".*" matches no join/);

    const customers = await readLocalSlSource(project, { connectionId: 'warehouse', sourceName: 'customers' });
    const untouched = await validateLocalSlSource(customers?.yaml ?? '', {
      project,
      connectionId: 'warehouse',
      sourceName: 'customers',
    });
    expect(untouched.errors).toEqual([]);
  });

  it('validates a proposed overlay against the join graph it would produce', async () => {
    const result = await service.validateWithProposedSource('warehouse', {
      name: 'orders',
      disable_joins: ['orders.customer_id = customers.id'],
    } as never);

    expect(result.errors).toEqual([]);
    const sent = pythonPort.validateSources.mock.lastCall?.[0].sources as SemanticLayerSource[];
    expect(sent.find((source) => source.name === 'customers')?.joins).toEqual([]);
    expect(sent.find((source) => source.name === 'orders')?.joins.map((j) => j.to)).toEqual(['regions']);
  });
});
