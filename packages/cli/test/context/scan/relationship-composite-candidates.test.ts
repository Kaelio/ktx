import Database from 'better-sqlite3';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { getSqlDialectForDriver } from '../../../src/context/connections/dialects.js';
import { snapshotToKtxEnrichedSchema } from '../../../src/context/scan/local-enrichment.js';
import { loadKtxRelationshipBenchmarkFixture, maskKtxRelationshipBenchmarkSnapshot } from '../../../src/context/scan/relationship-benchmarks.js';
import { discoverKtxCompositeRelationships } from '../../../src/context/scan/relationship-composite-candidates.js';
import { profileKtxRelationshipSchema, type KtxRelationshipReadOnlyExecutor } from '../../../src/context/scan/relationship-profiling.js';
import type { KtxQueryResult, KtxReadOnlyQueryInput, KtxScanContext, KtxSchemaSnapshot } from '../../../src/context/scan/types.js';

class TestSqliteExecutor implements KtxRelationshipReadOnlyExecutor {
  private readonly db: Database.Database;

  constructor(dataPath: string) {
    this.db = new Database(dataPath, { readonly: true, fileMustExist: true });
  }

  async executeReadOnly(input: KtxReadOnlyQueryInput, _ctx: KtxScanContext): Promise<KtxQueryResult> {
    const rows = this.db.prepare(input.sql).all() as Record<string, unknown>[];
    const headers = Object.keys(rows[0] ?? {});
    return {
      headers,
      rows: rows.map((row) => headers.map((header) => row[header])),
      totalRows: rows.length,
      rowCount: rows.length,
    };
  }

  close(): void {
    this.db.close();
  }
}

type Row = Record<string, string | number | null>;

function grid(sizes: Record<string, number>): Row[] {
  return Object.entries(sizes).reduce<Row[]>(
    (rows, [name, size]) => rows.flatMap((row) => Array.from({ length: size }, (_, index) => ({ ...row, [name]: index + 1 }))),
    [{}],
  );
}

async function detect(tables: Record<string, Row[]>, failOn?: RegExp) {
  const db = new Database(':memory:');
  const dialect = getSqlDialectForDriver('sqlite');
  const sqlType = (value: string | number | null) =>
    typeof value === 'string' ? 'TEXT' : Number.isInteger(value) ? 'INTEGER' : 'REAL';
  const snapshot: KtxSchemaSnapshot = {
    connectionId: 'warehouse', driver: 'sqlite', extractedAt: '2026-01-01T00:00:00.000Z', scope: {}, metadata: {},
    tables: Object.entries(tables).map(([name, rows]) => {
      const columns = Object.entries(rows[0]!).map(([column, value]) => ({ column, type: sqlType(value) }));
      db.exec(`CREATE TABLE ${name} (${columns.map((item) => `${item.column} ${item.type}`).join(', ')})`);
      const insert = db.prepare(`INSERT INTO ${name} VALUES (${columns.map(() => '?').join(', ')})`);
      db.transaction(() => rows.forEach((row) => insert.run(...Object.values(row))))();
      return {
        catalog: null, db: null, name, kind: 'table' as const, comment: null, estimatedRows: rows.length, foreignKeys: [],
        columns: columns.map((item) => ({
          name: item.column, nativeType: item.type, normalizedType: dialect.mapDataType(item.type),
          dimensionType: dialect.mapToDimensionType(item.type), nullable: true, primaryKey: false, comment: null,
        })),
      };
    }),
  };
  const executor: KtxRelationshipReadOnlyExecutor = {
    async executeReadOnly(input) {
      if (failOn?.test(input.sql)) {
        throw new Error('statement timeout');
      }
      const rows = db.prepare(input.sql).all() as Record<string, unknown>[];
      const headers = Object.keys(rows[0] ?? {});
      return { headers, rows: rows.map((row) => headers.map((header) => row[header])), totalRows: rows.length, rowCount: rows.length };
    },
  };
  const schema = snapshotToKtxEnrichedSchema(snapshot, new Map());
  const shared = { connectionId: 'warehouse', dialect, schema, executor, ctx: { runId: 'composite' } };
  try {
    const profiles = await profileKtxRelationshipSchema({ ...shared, driver: 'sqlite' });
    const result = await discoverKtxCompositeRelationships({ ...shared, profiles });
    return { ...result, joins: result.relationships.map((item) => `${item.status} ${item.id}`) };
  } finally {
    db.close();
  }
}

function readingsAndAlerts(keys: Record<string, number>): Record<string, Row[]> {
  const readings = grid(keys).map((row, index) => ({ ...row, temperature: 20.5 + (index % 97) }));
  const alerts = grid(keys).map((row, index) => ({ ...row, severity: 0.5 + (index % 5) }));
  return { readings, alerts: alerts.filter((_, index) => index % 7 === 0) };
}

describe('composite relationship discovery detector', () => {
  it.each<{ name: string; keys: Record<string, number> }>([
    { name: 'three key-named columns', keys: { site_id: 4, device_id: 5, seq_id: 10 } },
    { name: 'four columns', keys: { site_id: 3, device_id: 4, session_id: 5, seq_id: 6 } },
    { name: 'six columns', keys: { a: 3, b: 3, c: 3, d: 3, e: 3, f: 3 } },
    { name: 'an ordinary name next to key names', keys: { site_id: 4, device_id: 5, seq_no: 10 } },
    { name: 'ordinary names only', keys: { region: 5, fiscal_period: 12 } },
    { name: 'a column unique within the profiled sample', keys: { site_id: 2, device_id: 3, seq_id: 10_000 } },
  ])('joins on a key made of $name', async ({ keys }) => {
    const columns = Object.keys(keys).join(',');
    const { joins } = await detect(readingsAndAlerts(keys));
    expect(joins.filter((join) => join.startsWith('accepted'))).toEqual([`accepted alerts.(${columns})->readings.(${columns})`]);
  });

  it('leaves shared attributes out of the key', async () => {
    const keys = grid({ region: 6, period: 20 });
    const { joins } = await detect({
      shipments: keys.map((row, index) => ({ units: (index * 31) % 50, status: `s${index % 2}`, ...row, created_at: `a${index}` })),
      returns: [...keys, ...keys].map((row, index) => ({ units: index % 3, status: 'late', ...row, created_at: `b${index}` })),
    });
    expect(joins).toEqual(['accepted returns.(region,period)->shipments.(region,period)']);
  });

  it('finds a key next to shared columns with nulls', async () => {
    const lines = grid({ order_id: 20, line_number: 5 }).map((row, index) => ({
      ...row, note: index === 10 || index === 11 ? null : 'n', source: index === 20 || index === 21 ? null : 's',
    }));
    const { joins } = await detect({ lines, shipments: [...lines, ...lines].map((row) => ({ ...row, note: 'x', source: 'y' })) });
    expect(joins).toEqual(['accepted shipments.(order_id,line_number)->lines.(order_id,line_number)']);
  });

  it('tries the other keys of a table when the first one does not match', async () => {
    const parents = Array.from({ length: 100 }, (_, index) => ({
      a_id: index % 10, b_id: Math.floor(index / 10), c_id: 50 + (index % 20), d_id: 70 + Math.floor(index / 20),
    }));
    const { joins } = await detect({ parents, children: [...parents, ...parents].map((row) => ({ ...row, a_id: row.a_id + 500, b_id: row.b_id + 500 })) });
    expect(joins).toEqual(['accepted children.(c_id,d_id)->parents.(c_id,d_id)']);
    const other = await detect({ parents, children: [...parents, ...parents].map((row) => ({ ...row, c_id: row.c_id + 500, d_id: row.d_id + 500 })) });
    expect(other.joins).toEqual(['accepted children.(a_id,b_id)->parents.(a_id,b_id)']);
  });

  it('keeps a key column that only a few rows need', async () => {
    const pages = grid({ folder: 20, page: 20 });
    const { joins } = await detect({
      docs: [...pages.map((row) => ({ ...row, revision: 1 })), ...pages.slice(0, 5).map((row) => ({ ...row, revision: 2 }))],
      notes: [...pages, ...pages].map((row, index) => ({ ...row, revision: 1, score: 0.5 + index })),
    });
    expect(joins).toEqual(['accepted notes.(folder,page,revision)->docs.(folder,page,revision)']);
  });

  it('does not accept a key that is only unique because the target holds a subset of rows', async () => {
    const readings = grid({ a: 4, b: 5, c: 3 });
    const { relationships } = await detect({ readings, alerts: readings.filter((row) => row.c === 1 + (Number(row.a) % 3)) });
    expect(relationships.map((item) => [item.status, item.id, item.validation.reasons])).toEqual([
      ['accepted', 'alerts.(a,b,c)->readings.(a,b,c)', ['composite_validation_passed']],
      ['review', 'readings.(a,b)->alerts.(a,b)', ['composite_validation_failed', 'source_has_finer_shared_key']],
    ]);
  });

  it('does not accept tuples that a handful of rows match by coincidence', async () => {
    const tuples = (rows: Array<[string, number]>) => rows.map(([dept, level]) => ({ dept, level }));
    const { relationships } = await detect({
      employees: tuples([['a', 1], ['a', 2], ['b', 1], ['b', 3], ['c', 2], ['c', 4]]),
      projects: tuples([['a', 1], ['b', 1], ['c', 2], ['a', 1]]),
    });
    expect(relationships.map((item) => [item.status, item.validation.reasons])).toEqual([
      ['review', ['composite_validation_failed', 'weak_key_evidence']],
    ]);
  });

  it('does not accept a key that repeats in a few rows', async () => {
    const { readings, alerts } = readingsAndAlerts({ site_id: 4, device_id: 5, seq_id: 10 });
    const { relationships } = await detect({ readings: [...readings!, readings![0]!], alerts: alerts! });
    expect(relationships.find((item) => item.to.table.name === 'readings')).toMatchObject({
      status: 'review',
      to: { columns: ['site_id', 'device_id', 'seq_id'] },
      validation: { sourceCoverage: 1, reasons: ['composite_validation_failed', 'repeated_target_keys'] },
    });
  });

  it('leaves tables with a one-column key to single-column detection', async () => {
    const people = grid({ first: 10, last: 10 }).map((row, index) => ({ id: index, ...row }));
    const { joins } = await detect({ people, leads: people.filter((_, index) => index % 2 === 0).map((row) => ({ ...row, id: row.id + 500 })) });
    expect(joins).toEqual([]);
  });

  it('finds a wide key in few queries', async () => {
    const attributes = Object.fromEntries(Array.from({ length: 100 }, (_, index) => [`attribute_${index}`, 1]));
    const rows = readingsAndAlerts({ region: 5, fiscal_period: 12 });
    const { joins, queryCount } = await detect({
      readings: rows.readings!.map((row) => ({ ...row, ...attributes })),
      alerts: rows.alerts!.map((row) => ({ ...row, ...attributes })),
    });
    expect(joins).toEqual(['accepted alerts.(region,fiscal_period)->readings.(region,fiscal_period)']);
    expect(queryCount).toBeLessThan(60);
  });

  it('reports a table it could not probe and continues with the others', async () => {
    const { joins, warnings } = await detect(
      readingsAndAlerts({ region: 5, fiscal_period: 12 }),
      /tuple_values.*FROM "?alerts/,
    );
    expect(joins).toEqual(['accepted alerts.(region,fiscal_period)->readings.(region,fiscal_period)']);
    expect(warnings).toEqual(['composite_key_probe_failed:alerts:statement timeout']);
  });

  it.each([
    ['bigquery', 'BYTES(16)', 'BYTES', 'string', 1],
    ['bigquery', 'BYTES(16)', 'STRING', 'string', 0],
    ['clickhouse', 'Date', 'Nullable(Date)', 'time', 1],
    ['clickhouse', 'Date', 'Nullable(DateTime)', 'time', 0],
    // A decimal key in one table and an integer in the other still join (one number family).
    ['postgres', 'numeric', 'integer', 'number', 1],
    ['mysql', 'decimal', 'int', 'number', 1],
    ['bigquery', 'NUMERIC', 'INT64', 'number', 1],
    // Text synonyms stay one family too.
    ['postgres', 'citext', 'text', 'string', 1],
    ['mysql', "enum('a','b')", 'varchar', 'string', 1],
  ] as const)(
    'compares a %s composite %s key with a %s child component',
    async (driver, lineType, otherType, dimensionType, expectedRelationships) => {
      const fixtureRoot = new URL('../../fixtures/relationship-benchmarks', import.meta.url);
      const fixture = await loadKtxRelationshipBenchmarkFixture(join(fixtureRoot.pathname, 'composite_keys_no_declared_constraints'));
      const snapshot = maskKtxRelationshipBenchmarkSnapshot(fixture.snapshot, 'declared_pks_and_declared_fks_removed');
      const schema = snapshotToKtxEnrichedSchema(snapshot, new Map());
      const executor = new TestSqliteExecutor(fixture.dataPath!);
      const ctx = { runId: 'mixed-key-types' };
      try {
        const profiles = await profileKtxRelationshipSchema({
          connectionId: snapshot.connectionId, driver: snapshot.driver, dialect: getSqlDialectForDriver(snapshot.driver), schema, executor, ctx,
        });
        for (const table of schema.tables) {
          const key = table.columns.find((item) => item.name === 'order_id')!;
          key.nativeType = table.ref.name === 'order_lines' ? lineType : otherType;
          key.normalizedType = getSqlDialectForDriver(driver).mapDataType(key.nativeType);
          key.dimensionType = dimensionType;
        }
        const result = await discoverKtxCompositeRelationships({
          connectionId: snapshot.connectionId, dialect: getSqlDialectForDriver(driver), schema, profiles, executor, ctx,
        });
        expect(result.relationships).toHaveLength(expectedRelationships);
      } finally {
        executor.close();
      }
    },
  );

  it('accepts a composite key whose component is boolean in one table and a number in the other on MySQL', async () => {
    const fixtureRoot = new URL('../../fixtures/relationship-benchmarks', import.meta.url);
    const fixture = await loadKtxRelationshipBenchmarkFixture(join(fixtureRoot.pathname, 'composite_keys_no_declared_constraints'));
    const snapshot = maskKtxRelationshipBenchmarkSnapshot(fixture.snapshot, 'declared_pks_and_declared_fks_removed');
    const schema = snapshotToKtxEnrichedSchema(snapshot, new Map());
    const executor = new TestSqliteExecutor(fixture.dataPath!);
    const dialect = getSqlDialectForDriver('mysql');
    const ctx = { runId: 'mixed-bool-number-key' };
    try {
      const profiles = await profileKtxRelationshipSchema({
        connectionId: snapshot.connectionId, driver: snapshot.driver, dialect: getSqlDialectForDriver(snapshot.driver), schema, executor, ctx,
      });
      for (const table of schema.tables) {
        // TINYINT(1) scans as boolean (#551) while the parent key stays INT/number;
        // MySQL still compares them, so the join must not be dropped on the type mismatch.
        const key = table.columns.find((item) => item.name === 'order_id')!;
        const native = table.ref.name === 'order_lines' ? 'TINYINT(1)' : 'INT';
        key.nativeType = native;
        key.normalizedType = dialect.mapDataType(native);
        key.dimensionType = dialect.mapToDimensionType(native);
      }
      const result = await discoverKtxCompositeRelationships({
        connectionId: snapshot.connectionId, dialect, schema, profiles, executor, ctx,
      });
      expect(result.relationships).toHaveLength(1);
    } finally {
      executor.close();
    }
  });

  it('does not join a Postgres boolean key to an integer key', async () => {
    const fixtureRoot = new URL('../../fixtures/relationship-benchmarks', import.meta.url);
    const fixture = await loadKtxRelationshipBenchmarkFixture(join(fixtureRoot.pathname, 'composite_keys_no_declared_constraints'));
    const snapshot = maskKtxRelationshipBenchmarkSnapshot(fixture.snapshot, 'declared_pks_and_declared_fks_removed');
    const schema = snapshotToKtxEnrichedSchema(snapshot, new Map());
    const executor = new TestSqliteExecutor(fixture.dataPath!);
    const dialect = getSqlDialectForDriver('postgres');
    const ctx = { runId: 'bool-vs-int-key' };
    try {
      const profiles = await profileKtxRelationshipSchema({
        connectionId: snapshot.connectionId, driver: snapshot.driver, dialect: getSqlDialectForDriver(snapshot.driver), schema, executor, ctx,
      });
      for (const table of schema.tables) {
        // Postgres boolean is a real type, not an integer, so the DB will not compare it to int.
        const key = table.columns.find((item) => item.name === 'order_id')!;
        const native = table.ref.name === 'order_lines' ? 'boolean' : 'integer';
        key.nativeType = native;
        key.normalizedType = dialect.mapDataType(native);
        key.dimensionType = dialect.mapToDimensionType(native);
      }
      const result = await discoverKtxCompositeRelationships({
        connectionId: snapshot.connectionId, dialect, schema, profiles, executor, ctx,
      });
      expect(result.relationships).toHaveLength(0);
    } finally {
      executor.close();
    }
  });

  it('infers composite primary keys and validates composite foreign keys from row evidence', async () => {
    const fixtureRoot = new URL('../../fixtures/relationship-benchmarks', import.meta.url);
    const fixture = await loadKtxRelationshipBenchmarkFixture(
      join(fixtureRoot.pathname, 'composite_keys_no_declared_constraints'),
    );
    const snapshot = maskKtxRelationshipBenchmarkSnapshot(fixture.snapshot, 'declared_pks_and_declared_fks_removed');
    const schema = snapshotToKtxEnrichedSchema(snapshot, new Map());
    const executor = new TestSqliteExecutor(fixture.dataPath ?? '');
    const profiles = await profileKtxRelationshipSchema({
      connectionId: snapshot.connectionId,
      driver: snapshot.driver,
      dialect: getSqlDialectForDriver(snapshot.driver),
      schema,
      executor,
      ctx: { runId: 'test:composite-profile' },
    });

    const result = await discoverKtxCompositeRelationships({
      connectionId: snapshot.connectionId,
      dialect: getSqlDialectForDriver(snapshot.driver),
      schema,
      profiles,
      executor,
      ctx: { runId: 'test:composite-detect' },
    });
    executor.close();

    expect(result.primaryKeys.map((item) => `${item.table.name}.(${item.columns.join(',')})`)).toEqual([
      'order_lines.(order_id,line_number)',
    ]);
    expect(
      result.relationships.map(
        (item) =>
          `${item.from.table.name}.(${item.from.columns.join(',')})->${item.to.table.name}.(${item.to.columns.join(',')})`,
      ),
    ).toEqual(['order_line_allocations.(order_id,line_number)->order_lines.(order_id,line_number)']);
    expect(result.relationships[0]).toMatchObject({
      relationshipType: 'many_to_one',
      status: 'accepted',
      confidence: 0.95,
      validation: {
        targetUniqueness: 1,
        sourceCoverage: 1,
        violationCount: 0,
        violationRatio: 0,
        reasons: ['composite_validation_passed'],
      },
    });
    expect(result.queryCount).toBeGreaterThan(0);
  });
});
