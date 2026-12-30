import type { KtxSqlDialect } from '../connections/dialects.js';
import { incompatibleBigQueryKeyTypes } from '../connections/bigquery-types.js';
import type { KtxEnrichedColumn, KtxEnrichedSchema, KtxEnrichedTable, KtxRelationshipType } from './enrichment-types.js';
import type { KtxRelationshipDetectionBudget } from './relationship-detection-budget.js';
import type {
  KtxRelationshipColumnProfile,
  KtxRelationshipProfileArtifact,
  KtxRelationshipReadOnlyExecutor,
} from './relationship-profiling.js';
import type { KtxProgressPort, KtxQueryResult, KtxScanContext, KtxTableRef } from './types.js';

type KtxCompositeRelationshipStatus = 'accepted' | 'review' | 'rejected';

interface KtxCompositeRelationshipTupleEndpoint {
  tableId: string;
  columnIds: string[];
  table: KtxTableRef;
  columns: string[];
}

export interface KtxCompositePrimaryKeyCandidate {
  id: string;
  tableId: string;
  table: KtxTableRef;
  columns: string[];
  columnIds: string[];
  score: number;
  status: KtxCompositeRelationshipStatus;
  evidence: {
    rowCount: number;
    distinctCount: number;
    uniquenessRatio: number;
    nullRate: number;
    reasons: string[];
  };
}

interface KtxCompositeRelationshipValidationEvidence {
  targetUniqueness: number;
  sourceCoverage: number;
  violationCount: number;
  violationRatio: number;
  childDistinct: number;
  parentDistinct: number;
  overlap: number;
  reasons: string[];
}

export interface KtxCompositeRelationshipCandidate {
  id: string;
  from: KtxCompositeRelationshipTupleEndpoint;
  to: KtxCompositeRelationshipTupleEndpoint;
  relationshipType: KtxRelationshipType;
  confidence: number;
  status: KtxCompositeRelationshipStatus;
  source: 'composite_profile_match';
  validation: KtxCompositeRelationshipValidationEvidence;
}

export interface DiscoverKtxCompositeRelationshipsInput {
  connectionId: string;
  dialect: KtxSqlDialect;
  schema: KtxEnrichedSchema;
  profiles: KtxRelationshipProfileArtifact;
  executor: KtxRelationshipReadOnlyExecutor | null;
  ctx: KtxScanContext;
  budget?: KtxRelationshipDetectionBudget;
  progress?: KtxProgressPort;
}

export interface DiscoverKtxCompositeRelationshipsResult {
  primaryKeys: KtxCompositePrimaryKeyCandidate[];
  relationships: KtxCompositeRelationshipCandidate[];
  queryCount: number;
  warnings: string[];
}

const KEY_NAME_PARTS = new Set(['id', 'key', 'code', 'number', 'num', 'line', 'warehouse', 'account', 'order']);
const MIN_PRIMARY_KEY_UNIQUENESS = 0.98;
const MAX_KEY_COLUMN_NULL_RATE = 0.02;
const MIN_SOURCE_COVERAGE = 0.9;
const MAX_VIOLATION_RATIO = 0.01;
// Below this, the match has more than a 1 in 150 (e^-5) chance of being a coincidence.
export const MIN_KEY_EVIDENCE_NATS = 5;
const MAX_KEYS_PER_TABLE_PAIR = 3;

function enabledTables(schema: KtxEnrichedSchema): KtxEnrichedTable[] {
  return schema.tables.filter((table) => table.enabled);
}

function tableRowCount(profiles: KtxRelationshipProfileArtifact, table: KtxTableRef): number {
  return (
    profiles.tables.find(
      (item) => item.table.name === table.name && item.table.db === table.db && item.table.catalog === table.catalog,
    )?.rowCount ?? 0
  );
}

function profileKey(tableName: string, columnName: string): string {
  return `${tableName}.${columnName}`;
}

function profileNullRate(profiles: KtxRelationshipProfileArtifact, tableName: string, columnName: string): number {
  return profiles.columns[profileKey(tableName, columnName)]?.nullRate ?? 1;
}

function normalizedColumnName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '_')
    .replace(/^_+|_+$/gu, '');
}

function hasKeyName(column: KtxEnrichedColumn): boolean {
  return normalizedColumnName(column.name)
    .split('_')
    .some((part) => KEY_NAME_PARTS.has(part));
}

function isMeasurement(column: KtxEnrichedColumn, profile: KtxRelationshipColumnProfile): boolean {
  return column.dimensionType === 'number' && profile.sampleValues.some((value) => !Number.isInteger(Number(value)));
}

function candidateKeyColumns(table: KtxEnrichedTable, profiles: KtxRelationshipProfileArtifact): KtxEnrichedColumn[] {
  return table.columns.filter((column) => {
    const profile = profiles.columns[profileKey(table.ref.name, column.name)];
    return (
      profile !== undefined && profile.nullRate <= MAX_KEY_COLUMN_NULL_RATE && !isMeasurement(column, profile)
    );
  });
}

function tupleKey(tableName: string, columns: readonly string[]): string {
  return `${tableName}.(${columns.join(',')})`;
}

function relationshipKey(input: {
  fromTable: string;
  fromColumns: readonly string[];
  toTable: string;
  toColumns: readonly string[];
}): string {
  return `${tupleKey(input.fromTable, input.fromColumns)}->${tupleKey(input.toTable, input.toColumns)}`;
}

function tupleEndpoint(table: KtxEnrichedTable, columns: readonly KtxEnrichedColumn[]): KtxCompositeRelationshipTupleEndpoint {
  return {
    tableId: table.id,
    columnIds: columns.map((column) => column.id),
    table: table.ref,
    columns: columns.map((column) => column.name),
  };
}

function row(result: KtxQueryResult): unknown[] {
  return result.rows[0] ?? [];
}

function numberAt(result: KtxQueryResult, header: string): number {
  const index = result.headers.findIndex((candidate) => candidate.toLowerCase() === header.toLowerCase());
  const value = row(result)[index];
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

function aliasedTupleSelect(dialect: KtxSqlDialect, columns: readonly string[]): string {
  return columns.map((column, index) => `${dialect.quoteIdentifier(column)} AS c${index}`).join(', ');
}

function nonNullPredicate(dialect: KtxSqlDialect, columns: readonly string[]): string {
  return columns.map((column) => `${dialect.quoteIdentifier(column)} IS NOT NULL`).join(' AND ');
}

function tupleEquality(columns: number): string {
  return Array.from({ length: columns }, (_, index) => `child_values.c${index} = parent_values.c${index}`).join(
    ' AND ',
  );
}

// Counts NULL as a value, so that adding a column can never lower the count.
function buildTupleDistinctSql(input: {
  dialect: KtxSqlDialect;
  table: KtxTableRef;
  columns: readonly string[];
}): string {
  const tableSql = input.dialect.formatTableName(input.table);
  return [
    'WITH tuple_values AS (',
    `SELECT DISTINCT ${aliasedTupleSelect(input.dialect, input.columns)} FROM ${tableSql}`,
    ')',
    'SELECT COUNT(*) AS distinct_count FROM tuple_values',
  ].join(' ');
}

function buildCompositeCoverageSql(input: {
  dialect: KtxSqlDialect;
  childTable: KtxTableRef;
  childColumns: readonly string[];
  parentTable: KtxTableRef;
  parentColumns: readonly string[];
  maxDistinctSourceValues: number;
}): string {
  const childTableSql = input.dialect.formatTableName(input.childTable);
  const parentTableSql = input.dialect.formatTableName(input.parentTable);
  const top = input.dialect.getTopClause(input.maxDistinctSourceValues);
  const limit = sqlSuffix(input.dialect.getLimitOffsetClause(input.maxDistinctSourceValues));
  return [
    'WITH child_values AS (',
    `SELECT DISTINCT${top ? ` ${top}` : ''} ${aliasedTupleSelect(input.dialect, input.childColumns)} FROM ${childTableSql}`,
    `WHERE ${nonNullPredicate(input.dialect, input.childColumns)}${limit}`,
    '), parent_values AS (',
    `SELECT ${aliasedTupleSelect(input.dialect, input.parentColumns)}, 1 AS matched, COUNT(*) AS key_rows FROM ${parentTableSql}`,
    `WHERE ${nonNullPredicate(input.dialect, input.parentColumns)}`,
    `GROUP BY ${input.parentColumns.map((column) => input.dialect.quoteIdentifier(column)).join(', ')}`,
    ')',
    'SELECT',
    '(SELECT COUNT(*) FROM child_values) AS child_distinct,',
    '(SELECT COUNT(*) FROM parent_values) AS parent_distinct,',
    '(SELECT SUM(key_rows) FROM parent_values) AS parent_rows,',
    ...input.parentColumns.map((_, index) => `(SELECT COUNT(DISTINCT c${index}) FROM parent_values) AS parent_c${index}_distinct,`),
    // ClickHouse fills unmatched rows with defaults instead of NULL, so a marker tells them apart.
    'SUM(CASE WHEN parent_values.matched = 1 THEN 1 ELSE 0 END) AS overlap,',
    'SUM(CASE WHEN parent_values.matched = 1 THEN 0 ELSE 1 END) AS violation_count',
    'FROM child_values',
    `LEFT JOIN parent_values ON ${tupleEquality(input.childColumns.length)}`,
  ].join(' ');
}

function compatibleKeyColumns(dialect: KtxSqlDialect, source: KtxEnrichedColumn, target: KtxEnrichedColumn): boolean {
  return (
    source.dimensionType === target.dimensionType &&
    (target.dimensionType !== 'time' || source.normalizedType === target.normalizedType) &&
    !incompatibleBigQueryKeyTypes(dialect.type, source.nativeType, target.nativeType)
  );
}

interface SharedColumns {
  sourceTable: KtxEnrichedTable;
  columns: KtxEnrichedColumn[];
}

/** For each other table, the target's candidate key columns that it also has, fewest first. */
function columnsSharedWithOtherTables(input: {
  dialect: KtxSqlDialect;
  target: KtxEnrichedTable;
  tables: readonly KtxEnrichedTable[];
  profiles: KtxRelationshipProfileArtifact;
}): SharedColumns[] {
  const candidates = candidateKeyColumns(input.target, input.profiles);
  return input.tables
    .filter((table) => table.id !== input.target.id)
    .map((sourceTable) => {
      const sourceColumns = columnsByName(sourceTable);
      const columns = candidates.filter((target) => {
        const source = sourceColumns.get(target.name);
        return source !== undefined && compatibleKeyColumns(input.dialect, source, target);
      });
      return { sourceTable, columns };
    })
    .filter((shared) => shared.columns.length >= 2)
    .sort((left, right) => left.columns.length - right.columns.length);
}

function includesAll(columns: readonly KtxEnrichedColumn[], subset: readonly KtxEnrichedColumn[]): boolean {
  return subset.every((column) => columns.includes(column));
}

class CompositeKeyProbe {
  queryCount = 0;
  readonly rowCount: number;
  private readonly distinctCounts = new Map<string, number>();
  private readonly keys: KtxEnrichedColumn[][] = [];
  private readonly nonUnique: KtxEnrichedColumn[][] = [];

  constructor(
    private readonly table: KtxEnrichedTable,
    private readonly input: DiscoverKtxCompositeRelationshipsInput & { executor: KtxRelationshipReadOnlyExecutor },
  ) {
    this.rowCount = tableRowCount(input.profiles, table.ref);
  }

  async distinctCount(columns: readonly KtxEnrichedColumn[]): Promise<number> {
    const names = this.table.columns.filter((column) => columns.includes(column)).map((column) => column.name);
    const cacheKey = JSON.stringify(names);
    const cached = this.distinctCounts.get(cacheKey);
    if (cached !== undefined) {
      return cached;
    }
    const result = await this.input.executor.executeReadOnly(
      {
        connectionId: this.input.connectionId,
        sql: buildTupleDistinctSql({ dialect: this.input.dialect, table: this.table.ref, columns: names }),
        maxRows: 1,
      },
      this.input.ctx,
    );
    this.queryCount += 1;
    const count = numberAt(result, 'distinct_count');
    this.distinctCounts.set(cacheKey, count);
    return count;
  }

  async isUnique(columns: readonly KtxEnrichedColumn[]): Promise<boolean> {
    if (this.nonUnique.some((known) => includesAll(known, columns))) {
      return false;
    }
    const unique = (await this.distinctCount(columns)) / this.rowCount >= MIN_PRIMARY_KEY_UNIQUENESS;
    if (!unique) {
      this.nonUnique.push([...columns]);
    }
    return unique;
  }

  /** Profiles can cover only a sample, where a column that repeats further on still looks unique. */
  async hasSingleColumnKey(): Promise<boolean> {
    for (const [index, column] of this.table.columns.entries()) {
      const profile = this.input.profiles.columns[profileKey(this.table.ref.name, column.name)];
      const plausible =
        profile !== undefined &&
        column.dimensionType !== 'time' &&
        (index === 0 || hasKeyName(column)) &&
        !isMeasurement(column, profile) &&
        profile.nullRate <= MAX_KEY_COLUMN_NULL_RATE &&
        profile.uniquenessRatio >= MIN_PRIMARY_KEY_UNIQUENESS;
      if (plausible && (profile.rowCount >= this.rowCount || (await this.isUnique([column])))) {
        return true;
      }
    }
    return false;
  }

  /** The smallest key within the given columns, or null when they do not identify a row. */
  async findKey(columns: readonly KtxEnrichedColumn[]): Promise<KtxEnrichedColumn[] | null> {
    const known = this.keys.find((key) => includesAll(columns, key));
    if (known) {
      return known;
    }
    if (!(await this.isUnique(columns))) {
      return null;
    }
    const key = await this.minimize(columns);
    this.keys.push(key);
    return key;
  }

  /** Drops every column that adds no distinct rows, in O(key width * log(columns)) queries. */
  private async minimize(columns: readonly KtxEnrichedColumn[]): Promise<KtxEnrichedColumn[]> {
    const required = await this.distinctCount(columns);
    const kept: KtxEnrichedColumn[] = [];
    let rest = this.leastKeyLikeFirst(columns);
    while (rest.length > 0) {
      let droppable = 0;
      let tooMany = rest.length + 1;
      while (tooMany - droppable > 1) {
        const middle = Math.floor((droppable + tooMany) / 2);
        const remaining = [...kept, ...rest.slice(middle)];
        if (remaining.length > 0 && (await this.distinctCount(remaining)) >= required) {
          droppable = middle;
        } else {
          tooMany = middle;
        }
      }
      kept.push(...rest.slice(droppable, droppable + 1));
      rest = rest.slice(droppable + 1);
    }
    return this.table.columns.filter((column) => kept.includes(column));
  }

  // A column with many distinct values can make a tuple unique by accident, so those go first.
  private leastKeyLikeFirst(columns: readonly KtxEnrichedColumn[]): KtxEnrichedColumn[] {
    const distinct = (column: KtxEnrichedColumn): number =>
      this.input.profiles.columns[profileKey(this.table.ref.name, column.name)]?.distinctCount ?? 0;
    return [...columns]
      .reverse()
      .sort((left, right) => Number(hasKeyName(left)) - Number(hasKeyName(right)) || distinct(right) - distinct(left));
  }
}

/**
 * How unlikely, as -ln(probability), random values would be both unique in the parent and
 * cover the child tuples.
 */
function keyEvidenceNats({ parentDistinct, childDistinct, parentColumnDistincts }: TupleCoverage): number {
  const combinations = Math.max(
    parentDistinct,
    parentColumnDistincts.reduce((product, count) => product * count, 1),
  );
  const uniqueByChance = (parentDistinct * (parentDistinct - 1)) / (2 * combinations);
  const coveredByChance = childDistinct * Math.log(combinations / parentDistinct);
  return uniqueByChance + coveredByChance;
}

function primaryKeyCandidate(input: {
  table: KtxEnrichedTable;
  columns: readonly KtxEnrichedColumn[];
  profiles: KtxRelationshipProfileArtifact;
  rowCount: number;
  distinctCount: number;
}): KtxCompositePrimaryKeyCandidate {
  const columnNames = input.columns.map((column) => column.name);
  const uniquenessRatio = input.distinctCount / input.rowCount;
  const nullRate = Math.max(
    ...columnNames.map((columnName) => profileNullRate(input.profiles, input.table.ref.name, columnName)),
  );
  return {
    id: tupleKey(input.table.ref.name, columnNames),
    tableId: input.table.id,
    table: input.table.ref,
    columns: columnNames,
    columnIds: input.columns.map((column) => column.id),
    score: Number(Math.min(0.99, 0.72 + uniquenessRatio * 0.22 + (1 - nullRate) * 0.06).toFixed(3)),
    status: 'accepted',
    evidence: {
      rowCount: input.rowCount,
      distinctCount: input.distinctCount,
      uniquenessRatio,
      nullRate,
      reasons: ['composite_unique_tuple', 'not_null_profile'],
    },
  };
}

function columnsByName(table: KtxEnrichedTable): Map<string, KtxEnrichedColumn> {
  return new Map(table.columns.map((column) => [column.name, column]));
}

interface TupleCoverage {
  childDistinct: number;
  parentDistinct: number;
  parentRows: number;
  overlap: number;
  violationCount: number;
  parentColumnDistincts: number[];
}

function isCovered(coverage: TupleCoverage): boolean {
  return (
    coverage.childDistinct > 0 &&
    coverage.overlap / coverage.childDistinct >= MIN_SOURCE_COVERAGE &&
    coverage.violationCount / coverage.childDistinct <= MAX_VIOLATION_RATIO
  );
}

async function queryTupleCoverage(input: {
  connectionId: string;
  dialect: KtxSqlDialect;
  childTable: KtxTableRef;
  parentTable: KtxTableRef;
  columns: readonly string[];
  executor: KtxRelationshipReadOnlyExecutor;
  ctx: KtxScanContext;
}): Promise<TupleCoverage> {
  const result = await input.executor.executeReadOnly(
    {
      connectionId: input.connectionId,
      sql: buildCompositeCoverageSql({
        dialect: input.dialect,
        childTable: input.childTable,
        childColumns: input.columns,
        parentTable: input.parentTable,
        parentColumns: input.columns,
        maxDistinctSourceValues: 10000,
      }),
      maxRows: 1,
    },
    input.ctx,
  );
  return {
    childDistinct: numberAt(result, 'child_distinct'),
    parentDistinct: numberAt(result, 'parent_distinct'),
    parentRows: numberAt(result, 'parent_rows'),
    overlap: numberAt(result, 'overlap'),
    violationCount: numberAt(result, 'violation_count'),
    parentColumnDistincts: input.columns.map((_, index) => numberAt(result, `parent_c${index}_distinct`)),
  };
}

function compositeRelationship(input: {
  sourceTable: KtxEnrichedTable;
  targetKey: KtxCompositePrimaryKeyCandidate;
  coverage: TupleCoverage;
  doubts: readonly string[];
}): KtxCompositeRelationshipCandidate {
  const { childDistinct, parentDistinct, overlap, violationCount } = input.coverage;
  const sourceCoverage = childDistinct === 0 ? 0 : overlap / childDistinct;
  const violationRatio = childDistinct === 0 ? 1 : violationCount / childDistinct;
  const accepted = isCovered(input.coverage) && input.doubts.length === 0;
  const status = accepted ? 'accepted' : sourceCoverage >= 0.55 ? 'review' : 'rejected';
  const sourceColumns = columnsByName(input.sourceTable);
  const from = tupleEndpoint(
    input.sourceTable,
    input.targetKey.columns.flatMap((name) => sourceColumns.get(name) ?? []),
  );
  const to = {
    tableId: input.targetKey.tableId,
    columnIds: input.targetKey.columnIds,
    table: input.targetKey.table,
    columns: input.targetKey.columns,
  };
  return {
    id: relationshipKey({
      fromTable: from.table.name,
      fromColumns: from.columns,
      toTable: to.table.name,
      toColumns: to.columns,
    }),
    from,
    to,
    relationshipType: 'many_to_one',
    confidence: accepted ? 0.95 : 0.62,
    status,
    source: 'composite_profile_match',
    validation: {
      targetUniqueness: input.targetKey.evidence.uniquenessRatio,
      sourceCoverage,
      violationCount,
      violationRatio,
      childDistinct,
      parentDistinct,
      overlap,
      reasons: accepted
        ? ['composite_validation_passed']
        : [
            'composite_validation_failed',
            sourceCoverage < MIN_SOURCE_COVERAGE ? 'low_source_coverage' : '',
            violationRatio > MAX_VIOLATION_RATIO ? 'excessive_violations' : '',
            ...input.doubts,
          ].filter(Boolean),
    },
  };
}

export async function discoverKtxCompositeRelationships(
  input: DiscoverKtxCompositeRelationshipsInput,
): Promise<DiscoverKtxCompositeRelationshipsResult> {
  if (!input.executor || !input.profiles.sqlAvailable) {
    return {
      primaryKeys: [],
      relationships: [],
      queryCount: 0,
      warnings: ['composite_relationship_validation_unavailable'],
    };
  }

  const { executor, budget, dialect, profiles } = input;
  const tables = enabledTables(input.schema);
  const primaryKeys = new Map<string, KtxCompositePrimaryKeyCandidate>();
  const relationships: KtxCompositeRelationshipCandidate[] = [];
  const warnings: string[] = [];
  const probes = new Map<string, CompositeKeyProbe>();
  let coverageQueries = 0;

  const probeFor = (table: KtxEnrichedTable): CompositeKeyProbe => {
    const probe = probes.get(table.id) ?? new CompositeKeyProbe(table, { ...input, executor });
    probes.set(table.id, probe);
    return probe;
  };
  const coverageOf = (child: KtxEnrichedTable, parent: KtxEnrichedTable, columns: readonly string[]) => {
    coverageQueries += 1;
    return queryTupleCoverage({
      connectionId: input.connectionId,
      dialect,
      childTable: child.ref,
      parentTable: parent.ref,
      columns,
      executor,
      ctx: input.ctx,
    });
  };

  // When the target holds only some of the source's rows, its key can come out too short: a
  // left-out shared column then still tells source rows apart and matches in both tables.
  const isCoarserThanSource = async (pair: {
    sourceTable: KtxEnrichedTable;
    target: KtxEnrichedTable;
    key: readonly KtxEnrichedColumn[];
    shared: readonly KtxEnrichedColumn[];
  }): Promise<boolean> => {
    const leftOut = pair.shared.filter(
      (column) => !pair.key.includes(column) && (hasKeyName(column) || !pair.key.every(hasKeyName)),
    );
    if (leftOut.length === 0) {
      return false;
    }
    const sourceColumns = columnsByName(pair.sourceTable);
    const inSource = (columns: readonly KtxEnrichedColumn[]) =>
      columns.flatMap((column) => sourceColumns.get(column.name) ?? []);
    const source = probeFor(pair.sourceTable);
    const splitsSourceTuples = async (columns: readonly KtxEnrichedColumn[]): Promise<boolean> =>
      (await source.distinctCount(inSource([...pair.key, ...columns]))) >
      (await source.distinctCount(inSource(pair.key)));
    if (!(await splitsSourceTuples(leftOut))) {
      return false;
    }
    for (const column of leftOut) {
      const finer = [...pair.key, column].map((item) => item.name);
      if ((await splitsSourceTuples([column])) && isCovered(await coverageOf(pair.target, pair.sourceTable, finer))) {
        return true;
      }
    }
    return false;
  };

  for (const [index, table] of tables.entries()) {
    if (budget?.check()) {
      break;
    }
    await input.progress?.update((index + 1) / tables.length, `Probing composite keys ${index + 1}/${tables.length}`, {
      transient: true,
    });
    const probe = probeFor(table);
    const sharedColumns = columnsSharedWithOtherTables({ dialect, target: table, tables, profiles });
    if (probe.rowCount === 0 || sharedColumns.length === 0) {
      continue;
    }
    try {
      const allShared = table.columns.filter((column) => sharedColumns.some((shared) => shared.columns.includes(column)));
      if ((await probe.hasSingleColumnKey()) || !(await probe.isUnique(allShared))) {
        continue;
      }
      for (const { sourceTable, columns } of sharedColumns) {
        if (budget?.check()) {
          break;
        }
        const triedKeys = new Set<string>();
        const columnSets = [columns];
        for (const columnSet of columnSets) {
          if (triedKeys.size >= MAX_KEYS_PER_TABLE_PAIR || budget?.check()) {
            break;
          }
          const key = await probe.findKey(columnSet);
          if (!key || key.length < 2) {
            continue;
          }
          const targetKey = primaryKeyCandidate({
            table,
            columns: key,
            profiles,
            rowCount: probe.rowCount,
            distinctCount: await probe.distinctCount(key),
          });
          primaryKeys.set(targetKey.id, targetKey);
          if (triedKeys.has(targetKey.id)) {
            continue;
          }
          triedKeys.add(targetKey.id);
          const coverage = await coverageOf(sourceTable, table, targetKey.columns);
          const covered = isCovered(coverage);
          const doubts: string[] = [];
          if (covered) {
            if (!key.every(hasKeyName) && keyEvidenceNats(coverage) < MIN_KEY_EVIDENCE_NATS) {
              doubts.push('weak_key_evidence');
            }
            if (await isCoarserThanSource({ sourceTable, target: table, key, shared: columns })) {
              doubts.push('source_has_finer_shared_key');
            }
            if (coverage.parentRows > coverage.parentDistinct) {
              doubts.push('repeated_target_keys');
            }
          }
          const relationship = compositeRelationship({ sourceTable, targetKey, coverage, doubts });
          if (relationship.status !== 'rejected') {
            relationships.push(relationship);
          }
          if (covered) {
            break;
          }
          // Any other key of the target lacks at least one column of the key that did not match.
          columnSets.push(...key.map((column) => columnSet.filter((item) => item !== column)));
        }
      }
    } catch (error) {
      warnings.push(
        `composite_key_probe_failed:${table.ref.name}:${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  return {
    primaryKeys: [...primaryKeys.values()].sort((left, right) => left.id.localeCompare(right.id)),
    relationships: relationships.sort((left, right) => left.id.localeCompare(right.id)),
    queryCount: [...probes.values()].reduce((total, probe) => total + probe.queryCount, coverageQueries),
    warnings,
  };
}
