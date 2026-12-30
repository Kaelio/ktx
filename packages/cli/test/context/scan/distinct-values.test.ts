import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getSqlDialectForDriver } from '../../../src/context/connections/dialects.js';
import { listKtxDistinctValues } from '../../../src/context/scan/distinct-values.js';
import type { KtxEnrichedColumn, KtxEnrichedSchema } from '../../../src/context/scan/enrichment-types.js';
import { createKtxRelationshipDetectionBudget } from '../../../src/context/scan/relationship-detection-budget.js';
import {
  type KtxRelationshipReadOnlyExecutor,
  profileKtxRelationshipSchema,
} from '../../../src/context/scan/relationship-profiling.js';

const dialect = getSqlDialectForDriver('sqlite');
const ctx = { runId: 'run-1' };

function textTable(name: string, columnNames: string[]): KtxEnrichedSchema['tables'][number] {
  const ref = { catalog: null, db: null, name };
  return {
    id: name,
    ref,
    enabled: true,
    descriptions: {},
    columns: columnNames.map(
      (columnName): KtxEnrichedColumn => ({
        id: `${name}.${columnName}`,
        tableId: name,
        tableRef: ref,
        name: columnName,
        nativeType: 'TEXT',
        normalizedType: 'TEXT',
        dimensionType: 'string',
        nullable: true,
        primaryKey: false,
        parentColumnId: null,
        descriptions: {},
        embedding: null,
        sampleValues: null,
        cardinality: null,
      }),
    ),
  };
}

describe('listKtxDistinctValues', () => {
  let db: Database.Database;
  let executor: KtxRelationshipReadOnlyExecutor;

  beforeEach(() => {
    db = new Database(':memory:');
    executor = {
      executeReadOnly: async ({ sql }) => {
        const statement = db.prepare(sql);
        const headers = statement.columns().map((column) => column.name);
        const rows = statement.raw().all() as unknown[][];
        return { headers, rows, totalRows: rows.length, rowCount: rows.length };
      },
    };
  });

  afterEach(() => {
    db.close();
  });

  async function profileThenList(
    schema: KtxEnrichedSchema,
    options: { profileSampleRows?: number; budgetMs?: number; listingExecutor?: KtxRelationshipReadOnlyExecutor } = {},
  ) {
    const profile = await profileKtxRelationshipSchema({
      connectionId: 'warehouse',
      driver: 'sqlite',
      dialect,
      schema,
      executor,
      ctx,
      profileSampleRows: options.profileSampleRows,
    });
    const warnings = await listKtxDistinctValues({
      dialect,
      schema,
      profile,
      executor: options.listingExecutor ?? executor,
      ctx,
      concurrency: 2,
      budget: createKtxRelationshipDetectionBudget({ budgetMs: options.budgetMs ?? 60_000 }),
    });
    return { columns: profile.columns, profileWarnings: profile.warnings, warnings };
  }

  const schema: KtxEnrichedSchema = {
    connectionId: 'warehouse',
    relationships: [],
    tables: [textTable('events', ['kind', 'city', 'customer', 'bio', 'user_id'])],
  };

  function seedEvents(): void {
    db.exec('CREATE TABLE events (kind TEXT, city TEXT, customer TEXT, bio TEXT, user_id TEXT)');
    const insert = db.prepare('INSERT INTO events VALUES (?, ?, ?, ?, ?)');
    for (let row = 0; row < 1000; row += 1) {
      insert.run(row < 990 ? 'deposit' : 'withdrawal', `City ${row % 150}`, `Customer ${row}`, 'x'.repeat(300), 'u1');
    }
  }

  it('lists every value, including those after the profiled rows', async () => {
    seedEvents();
    const { columns, warnings } = await profileThenList(schema, { profileSampleRows: 100 });

    expect(warnings).toEqual([]);
    expect(columns['events.kind']?.sampleValues).toEqual(['deposit']);
    expect(columns['events.kind']?.distinctValues).toEqual(['deposit', 'withdrawal']);
    expect(columns['events.city']?.sampleValues).toHaveLength(5);
    expect(columns['events.city']?.distinctValues).toHaveLength(150);
  });

  it('leaves out columns with too many values, long text, and IDs', async () => {
    seedEvents();
    const { columns } = await profileThenList(schema, { profileSampleRows: 100 });

    expect(columns['events.customer']?.distinctCount).toBe(100);
    expect(columns['events.customer']).not.toHaveProperty('distinctValues');
    expect(columns['events.bio']).not.toHaveProperty('distinctValues');
    expect(columns['events.user_id']).not.toHaveProperty('distinctValues');
  });

  it('keeps the samples, warns, and asks for a retry when the values cannot be read', async () => {
    seedEvents();
    const { columns, profileWarnings, warnings } = await profileThenList(schema, {
      listingExecutor: { executeReadOnly: () => Promise.reject(new Error('query exceeded 30s')) },
    });

    expect(columns['events.city']?.sampleValues).toHaveLength(5);
    expect(columns['events.city']).not.toHaveProperty('distinctValues');
    expect(profileWarnings).toEqual(['value_listing_failed:events:query exceeded 30s']);
    expect(warnings).toEqual([
      expect.objectContaining({
        code: 'statistics_failed',
        table: 'events',
        message: expect.stringContaining('query exceeded 30s'),
      }),
    ]);
  });

  it('warns when the time budget runs out first', async () => {
    seedEvents();
    const { columns, profileWarnings, warnings } = await profileThenList(schema, { budgetMs: 0 });

    expect(profileWarnings).toEqual([]);
    expect(columns['events.city']).not.toHaveProperty('distinctValues');
    expect(warnings).toEqual([
      expect.objectContaining({ code: 'statistics_failed', message: expect.stringContaining('detectionBudgetMs') }),
    ]);
  });
});
