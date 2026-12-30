import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getSqlDialectForDriver } from '../../../src/context/connections/dialects.js';
import type { KtxEnrichedRelationship } from '../../../src/context/scan/enrichment-types.js';
import { createKtxRelationshipDetectionBudget } from '../../../src/context/scan/relationship-detection-budget.js';
import type { KtxRelationshipReadOnlyExecutor } from '../../../src/context/scan/relationship-profiling.js';
import { measureKtxUnmatchedJoinRows } from '../../../src/context/scan/unmatched-join-rows.js';

function endpoint(name: string, columns: string[]): KtxEnrichedRelationship['from'] {
  return {
    tableId: name,
    columnIds: columns.map((column) => `${name}.${column}`),
    table: { catalog: null, db: null, name },
    columns,
  };
}

function join(
  from: [string, string[]],
  to: [string, string[]],
  keyFormat?: KtxEnrichedRelationship['keyFormat'],
): KtxEnrichedRelationship {
  return {
    id: `${from[0]}->${to[0]}`,
    source: 'inferred',
    from: endpoint(...from),
    to: endpoint(...to),
    relationshipType: 'many_to_one',
    confidence: 1,
    isPrimaryKeyReference: true,
    ...(keyFormat ? { keyFormat } : {}),
  };
}

describe('measureKtxUnmatchedJoinRows', () => {
  let db: Database.Database;
  let executor: KtxRelationshipReadOnlyExecutor;

  beforeEach(() => {
    db = new Database(':memory:');
    executor = {
      executeReadOnly: async ({ sql }) => {
        const statement = db.prepare(sql);
        const rows = statement.raw().all() as unknown[][];
        return {
          headers: statement.columns().map((column) => column.name),
          rows,
          totalRows: rows.length,
          rowCount: rows.length,
        };
      },
    };
  });

  afterEach(() => {
    db.close();
  });

  async function measure(relationships: KtxEnrichedRelationship[], budgetMs = 60_000) {
    const profile = { warnings: [] as string[] };
    const measured = await measureKtxUnmatchedJoinRows({
      connectionId: 'warehouse',
      dialect: getSqlDialectForDriver('sqlite'),
      relationships,
      profile,
      executor,
      ctx: { runId: 'run-1' },
      concurrency: 2,
      budget: createKtxRelationshipDetectionBudget({ budgetMs }),
    });
    return { ...measured, profileWarnings: profile.warnings };
  }

  it('counts rows, not distinct keys, with empty and unknown keys as unmatched', async () => {
    db.exec(`
      CREATE TABLE customers (id INTEGER);
      CREATE TABLE orders (customer_id INTEGER);
      INSERT INTO customers VALUES (1), (2), (3), (4);
      INSERT INTO orders VALUES (1), (1), (1), (2), (2), (0), (0), (0), (0), (NULL);
    `);
    const { relationships, warnings } = await measure([join(['orders', ['customer_id']], ['customers', ['id']])]);

    expect(warnings).toEqual([]);
    expect(relationships[0]?.unmatchedRowShare).toEqual({ from: 0.5, to: 0.5 });
  });

  it('measures multi-column keys without repeating rows', async () => {
    db.exec(`
      CREATE TABLE regions (country TEXT, code TEXT);
      CREATE TABLE stores (country TEXT, code TEXT);
      INSERT INTO regions VALUES ('de', 'a'), ('de', 'b'), ('fr', 'a'), ('fr', 'b');
      INSERT INTO stores VALUES ('de', 'a'), ('de', 'a'), ('fr', 'c'), (NULL, 'a');
    `);
    const { relationships } = await measure([
      join(['stores', ['country', 'code']], ['regions', ['country', 'code']]),
    ]);

    expect(relationships[0]?.unmatchedRowShare).toEqual({ from: 0.5, to: 0.75 });
  });

  it('compares keys the way the join does', async () => {
    db.exec(`
      CREATE TABLE accounts (id TEXT);
      CREATE TABLE invoices (account TEXT);
      INSERT INTO accounts VALUES ('A1'), ('A2');
      INSERT INTO invoices VALUES ('#a1'), ('#a2'), ('#a3'), ('#a2');
    `);
    const { relationships } = await measure([
      join(['invoices', ['account']], ['accounts', ['id']], { removeCharacters: ['#'], ignoreCase: true }),
    ]);

    expect(relationships[0]?.unmatchedRowShare).toEqual({ from: 0.25, to: 0 });
  });

  it('never rounds a few unmatched rows to none, or a few matched rows to none', async () => {
    db.exec(`
      CREATE TABLE parents (id INTEGER);
      CREATE TABLE children (parent_id INTEGER);
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 5000) INSERT INTO parents SELECT i FROM n;
      INSERT INTO children SELECT 1 FROM parents;
      INSERT INTO children VALUES (NULL);
    `);
    const { relationships } = await measure([join(['children', ['parent_id']], ['parents', ['id']])]);

    expect(relationships[0]?.unmatchedRowShare).toEqual({ from: 0.001, to: 0.999 });
  });

  it('gives no share for an empty table', async () => {
    db.exec('CREATE TABLE a (id INTEGER); CREATE TABLE b (id INTEGER); INSERT INTO b VALUES (1)');
    const { relationships } = await measure([join(['a', ['id']], ['b', ['id']])]);

    expect(relationships[0]?.unmatchedRowShare).toEqual({ from: null, to: 1 });
  });

  it('keeps a join it cannot measure and says why', async () => {
    db.exec('CREATE TABLE a (id INTEGER)');
    const relationship = join(['a', ['id']], ['missing', ['id']]);
    const failed = await measure([relationship]);
    expect(failed.relationships).toEqual([relationship]);
    expect(failed.warnings).toMatchObject([
      { code: 'statistics_failed', table: 'a', message: expect.stringContaining('no such table: missing') },
    ]);

    expect(failed.profileWarnings).toHaveLength(1);

    const outOfTime = await measure([relationship], 0);
    expect(outOfTime.relationships).toEqual([relationship]);
    expect(outOfTime.warnings).toMatchObject([{ message: expect.stringContaining('unmatched rows of 1 joins') }]);
    expect(outOfTime.profileWarnings).toEqual([]);
  });
});
