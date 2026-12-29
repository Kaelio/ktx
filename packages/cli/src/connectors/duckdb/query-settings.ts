import type { DuckDBConnection } from '@duckdb/node-api';

/** Limits the instance to its open databases. Call after the last ATTACH: DuckDB refuses later ones. */
export async function lockDuckDbQuerySettings(connection: DuckDBConnection): Promise<void> {
  await connection.run('SET enable_external_access = false');
  await connection.run('SET lock_configuration = true');
}
