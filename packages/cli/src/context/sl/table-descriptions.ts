import type { KtxFileStorePort } from '../core/file-store.js';
import { buildTableRef } from '../ingest/adapters/live-database/manifest.js';
import type { KtxTableRef } from '../scan/types.js';
import { DEFAULT_PRIORITY, resolveDescription } from './descriptions.js';
import { parseStoredYaml } from './parsed-yaml.js';
import { manifestColumnRenames } from './semantic-layer.service.js';
import { isSlYamlPath, slSourceNameForFile } from './source-files.js';

type Descriptions = Record<string, string>;

interface DescribedEntry {
  descriptions?: Descriptions;
  columns: Map<string, Descriptions>;
  /** Names the semantic layer gives to columns whose physical name has a dot. */
  aliases: Map<string, string>;
}

interface DescribedYaml {
  tables?: Record<string, { table: string; descriptions?: Descriptions; columns?: DescribedColumn[] }>;
  table?: string;
  sql?: string;
  descriptions?: Descriptions;
  column_overrides?: DescribedColumn[];
}

interface DescribedColumn {
  name: string;
  descriptions?: Descriptions;
}

export interface TableDescriptions {
  table(ref: KtxTableRef): string | null;
  column(ref: KtxTableRef, column: string): string | null;
}

function withoutNativeComment(descriptions: Descriptions | undefined): string | null {
  const { db: _db, ...rest } = descriptions ?? {};
  return resolveDescription(rest, { priority: DEFAULT_PRIORITY });
}

/**
 * Descriptions ktx holds for scanned tables. Native database comments are left
 * out, because scan snapshots already carry them as `comment`.
 */
export async function loadTableDescriptions(
  fileStore: Pick<KtxFileStorePort, 'listFiles' | 'readFile'>,
  connectionId: string,
): Promise<TableDescriptions> {
  const root = `semantic-layer/${connectionId}`;
  const paths = (await fileStore.listFiles(root)).files.filter(isSlYamlPath).sort();
  const isShard = (path: string) => path.startsWith(`${root}/_schema/`);
  const byTable = new Map<string, DescribedEntry>();
  const bySourceName = new Map<string, DescribedEntry>();

  for (const path of paths.filter(isShard)) {
    const { content } = await fileStore.readFile(path);
    let shard: DescribedYaml | null;
    try {
      shard = parseStoredYaml(fileStore, path, content) as DescribedYaml | null;
    } catch (error) {
      throw new Error(`${path}: ${error instanceof Error ? error.message : String(error)}`);
    }
    for (const [name, table] of Object.entries(shard?.tables ?? {})) {
      const entry: DescribedEntry = {
        descriptions: table.descriptions,
        columns: new Map(),
        aliases: manifestColumnRenames((table.columns ?? []).map((column) => column.name)),
      };
      for (const column of table.columns ?? []) {
        entry.columns.set(column.name, column.descriptions ?? {});
      }
      byTable.set(table.table, entry);
      bySourceName.set(name, entry);
    }
  }

  for (const path of paths.filter((file) => !isShard(file))) {
    const { content } = await fileStore.readFile(path);
    let overlay: DescribedYaml | null;
    try {
      overlay = parseStoredYaml(fileStore, path, content) as DescribedYaml | null;
    } catch {
      // A source file can be mid-edit; the scanned descriptions still apply.
      continue;
    }
    const entry = bySourceName.get(slSourceNameForFile(path, content));
    if (!overlay || overlay.table || overlay.sql || !entry) {
      continue;
    }
    entry.descriptions = { ...entry.descriptions, ...overlay.descriptions };
    for (const column of overlay.column_overrides ?? []) {
      const wanted = column.name.toLowerCase();
      const key = [...entry.columns.keys()].find((name) => (entry.aliases.get(name) ?? name).toLowerCase() === wanted);
      if (key === undefined) {
        continue;
      }
      entry.columns.set(key, { ...entry.columns.get(key), ...column.descriptions });
    }
  }

  return {
    table: (ref) => withoutNativeComment(byTable.get(buildTableRef(ref.name, ref.catalog, ref.db))?.descriptions),
    column: (ref, column) => withoutNativeComment(byTable.get(buildTableRef(ref.name, ref.catalog, ref.db))?.columns.get(column)),
  };
}
