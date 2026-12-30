import type { KtxSqlDialect } from '../connections/dialects.js';
import { type JoinKeyFormat, joinKeySql } from '../sl/join-key-format.js';
import type { KtxEnrichedRelationship, KtxRelationshipEndpoint } from './enrichment-types.js';
import { type KtxRelationshipDetectionBudget, mapWithBudget } from './relationship-detection-budget.js';
import type { KtxRelationshipProfileArtifact, KtxRelationshipReadOnlyExecutor } from './relationship-profiling.js';
import type { KtxProgressPort, KtxScanContext, KtxScanWarning } from './types.js';

interface MeasureKtxUnmatchedJoinRowsInput {
  connectionId: string;
  dialect: KtxSqlDialect;
  relationships: readonly KtxEnrichedRelationship[];
  profile: Pick<KtxRelationshipProfileArtifact, 'warnings'>;
  executor: KtxRelationshipReadOnlyExecutor;
  ctx: KtxScanContext;
  concurrency: number;
  budget: KtxRelationshipDetectionBudget;
  progress?: KtxProgressPort;
}

/** Counts the rows of one side of the join that match a row on the other side. */
export function matchedRowCountSql(
  dialect: KtxSqlDialect,
  table: KtxRelationshipEndpoint,
  other: KtxRelationshipEndpoint,
  keyFormat?: JoinKeyFormat,
): string {
  const otherSql = dialect.formatTableName(other.table);
  const keys = table.columns.map((column) => joinKeySql(`t.${dialect.quoteIdentifier(column)}`, keyFormat));
  const otherKeys = other.columns.map((column) => joinKeySql(dialect.quoteIdentifier(column), keyFormat));
  // IN is several times faster than a join on distinct keys, but SQL Server accepts only one column in it.
  const matched =
    keys.length === 1
      ? `WHERE ${keys[0]} IN (SELECT ${otherKeys[0]} FROM ${otherSql})`
      : [
          `INNER JOIN (SELECT DISTINCT ${otherKeys.map((key, index) => `${key} AS k${index}`).join(', ')} FROM ${otherSql}) AS other_keys`,
          `ON ${keys.map((key, index) => `${key} = other_keys.k${index}`).join(' AND ')}`,
        ].join(' ');
  return `SELECT COUNT(*) FROM ${dialect.formatTableName(table.table)} AS t ${matched}`;
}

function sideRowsSql(
  dialect: KtxSqlDialect,
  side: number,
  table: KtxRelationshipEndpoint,
  other: KtxRelationshipEndpoint,
  keyFormat: JoinKeyFormat | undefined,
): string {
  return [
    `SELECT ${side} AS side,`,
    `(SELECT COUNT(*) FROM ${dialect.formatTableName(table.table)}) AS all_rows,`,
    `(${matchedRowCountSql(dialect, table, other, keyFormat)}) AS matched_rows`,
  ].join(' ');
}

/** Rounds to three decimals, but gives 0 and 1 only when no row or every row is unmatched. */
function rowShare(unmatchedRows: number, allRows: number): number {
  const share = unmatchedRows / allRows;
  return share === 0 || share === 1 ? share : Math.min(0.999, Math.max(0.001, Number(share.toFixed(3))));
}

async function measure(
  input: MeasureKtxUnmatchedJoinRowsInput,
  relationship: KtxEnrichedRelationship,
): Promise<KtxEnrichedRelationship> {
  const { from, to, keyFormat } = relationship;
  const sql = [
    sideRowsSql(input.dialect, 0, from, to, keyFormat),
    sideRowsSql(input.dialect, 1, to, from, keyFormat),
  ].join(' UNION ALL ');
  const result = await input.executor.executeReadOnly({ connectionId: input.connectionId, sql, maxRows: 2 }, input.ctx);
  const shareOf = (side: number): number | null => {
    const [, allRows, matchedRows] = result.rows.find((row) => Number(row[0]) === side) ?? [];
    return Number(allRows) > 0 ? rowShare(Number(allRows) - Number(matchedRows), Number(allRows)) : null;
  };
  return { ...relationship, unmatchedRowShare: { from: shareOf(0), to: shareOf(1) } };
}

/** Sets `unmatchedRowShare` on every relationship that can be measured. Reads the key columns of whole tables. */
export async function measureKtxUnmatchedJoinRows(
  input: MeasureKtxUnmatchedJoinRowsInput,
): Promise<{ relationships: KtxEnrichedRelationship[]; warnings: KtxScanWarning[] }> {
  const warnings: KtxScanWarning[] = [];
  const total = input.relationships.length;
  const { results, processedCount } = await mapWithBudget({
    inputs: input.relationships,
    concurrency: input.concurrency,
    budget: input.budget,
    onStart: async (index) => {
      await input.progress?.update((index + 1) / total, `Counting unmatched rows of join ${index + 1}/${total}`, {
        transient: true,
      });
    },
    mapOne: async (relationship) => {
      try {
        return await measure(input, relationship);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        // A profile warning makes the next scan retry instead of reusing this result.
        input.profile.warnings.push(`unmatched_rows_failed:${relationship.id}:${message}`);
        warnings.push({
          code: 'statistics_failed',
          message: `Could not count the unmatched rows of this table's join to ${relationship.to.table.name}: ${message}`,
          table: relationship.from.table.name,
          recoverable: true,
        });
        return relationship;
      }
    },
  });
  if (processedCount < total) {
    warnings.push({
      code: 'statistics_failed',
      message: `Stopped before counting the unmatched rows of ${total - processedCount} joins. Raise scan.relationships.detectionBudgetMs to count them.`,
      recoverable: true,
    });
  }
  return {
    relationships: input.relationships.map((relationship, index) => results[index] ?? relationship),
    warnings,
  };
}
