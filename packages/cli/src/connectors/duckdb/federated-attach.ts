import { sqliteDatabasePathFromConfig, type KtxSqliteConnectionConfig } from '../sqlite/connector.js';
import { postgresPoolConfigFromConfig, type KtxPostgresConnectionConfig } from '../postgres/connector.js';
import {
  mysqlConnectionPoolConfigFromConfig,
  type KtxMysqlConnectionConfig,
} from '../mysql/connector.js';
import { duckDbDatabasePathFromConfig, type KtxDuckDbConnectionConfig } from '../../connectors/duckdb/connector.js';
import type { FederatedMember } from '../../context/connections/federation.js';

export interface FederatedAttachTarget {
  path: string;
  /** Connection details of a server member, passed as a temporary DuckDB secret. */
  secret?: Record<string, string>;
}

function definedValues(values: Record<string, string | number | undefined>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(values).flatMap(([key, value]) => (value ? [[key, String(value)]] : [])),
  );
}

function withRequiredSslMode(connectionString: string): string {
  // DuckDB passes this libpq URL straight to the server, so an ssl:true member
  // must carry sslmode in the URL itself; keep a stronger mode the URL already pins.
  const url = new URL(connectionString);
  if (url.searchParams.has('sslmode')) {
    return connectionString;
  }
  url.searchParams.set('sslmode', 'require');
  return url.toString();
}

function postgresAttachSecret(member: FederatedMember, env: NodeJS.ProcessEnv): Record<string, string> {
  const cfg = postgresPoolConfigFromConfig({
    connectionId: member.connectionId,
    connection: member.connection as KtxPostgresConnectionConfig,
    env,
  });
  if (cfg.connectionString) {
    return { uri: cfg.ssl ? withRequiredSslMode(cfg.connectionString) : cfg.connectionString };
  }
  return definedValues({
    host: cfg.host,
    port: cfg.port,
    dbname: cfg.database,
    user: cfg.user,
    password: cfg.password,
    sslmode: cfg.ssl ? 'require' : undefined,
    options: cfg.options,
  });
}

function mysqlAttachSecret(member: FederatedMember, env: NodeJS.ProcessEnv): Record<string, string> {
  const cfg = mysqlConnectionPoolConfigFromConfig({
    connectionId: member.connectionId,
    connection: member.connection as KtxMysqlConnectionConfig,
    env,
  });
  return definedValues({
    host: cfg.host,
    port: cfg.port,
    database: cfg.database,
    user: cfg.user,
    password: cfg.password,
    ssl_mode: cfg.ssl ? 'REQUIRED' : undefined,
  });
}

/**
 * Resolves a federated member's ktx.yaml config into the connection target
 * DuckDB's ATTACH wants for that driver, reusing each connector's canonical
 * resolver so federation and standalone scans agree on config interpretation.
 */
export function federatedAttachTarget(member: FederatedMember, env: NodeJS.ProcessEnv): FederatedAttachTarget {
  switch (member.driver.toLowerCase()) {
    case 'duckdb':
      return {
        path: duckDbDatabasePathFromConfig({
          connectionId: member.connectionId,
          projectDir: member.projectDir,
          connection: member.connection as KtxDuckDbConnectionConfig,
        }),
      };
    case 'sqlite':
      return {
        path: sqliteDatabasePathFromConfig({
          connectionId: member.connectionId,
          projectDir: member.projectDir,
          connection: member.connection as KtxSqliteConnectionConfig,
        }),
      };
    case 'postgres':
      return { path: '', secret: postgresAttachSecret(member, env) };
    case 'mysql':
      return { path: '', secret: mysqlAttachSecret(member, env) };
    default:
      throw new Error(`Driver "${member.driver}" cannot be attached by DuckDB federation.`);
  }
}
