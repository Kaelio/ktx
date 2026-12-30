import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { KtxPostgresScanConnector } from '../../../src/connectors/postgres/connector.js';
import { pglitePoolFactory } from './pglite-pool.js';

// User-named enums carry the name the user chose, so a name-substring mapper read
// `candidate_status` as time and `maintenance_kind` as number; interval, point and
// arrays were read as number. typcategory classifies all of them correctly.
describe('KtxPostgresScanConnector column dimension types', () => {
  let db: PGlite;
  let connector: KtxPostgresScanConnector;

  beforeAll(async () => {
    db = new PGlite();
    await db.exec(`
      CREATE TYPE candidate_status AS ENUM ('new', 'screening', 'hired');
      CREATE TYPE maintenance_kind AS ENUM ('oil', 'tire');
      CREATE TABLE things (
        id         integer PRIMARY KEY,
        status     candidate_status,
        kind       maintenance_kind,
        amount     numeric(12, 2),
        created_at timestamptz,
        active     boolean,
        span       interval,
        loc        point,
        tags       integer[]
      );
    `);
    connector = new KtxPostgresScanConnector({
      connectionId: 'warehouse',
      connection: { driver: 'postgres', host: 'db.example.test', database: 'app', username: 'reader', schema: 'public' },
      poolFactory: pglitePoolFactory(db),
    });
  }, 60_000);

  afterAll(async () => {
    await db.close();
  });

  it('classifies columns by pg_type category, not type name', async () => {
    const snapshot = await connector.introspect(
      { connectionId: 'warehouse', driver: 'postgres' },
      { runId: 'column-dimension-types' },
    );
    const things = snapshot.tables.find((table) => table.name === 'things');
    const byName = Object.fromEntries((things?.columns ?? []).map((column) => [column.name, column.dimensionType]));
    expect(byName).toEqual({
      id: 'number',
      status: 'string',
      kind: 'string',
      amount: 'number',
      created_at: 'time',
      active: 'boolean',
      span: 'string',
      loc: 'string',
      tags: 'string',
    });
  });
});
