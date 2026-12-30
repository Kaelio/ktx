import type { KtxEmbeddingPort } from '../../context/core/embedding.js';
import { buildTableRef } from '../../context/ingest/adapters/live-database/manifest.js';
import type { KtxLocalProject } from '../../context/project/project.js';
import type { KtxScanReport, KtxSchemaTable, KtxTableRef } from '../../context/scan/types.js';
import { DEFAULT_PRIORITY, resolveDescription } from '../../context/sl/descriptions.js';
import { loadLocalSlSourceRecords } from '../../context/sl/local-sl.js';
import { manifestColumnRenames } from '../../context/sl/semantic-layer.service.js';
import { loadTableDescriptions, type TableDescriptions } from '../../context/sl/table-descriptions.js';
import { readLocalKnowledgePage, searchLocalKnowledgePages } from '../wiki/local-knowledge.js';
import { HybridSearchCore } from '../../context/search/hybrid-search-core.js';
import type { FusedSearchCandidate, SearchCandidateGenerator } from '../../context/search/types.js';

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

interface CandidateRecord {
  /** Names that identify the item: a page's key and title, a table, or a column or measure with its table. */
  names: string[];
  /** A column or measure name without its table, which other tables may carry too. */
  bareName?: string;
  /** Set when the ref stands for a scanned table or column; equal across the semantic layer and the raw schema. */
  physicalKey?: string;
  ref: Omit<KtxDiscoverDataRef, 'score'>;
  rankScore: number;
}

interface LatestScan {
  report: KtxScanReport;
  rawSourcesDir: string;
  tables: KtxSchemaTable[];
  descriptions: TableDescriptions;
}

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

function nameWords(value: string): string[] {
  const words = value
    .replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2')
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
    .map((word) => word.replace(/ies$/, 'y').replace(/(ch|sh|s|x)es$/, '$1').replace(/s$/, ''));
  return [...new Set(words)];
}

/**
 * Share of the query taken up by a name that it spells out in full, per ref.
 * A bare name that several refs of a kind carry (`status`, `id`) singles none of
 * them out, so it doesn't count.
 */
function namedShares(query: string, candidates: readonly CandidateRecord[]): Map<CandidateRecord, number> {
  const queryWords = new Set(nameWords(query));
  const shareOf = (name: string): number => {
    const words = nameWords(name);
    return words.every((word) => queryWords.has(word)) ? words.length / queryWords.size : 0;
  };
  const bareKey = ({ ref, bareName }: CandidateRecord) => JSON.stringify([ref.kind, nameWords(bareName ?? '')]);
  const bareCounts = new Map<string, number>();
  for (const record of candidates) {
    bareCounts.set(bareKey(record), (bareCounts.get(bareKey(record)) ?? 0) + 1);
  }
  const shares = new Map<CandidateRecord, number>();
  for (const record of candidates) {
    const names =
      record.bareName !== undefined && bareCounts.get(bareKey(record)) === 1
        ? [...record.names, record.bareName]
        : record.names;
    const share = Math.max(...names.map(shareOf));
    if (share > 0) {
      shares.set(record, share);
    }
  }
  return shares;
}

function pageTitle(content: string): string | null {
  return content.match(/^#\s+(.+)$/m)?.[1] ?? null;
}

function bestField(
  fields: Array<{ matchedOn: KtxDiscoverDataMatchedOn; text: string | null | undefined; weight: number }>,
  terms: readonly string[],
): { matchedOn: KtxDiscoverDataMatchedOn; score: number; text: string | null } | null {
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
  return { report, rawSourcesDir, tables, descriptions: await loadTableDescriptions(project.fileStore, connectionId) };
}

function configuredConnectionIds(project: KtxLocalProject, connectionId?: string): string[] {
  return connectionId ? [connectionId] : Object.keys(project.config.connections).sort();
}

async function wikiCandidates(
  project: KtxLocalProject,
  input: KtxDiscoverDataInput,
  options: KtxDiscoverDataServiceOptions,
  terms: readonly string[],
): Promise<CandidateRecord[]> {
  const searchResults = await searchLocalKnowledgePages(project, {
    query: input.query,
    userId: options.userId,
    connectionId: input.connectionId,
    embeddingService: options.embeddingService ?? null,
    limit: Math.max(input.limit ?? 10, 25),
  });
  const records: CandidateRecord[] = [];
  for (const result of searchResults) {
    const page = await readLocalKnowledgePage(project, { key: result.key, userId: options.userId });
    const content = page?.content ?? '';
    const title = pageTitle(content);
    const matched = bestField(
      [
        { matchedOn: 'name', text: result.key, weight: 1.1 },
        { matchedOn: 'name', text: title, weight: 1.1 },
        { matchedOn: 'description', text: result.summary, weight: 1 },
        { matchedOn: 'body', text: content, weight: 0.8 },
      ],
      terms,
    );
    records.push({
      names: title ? [result.key, title] : [result.key],
      rankScore: result.score + (matched?.score ?? 0),
      ref: {
        kind: 'wiki',
        id: result.key,
        summary: result.summary || null,
        snippet: snippetAround(content, terms),
        matchedOn: matched?.matchedOn ?? 'body',
      },
    });
  }
  return records.sort((left, right) => right.rankScore - left.rankScore || left.ref.id.localeCompare(right.ref.id));
}

async function slCandidates(
  project: KtxLocalProject,
  input: KtxDiscoverDataInput,
  kinds: ReadonlySet<KtxDiscoverDataKind>,
  terms: readonly string[],
): Promise<CandidateRecord[]> {
  const records: CandidateRecord[] = [];
  for (const connectionId of configuredConnectionIds(project, input.connectionId)) {
    const sources = await loadLocalSlSourceRecords(project, { connectionId });
    for (const sourceRecord of sources) {
      const source = sourceRecord.source;
      const table = source.table && withoutQuotes(source.table);
      if (hasKind(kinds, 'sl_source')) {
        const description = resolveDescription(source.descriptions, { priority: DEFAULT_PRIORITY });
        const matched = bestField(
          [
            { matchedOn: 'name', text: source.name, weight: 1.2 },
            { matchedOn: 'description', text: description, weight: 1 },
            { matchedOn: 'display', text: source.table ?? source.sql ?? null, weight: 0.8 },
          ],
          terms,
        );
        if (matched) {
          records.push({
            names: [source.name],
            rankScore: matched.score,
            ...(table ? { physicalKey: physicalKey(connectionId, table) } : {}),
            ref: {
              kind: 'sl_source',
              id: source.name,
              connectionId,
              summary: description,
              snippet:
                matched.matchedOn === 'description'
                  ? snippetAround(description, terms)
                  : cap200(
                      `${source.name}: ${[
                        ...source.measures.map((measure) => measure.name),
                        ...source.columns.map((column) => column.name),
                      ]
                        .slice(0, 3)
                        .join(', ')}`,
                    ),
              matchedOn: matched.matchedOn,
            },
          });
        }
      }

      if (hasKind(kinds, 'sl_measure')) {
        for (const measure of source.measures) {
          const matched = bestField(
            [
              { matchedOn: 'name', text: measure.name, weight: 1.2 },
              { matchedOn: 'description', text: measure.description, weight: 1 },
              { matchedOn: 'expr', text: measure.expr, weight: 0.9 },
            ],
            terms,
          );
          if (matched) {
            records.push({
              names: [`${source.name}.${measure.name}`],
              bareName: measure.name,
              rankScore: matched.score,
              ref: {
                kind: 'sl_measure',
                id: `${source.name}.${measure.name}`,
                connectionId,
                summary: measure.description ?? null,
                snippet: cap200(measure.expr),
                matchedOn: matched.matchedOn,
              },
            });
          }
        }
      }

      if (hasKind(kinds, 'sl_dimension')) {
        for (const column of source.columns) {
          const description = resolveDescription(column.descriptions, { priority: DEFAULT_PRIORITY });
          const matched = bestField(
            [
              { matchedOn: 'name', text: column.name, weight: 1.2 },
              { matchedOn: 'display', text: `${source.name}.${column.name}`, weight: 1.1 },
              { matchedOn: 'description', text: description, weight: 1 },
              { matchedOn: 'expr', text: column.expr, weight: 0.9 },
            ],
            terms,
          );
          if (matched) {
            records.push({
              names: [`${source.name}.${column.name}`],
              bareName: column.name,
              rankScore: matched.score,
              ...(table ? { physicalKey: physicalKey(connectionId, table, column.name) } : {}),
              ref: {
                kind: 'sl_dimension',
                id: `${source.name}.${column.name}`,
                connectionId,
                summary: description,
                snippet: cap200(`${column.name} (${column.type})`),
                matchedOn: matched.matchedOn,
              },
            });
          }
        }
      }
    }
  }
  return records.sort((left, right) => right.rankScore - left.rankScore || left.ref.id.localeCompare(right.ref.id));
}

async function rawCandidates(
  project: KtxLocalProject,
  input: KtxDiscoverDataInput,
  kinds: ReadonlySet<KtxDiscoverDataKind>,
  terms: readonly string[],
): Promise<CandidateRecord[]> {
  const records: CandidateRecord[] = [];
  for (const connectionId of configuredConnectionIds(project, input.connectionId)) {
    const scan = await latestScan(project, connectionId);
    if (!scan) {
      continue;
    }
    for (const table of scan.tables) {
      const ref = tableRef(table);
      const display = displayForTable(ref);
      const tableDescription = scan.descriptions.table(ref);
      if (hasKind(kinds, 'table')) {
        const matched = bestField(
          [
            { matchedOn: 'name', text: table.name, weight: 1.2 },
            { matchedOn: 'display', text: display, weight: 1.1 },
            { matchedOn: 'description', text: tableDescription, weight: 1 },
            { matchedOn: 'comment', text: table.comment, weight: 1 },
          ],
          terms,
        );
        if (matched) {
          records.push({
            names: [table.name, display],
            rankScore: matched.score,
            physicalKey: physicalKey(connectionId, buildTableRef(ref.name, ref.catalog, ref.db)),
            ref: {
              kind: 'table',
              id: display,
              connectionId,
              tableRef: ref,
              summary: tableDescription ?? table.comment,
              snippet:
                matched.matchedOn === 'description' || matched.matchedOn === 'comment'
                  ? snippetAround(matched.text, terms)
                  : cap200(table.columns.slice(0, 5).map((column) => column.name).join(', ')),
              matchedOn: matched.matchedOn,
            },
          });
        }
      }

      if (hasKind(kinds, 'column')) {
        const aliases = manifestColumnRenames(table.columns.map((column) => column.name));
        for (const column of table.columns) {
          const columnDescription = scan.descriptions.column(ref, column.name);
          const matched = bestField(
            [
              { matchedOn: 'name', text: column.name, weight: 1.2 },
              { matchedOn: 'display', text: `${display}.${column.name}`, weight: 1.1 },
              { matchedOn: 'description', text: columnDescription, weight: 1 },
              { matchedOn: 'comment', text: column.comment, weight: 1 },
            ],
            terms,
          );
          if (matched) {
            records.push({
              names: [`${table.name}.${column.name}`, `${display}.${column.name}`],
              bareName: column.name,
              rankScore: matched.score,
              physicalKey: physicalKey(connectionId, buildTableRef(ref.name, ref.catalog, ref.db), aliases.get(column.name) ?? column.name),
              ref: {
                kind: 'column',
                id: `${display}.${column.name}`,
                connectionId,
                tableRef: ref,
                columnName: column.name,
                summary: columnDescription ?? column.comment,
                snippet:
                  matched.matchedOn === 'description' || matched.matchedOn === 'comment'
                    ? snippetAround(matched.text, terms)
                    : cap200(column.nativeType),
                matchedOn: matched.matchedOn,
              },
            });
          }
        }
      }
    }
  }
  return records.sort((left, right) => right.rankScore - left.rankScore || left.ref.id.localeCompare(right.ref.id));
}

function candidateId({ ref }: CandidateRecord): string {
  return `${ref.kind}:${ref.connectionId ?? ''}:${ref.id}`;
}

function generator(lane: string, candidates: CandidateRecord[]): SearchCandidateGenerator {
  return {
    lane,
    weight: 1,
    async generate() {
      return {
        candidates: candidates.map((candidate, index) => ({
          id: candidateId(candidate),
          rank: index + 1,
          rawScore: candidate.rankScore,
        })),
      };
    },
  };
}

/**
 * Lists each table and column once: where the semantic layer covers a raw hit,
 * its ref takes the better of the two positions and carries the physical name.
 */
function hydrate(
  query: string,
  fused: FusedSearchCandidate[],
  semanticLayer: CandidateRecord[],
  rawSchema: CandidateRecord[],
  others: CandidateRecord[],
): KtxDiscoverDataRef[] {
  const all = [...others, ...semanticLayer, ...rawSchema];
  const byId = new Map(all.map((record) => [candidateId(record), record]));
  const rawByKey = new Map(rawSchema.map((record) => [record.physicalKey, record]));
  const coveredBy = new Map<CandidateRecord, CandidateRecord>();
  for (const record of semanticLayer) {
    const raw = record.physicalKey === undefined ? undefined : rawByKey.get(record.physicalKey);
    if (raw && !coveredBy.has(raw)) {
      coveredBy.set(raw, record);
    }
  }

  // Lanes hold different things, so their ranks can't tell a page about the query
  // from a column that shares one word with it. A name that makes up half the
  // query goes first; one mentioned in a longer question only settles equal ranks.
  const shares = namedShares(query, all);
  const maxFused = Math.max(...fused.map((candidate) => candidate.score), 0);
  const ranked = fused
    .flatMap((candidate) => {
      const hit = byId.get(candidate.id);
      if (!hit) {
        return [];
      }
      const share = shares.get(hit) ?? 0;
      return [{ hit, share, score: share >= 0.5 ? 1 + share : candidate.score / maxFused }];
    })
    .sort((left, right) => right.score - left.score || right.share - left.share);
  const maxScore = ranked[0]?.score ?? 0;
  const listed = new Set<CandidateRecord>();
  const refs: KtxDiscoverDataRef[] = [];
  for (const { hit, score } of ranked) {
    const record = coveredBy.get(hit) ?? hit;
    if (listed.has(record)) {
      continue;
    }
    listed.add(record);
    const raw = record.physicalKey === undefined ? undefined : rawByKey.get(record.physicalKey);
    refs.push({
      ...record.ref,
      ...(raw?.ref.tableRef ? { tableRef: raw.ref.tableRef } : {}),
      ...(raw?.ref.columnName ? { columnName: raw.ref.columnName } : {}),
      // 3 decimals is plenty for a relative-rank hint; 6 just spent bytes on noise.
      score: Number((score / maxScore).toFixed(3)),
    });
  }
  return refs;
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
      const wiki = hasKind(kinds, 'wiki') ? await wikiCandidates(project, { ...input, limit }, options, terms) : [];
      const semanticLayer =
        hasKind(kinds, 'sl_source') || hasKind(kinds, 'sl_measure') || hasKind(kinds, 'sl_dimension')
          ? await slCandidates(project, input, kinds, terms)
          : [];
      const rawSchema =
        hasKind(kinds, 'table') || hasKind(kinds, 'column') ? await rawCandidates(project, input, kinds, terms) : [];

      const result = await new HybridSearchCore().search({
        queryText: query,
        limit: wiki.length + semanticLayer.length + rawSchema.length,
        generators: [
          generator('wiki', wiki),
          generator('semantic_layer', semanticLayer),
          generator('raw_schema', rawSchema),
        ],
        laneWeights: { wiki: 1, semantic_layer: 1, raw_schema: 1 },
      });
      return hydrate(query, result.results, semanticLayer, rawSchema, wiki).slice(0, limit);
    },
  };
}
