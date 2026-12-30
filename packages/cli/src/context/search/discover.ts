import type { KtxEmbeddingPort } from '../../context/core/embedding.js';
import { buildTableRef } from '../../context/ingest/adapters/live-database/manifest.js';
import type { KtxLocalProject } from '../../context/project/project.js';
import { scannedColumnSimilarities } from '../../context/scan/column-similarity.js';
import { columnId } from '../../context/scan/local-enrichment.js';
import type { KtxScanReport, KtxSchemaTable, KtxTableRef } from '../../context/scan/types.js';
import { DEFAULT_PRIORITY, resolveDescription } from '../../context/sl/descriptions.js';
import { loadLocalSlSourceRecords, localSlSourceSimilarities } from '../../context/sl/local-sl.js';
import { manifestColumnRenames } from '../../context/sl/semantic-layer.service.js';
import { loadTableDescriptions, type TableDescriptions } from '../../context/sl/table-descriptions.js';
import { readLocalKnowledgePage, searchLocalKnowledgePages } from '../wiki/local-knowledge.js';

type KtxDiscoverDataKind = 'wiki' | 'sl_source' | 'sl_measure' | 'sl_dimension' | 'table' | 'column';
type KtxDiscoverDataMatchedOn = 'name' | 'display' | 'description' | 'comment' | 'expr' | 'body';

export interface KtxDiscoverDataInput {
  query: string;
  connectionId?: string;
  kinds?: KtxDiscoverDataKind[];
  limit?: number;
}

interface KtxDiscoverDataRef {
  kind: KtxDiscoverDataKind;
  id: string;
  score: number;
  summary: string | null;
  snippet: string | null;
  matchedOn: KtxDiscoverDataMatchedOn;
  connectionId?: string;
  tableRef?: KtxTableRef;
  columnName?: string;
}

export type KtxDiscoverDataResponse = KtxDiscoverDataRef[];

export interface KtxDiscoverDataServiceOptions {
  userId?: string;
  embeddingService?: KtxEmbeddingPort | null;
}

interface TextField {
  matchedOn: KtxDiscoverDataMatchedOn;
  text: string | null | undefined;
  weight: number;
}

interface FieldMatch {
  matchedOn: KtxDiscoverDataMatchedOn;
  text: string | null;
}

interface Item {
  kind: KtxDiscoverDataKind;
  /** Names that identify the item: a page's key and title, a table, or a column or measure with its table. */
  names: string[];
  /** A column or measure name without its table, which other tables may carry too. */
  bareName?: string;
  /** Set when the item stands for a scanned table or column; equal across the semantic layer and the raw schema. */
  physicalKey?: string;
  fields: TextField[];
  /** Embedding similarity to the query. A table, column or measure takes that of its source; see `mergePhysical` for scanned columns. */
  similarity?: number;
  /** The similarity is the item's own, so it can bring the item in without a word in common. */
  ownSimilarity?: boolean;
  physical?: Pick<KtxDiscoverDataRef, 'tableRef' | 'columnName'>;
  ref(match: FieldMatch): Omit<KtxDiscoverDataRef, 'score' | 'kind' | 'matchedOn'>;
}

interface LatestScan {
  report: KtxScanReport;
  rawSourcesDir: string;
  tables: KtxSchemaTable[];
  /** Path of the scan's column embeddings, when it has any. */
  embeddingsPath: string | null;
  descriptions: TableDescriptions;
}

const PROSE: ReadonlySet<KtxDiscoverDataMatchedOn> = new Set(['description', 'comment', 'expr', 'body']);

// A page has far more text for a question to match than a table or column has.
const PAGE_WEIGHT = 0.85;

const ALL_KINDS: KtxDiscoverDataKind[] = ['wiki', 'sl_source', 'sl_measure', 'sl_dimension', 'table', 'column'];

function normalize(value: string | null | undefined): string {
  return (value ?? '').toLowerCase();
}

function queryTerms(query: string): string[] {
  return query
    .toLowerCase()
    .split(/[^a-z0-9_]+/u)
    .map((term) => term.trim())
    .filter(Boolean);
}

function hasKind(kinds: ReadonlySet<KtxDiscoverDataKind>, kind: KtxDiscoverDataKind): boolean {
  return kinds.has(kind);
}

function cap200(value: string | null | undefined): string | null {
  if (!value) {
    return null;
  }
  const compact = value.replace(/\s+/g, ' ').trim();
  return compact.length > 200 ? compact.slice(0, 200) : compact;
}

function snippetAround(text: string | null | undefined, terms: readonly string[]): string | null {
  if (!text) {
    return null;
  }
  const lower = text.toLowerCase();
  const index =
    terms
      .map((term) => lower.indexOf(term))
      .filter((position) => position >= 0)
      .sort((a, b) => a - b)[0] ?? 0;
  return cap200(text.slice(Math.max(0, index - 60), index + 140));
}

function textScore(value: string | null | undefined, terms: readonly string[]): number {
  const haystack = normalize(value);
  if (!haystack || terms.length === 0) {
    return 0;
  }
  const matched = terms.filter((term) => haystack.includes(term)).length;
  return matched / terms.length;
}

function wordsOf(value: string | null | undefined): string[] {
  return (value ?? '')
    .replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2')
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
    .map((word) => word.replace(/ies$/, 'y').replace(/(ch|sh|s|x)es$/, '$1').replace(/s$/, ''));
}

/**
 * Share of the query taken up by a name that it spells out in full, per item.
 * A bare name that several items of a kind carry (`status`, `id`) singles none of
 * them out, so it doesn't count.
 */
function namedShares(queryWords: ReadonlySet<string>, items: readonly Item[]): Map<Item, number> {
  const shareOf = (name: string): number => {
    const words = new Set(wordsOf(name));
    return [...words].every((word) => queryWords.has(word)) ? words.size / queryWords.size : 0;
  };
  const bareKey = ({ kind, bareName }: Item) => JSON.stringify([kind, wordsOf(bareName)]);
  const bareCounts = new Map<string, number>();
  for (const item of items) {
    bareCounts.set(bareKey(item), (bareCounts.get(bareKey(item)) ?? 0) + 1);
  }
  return new Map(
    items.map((item) => {
      const singled = item.bareName !== undefined && bareCounts.get(bareKey(item)) === 1;
      return [item, Math.max(...[...item.names, ...(singled ? [item.bareName!] : [])].map(shareOf))];
    }),
  );
}

/** Okapi BM25 over all items as one corpus, so that scores of different kinds compare. Names count twice. */
function wordRelevance(queryWords: ReadonlySet<string>, items: readonly Item[]): Map<Item, number> {
  const k1 = 1.2;
  const b = 0.75;
  const documents = items.map((item) => {
    const names = new Set(item.names.flatMap(wordsOf));
    const texts = new Map(item.fields.map((field) => [field.text, field.matchedOn]));
    const rest = [...texts].flatMap(([text, matchedOn]) =>
      wordsOf(text).filter((word) => PROSE.has(matchedOn) || !names.has(word)),
    );
    const counts = new Map<string, number>();
    for (const word of [...names, ...names, ...rest]) {
      if (queryWords.has(word)) {
        counts.set(word, (counts.get(word) ?? 0) + 1);
      }
    }
    return { item, counts, length: names.size * 2 + rest.length };
  });
  const averageLength = documents.reduce((sum, { length }) => sum + length, 0) / Math.max(1, documents.length);
  const rarity = new Map(
    [...queryWords].map((word) => {
      const holders = documents.filter(({ counts }) => counts.has(word)).length;
      return [word, Math.log(1 + (documents.length - holders + 0.5) / (holders + 0.5))];
    }),
  );
  return new Map(
    documents.map(({ item, counts, length }) => {
      const norm = k1 * (1 - b + (b * length) / averageLength);
      const score = [...counts].reduce((sum, [word, n]) => sum + (rarity.get(word)! * n * (k1 + 1)) / (n + norm), 0);
      return [item, score];
    }),
  );
}

function pageTitle(content: string): string | null {
  return content.match(/^#\s+(.+)$/m)?.[1] ?? null;
}

function bestField(fields: readonly TextField[], terms: readonly string[]): FieldMatch | null {
  const scored = fields
    .map((field) => ({
      matchedOn: field.matchedOn,
      score: textScore(field.text, terms) * field.weight,
      text: field.text ?? null,
    }))
    .filter((field) => field.score > 0)
    .sort((left, right) => right.score - left.score || left.matchedOn.localeCompare(right.matchedOn));
  return scored[0] ?? null;
}

function proseField(fields: readonly TextField[]): FieldMatch {
  const { matchedOn, text } = fields.find((field) => field.text && PROSE.has(field.matchedOn)) ?? fields[0]!;
  return { matchedOn, text: text ?? null };
}

function displayForTable(table: KtxTableRef): string {
  return [table.catalog, table.db, table.name].filter((part): part is string => Boolean(part)).join('.');
}

function tableRef(table: KtxSchemaTable): KtxTableRef {
  return { catalog: table.catalog, db: table.db, name: table.name };
}

function physicalKey(connectionId: string, table: string, column?: string): string {
  return JSON.stringify([connectionId, table, column ?? null]);
}

function withoutQuotes(table: string): string {
  return table.replace(/(^|\.)["`[](.+?)["`\]](?=\.|$)/g, '$1$2');
}

async function readJson<T>(project: KtxLocalProject, path: string): Promise<T> {
  return JSON.parse((await project.fileStore.readFile(path)).content) as T;
}

async function latestScan(project: KtxLocalProject, connectionId: string): Promise<LatestScan | null> {
  const root = `raw-sources/${connectionId}/live-database`;
  let files: string[];
  try {
    files = (await project.fileStore.listFiles(root)).files;
  } catch {
    return null;
  }

  const reportPath = files
    .filter((path) => path.endsWith('/scan-report.json'))
    .sort()
    .at(-1);
  if (!reportPath) {
    return null;
  }
  const report = await readJson<KtxScanReport>(project, reportPath);
  const rawSourcesDir = report.artifactPaths.rawSourcesDir ?? reportPath.slice(0, -'/scan-report.json'.length);
  const listedTables = await project.fileStore.listFiles(`${rawSourcesDir}/tables`);
  const tables: KtxSchemaTable[] = [];
  for (const path of listedTables.files.filter((file) => file.endsWith('.json')).sort()) {
    tables.push(await readJson<KtxSchemaTable>(project, path));
  }
  const embeddingsPath = `${rawSourcesDir}/enrichment/embeddings.json`;
  return {
    report,
    rawSourcesDir,
    tables,
    embeddingsPath: files.includes(embeddingsPath) ? embeddingsPath : null,
    descriptions: await loadTableDescriptions(project.fileStore, connectionId),
  };
}

/** Pages and sources are compared with the same query, so the provider embeds it once. */
function embeddingOnce(service: KtxEmbeddingPort, query: string): KtxEmbeddingPort {
  let embedding: Promise<number[]> | undefined;
  return {
    maxBatchSize: service.maxBatchSize,
    computeEmbedding: (text) =>
      text === query ? (embedding ??= service.computeEmbedding(query)) : service.computeEmbedding(text),
    computeEmbeddingsBulk: (texts) => service.computeEmbeddingsBulk(texts),
  };
}

function configuredConnectionIds(project: KtxLocalProject, connectionId?: string): string[] {
  return connectionId ? [connectionId] : Object.keys(project.config.connections).sort();
}

async function wikiItems(
  project: KtxLocalProject,
  input: KtxDiscoverDataInput,
  options: KtxDiscoverDataServiceOptions,
  terms: readonly string[],
): Promise<Item[]> {
  const results = await searchLocalKnowledgePages(project, {
    query: input.query,
    userId: options.userId,
    connectionId: input.connectionId,
    embeddingService: options.embeddingService ?? null,
  });
  const items: Item[] = [];
  for (const result of results) {
    const page = await readLocalKnowledgePage(project, { key: result.key, userId: options.userId });
    const content = page?.content ?? '';
    const title = pageTitle(content);
    items.push({
      kind: 'wiki',
      names: title ? [result.key, title] : [result.key],
      similarity: result.similarity,
      ownSimilarity: true,
      fields: [
        { matchedOn: 'name', text: result.key, weight: 1.1 },
        { matchedOn: 'name', text: title, weight: 1.1 },
        { matchedOn: 'description', text: result.summary, weight: 1 },
        { matchedOn: 'body', text: content, weight: 0.8 },
      ],
      ref: () => ({
        id: result.key,
        summary: result.summary || null,
        snippet: snippetAround(content, terms),
      }),
    });
  }
  return items;
}

async function slItems(
  project: KtxLocalProject,
  input: KtxDiscoverDataInput,
  options: KtxDiscoverDataServiceOptions,
  kinds: ReadonlySet<KtxDiscoverDataKind>,
  terms: readonly string[],
): Promise<Item[]> {
  const items: Item[] = [];
  const embeddingService = options.embeddingService ?? null;
  const queryEmbedding = await embeddingService?.computeEmbedding(input.query).catch(() => null);
  for (const connectionId of configuredConnectionIds(project, input.connectionId)) {
    const records = await loadLocalSlSourceRecords(project, { connectionId });
    const similarities =
      embeddingService && queryEmbedding
        ? await localSlSourceSimilarities(project, { queryEmbedding, records, embeddingService })
        : null;
    for (const record of records) {
      const { source } = record;
      const table = source.table && withoutQuotes(source.table);
      const similarity = similarities?.get(record);
      if (hasKind(kinds, 'sl_source')) {
        const description = resolveDescription(source.descriptions, { priority: DEFAULT_PRIORITY });
        items.push({
          kind: 'sl_source',
          names: [source.name],
          similarity,
          ...(table ? { physicalKey: physicalKey(connectionId, table) } : {}),
          fields: [
            { matchedOn: 'name', text: source.name, weight: 1.2 },
            { matchedOn: 'description', text: description, weight: 1 },
            { matchedOn: 'display', text: source.table ?? source.sql ?? null, weight: 0.8 },
          ],
          ref: (match) => ({
            id: source.name,
            connectionId,
            summary: description,
            snippet:
              match.matchedOn === 'description'
                ? snippetAround(description, terms)
                : cap200(
                    `${source.name}: ${[
                      ...source.measures.map((measure) => measure.name),
                      ...source.columns.map((column) => column.name),
                    ]
                      .slice(0, 3)
                      .join(', ')}`,
                  ),
          }),
        });
      }

      if (hasKind(kinds, 'sl_measure')) {
        for (const measure of source.measures) {
          items.push({
            kind: 'sl_measure',
            names: [`${source.name}.${measure.name}`],
            bareName: measure.name,
            similarity,
            fields: [
              { matchedOn: 'name', text: measure.name, weight: 1.2 },
              { matchedOn: 'description', text: measure.description, weight: 1 },
              { matchedOn: 'expr', text: measure.expr, weight: 0.9 },
            ],
            ref: () => ({
              id: `${source.name}.${measure.name}`,
              connectionId,
              summary: measure.description ?? null,
              snippet: cap200(measure.expr),
            }),
          });
        }
      }

      if (hasKind(kinds, 'sl_dimension')) {
        for (const column of source.columns) {
          const description = resolveDescription(column.descriptions, { priority: DEFAULT_PRIORITY });
          items.push({
            kind: 'sl_dimension',
            names: [`${source.name}.${column.name}`],
            bareName: column.name,
            similarity,
            ...(table ? { physicalKey: physicalKey(connectionId, table, column.name) } : {}),
            fields: [
              { matchedOn: 'name', text: column.name, weight: 1.2 },
              { matchedOn: 'display', text: `${source.name}.${column.name}`, weight: 1.1 },
              { matchedOn: 'description', text: description, weight: 1 },
              { matchedOn: 'expr', text: column.expr, weight: 0.9 },
            ],
            ref: () => ({
              id: `${source.name}.${column.name}`,
              connectionId,
              summary: description,
              snippet: cap200(`${column.name} (${column.type})`),
            }),
          });
        }
      }
    }
  }
  return items;
}

async function rawItems(
  project: KtxLocalProject,
  input: KtxDiscoverDataInput,
  options: KtxDiscoverDataServiceOptions,
  kinds: ReadonlySet<KtxDiscoverDataKind>,
  terms: readonly string[],
): Promise<Item[]> {
  const items: Item[] = [];
  const proseSnippet = (match: FieldMatch, otherwise: string) =>
    match.matchedOn === 'description' || match.matchedOn === 'comment'
      ? snippetAround(match.text, terms)
      : cap200(otherwise);
  for (const connectionId of configuredConnectionIds(project, input.connectionId)) {
    const scan = await latestScan(project, connectionId);
    if (!scan) {
      continue;
    }
    const queryEmbedding =
      scan.embeddingsPath && hasKind(kinds, 'column')
        ? await options.embeddingService?.computeEmbedding(input.query).catch(() => null)
        : null;
    const similarities = queryEmbedding
      ? await scannedColumnSimilarities(project, {
          connectionId,
          artifactPath: scan.embeddingsPath!,
          queryEmbedding,
        })
      : null;
    for (const table of scan.tables) {
      const ref = tableRef(table);
      const display = displayForTable(ref);
      if (hasKind(kinds, 'table')) {
        const description = scan.descriptions.table(ref);
        items.push({
          kind: 'table',
          names: [table.name, display],
          physicalKey: physicalKey(connectionId, buildTableRef(ref.name, ref.catalog, ref.db)),
          physical: { tableRef: ref },
          fields: [
            { matchedOn: 'name', text: table.name, weight: 1.2 },
            { matchedOn: 'display', text: display, weight: 1.1 },
            { matchedOn: 'description', text: description, weight: 1 },
            { matchedOn: 'comment', text: table.comment, weight: 1 },
          ],
          ref: (match) => ({
            id: display,
            connectionId,
            summary: description ?? table.comment,
            snippet: proseSnippet(match, table.columns.slice(0, 5).map((column) => column.name).join(', ')),
          }),
        });
      }

      if (hasKind(kinds, 'column')) {
        const aliases = manifestColumnRenames(table.columns.map((column) => column.name));
        for (const column of table.columns) {
          const description = scan.descriptions.column(ref, column.name);
          const similarity = similarities?.get(columnId(table, column));
          items.push({
            kind: 'column',
            names: [`${table.name}.${column.name}`, `${display}.${column.name}`],
            bareName: column.name,
            similarity,
            ownSimilarity: similarity !== undefined && similarity > 0,
            physicalKey: physicalKey(
              connectionId,
              buildTableRef(ref.name, ref.catalog, ref.db),
              aliases.get(column.name) ?? column.name,
            ),
            physical: { tableRef: ref, columnName: column.name },
            fields: [
              { matchedOn: 'name', text: column.name, weight: 1.2 },
              { matchedOn: 'display', text: `${display}.${column.name}`, weight: 1.1 },
              { matchedOn: 'description', text: description, weight: 1 },
              { matchedOn: 'comment', text: column.comment, weight: 1 },
            ],
            ref: (match) => ({
              id: `${display}.${column.name}`,
              connectionId,
              summary: description ?? column.comment,
              snippet: proseSnippet(match, column.nativeType),
            }),
          });
        }
      }
    }
  }
  return items;
}

/** A column counts half for itself and half for its table. */
function blended(source: number | undefined, column: number | undefined): number | undefined {
  return source === undefined || column === undefined ? (column ?? source) : (source + column) / 2;
}

/** Lists each table and column once: where the semantic layer covers a raw item, its item takes over the raw text and names. */
function mergePhysical(semanticLayer: readonly Item[], rawSchema: readonly Item[]): Item[] {
  const rawByKey = new Map(rawSchema.map((item) => [item.physicalKey, item]));
  const covered = new Set<Item>();
  const merged = semanticLayer.map((item) => {
    const raw = item.physicalKey === undefined ? undefined : rawByKey.get(item.physicalKey);
    if (!raw) {
      return item;
    }
    covered.add(raw);
    return {
      ...item,
      names: [...item.names, ...raw.names],
      fields: [...item.fields, ...raw.fields],
      similarity: blended(item.similarity, raw.similarity),
      ownSimilarity: raw.ownSimilarity,
      physical: raw.physical,
    };
  });
  return [...merged, ...rawSchema.filter((item) => !covered.has(item))];
}

interface RankedRef {
  ref: Omit<KtxDiscoverDataRef, 'score'>;
  share: number;
  score: number;
}

/**
 * Keeps many pages on one subject from burying the table that answers, and the other
 * way round: while both are left, at most two of one side follow each other.
 */
function mixSides(ranked: readonly RankedRef[]): RankedRef[] {
  const pages = ranked.filter(({ ref }) => ref.kind === 'wiki');
  const data = ranked.filter(({ ref }) => ref.kind !== 'wiki');
  const mixed: RankedRef[] = [];
  while (pages.length > 0 && data.length > 0) {
    const better = pages[0]!.score > data[0]!.score ? pages : data;
    const lastTwo = mixed.slice(-2).map(({ ref }) => (ref.kind === 'wiki' ? pages : data));
    const repeated = lastTwo.length === 2 && lastTwo.every((side) => side === better);
    const side = repeated ? (better === pages ? data : pages) : better;
    mixed.push(side.shift()!);
  }
  return [...mixed, ...pages, ...data];
}

function rankItems(query: string, terms: readonly string[], items: readonly Item[]): KtxDiscoverDataRef[] {
  const queryWords = new Set(wordsOf(query));
  const relevance = wordRelevance(queryWords, items);
  const shares = namedShares(queryWords, items);
  const topRelevance = [...relevance.values()].reduce((top, value) => Math.max(top, value), 0) || 1;
  const topSimilarity = items.reduce((top, item) => Math.max(top, item.similarity ?? 0), 0) || 1;

  const ranked = items
    .flatMap((item): RankedRef[] => {
      // Without a word in common, only an item's own similarity counts: its table's would bring in every column.
      const match = bestField(item.fields, terms) ?? (item.ownSimilarity ? proseField(item.fields) : null);
      if (!match) {
        return [];
      }
      const words = (relevance.get(item) ?? 0) / topRelevance;
      const relevant =
        item.similarity === undefined ? words : (words + Math.max(0, item.similarity) / topSimilarity) / 2;
      const share = shares.get(item) ?? 0;
      // A name that makes up half the query goes first; one mentioned in a longer question only settles ties.
      const score = share >= 0.5 ? 1 + share : relevant * (item.kind === 'wiki' ? PAGE_WEIGHT : 1);
      return [{ ref: { kind: item.kind, ...item.ref(match), matchedOn: match.matchedOn, ...item.physical }, share, score }];
    })
    .sort(
      (left, right) =>
        right.score - left.score || right.share - left.share || left.ref.id.localeCompare(right.ref.id),
    );
  const topScore = ranked[0]?.score || 1;
  const named = ranked.filter(({ score }) => score > 1);
  let ceiling = 1;
  return [...named, ...mixSides(ranked.slice(named.length))].map(({ ref, score }) => {
    ceiling = Math.min(ceiling, score / topScore);
    // 3 decimals is plenty for a relative-rank hint; 6 just spent bytes on noise.
    return { ...ref, score: Number(ceiling.toFixed(3)) };
  });
}

export function createKtxDiscoverDataService(
  project: KtxLocalProject,
  options: KtxDiscoverDataServiceOptions = {},
): { search(input: KtxDiscoverDataInput): Promise<KtxDiscoverDataResponse> } {
  return {
    async search(input) {
      const limit = Math.max(1, Math.min(input.limit ?? 10, 50));
      const query = input.query.trim();
      if (!query) {
        return [];
      }
      const kinds = new Set(input.kinds ?? ALL_KINDS);
      const terms = queryTerms(query);
      const scope = { ...input, query };
      const { userId, embeddingService } = options;
      const lookup = { userId, embeddingService: embeddingService ? embeddingOnce(embeddingService, query) : null };
      const wiki = hasKind(kinds, 'wiki') ? await wikiItems(project, scope, lookup, terms) : [];
      const semanticLayer =
        hasKind(kinds, 'sl_source') || hasKind(kinds, 'sl_measure') || hasKind(kinds, 'sl_dimension')
          ? await slItems(project, scope, lookup, kinds, terms)
          : [];
      const rawSchema =
        hasKind(kinds, 'table') || hasKind(kinds, 'column') ? await rawItems(project, scope, lookup, kinds, terms) : [];
      return rankItems(query, terms, [...wiki, ...mergePhysical(semanticLayer, rawSchema)]).slice(0, limit);
    },
  };
}
