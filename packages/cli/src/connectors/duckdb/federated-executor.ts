import { DuckDBInstance } from '@duckdb/node-api';
import { federatedAttachTarget } from './federated-attach.js';
import type {
  KtxSqlQueryExecutionInput,
  KtxSqlQueryExecutionResult,
} from '../../context/connections/query-executor.js';
import { assertReadOnlySql, limitSqlForExecution } from '../../context/connections/read-only-sql.js';
import { attachTypeForDriver, type FederatedMember } from '../../context/connections/federation.js';
import { jsonSafeRows } from '../shared/duckdb-json-safe.js';
import { lockDuckDbQuerySettings } from './query-settings.js';

function quoteDuckdbIdentifier(id: string): string {
  return `"${id.replaceAll('"', '""')}"`;
}

function quoteDuckdbString(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

/** @internal */
export function buildAttachStatements(members: FederatedMember[], env: NodeJS.ProcessEnv): string[] {
  const attachments = members.map((member) => ({
    type: attachTypeForDriver(member.driver),
    target: federatedAttachTarget(member, env),
    alias: member.connectionId,
  }));

  const loadTypes = [...new Set(attachments.map((a) => a.type).filter((type): type is string => type !== null))];
  // A stored DuckDB secret named like a connection would make that connection's own secret ambiguous.
  const loadStatements = [
    'SET allow_persistent_secrets = false;',
    ...loadTypes.map((type) => `INSTALL ${type}; LOAD ${type};`),
  ];
  if (loadTypes.includes('mysql')) {
    // MySQL would run GROUP BY and DISTINCT under its own collation, merging values that differ only by case.
    loadStatements.push('SET mysql_enable_remote_pushdown = false;');
  }
  const attachStatements = attachments.flatMap(({ type, target, alias }) => {
    const name = quoteDuckdbIdentifier(alias);
    const options = [...(type === null ? [] : [`TYPE ${type}`]), 'READ_ONLY', ...(target.secret ? [`SECRET ${name}`] : [])];
    const attach = `ATTACH ${quoteDuckdbString(target.path)} AS ${name} (${options.join(', ')});`;
    if (!target.secret) {
      return [attach];
    }
    const fields = Object.entries(target.secret).map(([key, value]) => `${key} ${quoteDuckdbString(value)}`);
    return [`CREATE TEMPORARY SECRET ${name} (TYPE ${type}, ${fields.join(', ')});`, attach];
  });
  return [...loadStatements, ...attachStatements];
}

export async function executeFederatedQuery(
  members: FederatedMember[],
  input: KtxSqlQueryExecutionInput,
  env: NodeJS.ProcessEnv = process.env,
): Promise<KtxSqlQueryExecutionResult> {
  const sql = limitSqlForExecution(assertReadOnlySql(input.sql, 'duckdb'), input.maxRows, 'duckdb');
  const attachStatements = buildAttachStatements(members, env);

  const instance = await DuckDBInstance.create(':memory:');
  try {
    const connection = await instance.connect();
    try {
      for (const statement of attachStatements) {
        await connection.run(statement);
      }
      await lockDuckDbQuerySettings(connection);
      const reader = await connection.runAndReadAll(sql);
      const rows = jsonSafeRows(reader);
      const headers = reader.columnNames();
      return {
        headers,
        rows,
        totalRows: rows.length,
        command: 'SELECT',
        rowCount: rows.length,
      };
    } finally {
      connection.closeSync();
    }
  } finally {
    instance.closeSync();
  }
}
