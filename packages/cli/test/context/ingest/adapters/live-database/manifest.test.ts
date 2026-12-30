import { describe, expect, it } from 'vitest';
import {
  buildLiveDatabaseManifestShards,
  type LiveDatabaseManifestExistingDescriptions,
  type LiveDatabaseManifestJoinEntry,
  type LiveDatabaseManifestShard,
} from '../../../../../src/context/ingest/adapters/live-database/manifest.js';

function shardObject(shards: Map<string, LiveDatabaseManifestShard>): Record<string, LiveDatabaseManifestShard> {
  return Object.fromEntries([...shards.entries()].sort(([a], [b]) => a.localeCompare(b)));
}

describe('buildLiveDatabaseManifestShards', () => {
  it('builds shard objects with generated joins and preserved external descriptions', () => {
    const existingDescriptions = new Map<string, LiveDatabaseManifestExistingDescriptions>([
      [
        'public.orders',
        {
          table: { user: 'Pinned analyst description', db: 'Old db description' },
          columns: new Map([['id', { user: 'Pinned id description', db: 'Old id description' }]]),
        },
      ],
    ]);

    const preservedJoins = new Map<string, LiveDatabaseManifestJoinEntry[]>([
      [
        'orders',
        [
          {
            to: 'customers',
            on: 'orders.account_id = customers.id',
            relationship: 'many_to_one',
            source: 'manual',
          },
          {
            to: 'missing_accounts',
            on: 'orders.account_id = missing_accounts.id',
            relationship: 'many_to_one',
            source: 'manual',
          },
        ],
      ],
    ]);

    const result = buildLiveDatabaseManifestShards({
      connectionType: 'POSTGRESQL',
      mapColumnType: (nativeType) => nativeType.toLowerCase(),
      existingDescriptions,
      existingPreservedJoins: preservedJoins,
      tables: [
        {
          name: 'orders',
          catalog: null,
          db: 'public',
          descriptions: { db: 'Fresh db description', ai: 'Generated AI description' },
          columns: [
            {
              name: 'id',
              type: 'INTEGER',
              pk: true,
              nullable: false,
              descriptions: { db: 'Fresh id description' },
            },
            {
              name: 'customer_id',
              type: 'INTEGER',
            },
          ],
        },
        {
          name: 'customers',
          catalog: null,
          db: 'public',
          columns: [
            {
              name: 'id',
              type: 'INTEGER',
              pk: true,
              nullable: false,
            },
          ],
        },
      ],
      joins: [
        {
          fromTable: 'orders',
          fromColumns: ['customer_id'],
          toTable: 'customers',
          toColumns: ['id'],
          relationship: 'MANY_TO_ONE',
          source: 'formal',
        },
      ],
    });

    expect(result.tablesProcessed).toBe(2);
    expect(shardObject(result.shards)).toEqual({
      public: {
        tables: {
          orders: {
            table: 'public.orders',
            descriptions: {
              user: 'Pinned analyst description',
              db: 'Fresh db description',
              ai: 'Generated AI description',
            },
            columns: [
              {
                name: 'id',
                type: 'integer',
                pk: true,
                nullable: false,
                descriptions: {
                  user: 'Pinned id description',
                  db: 'Fresh id description',
                },
              },
              {
                name: 'customer_id',
                type: 'integer',
              },
            ],
            joins: [
              {
                to: 'customers',
                on: 'orders.customer_id = customers.id',
                relationship: 'many_to_one',
                source: 'formal',
              },
              {
                to: 'customers',
                on: 'orders.account_id = customers.id',
                relationship: 'many_to_one',
                source: 'manual',
              },
            ],
          },
          customers: {
            table: 'public.customers',
            columns: [
              {
                name: 'id',
                type: 'integer',
                pk: true,
                nullable: false,
              },
            ],
            joins: [
              {
                to: 'orders',
                on: 'customers.id = orders.customer_id',
                relationship: 'one_to_many',
                source: 'formal',
              },
            ],
          },
        },
      },
    });
  });

  it('uses warehouse and schema shard keys for snowflake-style connections', () => {
    const result = buildLiveDatabaseManifestShards({
      connectionType: 'SNOWFLAKE',
      mapColumnType: (nativeType) => nativeType.toLowerCase(),
      tables: [
        {
          name: 'accounts',
          catalog: 'ANALYTICS',
          db: 'CORE',
          columns: [{ name: 'id', type: 'NUMBER' }],
        },
      ],
      joins: [],
    });

    expect(shardObject(result.shards)).toEqual({
      'ANALYTICS.CORE': {
        tables: {
          accounts: {
            table: 'ANALYTICS.CORE.accounts',
            columns: [{ name: 'id', type: 'number' }],
          },
        },
      },
    });
  });

  it('preserves external usage keys while replacing historic SQL managed keys', () => {
    const existingUsage = new Map([
      [
        'public.orders',
        {
          narrative: 'Old generated usage narrative.',
          frequencyTier: 'low' as const,
          commonFilters: ['old_status'],
          commonJoins: [],
          ownerNote: 'Pinned analyst note',
        },
      ],
    ]);

    const result = buildLiveDatabaseManifestShards({
      connectionType: 'POSTGRESQL',
      mapColumnType: (nativeType) => nativeType.toLowerCase(),
      existingUsage,
      tables: [
        {
          name: 'orders',
          catalog: null,
          db: 'public',
          usage: {
            narrative: 'Fresh generated usage narrative.',
            frequencyTier: 'high',
            commonFilters: ['status'],
            commonGroupBys: ['created_at'],
            commonJoins: [{ table: 'public.customers', on: ['customer_id'] }],
          },
          columns: [{ name: 'id', type: 'INTEGER' }],
        },
      ],
      joins: [],
    });

    expect(shardObject(result.shards)).toEqual({
      public: {
        tables: {
          orders: {
            table: 'public.orders',
            usage: {
              ownerNote: 'Pinned analyst note',
              narrative: 'Fresh generated usage narrative.',
              frequencyTier: 'high',
              commonFilters: ['status'],
              commonGroupBys: ['created_at'],
              commonJoins: [{ table: 'public.customers', on: ['customer_id'] }],
            },
            columns: [{ name: 'id', type: 'integer' }],
          },
        },
      },
    });
  });

  it('renders ordered multi-column joins in both directions', () => {
    const result = buildLiveDatabaseManifestShards({
      connectionType: 'POSTGRESQL',
      mapColumnType: (nativeType) => nativeType,
      tables: [
        {
          name: 'order_lines',
          catalog: null,
          db: 'public',
          columns: [
            { name: 'order_id', type: 'integer' },
            { name: 'line_number', type: 'integer' },
          ],
        },
        {
          name: 'order_line_allocations',
          catalog: null,
          db: 'public',
          columns: [
            { name: 'order_id', type: 'integer' },
            { name: 'line_number', type: 'integer' },
          ],
        },
      ],
      joins: [
        {
          fromTable: 'order_line_allocations',
          fromColumns: ['order_id', 'line_number'],
          toTable: 'order_lines',
          toColumns: ['order_id', 'line_number'],
          relationship: 'many_to_one',
          source: 'inferred',
        },
      ],
    });

    expect(shardObject(result.shards)).toMatchObject({
      public: {
        tables: {
          order_line_allocations: {
            joins: [
              {
                to: 'order_lines',
                on: 'order_line_allocations.order_id = order_lines.order_id AND order_line_allocations.line_number = order_lines.line_number',
                relationship: 'many_to_one',
                source: 'inferred',
              },
            ],
          },
          order_lines: {
            joins: [
              {
                to: 'order_line_allocations',
                on: 'order_lines.order_id = order_line_allocations.order_id AND order_lines.line_number = order_line_allocations.line_number',
                relationship: 'one_to_many',
                source: 'inferred',
              },
            ],
          },
        },
      },
    });
  });

  it('keeps one join when an earlier ingest wrote the same conditions in another order', () => {
    const table = (name: string) => ({
      name,
      catalog: null,
      db: 'public',
      columns: ['shipment_id', 'line_no'].map((column) => ({ name: column, type: 'integer' })),
    });
    const { shards } = buildLiveDatabaseManifestShards({
      connectionType: 'POSTGRESQL',
      mapColumnType: (nativeType) => nativeType,
      tables: [table('scans'), table('lines')],
      joins: [
        {
          fromTable: 'scans',
          fromColumns: ['line_no', 'shipment_id'],
          toTable: 'lines',
          toColumns: ['line_no', 'shipment_id'],
          relationship: 'many_to_one',
          source: 'formal',
        },
      ],
      existingPreservedJoins: new Map([
        [
          'scans',
          [
            {
              to: 'lines',
              on: 'scans.shipment_id = lines.shipment_id AND scans.line_no = lines.line_no',
              relationship: 'many_to_one',
              source: 'inferred',
            },
          ],
        ],
      ]),
    });

    expect(shards.get('public')?.tables.scans?.joins).toEqual([
      {
        to: 'lines',
        on: 'scans.line_no = lines.line_no AND scans.shipment_id = lines.shipment_id',
        relationship: 'many_to_one',
        source: 'formal',
      },
    ]);
  });

  it('keeps manual joins apart when reordering their conditions changes the meaning', () => {
    const table = (name: string) => ({ name, catalog: null, db: 'public', columns: [{ name: 'x', type: 'integer' }] });
    const conditions = ['a.x = b.x OR a.y = b.y AND a.z = b.z', 'a.z = b.z AND a.x = b.x OR a.y = b.y'];
    const { shards } = buildLiveDatabaseManifestShards({
      connectionType: 'POSTGRESQL',
      mapColumnType: (nativeType) => nativeType,
      tables: [table('a'), table('b')],
      joins: [],
      existingPreservedJoins: new Map([
        ['a', conditions.map((on) => ({ to: 'b', on, relationship: 'many_to_one', source: 'manual' }))],
      ]),
    });

    expect(shards.get('public')?.tables.a?.joins?.map((join) => join.on)).toEqual(conditions);
  });

  describe('joins on keys that are formatted differently', () => {
    const table = (name: string, columns: string[]) => ({
      name,
      catalog: null,
      db: 'public',
      columns: columns.map((column) => ({ name: column, type: 'text' })),
    });
    const input = {
      connectionType: 'POSTGRESQL',
      mapColumnType: (nativeType: string) => nativeType,
      tables: [table('orders', ['account_id']), table('accounts', ['id'])],
      joins: [
        {
          fromTable: 'orders',
          fromColumns: ['account_id'],
          toTable: 'accounts',
          toColumns: ['id'],
          relationship: 'many_to_one',
          source: 'inferred' as const,
          keyFormat: { removeCharacters: ['#', '-'], ignoreCase: true },
        },
      ],
    };
    const on =
      "REPLACE(REPLACE(LOWER(orders.account_id), '#', ''), '-', '') = REPLACE(REPLACE(LOWER(accounts.id), '#', ''), '-', '')";
    const ordersJoins = (source: 'inferred' | 'manual') =>
      buildLiveDatabaseManifestShards({
        ...input,
        existingPreservedJoins: new Map([
          ['orders', [{ to: 'accounts', on: 'orders.account_id = accounts.id', relationship: 'many_to_one', source }]],
        ]),
      }).shards.get('public')?.tables.orders?.joins;

    it('rewrites both sides, and replaces the plain join from an earlier ingest', () => {
      expect(ordersJoins('inferred')).toEqual([{ to: 'accounts', on, relationship: 'many_to_one', source: 'inferred' }]);
    });

    it('keeps a manual join on the same columns instead', () => {
      expect(ordersJoins('manual')).toEqual([
        { to: 'accounts', on: 'orders.account_id = accounts.id', relationship: 'many_to_one', source: 'manual' },
      ]);
    });
  });
});
