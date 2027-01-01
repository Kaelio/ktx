import type { KtxLocalProject } from '../../context/project/project.js';
import { buildTableRef, type LiveDatabaseManifestShard } from '../ingest/adapters/live-database/manifest.js';
import { isKtxDataDictionaryCandidate, KTX_DATA_DICTIONARY_MAX_DISTINCT_VALUES } from '../../context/scan/data-dictionary.js';
import { parseStoredYaml } from './parsed-yaml.js';
import { isSlYamlPath } from './source-files.js';

export interface SlDictionaryEntry {
  connectionId: string;
  sourceName: string;
  columnName: string;
  value: string;
  cardinality: number | null;
  /** True when the column's entries are all of its values. */
  complete: boolean;
}

interface RelationshipProfileColumn {
  table?: { catalog?: string | null; db?: string | null; name?: string };
  column?: string;
  nativeType?: string;
  normalizedType?: string;
  distinctCount?: number;
  sampleValues?: unknown[];
  distinctValues?: unknown[];
}

interface RelationshipProfileArtifact {
  connectionId?: string;
  columns?: Record<string, RelationshipProfileColumn>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseProfile(raw: string): RelationshipProfileArtifact | null {
  const parsed = JSON.parse(raw) as unknown;
  if (!isRecord(parsed)) {
    return null;
  }
  return parsed as RelationshipProfileArtifact;
}

function normalizedValues(values: unknown[] | undefined): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values ?? []) {
    const text = String(value);
    if (text.trim().length === 0 || seen.has(text)) {
      continue;
    }
    seen.add(text);
    result.push(text);
  }
  return result.sort((left, right) => left.localeCompare(right));
}

async function loadManifestSourceNames(project: KtxLocalProject, connectionId: string): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  const { files } = await project.fileStore.listFiles(`semantic-layer/${connectionId}/_schema`);
  for (const path of files.filter(isSlYamlPath)) {
    const { content } = await project.fileStore.readFile(path);
    try {
      const shard = parseStoredYaml(project.fileStore, path, content) as LiveDatabaseManifestShard | null;
      for (const [name, entry] of Object.entries(shard?.tables ?? {})) {
        names.set(entry.table, name);
      }
    } catch (error) {
      throw new Error(`${path}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return names;
}

function columnEntries(
  connectionId: string,
  column: RelationshipProfileColumn,
  sourceNames: ReadonlyMap<string, string>,
): SlDictionaryEntry[] {
  const { catalog = null, db = null, name: tableName } = column.table ?? {};
  const columnName = column.column;
  if (!tableName || !columnName) {
    return [];
  }
  const sourceName = sourceNames.get(buildTableRef(tableName, catalog, db)) ?? tableName;

  const columnType = column.normalizedType ?? column.nativeType ?? '';
  if (!isKtxDataDictionaryCandidate(columnType, columnName)) {
    return [];
  }

  const sampledCount = typeof column.distinctCount === 'number' ? column.distinctCount : null;
  const cardinality = column.distinctValues?.length ?? sampledCount;
  if (cardinality !== null && cardinality > KTX_DATA_DICTIONARY_MAX_DISTINCT_VALUES) {
    return [];
  }

  return normalizedValues(column.distinctValues ?? column.sampleValues).map((value) => ({
    connectionId,
    sourceName,
    columnName,
    value,
    cardinality,
    complete: column.distinctValues !== undefined,
  }));
}

async function latestProfilePath(project: KtxLocalProject, connectionId: string): Promise<string | null> {
  const root = `raw-sources/${connectionId}/live-database`;
  let files: string[];
  try {
    files = (await project.fileStore.listFiles(root)).files;
  } catch {
    return null;
  }

  return (
    files
      .filter((path) => path.endsWith('/enrichment/relationship-profile.json'))
      .sort((left, right) => left.localeCompare(right))
      .at(-1) ?? null
  );
}

export async function loadLatestSlDictionaryEntries(
  project: KtxLocalProject,
  connectionIds: readonly string[],
): Promise<SlDictionaryEntry[]> {
  const entries: SlDictionaryEntry[] = [];
  for (const connectionId of [...new Set(connectionIds)].sort()) {
    const path = await latestProfilePath(project, connectionId);
    if (!path) {
      continue;
    }
    const raw = await project.fileStore.readFile(path);
    const profile = parseProfile(raw.content);
    const sourceNames = await loadManifestSourceNames(project, connectionId);
    const profileConnectionId = profile?.connectionId ?? connectionId;
    for (const column of Object.values(profile?.columns ?? {})) {
      entries.push(...columnEntries(profileConnectionId, column, sourceNames));
    }
  }
  return entries.sort(
    (left, right) =>
      left.connectionId.localeCompare(right.connectionId) ||
      left.sourceName.localeCompare(right.sourceName) ||
      left.columnName.localeCompare(right.columnName) ||
      left.value.localeCompare(right.value),
  );
}
