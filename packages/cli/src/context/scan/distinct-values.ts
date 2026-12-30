import type { KtxSqlDialect } from '../connections/dialects.js';
import {
  isKtxDataDictionaryCandidate,
  KTX_DATA_DICTIONARY_MAX_DISTINCT_VALUES,
  KTX_DATA_DICTIONARY_MAX_VALUE_LENGTH,
} from './data-dictionary.js';
import type { KtxEnrichedSchema } from './enrichment-types.js';
import { type KtxRelationshipDetectionBudget, mapWithBudget } from './relationship-detection-budget.js';
import {
  chunkColumns,
  columnProfile,
  type KtxRelationshipColumnProfile,
  type KtxRelationshipProfileArtifact,
  type KtxRelationshipReadOnlyExecutor,
} from './relationship-profiling.js';
import type { KtxProgressPort, KtxScanContext, KtxScanWarning, KtxTableRef } from './types.js';

interface ListKtxDistinctValuesInput {
  dialect: KtxSqlDialect;
  schema: KtxEnrichedSchema;
  profile: KtxRelationshipProfileArtifact;
  executor: KtxRelationshipReadOnlyExecutor;
  ctx: KtxScanContext;
  concurrency: number;
  budget: KtxRelationshipDetectionBudget;
  progress?: KtxProgressPort;
}

interface ListableTable {
  ref: KtxTableRef;
  columns: KtxRelationshipColumnProfile[];
}

function isListable(column: KtxRelationshipColumnProfile): boolean {
  return (
    column.rowCount > 0 &&
    column.distinctCount <= KTX_DATA_DICTIONARY_MAX_DISTINCT_VALUES &&
    (column.maxTextLength ?? 0) <= KTX_DATA_DICTIONARY_MAX_VALUE_LENGTH &&
    isKtxDataDictionaryCandidate(column.normalizedType, column.column)
  );
}

function listableTables(input: ListKtxDistinctValuesInput): ListableTable[] {
  return input.schema.tables
    .filter((table) => table.enabled)
    .map((table) => ({
      ref: table.ref,
      columns: table.columns
        .flatMap((column) => columnProfile(input.profile, table.ref, column.name) ?? [])
        .filter(isListable),
    }))
    .filter((table) => table.columns.length > 0);
}

/** Reads the whole table: the profile sees only its first rows, which miss values when a table is sorted. */
async function listColumnValues(
  input: ListKtxDistinctValuesInput,
  ref: KtxTableRef,
  columns: readonly KtxRelationshipColumnProfile[],
): Promise<void> {
  const tableSql = input.dialect.formatTableName(ref);
  const limit = KTX_DATA_DICTIONARY_MAX_DISTINCT_VALUES + 1;
  const sql = columns
    .map((column, index) => {
      const columnSql = input.dialect.quoteIdentifier(column.column);
      const valuesSql = input.dialect.generateDistinctValuesQuery(tableSql, columnSql, limit, column.nativeType);
      return `SELECT ${index} AS column_index, val FROM (${valuesSql}) AS distinct_values_${index}`;
    })
    .join(' UNION ALL ');
  const result = await input.executor.executeReadOnly(
    { connectionId: input.profile.connectionId, sql, maxRows: columns.length * limit },
    input.ctx,
  );

  const values = columns.map((): string[] => []);
  for (const [index, value] of result.rows) {
    values[Number(index)]?.push(String(value));
  }
  columns.forEach((column, index) => {
    const listed = values[index] ?? [];
    if (
      listed.length <= KTX_DATA_DICTIONARY_MAX_DISTINCT_VALUES &&
      listed.every((value) => value.length <= KTX_DATA_DICTIONARY_MAX_VALUE_LENGTH)
    ) {
      column.distinctValues = listed;
    }
  });
}

/** Sets `distinctValues` on every profiled column whose values can all be listed. */
export async function listKtxDistinctValues(input: ListKtxDistinctValuesInput): Promise<KtxScanWarning[]> {
  const tables = listableTables(input);
  const warnings: KtxScanWarning[] = [];
  const { processedCount } = await mapWithBudget({
    inputs: tables,
    concurrency: input.concurrency,
    budget: input.budget,
    onStart: async (index, total) => {
      await input.progress?.update((index + 1) / total, `Listing values of table ${index + 1}/${total}`, {
        transient: true,
      });
    },
    mapOne: async (table) => {
      try {
        for (const columns of chunkColumns(table.columns)) {
          await listColumnValues(input, table.ref, columns);
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        // A profile warning makes the next scan retry instead of reusing this result.
        input.profile.warnings.push(`value_listing_failed:${table.ref.name}:${message}`);
        warnings.push({
          code: 'statistics_failed',
          message: `Could not list this table's column values, so value search may miss some: ${message}`,
          table: table.ref.name,
          recoverable: true,
        });
      }
    },
  });
  if (processedCount < tables.length) {
    warnings.push({
      code: 'statistics_failed',
      message: `Stopped before listing the column values of ${tables.length - processedCount} tables, so value search may miss some. Raise scan.relationships.detectionBudgetMs to list them.`,
      recoverable: true,
    });
  }
  return warnings;
}
