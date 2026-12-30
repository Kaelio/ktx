import type { PGlite } from '@electric-sql/pglite';
import type { KtxPostgresPoolFactory } from '../../../src/connectors/postgres/connector.js';

export function pglitePoolFactory(db: PGlite): KtxPostgresPoolFactory {
  return {
    createPool() {
      return {
        async connect() {
          return {
            async query(sql: string, params?: unknown[]) {
              const result = await db.query<Record<string, unknown>>(sql, params);
              return { rows: result.rows, fields: result.fields };
            },
            release() {},
          };
        },
        async end() {},
      };
    },
  };
}
