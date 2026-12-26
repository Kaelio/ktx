import type { ContentResultCache, ContentResultCacheLookup } from '../cache/content-result-cache.js';
import { stableContentHash } from '../cache/content-result-cache.js';
import type { KtxDescriptionCachePort } from './description-generation.js';
import type { KtxScanLlmIdentity } from './enrichment-state.js';
import { tableRefKey } from './table-ref.js';
import type { KtxSchemaColumn, KtxSchemaSnapshot, KtxSchemaTable, KtxTableRef } from './types.js';

const TABLE_NAMESPACE = 'scan:description-table';
const COLUMN_NAMESPACE = 'scan:description-column';
const CONNECTION_NAMESPACE = 'scan:description-connection';

export interface ContentAddressedDescriptionCacheOptions {
  cache: ContentResultCache;
  snapshot: KtxSchemaSnapshot;
  llmIdentity: KtxScanLlmIdentity;
  connectionId?: string;
  runId: string;
  now?: () => Date;
}

function encodeKey(lookup: ContentResultCacheLookup): string {
  return JSON.stringify([lookup.namespace, lookup.scopeKey, lookup.inputHash]);
}

function decodeKey(key: string): ContentResultCacheLookup | null {
  try {
    const [namespace, scopeKey, inputHash] = JSON.parse(key) as unknown[];
    if (typeof namespace !== 'string' || typeof scopeKey !== 'string' || typeof inputHash !== 'string') {
      return null;
    }
    return { namespace, scopeKey, inputHash };
  } catch {
    return null;
  }
}

function tableContent(table: KtxSchemaTable): Record<string, unknown> {
  return {
    catalog: table.catalog,
    db: table.db,
    name: table.name,
    comment: table.comment,
    columns: table.columns.map((column) => ({
      name: column.name,
      nativeType: column.nativeType,
      comment: column.comment,
    })),
  };
}

function columnContent(column: KtxSchemaColumn): Record<string, unknown> {
  return {
    name: column.name,
    nativeType: column.nativeType,
    comment: column.comment,
  };
}

/**
 * Content-addressed description cache backed by the local content result store.
 * Keys include the current snapshot's table/column structure and the LLM identity,
 * so unchanged descriptions survive unrelated schema or scope changes while edits
 * to the referenced table or column invalidate the old entry.
 */
export class ContentAddressedDescriptionCache implements KtxDescriptionCachePort {
  private readonly cache: ContentResultCache;
  private readonly snapshot: KtxSchemaSnapshot;
  private readonly llmIdentity: KtxScanLlmIdentity;
  private readonly connectionId: string;
  private readonly runId: string;
  private readonly now: () => Date;
  private readonly tablesByKey: Map<string, KtxSchemaTable>;

  constructor(options: ContentAddressedDescriptionCacheOptions) {
    this.cache = options.cache;
    this.snapshot = options.snapshot;
    this.llmIdentity = options.llmIdentity;
    this.connectionId = options.connectionId ?? options.snapshot.connectionId;
    this.runId = options.runId;
    this.now = options.now ?? (() => new Date());
    this.tablesByKey = new Map(options.snapshot.tables.map((table) => [tableRefKey(table), table]));
  }

  buildTableKey(table: KtxTableRef): string {
    const snapshotTable = this.tablesByKey.get(tableRefKey(table));
    if (!snapshotTable) {
      return '';
    }
    return encodeKey({
      namespace: TABLE_NAMESPACE,
      scopeKey: this.connectionId,
      inputHash: stableContentHash({
        connectionId: this.connectionId,
        driver: this.snapshot.driver,
        llmIdentity: this.llmIdentity,
        table: tableContent(snapshotTable),
      }),
    });
  }

  buildColumnKey(table: KtxTableRef, columnName: string): string {
    const snapshotTable = this.tablesByKey.get(tableRefKey(table));
    const snapshotColumn = snapshotTable?.columns.find((column) => column.name === columnName);
    if (!snapshotTable || !snapshotColumn) {
      return '';
    }
    return encodeKey({
      namespace: COLUMN_NAMESPACE,
      scopeKey: this.connectionId,
      inputHash: stableContentHash({
        connectionId: this.connectionId,
        driver: this.snapshot.driver,
        llmIdentity: this.llmIdentity,
        table: { catalog: snapshotTable.catalog, db: snapshotTable.db, name: snapshotTable.name },
        column: columnContent(snapshotColumn),
      }),
    });
  }

  buildConnectionKey(connectionName: string): string {
    return encodeKey({
      namespace: CONNECTION_NAMESPACE,
      scopeKey: this.connectionId,
      inputHash: stableContentHash({
        connectionId: this.connectionId,
        driver: this.snapshot.driver,
        llmIdentity: this.llmIdentity,
        connectionName,
        tables: this.snapshot.tables.map(tableContent),
      }),
    });
  }

  async get(key: string): Promise<string | null> {
    const lookup = decodeKey(key);
    if (!lookup) {
      return null;
    }
    const record = await this.cache.findCompletedResult<string>(lookup);
    return typeof record?.output === 'string' ? record.output : null;
  }

  async set(key: string, value: string): Promise<void> {
    const lookup = decodeKey(key);
    if (!lookup) {
      return;
    }
    await this.cache.saveCompletedResult({
      runId: this.runId,
      ...lookup,
      output: value,
      metadata: { connectionId: this.connectionId, kind: lookup.namespace },
      updatedAt: this.now().toISOString(),
    });
  }
}
