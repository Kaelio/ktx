import { describe, expect, it, vi } from 'vitest';
import { KtxPostgresHistoricSqlQueryClient } from '../../../src/connectors/postgres/historic-sql-query-client.js';
import type { KtxPostgresPoolConfig, KtxPostgresPoolFactory } from '../../../src/connectors/postgres/connector.js';

describe('KtxPostgresHistoricSqlQueryClient', () => {
  it('executes parameterized read-only SQL through the native Postgres connector pool', async () => {
    const queryCalls: Array<{ sql: string; params?: unknown[]; queryMode?: string }> = [];
    const release = vi.fn();
    const end = vi.fn(async () => {});
    const poolFactory: KtxPostgresPoolFactory = {
      createPool(_config: KtxPostgresPoolConfig) {
        return {
          async connect() {
            return {
              async query(
                sqlOrConfig: string | { text: string; values?: unknown[]; queryMode?: string },
                params?: unknown[],
              ) {
                const sql = typeof sqlOrConfig === 'string' ? sqlOrConfig : sqlOrConfig.text;
                const values = typeof sqlOrConfig === 'string' ? params : sqlOrConfig.values;
                const queryMode = typeof sqlOrConfig === 'string' ? undefined : sqlOrConfig.queryMode;
                queryCalls.push({ sql, params: values, queryMode });
                return {
                  fields: [{ name: 'answer', dataTypeID: 23 }],
                  rows: [{ answer: 42 }],
                };
              },
              release,
            };
          },
          end,
        };
      },
    };
    const client = new KtxPostgresHistoricSqlQueryClient({
      connectionId: 'warehouse',
      connection: {
        driver: 'postgres',
        url: 'postgresql://readonly:secret@pg.example.test/warehouse', // pragma: allowlist secret
      },
      poolFactory,
    });

    await expect(client.executeQuery('SELECT $1::int AS answer', [42])).resolves.toEqual({
      headers: ['answer'],
      rows: [[42]],
      totalRows: 1,
    });
    expect(queryCalls).toEqual([
      { sql: 'BEGIN READ ONLY; SET LOCAL standard_conforming_strings = on', params: undefined, queryMode: undefined },
      { sql: 'SELECT $1::int AS answer', params: [42], queryMode: 'extended' },
      { sql: 'COMMIT', params: undefined, queryMode: undefined },
    ]);

    await client.cleanup();
    expect(release).toHaveBeenCalledTimes(1);
    expect(end).toHaveBeenCalledTimes(1);
  });
});
