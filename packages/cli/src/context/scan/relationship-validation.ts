import { KtxQueryError } from '../../errors.js';
import type { KtxSqlDialect } from '../connections/dialects.js';
import { type JoinKeyFormat, joinKeySql } from '../sl/join-key-format.js';
import type { KtxRelationshipEndpoint } from './enrichment-types.js';
import { applyKtxRelationshipValidationBudget, type KtxRelationshipValidationBudget } from './relationship-budget.js';
import type { KtxRelationshipDiscoveryCandidate } from './relationship-candidates.js';
import { MIN_KEY_EVIDENCE_NATS } from './relationship-composite-candidates.js';
import { type KtxRelationshipDetectionBudget, mapWithBudget } from './relationship-detection-budget.js';
import { broadestKeyFormat, keyFormatSteps, simplerKeyFormats } from './relationship-key-format.js';
import {
  columnProfile,
  type KtxRelationshipColumnProfile,
  type KtxRelationshipProfileArtifact,
  type KtxRelationshipReadOnlyExecutor,
} from './relationship-profiling.js';
import { matchedRowCountSql } from './unmatched-join-rows.js';
import type { KtxProgressPort, KtxQueryResult, KtxScanContext, KtxTableRef } from './types.js';

type KtxValidatedRelationshipStatus = 'accepted' | 'review' | 'rejected';

interface KtxRelationshipValidationSettings {
  acceptThreshold: number;
  reviewThreshold: number;
  minTargetUniqueness: number;
  minSourceCoverage: number;
  maxViolationRatio: number;
  maxUnmatchedRowRatio: number;
  maxDistinctSourceValues: number;
  concurrency: number;
  validationBudget?: KtxRelationshipValidationBudget;
}

interface KtxRelationshipValidationEvidence {
  targetUniqueness: number;
  sourceCoverage: number;
  violationCount: number;
  violationRatio: number;
  sourceNullRate: number;
  targetNullRate: number;
  childDistinct: number;
  parentDistinct: number;
  overlap: number;
  checkedValues: number;
  reasons: string[];
}

export interface KtxValidatedRelationshipDiscoveryCandidate
  extends Omit<KtxRelationshipDiscoveryCandidate, 'status'> {
  status: KtxValidatedRelationshipStatus;
  score: number;
  validation: KtxRelationshipValidationEvidence;
  keyFormat?: JoinKeyFormat;
}

const UNCHECKED_REASONS = new Set([
  'validation_unavailable',
  'profile_unavailable',
  'validation_unattempted',
  'validation_query_failed',
  'key_format_query_failed',
  'row_coverage_query_failed',
]);

/** Whether the data decided the candidate's status, rather than a check that could not run. */
export function wasKtxRelationshipChecked(candidate: { validation: { reasons: readonly string[] } }): boolean {
  return !candidate.validation.reasons.some((reason) => UNCHECKED_REASONS.has(reason));
}

export interface ValidateKtxRelationshipDiscoveryCandidatesInput {
  connectionId: string;
  dialect: KtxSqlDialect | null;
  candidates: readonly KtxRelationshipDiscoveryCandidate[];
  profiles: KtxRelationshipProfileArtifact;
  executor: KtxRelationshipReadOnlyExecutor | null;
  ctx: KtxScanContext;
  tableCount?: number;
  settings?: Partial<KtxRelationshipValidationSettings>;
  budget?: KtxRelationshipDetectionBudget;
  progress?: KtxProgressPort;
}

const DEFAULT_SETTINGS: KtxRelationshipValidationSettings = {
  acceptThreshold: 0.85,
  reviewThreshold: 0.55,
  minTargetUniqueness: 0.9,
  minSourceCoverage: 0.9,
  maxViolationRatio: 0.01,
  maxUnmatchedRowRatio: 0.05,
  maxDistinctSourceValues: 10000,
  concurrency: 4,
};

// Enough to see any character that keeps more than maxViolationRatio of the keys from matching.
const UNMATCHED_KEYS_PER_COLUMN = 1000;

function mergeSettings(
  settings: Partial<KtxRelationshipValidationSettings> | undefined,
): KtxRelationshipValidationSettings {
  return { ...DEFAULT_SETTINGS, ...settings };
}

function singleRelationshipColumn(endpointValue: KtxRelationshipEndpoint): string {
  const column = endpointValue.columns[0];
  if (!column) {
    throw new Error(`Expected relationship endpoint ${endpointValue.table.name} to contain one column`);
  }
  return column;
}

function headerIndex(result: KtxQueryResult, header: string): number {
  return result.headers.findIndex((candidate) => candidate.toLowerCase() === header.toLowerCase());
}

function firstRow(result: KtxQueryResult): unknown[] {
  return result.rows[0] ?? [];
}

function numberAt(result: KtxQueryResult, header: string): number {
  const value = firstRow(result)[headerIndex(result, header)];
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

function sqlSuffix(fragment: string): string {
  return fragment ? ` ${fragment}` : '';
}

interface KeyValuesSqlInput {
  dialect: KtxSqlDialect;
  childTable: KtxTableRef;
  childColumn: string;
  childNativeType: string;
  parentTable: KtxTableRef;
  parentColumn: string;
  maxDistinctSourceValues: number;
  keyFormat?: JoinKeyFormat;
}

/** The distinct keys of both columns, as `child_values` and `parent_values`. */
function keyValuesSql(input: KeyValuesSqlInput): string {
  const childTable = input.dialect.formatTableName(input.childTable);
  const parentTable = input.dialect.formatTableName(input.parentTable);
  const childColumn = input.dialect.quoteIdentifier(input.childColumn);
  const parentColumn = input.dialect.quoteIdentifier(input.parentColumn);
  const parentKey = joinKeySql(parentColumn, input.keyFormat);
  const limit = sqlSuffix(input.dialect.getLimitOffsetClause(input.maxDistinctSourceValues));
  const top = input.dialect.getTopClause(input.maxDistinctSourceValues);

  return [
    'WITH child_values AS (',
    `SELECT DISTINCT${top ? ` ${top}` : ''} ${joinKeySql(childColumn, input.keyFormat)} AS value FROM ${childTable} WHERE ${childColumn} IS NOT NULL${limit}`,
    '), parent_values AS (',
    `SELECT ${parentKey} AS value, 1 AS matched, COUNT(*) AS key_rows FROM ${parentTable} WHERE ${parentColumn} IS NOT NULL GROUP BY ${parentKey}`,
    ')',
  ].join(' ');
}

function buildCoverageSql(input: KeyValuesSqlInput): string {
  const keyLength = input.dialect.textLengthExpression('child_values.value', input.childNativeType);
  return [
    keyValuesSql(input),
    'SELECT',
    '(SELECT COUNT(*) FROM child_values) AS child_distinct,',
    '(SELECT COUNT(*) FROM parent_values) AS parent_distinct,',
    '(SELECT SUM(key_rows) FROM parent_values) AS parent_rows,',
    ...(input.keyFormat ? [`MAX(CASE WHEN parent_values.matched = 1 THEN ${keyLength} END) AS matched_key_length,`] : []),
    // ClickHouse fills unmatched rows with defaults instead of NULL, so a marker tells them apart.
    'SUM(CASE WHEN parent_values.matched = 1 THEN 1 ELSE 0 END) AS overlap,',
    'SUM(CASE WHEN parent_values.matched = 1 THEN 0 ELSE 1 END) AS violation_count',
    'FROM child_values',
    'LEFT JOIN parent_values ON child_values.value = parent_values.value',
  ].join(' ');
}

/** Keys that match nothing on the other side, from both columns. */
function buildUnmatchedKeysSql(input: KeyValuesSqlInput): string {
  const top = input.dialect.getTopClause(UNMATCHED_KEYS_PER_COLUMN);
  const limit = sqlSuffix(input.dialect.getLimitOffsetClause(UNMATCHED_KEYS_PER_COLUMN));
  const unmatched = (from: string, other: string) =>
    [
      `SELECT value FROM (SELECT${top ? ` ${top}` : ''} ${from}.value AS value FROM ${from}`,
      `LEFT JOIN (SELECT value, 1 AS matched FROM ${other}) AS other_values ON ${from}.value = other_values.value`,
      // ClickHouse fills unmatched rows with defaults instead of NULL.
      `WHERE COALESCE(other_values.matched, 0) = 0${limit}) AS unmatched_${from}`,
    ].join(' ');
  return [
    keyValuesSql(input),
    unmatched('child_values', 'parent_values'),
    'UNION ALL',
    unmatched('parent_values', 'child_values'),
  ].join(' ');
}

interface KeyCoverage {
  childDistinct: number;
  parentDistinct: number;
  parentRows: number;
  overlap: number;
  violationCount: number;
  sourceCoverage: number;
  violationRatio: number;
  matchedKeyLength: number;
}

function keyCoverage(result: KtxQueryResult): KeyCoverage {
  const childDistinct = numberAt(result, 'child_distinct');
  const overlap = numberAt(result, 'overlap');
  const violationCount = numberAt(result, 'violation_count');
  return {
    childDistinct,
    parentDistinct: numberAt(result, 'parent_distinct'),
    parentRows: numberAt(result, 'parent_rows'),
    overlap,
    violationCount,
    sourceCoverage: childDistinct === 0 ? 0 : overlap / childDistinct,
    violationRatio: childDistinct === 0 ? 1 : violationCount / childDistinct,
    matchedKeyLength: numberAt(result, 'matched_key_length'),
  };
}

function isCovered(coverage: KeyCoverage, settings: KtxRelationshipValidationSettings): boolean {
  return (
    coverage.sourceCoverage >= settings.minSourceCoverage && coverage.violationRatio <= settings.maxViolationRatio
  );
}

// UUID types are excluded because the database already compares them by value.
function holdsText(dialect: KtxSqlDialect, profile: KtxRelationshipColumnProfile): boolean {
  return dialect.mapToDimensionType(profile.nativeType) === 'string' && !/uuid|uniqueidentifier/iu.test(profile.nativeType);
}

// A partly matching name, such as customer_id for old_customers, often points to a copy or to unrelated IDs.
function namesTargetTable(candidate: KtxRelationshipDiscoveryCandidate): boolean {
  const { reasons } = candidate.evidence;
  return reasons.includes('normalized_table_name') || reasons.includes('self_reference');
}

/** The share of the child's rows with a key that the parent doesn't have. */
async function unmatchedRowRatio(input: {
  query: (sql: string, maxRows: number) => Promise<KtxQueryResult>;
  dialect: KtxSqlDialect;
  candidate: KtxRelationshipDiscoveryCandidate;
}): Promise<number> {
  const { dialect, candidate } = input;
  const childTable = dialect.formatTableName(candidate.from.table);
  const childColumn = dialect.quoteIdentifier(singleRelationshipColumn(candidate.from));
  const result = await input.query(
    [
      `SELECT (SELECT COUNT(${childColumn}) FROM ${childTable}) AS key_rows,`,
      `(${matchedRowCountSql(dialect, candidate.from, candidate.to)}) AS matched_rows`,
    ].join(' '),
    1,
  );
  const keyRows = numberAt(result, 'key_rows');
  return keyRows === 0 ? 1 : (keyRows - numberAt(result, 'matched_rows')) / keyRows;
}

interface FormattedKeyMatch {
  keyFormat: JoinKeyFormat;
  coverage: KeyCoverage;
  /** Short keys can match by chance once their formatting is gone. */
  weakEvidence: boolean;
}

/**
 * Looks for the smallest rewrite of both columns under which the child's keys are found in the parent.
 * It may not merge two parent keys, because the join would then repeat child rows.
 */
async function findKeyFormat(input: {
  query: (sql: string, maxRows: number) => Promise<KtxQueryResult>;
  keys: KeyValuesSqlInput;
  exactParentDistinct: number;
  settings: KtxRelationshipValidationSettings;
}): Promise<FormattedKeyMatch | null> {
  const unmatched = await input.query(buildUnmatchedKeysSql(input.keys), 2 * UNMATCHED_KEYS_PER_COLUMN);
  const broadest = broadestKeyFormat(unmatched.rows.map((row) => String(row[0])));
  const matches: Array<Omit<FormattedKeyMatch, 'weakEvidence'>> = [];
  const seen = new Set<string>();
  const pending = broadest ? [broadest] : [];
  for (let keyFormat = pending.shift(); keyFormat; keyFormat = pending.shift()) {
    const coverage = keyCoverage(await input.query(buildCoverageSql({ ...input.keys, keyFormat }), 1));
    if (!isCovered(coverage, input.settings)) {
      // Leaving out more steps can only match fewer keys.
      continue;
    }
    if (coverage.parentDistinct === input.exactParentDistinct) {
      matches.push({ keyFormat, coverage });
    }
    for (const simpler of simplerKeyFormats(keyFormat)) {
      const key = JSON.stringify(simpler);
      if (!seen.has(key)) {
        seen.add(key);
        pending.push(simpler);
      }
    }
  }

  // Without merged parents, the overlap counts the parents reached. A rewrite that reaches fewer merged child keys.
  const [best] = matches.sort(
    (left, right) =>
      right.coverage.overlap - left.coverage.overlap ||
      left.coverage.violationRatio - right.coverage.violationRatio ||
      keyFormatSteps(left.keyFormat) - keyFormatSteps(right.keyFormat),
  );
  if (!best) {
    return null;
  }
  // Counts only digits, so a key with letters is stronger evidence than this says.
  const { childDistinct, parentDistinct, matchedKeyLength } = best.coverage;
  const evidenceNats = childDistinct * (matchedKeyLength * Math.LN10 - Math.log(parentDistinct));
  return { ...best, weakEvidence: evidenceNats < MIN_KEY_EVIDENCE_NATS };
}

function score(input: {
  candidateConfidence: number;
  targetUniqueness: number;
  sourceCoverage: number;
  violationRatio: number;
}): number {
  const violationScore = Math.max(0, 1 - input.violationRatio);
  return Number(
    Math.min(
      1,
      0.2 * input.candidateConfidence +
        0.3 * input.targetUniqueness +
        0.4 * input.sourceCoverage +
        0.1 * violationScore,
    ).toFixed(3),
  );
}

function statusFor(input: {
  score: number;
  reasons: readonly string[];
  settings: KtxRelationshipValidationSettings;
}): KtxValidatedRelationshipStatus {
  if (
    input.reasons.includes('low_target_uniqueness') ||
    input.reasons.includes('low_source_coverage') ||
    input.reasons.includes('excessive_violations')
  ) {
    return 'rejected';
  }
  if (
    input.score >= input.settings.acceptThreshold &&
    !input.reasons.includes('weak_key_evidence') &&
    !input.reasons.includes('repeated_target_keys')
  ) {
    return 'accepted';
  }
  if (input.score >= input.settings.reviewThreshold) {
    return 'review';
  }
  return 'rejected';
}

function reviewWithoutValidation(
  candidate: KtxRelationshipDiscoveryCandidate,
  profiles: KtxRelationshipProfileArtifact,
  reason: 'validation_unavailable' | 'profile_unavailable' | 'validation_unattempted' | 'validation_query_failed',
): KtxValidatedRelationshipDiscoveryCandidate {
  const sourceColumn = singleRelationshipColumn(candidate.from);
  const targetColumn = singleRelationshipColumn(candidate.to);
  const sourceProfile = columnProfile(profiles, candidate.from.table, sourceColumn);
  const targetProfile = columnProfile(profiles, candidate.to.table, targetColumn);

  return {
    ...candidate,
    status: 'review',
    score: Number((candidate.confidence * 0.6).toFixed(3)),
    validation: {
      targetUniqueness: targetProfile?.uniquenessRatio ?? 0,
      sourceCoverage: 0,
      violationCount: 0,
      violationRatio: 1,
      sourceNullRate: sourceProfile?.nullRate ?? 0,
      targetNullRate: targetProfile?.nullRate ?? 0,
      childDistinct: sourceProfile?.distinctCount ?? 0,
      parentDistinct: targetProfile?.distinctCount ?? 0,
      overlap: 0,
      checkedValues: 0,
      reasons: [reason],
    },
  };
}

export async function validateKtxRelationshipDiscoveryCandidates(
  input: ValidateKtxRelationshipDiscoveryCandidatesInput,
): Promise<KtxValidatedRelationshipDiscoveryCandidate[]> {
  const settings = mergeSettings(input.settings);
  if (!input.executor || !input.profiles.sqlAvailable || !input.dialect) {
    return input.candidates.map((candidate) =>
      reviewWithoutValidation(candidate, input.profiles, 'validation_unavailable'),
    );
  }

  const executor = input.executor;
  const dialect = input.dialect;

  async function validateCandidate(
    candidate: KtxRelationshipDiscoveryCandidate,
  ): Promise<KtxValidatedRelationshipDiscoveryCandidate> {
    const sourceColumn = singleRelationshipColumn(candidate.from);
    const targetColumn = singleRelationshipColumn(candidate.to);
    const sourceProfile = columnProfile(input.profiles, candidate.from.table, sourceColumn);
    const targetProfile = columnProfile(input.profiles, candidate.to.table, targetColumn);
    if (!sourceProfile || !targetProfile) {
      return reviewWithoutValidation(candidate, input.profiles, 'profile_unavailable');
    }

    const query = (sql: string, maxRows: number) =>
      executor.executeReadOnly({ connectionId: input.connectionId, sql, maxRows }, input.ctx);
    const keys: KeyValuesSqlInput = {
      dialect,
      childTable: candidate.from.table,
      childColumn: sourceColumn,
      childNativeType: sourceProfile.nativeType,
      parentTable: candidate.to.table,
      parentColumn: targetColumn,
      maxDistinctSourceValues: settings.maxDistinctSourceValues,
    };
    const skipOnQueryError = (error: unknown): void => {
      if (!(error instanceof KtxQueryError)) {
        throw error;
      }
      input.ctx.logger?.warn(
        `relationship validation query skipped for ${candidate.from.table.name}.${sourceColumn} -> ${candidate.to.table.name}.${targetColumn}: ${error.message}`,
      );
    };

    let coverage: KeyCoverage;
    try {
      coverage = keyCoverage(await query(buildCoverageSql(keys), 1));
    } catch (error) {
      // A bounded-query timeout (or other query rejection) on this one coverage
      // probe is best-effort: skip the candidate to review rather than aborting
      // the whole validation pass.
      skipOnQueryError(error);
      return reviewWithoutValidation(candidate, input.profiles, 'validation_query_failed');
    }

    // Profiles can cover only a sample, where a key that repeats further on still looks unique.
    const targetUniqueness = Math.min(
      targetProfile.uniquenessRatio,
      coverage.parentRows === 0 ? 0 : coverage.parentDistinct / coverage.parentRows,
    );
    const targetRepeats = coverage.parentRows > coverage.parentDistinct;
    const reasons: string[] = [];
    let match: FormattedKeyMatch | null = null;
    if (
      coverage.childDistinct > 0 &&
      coverage.parentDistinct > 0 &&
      !isCovered(coverage, settings) &&
      targetUniqueness >= settings.minTargetUniqueness &&
      holdsText(dialect, sourceProfile) &&
      holdsText(dialect, targetProfile)
    ) {
      try {
        match = await findKeyFormat({ query, keys, exactParentDistinct: coverage.parentDistinct, settings });
      } catch (error) {
        skipOnQueryError(error);
        reasons.push('key_format_query_failed');
      }
    }
    if (match) {
      coverage = match.coverage;
      reasons.push('matched_ignoring_key_format');
    }
    const { childDistinct, parentDistinct, overlap, violationCount, sourceCoverage, violationRatio } = coverage;

    if (targetUniqueness < settings.minTargetUniqueness) {
      reasons.push('low_target_uniqueness');
    }
    if (targetRepeats) {
      reasons.push('repeated_target_keys');
    }
    if (match?.weakEvidence) {
      reasons.push('weak_key_evidence');
    }
    if (sourceCoverage < settings.minSourceCoverage) {
      reasons.push('low_source_coverage');
    }
    // A few child rows can hold many of the keys the parent lacks, such as those of deleted customers.
    let fewUnmatchedRows = false;
    if (
      violationRatio > settings.maxViolationRatio &&
      sourceCoverage >= settings.minSourceCoverage &&
      targetUniqueness >= settings.minTargetUniqueness &&
      !targetRepeats &&
      namesTargetTable(candidate)
    ) {
      try {
        fewUnmatchedRows = (await unmatchedRowRatio({ query, dialect, candidate })) <= settings.maxUnmatchedRowRatio;
      } catch (error) {
        skipOnQueryError(error);
        reasons.push('row_coverage_query_failed');
      }
    }
    if (fewUnmatchedRows) {
      reasons.push('few_unmatched_rows');
    } else if (violationRatio > settings.maxViolationRatio) {
      reasons.push('excessive_violations');
    }
    if (
      targetUniqueness >= settings.minTargetUniqueness &&
      !targetRepeats &&
      (fewUnmatchedRows || isCovered(coverage, settings)) &&
      !match?.weakEvidence
    ) {
      reasons.push('validation_passed');
    }

    const candidateScore = score({
      candidateConfidence: candidate.confidence,
      targetUniqueness,
      sourceCoverage,
      violationRatio,
    });
    const candidateStatus = statusFor({ score: candidateScore, reasons, settings });
    if (candidate.source === 'llm_proposal' && candidateStatus === 'rejected') {
      reasons.push('llm_proposed_but_validation_failed');
    }
    return {
      ...candidate,
      status: candidateStatus,
      score: candidateScore,
      validation: {
        targetUniqueness,
        sourceCoverage,
        violationCount,
        violationRatio,
        sourceNullRate: sourceProfile.nullRate,
        targetNullRate: targetProfile.nullRate,
        childDistinct,
        parentDistinct,
        overlap,
        checkedValues: childDistinct,
        reasons,
      },
      ...(match ? { keyFormat: match.keyFormat } : {}),
    };
  }

  const budgeted = applyKtxRelationshipValidationBudget({
    candidates: input.candidates,
    tableCount: input.tableCount ?? 0,
    budget: settings.validationBudget,
    score: (candidate) => candidate.confidence,
  });
  const { results: validated } = await mapWithBudget({
    inputs: budgeted.toValidate,
    concurrency: settings.concurrency,
    budget: input.budget,
    onStart: async (index, total) => {
      await input.progress?.update((index + 1) / total, `Validating candidate ${index + 1}/${total}`, {
        transient: true,
      });
    },
    mapOne: (entry) => validateCandidate(entry.candidate),
  });
  const byOriginalIndex = new Map<number, KtxValidatedRelationshipDiscoveryCandidate>();
  for (let index = 0; index < budgeted.toValidate.length; index += 1) {
    const entry = budgeted.toValidate[index];
    if (!entry) {
      continue;
    }
    // A candidate left unvalidated by the wall-clock budget degrades to the
    // same review status as one deferred by the validation count budget.
    byOriginalIndex.set(
      entry.originalIndex,
      validated[index] ?? reviewWithoutValidation(entry.candidate, input.profiles, 'validation_unattempted'),
    );
  }
  for (const entry of budgeted.deferred) {
    byOriginalIndex.set(
      entry.originalIndex,
      reviewWithoutValidation(entry.candidate, input.profiles, 'validation_unattempted'),
    );
  }

  return input.candidates.map((_, index) => {
    const candidate = byOriginalIndex.get(index);
    if (!candidate) {
      throw new Error(`Missing relationship validation result for candidate at index ${index}`);
    }
    return candidate;
  });
}
