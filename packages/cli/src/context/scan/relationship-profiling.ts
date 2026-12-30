import { KtxQueryError } from '../../errors.js';
import type { KtxSqlDialect } from '../connections/dialects.js';
import { KtxQueryDeadlineError } from '../connections/query-deadline.js';
import { isBigQueryArray } from '../connections/bigquery-types.js';
import { buildTableRef } from '../ingest/adapters/live-database/manifest.js';
import type { KtxEnrichedColumn, KtxEnrichedSchema, KtxEnrichedTable } from './enrichment-types.js';
import { type KtxRelationshipDetectionBudget, mapWithBudget } from './relationship-detection-budget.js';
import { tableRefKey } from './table-ref.js';
import type {
  KtxConnectionDriver,
  KtxProgressPort,
  KtxQueryResult,
  KtxReadOnlyQueryInput,
  KtxScanContext,
  KtxTableRef,
} from './types.js';

export interface KtxRelationshipReadOnlyExecutor {
  executeReadOnly(input: KtxReadOnlyQueryInput, ctx: KtxScanContext): Promise<KtxQueryResult>;
}

export interface KtxRelationshipColumnProfile {
  table: KtxTableRef;
  column: string;
  nativeType: string;
  normalizedType: string;
  rowCount: number;
  nullCount: number;
  distinctCount: number;
  uniquenessRatio: number;
  nullRate: number;
  sampleValues: string[];
  /** Every distinct value in the whole table. Absent when the column has too many, or could not be read. */
  distinctValues?: string[];
  minTextLength: number | null;
  maxTextLength: number | null;
}

/** @internal */
export interface KtxRelationshipTableProfile {
  table: KtxTableRef;
  rowCount: number;
  error?: string;
  /** Columns the database could not profile, although it could read the table. */
  skippedColumns?: Array<{ column: string; error: string; refused: boolean }>;
}

export interface KtxRelationshipProfileArtifact {
  connectionId: string;
  driver: KtxConnectionDriver;
  sqlAvailable: boolean;
  queryCount: number;
  tables: KtxRelationshipTableProfile[];
  columns: Record<string, KtxRelationshipColumnProfile>;
  warnings: string[];
}

interface KtxRelationshipCachedTableProfile {
  table: KtxRelationshipTableProfile;
  columns: Record<string, KtxRelationshipColumnProfile>;
  warnings: string[];
}

export interface KtxRelationshipProfileCache {
  readonly tableProfiles: Map<string, KtxRelationshipCachedTableProfile>;
}

export interface ProfileKtxRelationshipSchemaInput {
  connectionId: string;
  driver: KtxConnectionDriver;
  dialect: KtxSqlDialect | null;
  schema: KtxEnrichedSchema;
  executor: KtxRelationshipReadOnlyExecutor | null;
  ctx: KtxScanContext;
  sampleValuesPerColumn?: number;
  profileSampleRows?: number;
  profileConcurrency?: number;
  cache?: KtxRelationshipProfileCache;
  budget?: KtxRelationshipDetectionBudget;
  progress?: KtxProgressPort;
}

export function createKtxRelationshipProfileCache(): KtxRelationshipProfileCache {
  return { tableProfiles: new Map() };
}

const SAMPLE_VALUE_DELIMITER = '\u001f';

/** Columns read by one statement. Databases limit its size, and its memory grows with each column. */
const KTX_PROFILE_COLUMNS_PER_QUERY = 50;

export function chunkColumns<T>(columns: readonly T[]): T[][] {
  const chunks: T[][] = [];
  for (let start = 0; start < columns.length; start += KTX_PROFILE_COLUMNS_PER_QUERY) {
    chunks.push(columns.slice(start, start + KTX_PROFILE_COLUMNS_PER_QUERY));
  }
  return chunks;
}

function firstRow(result: KtxQueryResult): unknown[] {
  return result.rows[0] ?? [];
}

function headerIndex(result: KtxQueryResult, header: string): number {
  return result.headers.findIndex((candidate) => candidate.toLowerCase() === header.toLowerCase());
}

function valueAt(result: KtxQueryResult, row: unknown[], header: string): unknown {
  return row[headerIndex(result, header)];
}

function numberFromValue(value: unknown): number {
  if (typeof value === 'number') {
    return value;
  }
  if (typeof value === 'bigint') {
    return Number(value);
  }
  if (typeof value === 'string' && value.trim() !== '') {
    return Number(value);
  }
  return 0;
}

function nullableNumberFromValue(value: unknown): number | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value === 'number') {
    return value;
  }
  if (typeof value === 'bigint') {
    return Number(value);
  }
  if (typeof value === 'string' && value.trim() !== '') {
    return Number(value);
  }
  return null;
}

function numberAt(result: KtxQueryResult, header: string): number {
  return numberFromValue(valueAt(result, firstRow(result), header));
}

function columnKey({ catalog, db, name }: KtxTableRef, column: string): string {
  return `${buildTableRef(name, catalog, db)}.${column}`;
}

export function columnProfile(
  profiles: Pick<KtxRelationshipProfileArtifact, 'columns'>,
  table: KtxTableRef,
  column: string,
): KtxRelationshipColumnProfile | undefined {
  return profiles.columns[columnKey(table, column)];
}

export function profiledRowCount(
  profiles: Pick<KtxRelationshipProfileArtifact, 'tables'>,
  table: KtxTableRef,
): number | null {
  const key = tableRefKey(table);
  return profiles.tables.find((profile) => tableRefKey(profile.table) === key)?.rowCount ?? null;
}

function tableProfileCacheKey(input: {
  connectionId: string;
  dialect: KtxSqlDialect;
  ctx: KtxScanContext;
  table: KtxTableRef;
  sampleValuesPerColumn: number;
  profileSampleRows: number;
}): string {
  return [
    input.ctx.runId,
    input.connectionId,
    input.dialect.type,
    input.table.catalog ?? '',
    input.table.db ?? '',
    input.table.name,
    String(input.sampleValuesPerColumn),
    String(input.profileSampleRows),
  ].join('\u001e');
}

function sqlStringLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function sqlSuffix(fragment: string): string {
  return fragment ? ` ${fragment}` : '';
}

function sampledTableSql(dialect: KtxSqlDialect, tableSql: string, columnsSql: string, limit: number): string {
  const top = dialect.getTopClause(limit);
  if (top) {
    return `(SELECT ${top} ${columnsSql} FROM ${tableSql}) AS relationship_profile_sample`;
  }
  return `(SELECT ${columnsSql} FROM ${tableSql}${sqlSuffix(dialect.getLimitOffsetClause(limit))}) AS relationship_profile_sample`;
}

function sampleValuesSql(input: {
  dialect: KtxSqlDialect;
  tableSql: string;
  columnSql: string;
  limit: number;
}): string {
  const top = input.dialect.getTopClause(input.limit);
  return [
    `SELECT${top ? ` ${top}` : ''} ${input.columnSql} AS value`,
    `FROM ${input.tableSql}`,
    `WHERE ${input.columnSql} IS NOT NULL`,
    `GROUP BY ${input.columnSql}`,
    `ORDER BY COUNT(*) DESC, ${input.columnSql} ASC`,
    sqlSuffix(input.dialect.getLimitOffsetClause(input.limit)),
  ].join(' ');
}

function columnProfileSelectSql(input: {
  dialect: KtxSqlDialect;
  tableRowCountSql: string;
  profileTableSql: string;
  column: KtxEnrichedColumn;
  sampleValuesPerColumn: number;
}): string {
  const columnSql = input.dialect.quoteIdentifier(input.column.name);
  const textLengthSql = input.dialect.textLengthExpression(columnSql, input.column.nativeType);
  const samplesSql = input.dialect.getSampleValueAggregation(
    sampleValuesSql({
      dialect: input.dialect,
      tableSql: input.profileTableSql,
      columnSql,
      limit: input.sampleValuesPerColumn,
    }),
    input.column.nativeType,
  );
  return [
    'SELECT',
    `${sqlStringLiteral(input.column.name)} AS column_name,`,
    `${input.tableRowCountSql} AS table_row_count,`,
    'COUNT(*) AS row_count,',
    `SUM(CASE WHEN ${columnSql} IS NULL THEN 1 ELSE 0 END) AS null_count,`,
    `COUNT(DISTINCT ${columnSql}) AS distinct_count,`,
    `MIN(${textLengthSql}) AS min_text_length,`,
    `MAX(${textLengthSql}) AS max_text_length,`,
    `${samplesSql} AS sample_values`,
    `FROM ${input.profileTableSql}`,
  ].join(' ');
}

function splitSampleValues(value: unknown): string[] {
  if (value === null || value === undefined) {
    return [];
  }
  const text = String(value);
  if (text === '') {
    return [];
  }
  return text.split(SAMPLE_VALUE_DELIMITER).filter((item) => item !== '');
}

interface QueryTableProfileInput {
  connectionId: string;
  dialect: KtxSqlDialect;
  table: KtxEnrichedTable;
  executor: KtxRelationshipReadOnlyExecutor;
  ctx: KtxScanContext;
  sampleValuesPerColumn: number;
  profileSampleRows: number;
}

async function queryRowCount(input: QueryTableProfileInput): Promise<number> {
  const tableSql = input.dialect.formatTableName(input.table.ref);
  const result = await input.executor.executeReadOnly(
    { connectionId: input.connectionId, sql: `SELECT COUNT(*) AS row_count FROM ${tableSql}`, maxRows: 1 },
    input.ctx,
  );
  return numberAt(result, 'row_count');
}

async function queryProfileStatement(
  input: QueryTableProfileInput,
  columns: readonly KtxEnrichedColumn[],
  options: { sampleColumnsSql: string; countTableRows: boolean },
): Promise<{ tableRowCount: number; columns: Record<string, KtxRelationshipColumnProfile> }> {
  const tableSql = input.dialect.formatTableName(input.table.ref);
  const profileTableSql = sampledTableSql(input.dialect, tableSql, options.sampleColumnsSql, input.profileSampleRows);
  const sql = columns
    .map((column, index) =>
      columnProfileSelectSql({
        dialect: input.dialect,
        tableRowCountSql: options.countTableRows && index === 0 ? `(SELECT COUNT(*) FROM ${tableSql})` : '0',
        profileTableSql,
        column,
        sampleValuesPerColumn: input.sampleValuesPerColumn,
      }),
    )
    .join(' UNION ALL ');
  const result = await input.executor.executeReadOnly(
    { connectionId: input.connectionId, sql, maxRows: columns.length },
    input.ctx,
  );
  const columnsByName = new Map(columns.map((column) => [column.name, column]));
  const profiles: Record<string, KtxRelationshipColumnProfile> = {};
  let tableRowCount = 0;

  for (const row of result.rows) {
    const columnName = String(valueAt(result, row, 'column_name'));
    const column = columnsByName.get(columnName);
    if (!column) {
      continue;
    }
    const rowCount = numberFromValue(valueAt(result, row, 'row_count'));
    const nullCount = numberFromValue(valueAt(result, row, 'null_count'));
    const distinctCount = numberFromValue(valueAt(result, row, 'distinct_count'));
    tableRowCount = Math.max(tableRowCount, numberFromValue(valueAt(result, row, 'table_row_count')));
    profiles[columnKey(input.table.ref, column.name)] = {
      table: input.table.ref,
      column: column.name,
      nativeType: column.nativeType,
      normalizedType: column.normalizedType,
      rowCount,
      nullCount,
      distinctCount,
      uniquenessRatio: rowCount === 0 ? 0 : distinctCount / rowCount,
      nullRate: rowCount === 0 ? 0 : nullCount / rowCount,
      sampleValues: splitSampleValues(valueAt(result, row, 'sample_values')),
      minTextLength: nullableNumberFromValue(valueAt(result, row, 'min_text_length')),
      maxTextLength: nullableNumberFromValue(valueAt(result, row, 'max_text_length')),
    };
  }

  return { tableRowCount, columns: profiles };
}

async function queryTableProfile(input: QueryTableProfileInput): Promise<{
  table: KtxRelationshipTableProfile;
  columns: Record<string, KtxRelationshipColumnProfile>;
  queryCount: number;
}> {
  const readableColumns = input.table.columns.filter(
    (column) => !isBigQueryArray(input.dialect.type, column.nativeType),
  );
  if (readableColumns.length === 0) {
    return { table: { table: input.table.ref, rowCount: await queryRowCount(input) }, columns: {}, queryCount: 1 };
  }

  const profiles: Record<string, KtxRelationshipColumnProfile> = {};
  const skippedColumns: NonNullable<KtxRelationshipTableProfile['skippedColumns']> = [];
  let firstError: unknown;
  let rowCount: number | null = null;
  let queryCount = 0;

  const profileColumns = async (columns: readonly KtxEnrichedColumn[], sampleColumnsSql: string): Promise<void> => {
    queryCount += 1;
    const profiled = await queryProfileStatement(input, columns, { sampleColumnsSql, countTableRows: rowCount === null });
    rowCount ??= profiled.tableRowCount;
    Object.assign(profiles, profiled.columns);
  };
  const columnListSql = (columns: readonly KtxEnrichedColumn[]): string =>
    columns.map((column) => input.dialect.quoteIdentifier(column.name)).join(', ');
  // One unreadable column fails the whole statement, so halve the columns until only that one is left out.
  const profileInHalves = async (columns: readonly KtxEnrichedColumn[], error: unknown): Promise<void> => {
    if (columns.length === 1) {
      skippedColumns.push({
        column: columns[0].name,
        error: error instanceof Error ? error.message : String(error),
        refused: error instanceof KtxQueryError,
      });
      return;
    }
    const middle = Math.ceil(columns.length / 2);
    for (const half of [columns.slice(0, middle), columns.slice(middle)]) {
      try {
        await profileColumns(half, columnListSql(half));
      } catch (halfError) {
        if (halfError instanceof KtxQueryDeadlineError) {
          throw halfError;
        }
        await profileInHalves(half, halfError);
      }
    }
  };

  const chunks = chunkColumns(readableColumns);
  for (const chunk of chunks) {
    try {
      await profileColumns(chunk, chunks.length === 1 ? '*' : columnListSql(chunk));
    } catch (error) {
      if (error instanceof KtxQueryDeadlineError) {
        throw error;
      }
      firstError ??= error;
      try {
        queryCount += 1;
        rowCount = await queryRowCount(input);
      } catch {
        throw error;
      }
      await profileInHalves(chunk, error);
    }
  }
  if (skippedColumns.length === readableColumns.length) {
    throw firstError;
  }

  return {
    table: {
      table: input.table.ref,
      rowCount: rowCount ?? 0,
      ...(skippedColumns.length > 0 ? { skippedColumns } : {}),
    },
    columns: profiles,
    queryCount,
  };
}

type TableProfileResult =
  | { tableProfile: Awaited<ReturnType<typeof queryTableProfile>>; warnings: string[] }
  | { cached: KtxRelationshipCachedTableProfile; queryCount: 0 };

export async function profileKtxRelationshipSchema(
  input: ProfileKtxRelationshipSchemaInput,
): Promise<KtxRelationshipProfileArtifact> {
  if (!input.executor || !input.dialect) {
    return {
      connectionId: input.connectionId,
      driver: input.driver,
      sqlAvailable: false,
      queryCount: 0,
      tables: [],
      columns: {},
      warnings: ['read_only_sql_unavailable'],
    };
  }

  let queryTotal = 0;
  const tables: KtxRelationshipTableProfile[] = [];
  const columns: Record<string, KtxRelationshipColumnProfile> = {};
  const warnings: string[] = [];
  const executor = input.executor;
  const dialect = input.dialect;

  const enabledTables = input.schema.tables.filter((candidate) => candidate.enabled);
  const { results: tableResults } = await mapWithBudget<KtxEnrichedTable, TableProfileResult>({
    inputs: enabledTables,
    concurrency: input.profileConcurrency ?? 4,
    budget: input.budget,
    onStart: async (index, total) => {
      await input.progress?.update((index + 1) / total, `Profiling table ${index + 1}/${total}`, { transient: true });
    },
    mapOne: async (table) => {
      const sampleValuesPerColumn = input.sampleValuesPerColumn ?? 5;
      const profileSampleRows = input.profileSampleRows ?? 10000;
      const cacheKey = tableProfileCacheKey({
        connectionId: input.connectionId,
        dialect,
        ctx: input.ctx,
        table: table.ref,
        sampleValuesPerColumn,
        profileSampleRows,
      });
      const cached = input.cache?.tableProfiles.get(cacheKey);
      if (cached) {
        return { cached, queryCount: 0 };
      }

      try {
        const tableProfile = await queryTableProfile({
          connectionId: input.connectionId,
          dialect,
          table,
          executor,
          ctx: input.ctx,
          sampleValuesPerColumn,
          profileSampleRows,
        });
        const skipped = tableProfile.table.skippedColumns ?? [];
        // A profile warning makes the next scan retry; a column the database refuses would be refused again.
        const profileWarnings = skipped
          .filter(({ refused }) => !refused)
          .map(({ column, error }) => `profile_failed:${table.ref.name}.${column}:${error}`);
        input.cache?.tableProfiles.set(cacheKey, {
          table: tableProfile.table,
          columns: tableProfile.columns,
          warnings: profileWarnings,
        });
        return { tableProfile, warnings: profileWarnings };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const cachedFailure = {
          table: { table: table.ref, rowCount: 0, error: message },
          columns: {},
          warnings: [`profile_failed:${table.ref.name}:${message}`],
        };
        input.cache?.tableProfiles.set(cacheKey, cachedFailure);
        return { cached: cachedFailure, queryCount: 0 };
      }
    },
  });

  for (const result of tableResults) {
    if (!result) {
      continue;
    }
    if ('tableProfile' in result) {
      queryTotal += result.tableProfile.queryCount;
      tables.push(result.tableProfile.table);
      Object.assign(columns, result.tableProfile.columns);
      warnings.push(...result.warnings);
      continue;
    }
    tables.push(result.cached.table);
    Object.assign(columns, result.cached.columns);
    for (const warning of result.cached.warnings) {
      warnings.push(warning);
    }
  }

  return {
    connectionId: input.connectionId,
    driver: input.driver,
    sqlAvailable: true,
    queryCount: queryTotal,
    tables,
    columns,
    warnings,
  };
}
