import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { KtxPostgresScanConnector } from '../../../src/connectors/postgres/connector.js';
import { tableRefSet, type KtxTableRefKey } from '../../../src/context/scan/table-ref.js';
import { pglitePoolFactory } from './pglite-pool.js';

describe('KtxPostgresScanConnector relation kinds', () => {
  let db: PGlite;
  let connector: KtxPostgresScanConnector;

  beforeAll(async () => {
    db = new PGlite();
    await db.exec(`
      CREATE TABLE events (id int, day date, PRIMARY KEY (id, day)) PARTITION BY RANGE (day);
      CREATE TABLE events_2023 PARTITION OF events FOR VALUES FROM ('2023-01-01') TO ('2024-01-01');
      CREATE TABLE events_2024 PARTITION OF events FOR VALUES FROM ('2024-01-01') TO ('2025-01-01');
      CREATE TABLE clicks (
        event_id int, event_day date,
        CONSTRAINT clicks_event_fkey FOREIGN KEY (event_id, event_day) REFERENCES events (id, day)
      );
      CREATE TABLE clicks_2024 (
        event_id int, event_day date,
        CONSTRAINT clicks_2024_event_fkey FOREIGN KEY (event_id, event_day) REFERENCES events_2024 (id, day)
      );
      CREATE TABLE base (id int);
      CREATE TABLE inherited (extra int) INHERITS (base);
      CREATE MATERIALIZED VIEW daily AS SELECT day, count(*) AS n FROM events GROUP BY day;
      CREATE FOREIGN DATA WRAPPER remote_wrapper;
      CREATE SERVER remote_server FOREIGN DATA WRAPPER remote_wrapper;
      CREATE FOREIGN TABLE remote_orders (id int) SERVER remote_server;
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

  const introspect = (tableScope?: ReadonlySet<KtxTableRefKey>) =>
    connector.introspect({ connectionId: 'warehouse', driver: 'postgres', tableScope }, { runId: 'relation-kinds' });

  it('reads partitioned tables, materialized views and foreign tables, without their partitions', async () => {
    const snapshot = await introspect();
    expect(snapshot.tables.map((table) => [table.name, table.kind, table.estimatedRows])).toEqual([
      ['base', 'table', null],
      ['clicks', 'table', null],
      ['clicks_2024', 'table', null],
      ['daily', 'view', null],
      ['events', 'table', null],
      ['inherited', 'table', null],
      ['remote_orders', 'external', null],
    ]);
    expect(snapshot.tables.find((table) => table.name === 'daily')?.columns.map((column) => column.name)).toEqual([
      'day',
      'n',
    ]);
    expect((await connector.listTables(['public'])).map((table) => table.name)).toEqual(
      snapshot.tables.map((table) => table.name),
    );
  });

  it('reads the declared foreign keys to a partitioned table and to a partition, without generated copies', async () => {
    const snapshot = await introspect();
    expect(
      snapshot.tables.flatMap((table) =>
        table.foreignKeys.map((key) => `${table.name}.${key.fromColumn} -> ${key.toTable}.${key.toColumn}`),
      ),
    ).toEqual([
      'clicks.event_day -> events.day',
      'clicks.event_id -> events.id',
      'clicks_2024.event_day -> events_2024.day',
      'clicks_2024.event_id -> events_2024.id',
    ]);
  });

  it('reads a partition that the scope names', async () => {
    const snapshot = await introspect(tableRefSet([{ catalog: null, db: 'public', name: 'events_2024' }]));
    expect(snapshot.tables.map((table) => table.name)).toEqual(['events_2024']);
  });
});
