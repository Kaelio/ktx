import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { KtxPostgresScanConnector } from '../../../src/connectors/postgres/connector.js';

describe('Postgres date and timestamp values', () => {
  let db: PGlite;
  let server: PGLiteSocketServer;
  let connector: KtxPostgresScanConnector;

  beforeAll(async () => {
    db = await PGlite.create();
    server = new PGLiteSocketServer({ db, host: '127.0.0.1', port: 0 });
    await server.start();
    // The default pool factory, so the values go through the real pg parsers.
    connector = new KtxPostgresScanConnector({
      connectionId: 'warehouse',
      connection: {
        driver: 'postgres',
        url: `postgres://postgres@${server.getServerConn()}/postgres?sslmode=disable`,
        maxConnections: 1,
      },
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  afterAll(async () => {
    await connector?.cleanup();
    await server?.stop();
    await db?.close();
  });

  it.each(['America/New_York', 'UTC', 'Asia/Kolkata'])('returns them as stored when the machine is in %s', async (zone) => {
    vi.stubEnv('TZ', zone);

    const result = await connector.executeReadOnly(
      {
        connectionId: 'warehouse',
        sql: `SELECT
          DATE '2026-01-15' AS day,
          TIMESTAMP '2026-02-01 00:10:00' AS wall_time,
          ARRAY[DATE '2026-01-15', NULL] AS days,
          ARRAY[TIMESTAMP '2026-02-01 00:10:00', NULL] AS wall_times,
          TIMESTAMPTZ '2026-02-01 00:10:00+05:30' AS instant`,
        maxRows: 1,
      },
      { runId: 'date-values' },
    );

    // Results reach the user as JSON, where a Date is written in UTC.
    expect(JSON.parse(JSON.stringify(result.rows))).toEqual([
      [
        '2026-01-15',
        '2026-02-01 00:10:00',
        ['2026-01-15', null],
        ['2026-02-01 00:10:00', null],
        '2026-01-31T18:40:00.000Z',
      ],
    ]);
  });
});
