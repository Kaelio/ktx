import YAML from 'yaml';
import { joinConditionColumns } from '../../context/sl/join-key-format.js';
import { assignSourceNames, buildJoinsBySource, buildLiveDatabaseManifestShards, buildTableRef, joinIdentity, type LiveDatabaseManifestExistingDescriptions, type LiveDatabaseManifestJoinData, type LiveDatabaseManifestJoinEntry, type LiveDatabaseManifestShard, type LiveDatabaseManifestTableData } from '../../context/ingest/adapters/live-database/manifest.js';
import type { TableUsageOutput } from '../../context/ingest/adapters/historic-sql/skill-schemas.js';
import type { KtxScanRelationshipConfig } from '../project/config.js';
import type { KtxLocalProject } from '../../context/project/project.js';
import { isOverlaySource } from '../../context/sl/schemas.js';
import { isSlYamlPath, listSlSourceFiles, slSourceNameForFile } from '../../context/sl/source-files.js';
import { deriveFederatedConnection } from '../connections/federation.js';
import { columnEmbeddingsArtifact } from './column-similarity.js';
import { foreignKeyTarget, groupForeignKeyColumns } from './foreign-keys.js';
import { type KtxTableRefKey, tableRefFromKey, tableRefKey } from './table-ref.js';
import type { KtxLocalScanEnrichmentResult } from './local-enrichment.js';
import {
  buildKtxRelationshipArtifacts,
  buildKtxRelationshipDiagnostics,
  emptyKtxRelationshipProfileArtifact,
} from './relationship-diagnostics.js';
import { wasKtxRelationshipChecked } from './relationship-validation.js';
import type { KtxConnectionDriver, KtxSchemaColumn, KtxSchemaSnapshot, KtxSchemaTable, KtxTableRef } from './types.js';

const LIVE_DATABASE_ADAPTER = 'live-database';
const LOCAL_AUTHOR = 'ktx';
const LOCAL_AUTHOR_EMAIL = 'ktx@example.com';
const SCHEMA_DIR = '_schema';
const SL_DIR_PREFIX = 'semantic-layer';

export interface WriteLocalScanManifestShardsInput {
  project: KtxLocalProject;
  connectionId: string;
  syncId: string;
  driver: KtxConnectionDriver;
  snapshot: KtxSchemaSnapshot;
  dryRun: boolean;
  descriptionUpdates?: KtxLocalScanEnrichmentResult['descriptionUpdates'];
  relationshipUpdate?: KtxLocalScanEnrichmentResult['relationshipUpdate'];
  /** Joins that this run checked and did not accept. Earlier inferred copies of them are removed. */
  refusedJoins?: readonly LiveDatabaseManifestJoinData[];
  /**
   * When set, write only the shards that contain one of these tables. All shards
   * are still built (so merging preserves prior content); the unlisted shards are
   * left untouched on disk. Used by the incremental flush to bound git commits.
   */
  onlyChangedTables?: ReadonlySet<KtxTableRefKey>;
}

export interface WriteLocalScanManifestShardsResult {
  manifestShards: string[];
  manifestShardsWritten: number;
}

export interface WriteLocalScanEnrichmentArtifactsInput {
  project: KtxLocalProject;
  connectionId: string;
  syncId: string;
  driver: KtxConnectionDriver;
  enrichment: KtxLocalScanEnrichmentResult;
  dryRun: boolean;
  relationshipSettings?: KtxScanRelationshipConfig;
}

export interface WriteLocalScanEnrichmentArtifactsResult extends WriteLocalScanManifestShardsResult {
  enrichmentArtifacts: string[];
}

interface ExistingManifestState {
  sourceNames: Map<string, string>;
  descriptions: Map<string, LiveDatabaseManifestExistingDescriptions>;
  /** Keyed by source name; descriptions and usage are keyed by table ref. */
  preservedJoins: Map<string, LiveDatabaseManifestJoinEntry[]>;
  unmatchedRowShares: Map<string, number>;
  usage: Map<string, TableUsageOutput>;
}

type LocalDescriptionUpdates = KtxLocalScanEnrichmentResult['descriptionUpdates'];

function isGeneratedErrorDescription(description: string | null | undefined): boolean {
  const normalized = description?.trim().toLowerCase();
  return (
    normalized === 'failed to generate description' ||
    normalized?.startsWith('error generating description:') === true
  );
}

function artifactDir(connectionId: string, syncId: string): string {
  return `raw-sources/${connectionId}/${LIVE_DATABASE_ADAPTER}/${syncId}/enrichment`;
}

function schemaDir(connectionId: string): string {
  return `${SL_DIR_PREFIX}/${connectionId}/${SCHEMA_DIR}`;
}

function tableDescription(
  table: KtxSchemaTable,
  update: LocalDescriptionUpdates[number] | undefined,
): Record<string, string> | undefined {
  const descriptions: Record<string, string> = {};
  if (table.comment) {
    descriptions.db = table.comment;
  }
  if (update?.tableDescription && !isGeneratedErrorDescription(update.tableDescription)) {
    descriptions.ai = update.tableDescription;
  }
  return Object.keys(descriptions).length > 0 ? descriptions : undefined;
}

function columnDescription(
  column: KtxSchemaColumn,
  update: LocalDescriptionUpdates[number] | undefined,
): Record<string, string> | undefined {
  const aiDescription = update?.columnDescriptions[column.name] ?? null;
  const descriptions: Record<string, string> = {};
  if (column.comment) {
    descriptions.db = column.comment;
  }
  if (aiDescription && !isGeneratedErrorDescription(aiDescription)) {
    descriptions.ai = aiDescription;
  }
  return Object.keys(descriptions).length > 0 ? descriptions : undefined;
}

function snapshotTablesToManifestData(
  snapshot: KtxSchemaSnapshot,
  descriptionUpdates: LocalDescriptionUpdates = [],
): LiveDatabaseManifestTableData[] {
  // Resolve a table's descriptions by full identity: two same-named tables in
  // different schemas must not collapse onto one update.
  const updateByRef = new Map(descriptionUpdates.map((update) => [tableRefKey(update.table), update]));
  return snapshot.tables.map((table) => {
    const update = updateByRef.get(tableRefKey({ catalog: table.catalog, db: table.db, name: table.name }));
    return {
      name: table.name,
      catalog: table.catalog,
      db: table.db,
      descriptions: tableDescription(table, update),
      columns: table.columns.map((column) => ({
        name: column.name,
        type: column.dimensionType,
        ...(column.primaryKey ? { pk: true } : {}),
        ...(column.nullable === false ? { nullable: false } : {}),
        descriptions: columnDescription(column, update),
      })),
    };
  });
}

function tableRefText({ name, catalog, db }: KtxTableRef): string {
  return buildTableRef(name, catalog, db);
}

function formalJoins(snapshot: KtxSchemaSnapshot): LiveDatabaseManifestJoinData[] {
  const joins: LiveDatabaseManifestJoinData[] = [];
  for (const table of snapshot.tables) {
    for (const foreignKey of groupForeignKeyColumns(table.foreignKeys)) {
      const target = foreignKeyTarget(snapshot.tables, table, foreignKey);
      if (!target) {
        continue;
      }
      joins.push({
        fromTable: tableRefText(table),
        fromColumns: foreignKey.fromColumns,
        toTable: tableRefText(target),
        toColumns: foreignKey.toColumns,
        relationship: 'many_to_one',
        source: 'formal',
      });
    }
  }
  return joins;
}

function acceptedRelationshipJoins(
  relationshipUpdate: KtxLocalScanEnrichmentResult['relationshipUpdate'] | undefined,
): LiveDatabaseManifestJoinData[] {
  return (relationshipUpdate?.accepted ?? []).map((relationship) => ({
    fromTable: tableRefText(relationship.from.table),
    fromColumns: relationship.from.columns,
    toTable: tableRefText(relationship.to.table),
    toColumns: relationship.to.columns,
    relationship: relationship.relationshipType,
    source: relationship.source,
    ...(relationship.keyFormat ? { keyFormat: relationship.keyFormat } : {}),
    ...(relationship.unmatchedRowShare ? { unmatchedRowShare: relationship.unmatchedRowShare } : {}),
  }));
}

function refusedJoins(enrichment: KtxLocalScanEnrichmentResult): LiveDatabaseManifestJoinData[] {
  return [...(enrichment.resolvedRelationships ?? []), ...(enrichment.compositeRelationships ?? [])]
    .filter((candidate) => candidate.status !== 'accepted' && wasKtxRelationshipChecked(candidate))
    .map((candidate) => ({
      fromTable: tableRefText(candidate.from.table),
      fromColumns: candidate.from.columns,
      toTable: tableRefText(candidate.to.table),
      toColumns: candidate.to.columns,
      relationship: candidate.relationshipType,
      source: 'inferred',
    }));
}

function joinKey(sourceName: string, join: LiveDatabaseManifestJoinEntry): string {
  return JSON.stringify([sourceName, join.to, join.relationship, joinConditionColumns(join.on)]);
}

function relationshipJoins(
  snapshot: KtxSchemaSnapshot,
  relationshipUpdate: KtxLocalScanEnrichmentResult['relationshipUpdate'] | undefined,
): LiveDatabaseManifestJoinData[] {
  const accepted = acceptedRelationshipJoins(relationshipUpdate);
  const manual = accepted.filter((relationship) => relationship.source === 'manual');
  const generated = accepted.filter((relationship) => relationship.source !== 'manual');
  return [...manual, ...formalJoins(snapshot), ...generated];
}

function columnsBySourceName(
  snapshot: KtxSchemaSnapshot,
  sourceNames: ReadonlyMap<string, string>,
): Map<string, Set<string>> {
  return new Map(
    snapshot.tables.map((table) => [
      sourceNames.get(tableRefText(table)) ?? table.name,
      new Set(table.columns.map((column) => column.name)),
    ]),
  );
}

async function standaloneSourceNames(project: KtxLocalProject, connectionId: string): Promise<Set<string>> {
  const files = await listSlSourceFiles(project.fileStore, connectionId);
  const standalone = files.filter(({ content }) => {
    try {
      return !isOverlaySource((YAML.parse(content) ?? {}) as Record<string, unknown>);
    } catch {
      return true;
    }
  });
  return new Set(standalone.map(({ path, content }) => slSourceNameForFile(path, content)));
}

function renameQualifier(on: string, from: string, to: string): string {
  const name = from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // The last alternatives consume other quoted text, so that a name inside it is left alone.
  const qualifier = new RegExp(
    `(?<![\\w.])(?:(["\`[]?)${name}(["\`\\]]?))(?=\\.)|'[^']*'|"[^"]*"|\`[^\`]*\`|\\[[^\\]]*\\]`,
    'gu',
  );
  return on.replace(qualifier, (match, open?: string, close?: string) =>
    open === undefined ? match : `${open}${to}${close}`,
  );
}

function joinReferencesExistingColumns(
  join: LiveDatabaseManifestJoinEntry,
  columnsBySource: Map<string, Set<string>>,
): boolean {
  const terms = joinConditionColumns(join.on).split(/\s+AND\s+/iu);
  for (const term of terms) {
    const match = term.match(/^(\w+)\.(\w+)\s*=\s*(\w+)\.(\w+)$/u);
    if (!match) {
      return true;
    }
    const leftTable = match[1];
    const leftColumn = match[2];
    const rightTable = match[3];
    const rightColumn = match[4];
    if (!leftTable || !leftColumn || !rightTable || !rightColumn) {
      return true;
    }
    const leftColumns = columnsBySource.get(leftTable);
    const rightColumns = columnsBySource.get(rightTable);
    if ((leftColumns && !leftColumns.has(leftColumn)) || (rightColumns && !rightColumns.has(rightColumn))) {
      return false;
    }
  }
  return true;
}

async function federatedSiblingTargets(
  project: KtxLocalProject,
  connectionId: string,
): Promise<Set<string>> {
  const descriptor = deriveFederatedConnection(project.config.connections, project.projectDir);
  if (!descriptor) {
    return new Set();
  }
  const siblings = descriptor.members.filter((member) => member.connectionId !== connectionId);
  const perSibling = await Promise.all(siblings.map((sibling) => siblingJoinTargets(project, sibling.connectionId)));
  return new Set(perSibling.flat());
}

async function siblingJoinTargets(project: KtxLocalProject, connectionId: string): Promise<string[]> {
  const listed = await project.fileStore.listFiles(schemaDir(connectionId)).catch(() => ({ files: [] }));
  const files = listed.files.filter(isSlYamlPath);
  const perFile = await Promise.all(
    files.map(async (file) => {
      const shard = await project.fileStore
        .readFile(file)
        .then(({ content }) => YAML.parse(content) as LiveDatabaseManifestShard | null)
        .catch(() => null);
      // entry.table is buildTableRef's member-local ref (1-3 parts:
      // table / schema.table / catalog.schema.table), never connectionId-
      // prefixed — so prefixing with the member id yields the fully-qualified
      // `to:` form authored in cross-DB joins.
      return Object.values(shard?.tables ?? {}).map((entry) => `${connectionId}.${entry.table}`);
    }),
  );
  return perFile.flat();
}

async function loadExistingManifestState(
  project: KtxLocalProject,
  connectionId: string,
  snapshot: KtxSchemaSnapshot,
  siblingTargets: Set<string>,
  refused: readonly LiveDatabaseManifestJoinData[] = [],
): Promise<ExistingManifestState> {
  const descriptions = new Map<string, LiveDatabaseManifestExistingDescriptions>();
  const preservedJoins = new Map<string, LiveDatabaseManifestJoinEntry[]>();
  const unmatchedRowShares = new Map<string, number>();
  const usage = new Map<string, TableUsageOutput>();
  const entries: Array<[string, LiveDatabaseManifestShard['tables'][string]]> = [];
  const listed = await project.fileStore.listFiles(schemaDir(connectionId)).catch(() => ({ files: [] }));
  for (const file of listed.files.filter(isSlYamlPath).sort()) {
    try {
      const { content } = await project.fileStore.readFile(file);
      entries.push(...Object.entries((YAML.parse(content) as LiveDatabaseManifestShard | null)?.tables ?? {}));
    } catch {
      continue;
    }
  }

  // Where two entries share a name, sources load from the last one, so that table keeps the name.
  const tableByName = new Map(entries.map(([name, entry]) => [name, entry.table]));
  const sharedNames = new Set(entries.filter(([name, entry]) => tableByName.get(name) !== entry.table).map(([name]) => name));
  const sourceNames = assignSourceNames(
    snapshot.tables,
    new Map([...tableByName].map(([name, table]) => [table, name])),
    await standaloneSourceNames(project, connectionId),
  );
  const columnsBySource = columnsBySourceName(snapshot, sourceNames);
  const refusedKeys = new Set(
    refused.flatMap((join) =>
      [...buildJoinsBySource(sourceNames, [join], new Map())].flatMap(([sourceName, sourceJoins]) =>
        sourceJoins.map((entry) => joinKey(sourceName, entry)),
      ),
    ),
  );

  for (const [name, entry] of entries) {
    descriptions.set(entry.table, {
      table: entry.descriptions ? { ...entry.descriptions } : undefined,
      columns: new Map(
        (entry.columns ?? []).flatMap((column) =>
          column.descriptions ? ([[column.name, { ...column.descriptions }]] as const) : [],
        ),
      ),
    });
    if (entry.usage) {
      usage.set(entry.table, { ...entry.usage });
    }
    const sourceName = sourceNames.get(entry.table) ?? (sharedNames.has(name) ? undefined : name);
    if (sourceName === undefined || !columnsBySource.has(sourceName)) {
      continue;
    }
    const namedJoins = (entry.joins ?? []).map((join) =>
      sourceName === name
        ? join
        : { ...join, to: join.to === name ? sourceName : join.to, on: renameQualifier(join.on, name, sourceName) },
    );
    for (const join of namedJoins) {
      if (join.unmatched_row_share !== undefined && !sharedNames.has(name) && !sharedNames.has(join.to)) {
        unmatchedRowShares.set(joinIdentity(sourceName, join), join.unmatched_row_share);
      }
    }
    const joins = namedJoins.map(({ unmatched_row_share: _share, ...join }) => join).filter(
      (join) =>
        (join.source === 'manual' ||
          // An inferred join on a shared name may have been found for the other table.
          (join.source === 'inferred' &&
            !sharedNames.has(name) &&
            !sharedNames.has(join.to) &&
            !refusedKeys.has(joinKey(sourceName, join)))) &&
        (columnsBySource.has(join.to) || siblingTargets.has(join.to)) &&
        joinReferencesExistingColumns(join, columnsBySource),
    );
    if (joins.length > 0) {
      preservedJoins.set(sourceName, joins);
    }
  }

  return { sourceNames, descriptions, preservedJoins, unmatchedRowShares, usage };
}

/**
 * Reconstructs the descriptions already persisted in the on-disk `_schema` as
 * the in-memory `descriptionUpdates` shape, so a stage-selective run that skips
 * the descriptions stage (e.g. `--stages relationships`/`--stages embeddings`)
 * can still feed embeddings + relationships the prior AI descriptions. Tables or
 * columns with no AI description carry `null`.
 */
export async function loadOnDiskDescriptionUpdates(
  project: KtxLocalProject,
  connectionId: string,
  snapshot: KtxSchemaSnapshot,
): Promise<LocalDescriptionUpdates> {
  const siblingTargets = await federatedSiblingTargets(project, connectionId);
  const existing = await loadExistingManifestState(project, connectionId, snapshot, siblingTargets);
  return snapshot.tables.map((table) => {
    const entry = existing.descriptions.get(buildTableRef(table.name, table.catalog, table.db));
    const columnDescriptions: Record<string, string | null> = {};
    for (const column of table.columns) {
      columnDescriptions[column.name] = entry?.columns.get(column.name)?.ai ?? null;
    }
    return {
      table: { catalog: table.catalog, db: table.db, name: table.name },
      tableDescription: entry?.table?.ai ?? null,
      columnDescriptions,
    };
  });
}

// The incremental descriptions resume record. It lives at a stable, NON-syncId
// path: a from-scratch interruption gets a fresh syncId on the next run, so a
// syncId-scoped record would be unreachable on resume. The manifest already lives
// at the same stable per-connection scope.
function descriptionsProgressPath(connectionId: string): string {
  return `raw-sources/${connectionId}/${LIVE_DATABASE_ADAPTER}/enrichment-progress/descriptions.json`;
}

interface DescriptionsProgressRecord {
  inputHash: string;
  descriptions: LocalDescriptionUpdates;
}

export interface KtxScanDescriptionResumeStore {
  /** Prior enriched descriptions when the durable record matches `inputHash`, else null. */
  load(inputHash: string): Promise<LocalDescriptionUpdates | null>;
  /** Persist the descriptions so far + the manifest shards that gained a table this batch. */
  flush(input: {
    inputHash: string;
    snapshot: KtxSchemaSnapshot;
    descriptionUpdates: LocalDescriptionUpdates;
    changedTables: ReadonlySet<KtxTableRefKey>;
  }): Promise<void>;
}

export function createKtxScanDescriptionResumeStore(deps: {
  project: KtxLocalProject;
  connectionId: string;
  syncId: string;
  driver: KtxConnectionDriver;
}): KtxScanDescriptionResumeStore {
  const path = descriptionsProgressPath(deps.connectionId);
  return {
    async load(inputHash) {
      let content: string;
      try {
        ({ content } = await deps.project.fileStore.readFile(path));
      } catch {
        return null;
      }
      try {
        const record = JSON.parse(content) as DescriptionsProgressRecord | null;
        // A changed inputHash (schema or enrichment settings changed) ignores the
        // prior record and recomputes — spec-19's inputHash-gated resume semantics.
        if (!record || record.inputHash !== inputHash || !Array.isArray(record.descriptions)) {
          return null;
        }
        return record.descriptions;
      } catch {
        return null;
      }
    },
    async flush({ inputHash, snapshot, descriptionUpdates, changedTables }) {
      const record: DescriptionsProgressRecord = { inputHash, descriptions: descriptionUpdates };
      await writeJsonArtifact(
        deps.project,
        path,
        record,
        `scan(${LIVE_DATABASE_ADAPTER}): flush enrichment descriptions progress syncId=${deps.syncId}`,
      );
      await writeLocalScanManifestShards({
        project: deps.project,
        connectionId: deps.connectionId,
        syncId: deps.syncId,
        driver: deps.driver,
        snapshot,
        descriptionUpdates,
        dryRun: false,
        onlyChangedTables: changedTables,
      });
    },
  };
}

async function writeJsonArtifact(
  project: KtxLocalProject,
  path: string,
  value: unknown,
  commitMessage: string,
): Promise<void> {
  await project.fileStore.writeFile(
    path,
    `${JSON.stringify(value, null, 2)}\n`,
    LOCAL_AUTHOR,
    LOCAL_AUTHOR_EMAIL,
    commitMessage,
  );
}

export async function writeLocalScanManifestShards(
  input: WriteLocalScanManifestShardsInput,
): Promise<WriteLocalScanManifestShardsResult> {
  if (input.dryRun) {
    return {
      manifestShards: [],
      manifestShardsWritten: 0,
    };
  }

  const siblingTargets = await federatedSiblingTargets(input.project, input.connectionId);
  const existing = await loadExistingManifestState(
    input.project,
    input.connectionId,
    input.snapshot,
    siblingTargets,
    input.refusedJoins,
  );
  const { shards } = buildLiveDatabaseManifestShards({
    connectionType: input.driver.toUpperCase(),
    tables: snapshotTablesToManifestData(input.snapshot, input.descriptionUpdates),
    sourceNames: existing.sourceNames,
    joins: relationshipJoins(input.snapshot, input.relationshipUpdate),
    existingDescriptions: existing.descriptions,
    existingPreservedJoins: existing.preservedJoins,
    existingUnmatchedRowShares: existing.unmatchedRowShares,
    existingUsage: existing.usage,
    federatedSiblingTargets: siblingTargets,
    mapColumnType: (dimensionType) => dimensionType,
  });

  const changedRefs =
    input.onlyChangedTables && new Set([...input.onlyChangedTables].map((key) => tableRefText(tableRefFromKey(key))));
  const manifestShards: string[] = [];
  for (const [shardKey, shard] of [...shards.entries()].sort(([left], [right]) => left.localeCompare(right))) {
    if (changedRefs && !Object.values(shard.tables).some((entry) => changedRefs.has(entry.table))) {
      continue;
    }
    const path = `${schemaDir(input.connectionId)}/${shardKey}.yaml`;
    await input.project.fileStore.writeFile(
      path,
      YAML.stringify(shard, { indent: 2, lineWidth: 0, version: '1.1' }),
      LOCAL_AUTHOR,
      LOCAL_AUTHOR_EMAIL,
      `scan(${LIVE_DATABASE_ADAPTER}): write manifest shard ${shardKey} syncId=${input.syncId}`,
    );
    manifestShards.push(path);
  }

  return {
    manifestShards,
    manifestShardsWritten: manifestShards.length,
  };
}

async function writeEnrichmentDescriptionArtifacts(input: {
  project: KtxLocalProject;
  enrichmentRoot: string;
  syncId: string;
  enrichment: KtxLocalScanEnrichmentResult;
}): Promise<string[]> {
  const descriptionsArtifact = `${input.enrichmentRoot}/descriptions.json`;
  const embeddingsArtifact = `${input.enrichmentRoot}/embeddings.json`;
  const enrichmentArtifacts: string[] = [];

  if (
    input.enrichment.summary.tableDescriptions === 'completed' ||
    input.enrichment.summary.columnDescriptions === 'completed'
  ) {
    enrichmentArtifacts.push(descriptionsArtifact);
    await writeJsonArtifact(
      input.project,
      descriptionsArtifact,
      input.enrichment.descriptionUpdates,
      `scan(${LIVE_DATABASE_ADAPTER}): write enrichment descriptions syncId=${input.syncId}`,
    );
  }
  if (input.enrichment.summary.embeddings === 'completed') {
    enrichmentArtifacts.push(embeddingsArtifact);
    await writeJsonArtifact(
      input.project,
      embeddingsArtifact,
      columnEmbeddingsArtifact(input.project.config.scan.enrichment, input.enrichment.embeddingUpdates),
      `scan(${LIVE_DATABASE_ADAPTER}): write enrichment embeddings syncId=${input.syncId}`,
    );
  }
  return enrichmentArtifacts;
}

/**
 * Promote the descriptions + embeddings into the queryable `_schema` manifest
 * (and the raw enrichment artifacts) before relationship detection runs. The
 * generated joins and the relationship diagnostics are deliberately left to the
 * final write, so an interrupted relationship stage never loses the paid LLM
 * enrichment and never emits empty relationship diagnostics.
 */
export async function writeLocalScanEnrichmentCheckpoint(
  input: WriteLocalScanEnrichmentArtifactsInput,
): Promise<WriteLocalScanEnrichmentArtifactsResult> {
  if (input.dryRun) {
    return { enrichmentArtifacts: [], manifestShards: [], manifestShardsWritten: 0 };
  }

  const enrichmentArtifacts = await writeEnrichmentDescriptionArtifacts({
    project: input.project,
    enrichmentRoot: artifactDir(input.connectionId, input.syncId),
    syncId: input.syncId,
    enrichment: input.enrichment,
  });
  const manifestResult = await writeLocalScanManifestShards({
    project: input.project,
    connectionId: input.connectionId,
    syncId: input.syncId,
    driver: input.driver,
    snapshot: input.enrichment.snapshot,
    descriptionUpdates: input.enrichment.descriptionUpdates,
    dryRun: false,
  });

  return {
    enrichmentArtifacts,
    manifestShards: manifestResult.manifestShards,
    manifestShardsWritten: manifestResult.manifestShardsWritten,
  };
}

export async function writeLocalScanEnrichmentArtifacts(
  input: WriteLocalScanEnrichmentArtifactsInput,
): Promise<WriteLocalScanEnrichmentArtifactsResult> {
  if (input.dryRun) {
    return {
      enrichmentArtifacts: [],
      manifestShards: [],
      manifestShardsWritten: 0,
    };
  }

  const enrichmentRoot = artifactDir(input.connectionId, input.syncId);
  const relationshipsArtifact = `${enrichmentRoot}/relationships.json`;
  const relationshipProfileArtifact = `${enrichmentRoot}/relationship-profile.json`;
  const relationshipDiagnosticsArtifact = `${enrichmentRoot}/relationship-diagnostics.json`;
  const enrichmentArtifacts = await writeEnrichmentDescriptionArtifacts({
    project: input.project,
    enrichmentRoot,
    syncId: input.syncId,
    enrichment: input.enrichment,
  });
  enrichmentArtifacts.push(relationshipsArtifact, relationshipProfileArtifact, relationshipDiagnosticsArtifact);
  const hasResolvedRelationships = input.enrichment.resolvedRelationships !== null;
  const relationshipArtifacts = buildKtxRelationshipArtifacts({
    connectionId: input.connectionId,
    resolvedRelationships: hasResolvedRelationships ? (input.enrichment.resolvedRelationships ?? []) : undefined,
    compositeRelationships: input.enrichment.compositeRelationships ?? undefined,
    relationshipUpdate: input.enrichment.relationshipUpdate ?? {
      connectionId: input.connectionId,
      accepted: [],
      rejected: [],
      skipped: [],
    },
  });
  const relationshipProfile =
    input.enrichment.relationshipProfile ??
    emptyKtxRelationshipProfileArtifact({
      connectionId: input.connectionId,
      driver: input.driver,
      reason: 'relationship_profiling_not_run',
    });
  const relationshipDiagnostics = buildKtxRelationshipDiagnostics({
    connectionId: input.connectionId,
    artifacts: relationshipArtifacts,
    profile: relationshipProfile,
    warnings: input.enrichment.warnings,
    partial: input.enrichment.relationshipPartial,
    thresholds: input.relationshipSettings
      ? {
          acceptThreshold: input.relationshipSettings.acceptThreshold,
          reviewThreshold: input.relationshipSettings.reviewThreshold,
        }
      : undefined,
    policy: input.relationshipSettings
      ? {
          validationRequiredForManifest: input.relationshipSettings.validationRequiredForManifest,
          maxCandidatesPerColumn: input.relationshipSettings.maxCandidatesPerColumn,
          profileSampleRows: input.relationshipSettings.profileSampleRows,
          profileConcurrency: input.relationshipSettings.profileConcurrency,
          validationConcurrency: input.relationshipSettings.validationConcurrency,
        }
      : undefined,
  });

  await writeJsonArtifact(
    input.project,
    relationshipsArtifact,
    relationshipArtifacts,
    `scan(${LIVE_DATABASE_ADAPTER}): write enrichment relationships syncId=${input.syncId}`,
  );
  await writeJsonArtifact(
    input.project,
    relationshipProfileArtifact,
    relationshipProfile,
    `scan(${LIVE_DATABASE_ADAPTER}): write relationship profile syncId=${input.syncId}`,
  );
  await writeJsonArtifact(
    input.project,
    relationshipDiagnosticsArtifact,
    relationshipDiagnostics,
    `scan(${LIVE_DATABASE_ADAPTER}): write relationship diagnostics syncId=${input.syncId}`,
  );

  const manifestResult = await writeLocalScanManifestShards({
    project: input.project,
    connectionId: input.connectionId,
    syncId: input.syncId,
    driver: input.driver,
    snapshot: input.enrichment.snapshot,
    descriptionUpdates: input.enrichment.descriptionUpdates,
    relationshipUpdate: input.enrichment.relationshipUpdate,
    refusedJoins: refusedJoins(input.enrichment),
    dryRun: false,
  });

  return {
    enrichmentArtifacts,
    manifestShards: manifestResult.manifestShards,
    manifestShardsWritten: manifestResult.manifestShardsWritten,
  };
}
