import { joinConditionColumns, type JoinKeyFormat, joinKeySql } from '../../../sl/join-key-format.js';
import type { TableUsageOutput } from '../historic-sql/skill-schemas.js';

const RELATIONSHIP_MAP: Record<string, string> = {
  MANY_TO_ONE: 'many_to_one',
  ONE_TO_MANY: 'one_to_many',
  ONE_TO_ONE: 'one_to_one',
};

const RELATIONSHIP_INVERSE: Record<string, string> = {
  many_to_one: 'one_to_many',
  one_to_many: 'many_to_one',
  one_to_one: 'one_to_one',
};

const SCAN_MANAGED_DESCRIPTION_KEYS = new Set(['db', 'ai']);
const HISTORIC_SQL_MANAGED_USAGE_KEYS = new Set([
  'narrative',
  'frequencyTier',
  'commonFilters',
  'commonGroupBys',
  'commonJoins',
  'staleSince',
]);

interface LiveDatabaseManifestColumn {
  name: string;
  type: string;
  pk?: boolean;
  nullable?: boolean;
  descriptions?: Record<string, string>;
}

export interface LiveDatabaseManifestJoinEntry {
  to: string;
  on: string;
  relationship: string;
  source: string;
  /** Share of this table's rows that match no row in `to`, as of the scan. */
  unmatched_row_share?: number;
}

interface LiveDatabaseManifestTableEntry {
  table: string;
  descriptions?: Record<string, string>;
  usage?: TableUsageOutput;
  columns: LiveDatabaseManifestColumn[];
  joins?: LiveDatabaseManifestJoinEntry[];
}

export interface LiveDatabaseManifestShard {
  tables: Record<string, LiveDatabaseManifestTableEntry>;
}

export interface LiveDatabaseManifestTableData {
  name: string;
  catalog: string | null;
  db: string | null;
  descriptions?: Record<string, string>;
  usage?: TableUsageOutput;
  columns: Array<{
    name: string;
    type: string;
    pk?: boolean;
    nullable?: boolean;
    descriptions?: Record<string, string>;
  }>;
}

/** Tables are named by `buildTableRef`, or by `<connection id>.<table ref>` in another federated member. */
export interface LiveDatabaseManifestJoinData {
  fromTable: string;
  fromColumns: string[];
  toTable: string;
  toColumns: string[];
  relationship: string;
  source: 'formal' | 'inferred' | 'manual';
  keyFormat?: JoinKeyFormat;
  /** Null for an empty table, unset when this scan did not measure the join. */
  unmatchedRowShare?: { from: number | null; to: number | null };
}

export interface LiveDatabaseManifestExistingDescriptions {
  table?: Record<string, string>;
  columns: Map<string, Record<string, string>>;
}

export interface BuildLiveDatabaseManifestShardsInput {
  connectionType: string;
  tables: LiveDatabaseManifestTableData[];
  joins: LiveDatabaseManifestJoinData[];
  /** From `assignSourceNames`. */
  sourceNames: ReadonlyMap<string, string>;
  mapColumnType: (nativeType: string) => string;
  existingPreservedJoins?: Map<string, LiveDatabaseManifestJoinEntry[]>;
  /** Keyed by `joinIdentity`. Used for joins that this scan did not measure. */
  existingUnmatchedRowShares?: ReadonlyMap<string, number>;
  existingDescriptions?: Map<string, LiveDatabaseManifestExistingDescriptions>;
  existingUsage?: Map<string, TableUsageOutput>;
  // Table refs owned by other federated members; declared cross-DB joins to
  // these survive even though the target has no shard in this snapshot.
  federatedSiblingTargets?: Set<string>;
}

export interface BuildLiveDatabaseManifestShardsResult {
  shards: Map<string, LiveDatabaseManifestShard>;
  tablesProcessed: number;
}

function mergeDescriptionsPreservingExternal(
  existing: Record<string, string> | undefined,
  incoming: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (!existing && !incoming) {
    return undefined;
  }
  const result: Record<string, string> = {};
  if (existing) {
    for (const [key, value] of Object.entries(existing)) {
      if (!SCAN_MANAGED_DESCRIPTION_KEYS.has(key)) {
        result[key] = value;
      }
    }
  }
  if (incoming) {
    Object.assign(result, incoming);
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

export function mergeUsagePreservingExternal(
  existing: TableUsageOutput | undefined,
  incoming: TableUsageOutput | undefined,
): TableUsageOutput | undefined {
  if (!existing && !incoming) {
    return undefined;
  }
  if (!incoming) {
    return existing ? { ...existing } : undefined;
  }
  const result: Record<string, unknown> = {};
  if (existing) {
    for (const [key, value] of Object.entries(existing)) {
      if (!HISTORIC_SQL_MANAGED_USAGE_KEYS.has(key)) {
        result[key] = value;
      }
    }
  }
  Object.assign(result, incoming);
  return Object.keys(result).length > 0 ? (result as TableUsageOutput) : undefined;
}

function getShardKey(connectionType: string, catalog: string | null, db: string | null): string {
  const normalized = connectionType.toUpperCase();

  switch (normalized) {
    case 'SNOWFLAKE':
    case 'DATABRICKS': {
      const catalogPart = catalog ?? 'default';
      const schemaPart = db ?? 'public';
      return `${catalogPart}.${schemaPart}`;
    }
    case 'BIGQUERY': {
      return db ?? catalog ?? 'default';
    }
    case 'MYSQL':
    case 'CLICKHOUSE': {
      return db ?? catalog ?? 'default';
    }
    default: {
      return db ?? 'public';
    }
  }
}

export function buildTableRef(name: string, catalog: string | null, db: string | null): string {
  const parts: string[] = [];
  if (catalog) {
    parts.push(catalog);
  }
  if (db) {
    parts.push(db);
  }
  parts.push(name);
  return parts.join('.');
}

/**
 * One name per table, keyed by `buildTableRef`. A table keeps the name it already has. A new table goes by its
 * bare name, or by schema and name when it shares the bare name with another table.
 */
export function assignSourceNames(
  tables: ReadonlyArray<{ name: string; catalog: string | null; db: string | null }>,
  existingNames: ReadonlyMap<string, string>,
  reservedNames: ReadonlySet<string>,
): Map<string, string> {
  const names = new Map<string, string>();
  const taken = new Set<string>();
  const assign = (ref: string, name: string) => {
    names.set(ref, name);
    taken.add(name);
  };

  const tableCounts = new Map<string, number>();
  for (const { name, catalog, db } of tables) {
    tableCounts.set(name, (tableCounts.get(name) ?? 0) + 1);
    const ref = buildTableRef(name, catalog, db);
    const existing = existingNames.get(ref);
    if (existing !== undefined) {
      assign(ref, existing);
    }
  }

  const sharing: Array<{ ref: string; name: string; catalog: string | null; db: string | null }> = [];
  for (const { name, catalog, db } of tables) {
    const ref = buildTableRef(name, catalog, db);
    if (names.has(ref)) {
      continue;
    }
    if (tableCounts.get(name) === 1 && !taken.has(name)) {
      assign(ref, name);
    } else {
      sharing.push({ ref, name, catalog, db });
    }
  }

  for (const { ref, name, catalog, db } of sharing.sort((left, right) => left.ref.localeCompare(right.ref))) {
    const withSchema = qualifiedName([db], name);
    const withCatalog = qualifiedName([catalog, db], name);
    let candidate = withSchema;
    for (let suffix = 1; taken.has(candidate) || reservedNames.has(candidate); suffix += 1) {
      candidate = suffix === 1 ? withCatalog : `${withCatalog}_${suffix}`;
    }
    assign(ref, candidate);
  }
  return names;
}

/** Join conditions use source names without quotes, so a qualifier may only add identifier characters. */
function qualifiedName(qualifiers: Array<string | null>, name: string): string {
  const prefix = qualifiers.flatMap((part) => (part ? [part.replace(/\W/gu, '_')] : [])).join('_');
  return [/^\d/u.test(prefix) ? `_${prefix}` : prefix, name].filter(Boolean).join('_');
}

const COLUMN_EQUALITY = /^[\w."`]+\s*=\s*[\w."`]+$/u;

/** The columns a join compares. Order only stops mattering when all conditions are column equalities joined by AND. */
function comparedColumns(on: string): string {
  const columns = joinConditionColumns(on);
  const terms = columns.split(/\s+AND\s+/iu);
  return terms.every((term) => COLUMN_EQUALITY.test(term)) ? terms.sort().join(' AND ') : columns;
}

/** A join as written, including any rewrite of its keys, because that changes which rows match. */
export function joinIdentity(sourceName: string, join: LiveDatabaseManifestJoinEntry): string {
  return JSON.stringify([sourceName, join.to, join.on]);
}

function rowShareField(share: number | null | undefined): Pick<LiveDatabaseManifestJoinEntry, 'unmatched_row_share'> {
  return share == null ? {} : { unmatched_row_share: share };
}

function addJoinOnce(
  joinsBySource: Map<string, LiveDatabaseManifestJoinEntry[]>,
  sourceName: string,
  join: LiveDatabaseManifestJoinEntry,
): void {
  const joins = joinsBySource.get(sourceName) ?? [];
  const columns = comparedColumns(join.on);
  const index = joins.findIndex(
    (candidate) => candidate.to === join.to && comparedColumns(candidate.on) === columns,
  );
  const existing = joins[index];
  if (!existing) {
    joins.push(join);
  } else {
    const [kept, dropped] =
      join.source === 'manual' && existing.source === 'inferred' ? [join, existing] : [existing, join];
    joins[index] = {
      ...kept,
      ...rowShareField(kept.unmatched_row_share ?? (kept.on === dropped.on ? dropped.unmatched_row_share : undefined)),
    };
  }
  joinsBySource.set(sourceName, joins);
}

function joinCondition(
  leftTable: string,
  leftColumns: readonly string[],
  rightTable: string,
  rightColumns: readonly string[],
  keyFormat: JoinKeyFormat | undefined,
): string {
  if (leftColumns.length === 0 || leftColumns.length !== rightColumns.length) {
    throw new Error(`Invalid relationship join from ${leftTable} to ${rightTable}: column tuple widths differ`);
  }
  return leftColumns
    .map((leftColumn, index) => {
      const rightColumn = rightColumns[index];
      if (!rightColumn) {
        throw new Error(`Invalid relationship join from ${leftTable} to ${rightTable}: missing target column`);
      }
      const left = joinKeySql(`${leftTable}.${leftColumn}`, keyFormat);
      const right = joinKeySql(`${rightTable}.${rightColumn}`, keyFormat);
      return `${left} = ${right}`;
    })
    .join(' AND ');
}

/** @internal */
export function buildJoinsBySource(
  sourceNames: ReadonlyMap<string, string>,
  joins: LiveDatabaseManifestJoinData[],
  preservedJoins: Map<string, LiveDatabaseManifestJoinEntry[]>,
  federatedSiblingTargets: Set<string> = new Set(),
): Map<string, LiveDatabaseManifestJoinEntry[]> {
  const joinsBySource = new Map<string, LiveDatabaseManifestJoinEntry[]>();
  const localNames = new Set(sourceNames.values());

  for (const join of joins) {
    const from = sourceNames.get(join.fromTable);
    const localTo = sourceNames.get(join.toTable);
    const to = localTo ?? (federatedSiblingTargets.has(join.toTable) ? join.toTable : undefined);
    if (from === undefined || to === undefined) {
      continue;
    }
    const relationship = RELATIONSHIP_MAP[join.relationship] ?? join.relationship;
    addJoinOnce(joinsBySource, from, {
      to,
      on: joinCondition(from, join.fromColumns, to, join.toColumns, join.keyFormat),
      relationship,
      source: join.source,
      ...rowShareField(join.unmatchedRowShare?.from),
    });

    // Reverse direction only when the target is a local table in THIS snapshot;
    // a federated sibling has no shard here, so it gets no reverse entry.
    if (localTo !== undefined) {
      const reverseRelationship = RELATIONSHIP_INVERSE[relationship] ?? 'one_to_many';
      addJoinOnce(joinsBySource, localTo, {
        to: from,
        on: joinCondition(localTo, join.toColumns, from, join.fromColumns, join.keyFormat),
        relationship: reverseRelationship,
        source: join.source,
        ...rowShareField(join.unmatchedRowShare?.to),
      });
    }
  }

  for (const [sourceName, sourceJoins] of preservedJoins) {
    if (!localNames.has(sourceName)) {
      continue;
    }
    for (const join of sourceJoins) {
      if (localNames.has(join.to) || federatedSiblingTargets.has(join.to)) {
        addJoinOnce(joinsBySource, sourceName, join);
      }
    }
  }

  return joinsBySource;
}

export function buildLiveDatabaseManifestShards(
  input: BuildLiveDatabaseManifestShardsInput,
): BuildLiveDatabaseManifestShardsResult {
  const joinsBySource = buildJoinsBySource(
    input.sourceNames,
    input.joins,
    input.existingPreservedJoins ?? new Map(),
    input.federatedSiblingTargets ?? new Set(),
  );
  const measured = buildJoinsBySource(
    input.sourceNames,
    input.joins.filter((join) => join.unmatchedRowShare !== undefined),
    new Map(),
    input.federatedSiblingTargets,
  );
  const measuredJoins = new Set(
    [...measured].flatMap(([sourceName, joins]) => joins.map((join) => joinIdentity(sourceName, join))),
  );
  const shards = new Map<string, LiveDatabaseManifestShard>();

  for (const table of input.tables) {
    const shardKey = getShardKey(input.connectionType, table.catalog, table.db);
    const shard = shards.get(shardKey) ?? { tables: {} };
    // Existing descriptions/usage are keyed by the fully-qualified ref so two
    // same-named tables in different schemas never share an entry.
    const fullRef = buildTableRef(table.name, table.catalog, table.db);
    const sourceName = input.sourceNames.get(fullRef);
    if (sourceName === undefined) {
      throw new Error(`No source name assigned to table ${fullRef}`);
    }
    const existingDescriptions = input.existingDescriptions?.get(fullRef);

    const columns: LiveDatabaseManifestColumn[] = table.columns.map((column) => {
      const manifestColumn: LiveDatabaseManifestColumn = {
        name: column.name,
        type: input.mapColumnType(column.type),
      };
      if (column.pk) {
        manifestColumn.pk = true;
      }
      if (column.nullable === false) {
        manifestColumn.nullable = false;
      }
      const descriptions = mergeDescriptionsPreservingExternal(
        existingDescriptions?.columns.get(column.name),
        column.descriptions,
      );
      if (descriptions) {
        manifestColumn.descriptions = descriptions;
      }
      return manifestColumn;
    });

    const entry: LiveDatabaseManifestTableEntry = {
      table: fullRef,
      columns,
    };

    const tableDescriptions = mergeDescriptionsPreservingExternal(existingDescriptions?.table, table.descriptions);
    if (tableDescriptions) {
      entry.descriptions = tableDescriptions;
    }

    const usage = mergeUsagePreservingExternal(input.existingUsage?.get(fullRef), table.usage);
    if (usage) {
      entry.usage = usage;
    }

    const tableJoins = joinsBySource.get(sourceName);
    if (tableJoins && tableJoins.length > 0) {
      entry.joins = tableJoins.map((join) => {
        const identity = joinIdentity(sourceName, join);
        return measuredJoins.has(identity)
          ? join
          : { ...join, ...rowShareField(input.existingUnmatchedRowShares?.get(identity)) };
      });
    }

    shard.tables[sourceName] = entry;
    shards.set(shardKey, shard);
  }

  return {
    shards,
    tablesProcessed: input.tables.length,
  };
}
