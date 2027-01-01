import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import YAML from 'yaml';
import type { AgentRunnerPort, RunLoopParams } from '../../../src/context/llm/runtime-port.js';
import { initKtxProject, type KtxLocalProject, loadKtxProject } from '../../../src/context/project/project.js';
import { makeLocalGitRepo } from '../test/make-local-git-repo.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeSourceAdapter } from '../../../src/context/ingest/adapters/fake/fake.adapter.js';
import { projectHistoricSqlEvidence } from '../../../src/context/ingest/adapters/historic-sql/projection.js';
import { LocalLookerRuntimeStore } from '../../../src/context/ingest/adapters/looker/local-runtime-store.js';
import { NotionSourceAdapter } from '../../../src/context/ingest/adapters/notion/notion.adapter.js';
import { createDefaultLocalIngestAdapters, localPullConfigForAdapter } from '../../../src/context/ingest/local-adapters.js';
import { getLocalIngestStatus, runLocalIngest } from '../../../src/context/ingest/local-ingest.js';
import type {
  ChunkResult,
  DeterministicFinalizationContext,
  DiffSet,
  FinalizationResult,
  SourceAdapter,
} from '../../../src/context/ingest/types.js';

class TestAgentRunner implements AgentRunnerPort {
  runLoop = vi.fn().mockResolvedValue({ stopReason: 'natural' as const });
}

class LookerSlWritingAgentRunner implements AgentRunnerPort {
  runLoop = vi.fn(async (params: RunLoopParams) => {
    if (
      params.telemetryTags?.operationName === 'ingest-bundle-wu' &&
      params.telemetryTags?.unitKey === 'looker-explore-ecommerce-orders'
    ) {
      const ledger = params.toolSet.record_verification_ledger;
      if (!ledger?.execute) {
        throw new Error('record_verification_ledger tool was not available to the Looker WorkUnit');
      }
      await ledger.execute({
        summary: 'Test fixture verified Looker explore target identifiers before writing SL.',
        verifiedIdentifiers: ['prod-warehouse', 'public.orders'],
        unverifiedIdentifiers: [],
      });
      const slWrite = params.toolSet.sl_write_source;
      if (!slWrite?.execute) {
        throw new Error('sl_write_source tool was not available to the Looker WorkUnit');
      }
      const result = await slWrite.execute({
        connectionId: 'prod-warehouse',
        sourceName: 'looker__ecommerce__orders',
        source: {
          name: 'looker__ecommerce__orders',
          table: 'public.orders',
          grain: ['id'],
          columns: [
            { name: 'id', type: 'number' },
            { name: 'revenue', type: 'number' },
          ],
          measures: [{ name: 'total_revenue', expr: 'sum(revenue)' }],
        },
      });
      if (!(result.structured as { success?: boolean } | undefined)?.success) {
        throw new Error(result.markdown);
      }
    }
    return { stopReason: 'natural' as const };
  });
}

class WikiWritingAgentRunner implements AgentRunnerPort {
  runLoop = vi.fn(async (params: RunLoopParams) => {
    if (params.telemetryTags?.operationName === 'ingest-bundle-wu') {
      const ledger = params.toolSet.record_verification_ledger;
      if (!ledger?.execute) {
        throw new Error('record_verification_ledger tool was not available to the WorkUnit');
      }
      await ledger.execute({
        summary: 'Test fixture writes wiki-only context with no warehouse identifiers.',
        verifiedIdentifiers: [],
        unverifiedIdentifiers: [],
      });
      const wikiWrite = params.toolSet.wiki_write;
      if (!wikiWrite?.execute) {
        throw new Error('wiki_write tool was not available to the WorkUnit');
      }
      const result = await wikiWrite.execute({
        key: 'orders_context',
        summary: 'Orders source context',
        content: 'Orders are purchase records used for revenue analysis.',
        tags: ['orders'],
      });
      if (!(result.structured as { success?: boolean } | undefined)?.success) {
        throw new Error(result.markdown);
      }
    }
    return { stopReason: 'natural' as const };
  });
}

class WikiWritingWithRawPathAgentRunner implements AgentRunnerPort {
  runLoop = vi.fn(async (params: RunLoopParams) => {
    if (params.telemetryTags?.operationName === 'ingest-bundle-wu') {
      const ledger = params.toolSet.record_verification_ledger;
      if (!ledger?.execute) {
        throw new Error('record_verification_ledger tool was not available to the WorkUnit');
      }
      await ledger.execute({
        summary: 'Test fixture writes wiki-only context with explicit raw provenance and no warehouse identifiers.',
        verifiedIdentifiers: [],
        unverifiedIdentifiers: [],
      });
      const wikiWrite = params.toolSet.wiki_write;
      if (!wikiWrite?.execute) {
        throw new Error('wiki_write tool was not available to the WorkUnit');
      }
      const result = await wikiWrite.execute({
        key: 'orders_context',
        summary: 'Orders source context',
        content: 'Orders are purchase records used for revenue analysis.',
        tags: ['orders'],
        rawPaths: ['orders/orders.json'],
      });
      if (!(result.structured as { success?: boolean } | undefined)?.success) {
        throw new Error(result.markdown);
      }
    }
    return { stopReason: 'natural' as const };
  });
}

/** Writes one page per raw file, named after the file, and follows eviction_list during reconciliation. */
class EvictingAgentRunner implements AgentRunnerPort {
  evictionLists: string[] = [];
  removesEvictions = true;
  rawPathsOf = (params: RunLoopParams): string[] => params.userPrompt.match(/\b[a-z]+\/[a-z]+\.json\b/g) ?? [];

  runLoop = vi.fn(async (params: RunLoopParams) => {
    const call = async (name: string, input: Record<string, unknown>) => {
      const result = await params.toolSet[name]?.execute?.(input);
      if (!result || (result.structured as { success?: boolean } | undefined)?.success === false) {
        throw new Error(result?.markdown ?? `${name} was not available`);
      }
      return result.markdown;
    };
    await call('record_verification_ledger', { summary: 'Fixture.', verifiedIdentifiers: [], unverifiedIdentifiers: [] });
    if (params.telemetryTags?.operationName === 'ingest-bundle-wu') {
      for (const rawPath of this.rawPathsOf(params)) {
        const key = rawPath.replace(/\.json$|\/page\.md$/, '').replace(/^.*\//, '');
        await call('wiki_write', { key, summary: key, content: `About ${key}.`, tags: [], rawPaths: [rawPath] });
      }
      return { stopReason: 'natural' as const };
    }
    const list = await call('eviction_list', {});
    this.evictionLists.push(list);
    if (!this.removesEvictions) {
      return { stopReason: 'error' as const, error: new Error('model unavailable') };
    }
    let rawPath = '';
    for (const line of list.split('\n')) {
      rawPath = /^- raw_path: (.+)$/.exec(line)?.[1] ?? rawPath;
      const key = /kind: wiki key: (\S+)/.exec(line)?.[1];
      if (key) {
        await call('wiki_remove', { key, rawPaths: [rawPath] });
      }
    }
    return { stopReason: 'natural' as const };
  });
}

/** Writes the given semantic-layer source and wiki page of the ingested connection. */
class ConnectionContextAgentRunner implements AgentRunnerPort {
  constructor(
    private readonly context: { connectionId: string; source: string; slRefs: string[]; content: string },
  ) {}

  runLoop = vi.fn(async (params: RunLoopParams) => {
    const call = async (name: string, input: Record<string, unknown>) => {
      const result = await params.toolSet[name]?.execute?.(input);
      if (!result || (result.structured as { success?: boolean } | undefined)?.success === false) {
        throw new Error(result?.markdown ?? `${name} was not available`);
      }
    };
    if (params.telemetryTags?.operationName === 'ingest-bundle-wu') {
      const { connectionId, source, slRefs, content } = this.context;
      const table = `public.${source}`;
      await call('record_verification_ledger', {
        summary: 'Fixture.',
        verifiedIdentifiers: [table],
        unverifiedIdentifiers: [],
      });
      await call('sl_write_source', {
        connectionId,
        sourceName: source,
        source: {
          name: source,
          table,
          grain: ['id'],
          columns: [{ name: 'id', type: 'number' }],
          measures: [{ name: 'row_count', expr: 'count(*)' }],
        },
      });
      await call('wiki_write', { key: source, summary: source, content, sl_refs: slRefs });
    }
    return { stopReason: 'natural' as const };
  });
}

class HistoricSqlEvidenceAgentRunner implements AgentRunnerPort {
  runLoop = vi.fn(async (params: RunLoopParams) => {
    if (
      params.telemetryTags?.operationName === 'ingest-bundle-wu' &&
      params.telemetryTags?.unitKey === 'historic-sql-table-public-orders'
    ) {
      const emitEvidence = params.toolSet.emit_historic_sql_evidence;
      if (!emitEvidence?.execute) {
        throw new Error('emit_historic_sql_evidence tool was not available to the historic-SQL WorkUnit');
      }
      const result = await emitEvidence.execute({
        kind: 'table_usage',
        table: 'public.orders',
        usage: {
          narrative: 'Orders are repeatedly queried by lifecycle status.',
          frequencyTier: 'high',
          commonFilters: ['status'],
          commonJoins: [],
          staleSince: null,
        },
      });
      if (!result.markdown.includes('Recorded historic-SQL table_usage evidence')) {
        throw new Error(`Unexpected historic-SQL evidence result: ${result.markdown}`);
      }
    }
    return { stopReason: 'natural' as const };
  });
}

class HistoricSqlEvidenceTestAdapter implements SourceAdapter {
  readonly source = 'historic-sql';
  readonly skillNames = ['historic_sql_table_digest'];
  readonly reconcileSkillNames: string[] = [];
  readonly triageSupported = false;

  detect(): Promise<boolean> {
    return Promise.resolve(true);
  }

  chunk(_stagedDir: string, _diffSet?: DiffSet): Promise<ChunkResult> {
    return Promise.resolve({
      workUnits: [
        {
          unitKey: 'historic-sql-table-public-orders',
          displayLabel: 'public.orders',
          rawFiles: ['tables/public.orders.json'],
          peerFileIndex: [],
          dependencyPaths: ['manifest.json'],
          notes:
            'Use historic_sql_table_digest. Read this table usage JSON and emit exactly one table_usage object with emit_historic_sql_evidence.',
        },
      ],
    });
  }

  async finalize(ctx: DeterministicFinalizationContext): Promise<FinalizationResult> {
    const projection = await projectHistoricSqlEvidence({
      workdir: ctx.workdir,
      connectionId: ctx.connectionId,
      syncId: ctx.syncId,
      runId: ctx.runId,
      overrideReplay: ctx.overrideReplay,
    });

    return {
      result: projection,
      warnings: projection.warnings,
      errors: [],
      touchedSources: projection.touchedSources,
      changedWikiPageKeys: projection.changedWikiPageKeys,
      actions: projection.actions,
    };
  }
}

function makeLookerRuntimeClient() {
  const lookerModels = {
    models: [{ name: 'ecommerce', label: 'Ecommerce', explores: [{ name: 'orders', label: 'Orders' }] }],
  };
  const lookerExplore = {
    modelName: 'ecommerce',
    exploreName: 'orders',
    label: 'Orders',
    description: null,
    connectionName: 'analytics',
    viewName: 'orders',
    rawSqlTableName: 'public.orders',
    fields: {
      dimensions: [{ name: 'orders.id', label: null, type: null, sql: null, description: null }],
      measures: [{ name: 'orders.revenue', label: null, type: null, sql: null, description: null }],
    },
    joins: [
      {
        name: 'users',
        type: 'left_outer',
        relationship: 'many_to_one',
        rawSqlTableName: 'public.users',
        sqlOn: '${orders.user_id} = ${users.id}',
        from: null,
        targetTable: null,
      },
    ],
    targetWarehouseConnectionId: null,
    targetTable: null,
  };

  return {
    listDashboards: vi.fn().mockResolvedValue([{ id: '10', updatedAt: '2026-05-05T08:00:00.000Z' }]),
    getDashboard: vi.fn().mockResolvedValue({
      lookerId: '10',
      title: 'Revenue Overview',
      description: 'Revenue dashboard',
      folderId: '7',
      ownerId: '3',
      updatedAt: '2026-05-05T08:00:00.000Z',
      tiles: [{ id: '100', title: 'Revenue', lookId: null, query: { model: 'ecommerce', view: 'orders' } }],
    }),
    listLooks: vi.fn().mockResolvedValue([{ id: '20', updatedAt: '2026-05-05T08:10:00.000Z' }]),
    getLook: vi.fn().mockResolvedValue({
      lookerId: '20',
      title: 'Revenue Look',
      description: null,
      folderId: '7',
      ownerId: '3',
      updatedAt: '2026-05-05T08:10:00.000Z',
      query: { model: 'ecommerce', view: 'orders', fields: ['orders.revenue'] },
    }),
    listFolders: vi.fn().mockResolvedValue({ folders: [{ id: '7', name: 'Shared', parentId: null, path: ['Shared'] }] }),
    listUsers: vi.fn().mockResolvedValue([{ id: '3', displayName: 'Ada Lovelace', email: 'ada@example.test' }]),
    listGroups: vi.fn().mockResolvedValue([{ id: '4', name: 'Analysts' }]),
    listLookmlModels: vi.fn().mockResolvedValue(lookerModels),
    getExplore: vi.fn().mockResolvedValue(lookerExplore),
    getSignals: vi.fn().mockResolvedValue({
      dashboardUsage: [{ contentId: '10', queryCount30d: 12, uniqueUsers30d: 3, lastRunAt: null, topUsers: ['3'] }],
      lookUsage: [{ contentId: '20', queryCount30d: 4, uniqueUsers30d: 2, lastRunAt: null, topUsers: ['3'] }],
      scheduledPlans: [
        { contentId: '10', contentType: 'dashboard', isScheduled: true, scheduleCount: 1, recipientCount: 4 },
      ],
      favorites: [{ contentId: '10', contentType: 'dashboard', favoriteCount: 2 }],
    }),
    cleanup: vi.fn().mockResolvedValue(undefined),
  };
}

function makeLookerParser() {
  return {
    parse: vi.fn().mockResolvedValue({
      'ecommerce.orders': {
        ok: true,
        catalog: null,
        schema: 'public',
        name: 'orders',
        canonical_table: 'public.orders',
      },
      'ecommerce.orders.users': {
        ok: true,
        catalog: null,
        schema: 'public',
        name: 'users',
        canonical_table: 'public.users',
      },
    }),
  };
}

describe('canonical local ingest', () => {
  let tempDir: string;
  let project: KtxLocalProject;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'ktx-local-full-ingest-'));
    const projectDir = join(tempDir, 'project');
    await initKtxProject({ projectDir });
    await writeFile(
      join(projectDir, 'ktx.yaml'),
      [
        'connections:',
        '  warehouse:',
        '    driver: postgres',
        'ingest:',
        '  adapters:',
        '    - fake',
        '  embeddings:',
        '    backend: none',
        '',
      ].join('\n'),
      'utf-8',
    );
    project = await loadKtxProject({ projectDir });
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('keeps the wiki pages of Notion pages that could not be loaded, and of the pages below them', async () => {
    const childrenOf: Record<string, string[]> = {
      handbook: ['refunds', 'shipping'],
      refunds: ['chargebacks'],
      chargebacks: [],
      shipping: [],
    };
    let refunds: 'available' | 'unreachable' | 'gone' = 'available';
    vi.stubGlobal('fetch', async (url: URL | string) => {
      const [, kind, id] = /\/v1\/(pages|blocks)\/([a-z]+)/.exec(String(url)) ?? [];
      if (id === 'refunds' && refunds === 'unreachable') {
        throw new Error('fetch failed');
      }
      if (id === 'refunds' && refunds === 'gone') {
        return Response.json({ object: 'error', status: 404, code: 'object_not_found', message: 'Gone' }, { status: 404 });
      }
      if (kind === 'pages') {
        const title = { type: 'title', title: [{ plain_text: id }] };
        return Response.json({ id, url: `https://notion.test/${id}`, properties: { Name: title } });
      }
      const results = childrenOf[id].map((child) => ({ id: child, type: 'child_page', child_page: { title: child } }));
      return Response.json({ results, has_more: false, next_cursor: null });
    });
    vi.stubEnv('NOTION_TEST_TOKEN', 'secret');
    const notionYaml = [
      'connections:',
      '  docs:',
      '    driver: notion',
      '    auth_token_ref: env:NOTION_TEST_TOKEN',
      '    crawl_mode: selected_roots',
      '    root_page_ids: [handbook]',
      'ingest:',
      '  adapters: [notion]',
      '  embeddings:',
      '    backend: none',
    ].join('\n');
    await writeFile(join(project.projectDir, 'ktx.yaml'), `${notionYaml}\n`, 'utf-8');
    project = await loadKtxProject({ projectDir: project.projectDir });
    const agentRunner = new EvictingAgentRunner();
    agentRunner.rawPathsOf = ({ telemetryTags }) => [
      `pages/${telemetryTags?.unitKey?.replace('notion-page-', '')}/page.md`,
    ];
    const syncedPages = async (jobId: string) => {
      const adapters = [new NotionSourceAdapter({ projectDir: project.projectDir })];
      await runLocalIngest({ project, adapters, adapter: 'notion', connectionId: 'docs', jobId, agentRunner });
      const files = await readdir(join(project.projectDir, 'wiki/global'));
      return files.filter((file) => file.endsWith('.md')).sort();
    };

    try {
      await expect(syncedPages('1')).resolves.toEqual(['chargebacks.md', 'handbook.md', 'refunds.md', 'shipping.md']);
      refunds = 'unreachable';
      await expect(syncedPages('2')).resolves.toEqual(['chargebacks.md', 'handbook.md', 'refunds.md', 'shipping.md']);
      // A page that keeps failing doesn't hide that another one was deleted.
      childrenOf.handbook = ['refunds'];
      await expect(syncedPages('3')).resolves.toEqual(['chargebacks.md', 'handbook.md', 'refunds.md']);
      refunds = 'gone';
      await expect(syncedPages('4')).resolves.toEqual(['handbook.md']);
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  });

  it('runs the full IngestBundleRunner through local ports and stores a bundle report', async () => {
    const sourceDir = join(tempDir, 'source');
    await mkdir(join(sourceDir, 'orders'), { recursive: true });
    await writeFile(join(sourceDir, 'orders', 'orders.json'), '{"name":"orders"}\n', 'utf-8');
    const agentRunner = new TestAgentRunner();

    const result = await runLocalIngest({
      project,
      adapters: [new FakeSourceAdapter()],
      adapter: 'fake',
      connectionId: 'warehouse',
      sourceDir,
      jobId: 'full-local-1',
      agentRunner,
    });

    expect(agentRunner.runLoop).toHaveBeenCalledTimes(1);
    expect(result.result).toMatchObject({
      jobId: 'full-local-1',
      runId: expect.any(String),
      workUnitCount: 1,
      failedWorkUnits: [],
    });
    expect(result.report).toMatchObject({
      jobId: 'full-local-1',
      connectionId: 'warehouse',
      sourceKey: 'fake',
      body: {
        diffSummary: { added: 1, modified: 0, deleted: 0, unchanged: 0 },
        failedWorkUnits: [],
        workUnits: [
          expect.objectContaining({
            unitKey: 'fake-orders',
            status: 'success',
            rawFiles: ['orders/orders.json'],
          }),
        ],
      },
    });
    expect(result.report.body.provenanceRows).toEqual([
      {
        rawPath: 'orders/orders.json',
        artifactKind: null,
        artifactKey: null,
        targetConnectionId: null,
        actionType: 'skipped',
      },
    ]);

    const stagedRawPath = join(
      project.projectDir,
      'raw-sources',
      'warehouse',
      'fake',
      result.report.body.syncId,
      'orders',
      'orders.json',
    );
    await expect(readFile(stagedRawPath, 'utf-8')).resolves.toBe('{"name":"orders"}\n');

    await expect(getLocalIngestStatus(project, result.report.id)).resolves.toMatchObject({
      id: result.report.id,
      jobId: 'full-local-1',
    });
    await expect(getLocalIngestStatus(project, result.report.runId)).resolves.toMatchObject({
      id: result.report.id,
      jobId: 'full-local-1',
    });
    await expect(getLocalIngestStatus(project, 'full-local-1')).resolves.toMatchObject({
      id: result.report.id,
      jobId: 'full-local-1',
    });
  });

  describe('wiki references to several connections', () => {
    const customersPage = {
      slRefs: ['customers', 'customers.row_count', 'crm/customers', 'crm/customers.row_count', 'crm/customers.id'],
      content: 'Trial accounts do not count.',
    };

    beforeEach(async () => {
      const configPath = join(project.projectDir, 'ktx.yaml');
      const config = await readFile(configPath, 'utf-8');
      await writeFile(configPath, config.replace('connections:\n', 'connections:\n  crm:\n    driver: postgres\n'), 'utf-8');
      project = await loadKtxProject({ projectDir: project.projectDir });
      await ingest('crm', 'customers', customersPage.slRefs, customersPage.content);
      await expect(readPage('customers')).resolves.toEqual(customersPage);
    });

    async function ingest(connectionId: string, source: string, slRefs: string[], content: string) {
      const sourceDir = join(tempDir, source);
      await mkdir(join(sourceDir, source), { recursive: true });
      await writeFile(join(sourceDir, source, `${source}.json`), JSON.stringify({ name: source }), 'utf-8');
      const { result } = await runLocalIngest({
        project,
        adapters: [new FakeSourceAdapter()],
        adapter: 'fake',
        connectionId,
        sourceDir,
        jobId: `${connectionId}-${source}`,
        agentRunner: new ConnectionContextAgentRunner({ connectionId, source, slRefs, content }),
      });
      expect(result.failedWorkUnits).toEqual([]);
    }

    async function readPage(key: string) {
      const [, frontmatter, content] = (
        await readFile(join(project.projectDir, `wiki/global/${key}.md`), 'utf-8')
      ).split('---\n');
      return { slRefs: YAML.parse(frontmatter).sl_refs, content: content.trim() };
    }

    it('keeps the references to one connection when another is ingested', async () => {
      await ingest(
        'warehouse',
        'orders',
        ['orders', 'customers.row_count', 'refunds'],
        'Joined to `source:customers` by email.',
      );
      await expect(readPage('customers')).resolves.toEqual(customersPage);
      await expect(readPage('orders')).resolves.toEqual({
        slRefs: ['orders', 'customers.row_count'],
        content: 'Joined to `source:customers` by email.',
      });
    });

    it('keeps the references to a source while its file has invalid YAML', async () => {
      const sourcePath = 'semantic-layer/crm/customers.yaml';
      const { content: source } = await project.fileStore.readFile(sourcePath);
      const writeSource = (content: string) =>
        project.fileStore.writeFile(sourcePath, content, 'Example', 'example@example.test', 'Edit customers');
      const content = 'Joined to `source:customers` by email.';

      await writeSource(`${source}segments: [\n`);
      await ingest('warehouse', 'orders', ['orders', 'crm/customers.row_count', 'crm/refunds'], content);
      await expect(readPage('customers')).resolves.toEqual(customersPage);
      await expect(readPage('orders')).resolves.toEqual({ slRefs: ['orders', 'crm/customers.row_count'], content });

      await writeSource(source.replace('row_count', 'customer_count'));
      await ingest('warehouse', 'payments', ['payments'], 'Paid by card.');
      await expect(readPage('customers')).resolves.toEqual({
        ...customersPage,
        slRefs: ['customers', 'crm/customers', 'crm/customers.id'],
      });
      await expect(readPage('orders')).resolves.toEqual({ slRefs: ['orders'], content });
    });
  });

  describe('syncs of a changing source', () => {
    let agentRunner: EvictingAgentRunner;
    let syncCount = 0;

    beforeEach(() => {
      agentRunner = new EvictingAgentRunner();
    });

    async function sync(files: string[]) {
      syncCount += 1;
      const sourceDir = join(tempDir, `source-${syncCount}`);
      for (const file of files) {
        await mkdir(join(sourceDir, file, '..'), { recursive: true });
        await writeFile(join(sourceDir, file), JSON.stringify({ name: file.replace(/^.*\//, '') }), 'utf-8');
      }
      const callsBefore = agentRunner.runLoop.mock.calls.length;
      const { report } = await runLocalIngest({
        project,
        adapters: [new FakeSourceAdapter()],
        adapter: 'fake',
        connectionId: 'warehouse',
        sourceDir,
        jobId: `sync-${syncCount}`,
        agentRunner,
      });
      const { added, modified, deleted, unchanged } = report.body.diffSummary;
      return { added, modified, deleted, unchanged, agentCalls: agentRunner.runLoop.mock.calls.length - callsBefore };
    }

    async function pages(): Promise<string[]> {
      return (await readdir(join(project.projectDir, 'wiki/global')))
        .filter((file) => file.endsWith('.md'))
        .sort();
    }

    it('processes a file once while it stays the same, and its deletion once', async () => {
      const files = ['shop/orders.json', 'shop/refunds.json'];
      await expect(sync(files)).resolves.toMatchObject({ added: 2, deleted: 0, unchanged: 0 });
      await expect(sync(files)).resolves.toMatchObject({ added: 0, unchanged: 2, agentCalls: 0 });
      await expect(sync(files)).resolves.toMatchObject({ added: 0, unchanged: 2, agentCalls: 0 });

      agentRunner.evictionLists = [];
      await expect(sync(['shop/refunds.json'])).resolves.toMatchObject({ deleted: 1, unchanged: 1, agentCalls: 1 });
      expect(agentRunner.evictionLists).toEqual([
        '- raw_path: shop/orders.json\n  artifacts:\n  - kind: wiki key: orders (last action: wiki_written)',
      ]);
      await expect(pages()).resolves.toEqual(['refunds.md']);

      await expect(sync(['shop/refunds.json'])).resolves.toMatchObject({ deleted: 0, unchanged: 1, agentCalls: 0 });
      await expect(sync(files)).resolves.toMatchObject({ added: 1, modified: 0, deleted: 0 });
      await expect(pages()).resolves.toEqual(['orders.md', 'refunds.md']);
    });

    it('lists a deletion again when reconciliation left its page behind', async () => {
      await sync(['shop/orders.json', 'shop/refunds.json']);
      agentRunner.evictionLists = [];
      agentRunner.removesEvictions = false;
      await expect(sync(['shop/refunds.json'])).resolves.toMatchObject({ deleted: 1 });
      await expect(pages()).resolves.toEqual(['orders.md', 'refunds.md']);

      agentRunner.removesEvictions = true;
      await expect(sync(['shop/refunds.json'])).resolves.toMatchObject({ deleted: 1 });
      expect(agentRunner.evictionLists[1]).toBe(agentRunner.evictionLists[0]);
      expect(agentRunner.evictionLists[1]).toContain('key: orders');
      await expect(pages()).resolves.toEqual(['refunds.md']);
      await expect(sync(['shop/refunds.json'])).resolves.toMatchObject({ deleted: 0, agentCalls: 0 });
    });

    it('keeps the page of a file that moved', async () => {
      await sync(['shop/orders.json']);
      agentRunner.evictionLists = [];
      await expect(sync(['sales/orders.json'])).resolves.toMatchObject({ added: 1, deleted: 1 });
      expect(agentRunner.evictionLists).toEqual(['- raw_path: shop/orders.json\n  artifacts: (none)']);
      await expect(pages()).resolves.toEqual(['orders.md']);
      await expect(sync(['sales/orders.json'])).resolves.toMatchObject({ deleted: 0, unchanged: 1, agentCalls: 0 });
    });

    it('keeps a page until the last file that produces it is deleted', async () => {
      await sync(['shop/orders.json', 'sales/orders.json', 'shop/refunds.json']);
      agentRunner.evictionLists = [];
      await expect(sync(['sales/orders.json', 'shop/refunds.json'])).resolves.toMatchObject({ deleted: 1 });
      expect(agentRunner.evictionLists).toEqual(['- raw_path: shop/orders.json\n  artifacts: (none)']);
      await expect(pages()).resolves.toEqual(['orders.md', 'refunds.md']);

      await expect(sync(['shop/refunds.json'])).resolves.toMatchObject({ deleted: 1 });
      await expect(pages()).resolves.toEqual(['refunds.md']);
    });
  });

  it('indexes wiki pages written by local ingest into the SQLite knowledge tables', async () => {
    const sourceDir = join(tempDir, 'source');
    await mkdir(join(sourceDir, 'orders'), { recursive: true });
    await writeFile(join(sourceDir, 'orders', 'orders.json'), '{"name":"orders"}\n', 'utf-8');
    const agentRunner = new WikiWritingAgentRunner();

    const result = await runLocalIngest({
      project,
      adapters: [new FakeSourceAdapter()],
      adapter: 'fake',
      connectionId: 'warehouse',
      sourceDir,
      jobId: 'wiki-local-1',
      agentRunner,
    });

    expect(result.result.failedWorkUnits).toEqual([]);
    const db = new Database(join(project.projectDir, '.ktx', 'db.sqlite'), { readonly: true });
    try {
      expect(
        db
          .prepare('SELECT key, summary, embedding_json IS NOT NULL AS has_embedding FROM knowledge_pages ORDER BY key')
          .all(),
      ).toEqual([{ key: 'orders_context', summary: 'Orders source context', has_embedding: 0 }]);
    } finally {
      db.close();
    }
  });

  it('does not persist noop embedding vectors when local embeddings are disabled', async () => {
    await writeFile(
      join(project.projectDir, 'ktx.yaml'),
      [
        'connections:',
        '  warehouse:',
        '    driver: postgres',
        'ingest:',
        '  adapters:',
        '    - fake',
        '  embeddings:',
        '    backend: none',
        '',
      ].join('\n'),
      'utf-8',
    );
    project = await loadKtxProject({ projectDir: project.projectDir });
    const sourceDir = join(tempDir, 'source');
    await mkdir(join(sourceDir, 'orders'), { recursive: true });
    await writeFile(join(sourceDir, 'orders', 'orders.json'), '{"name":"orders"}\n', 'utf-8');
    const agentRunner = new WikiWritingAgentRunner();

    const result = await runLocalIngest({
      project,
      adapters: [new FakeSourceAdapter()],
      adapter: 'fake',
      connectionId: 'warehouse',
      sourceDir,
      jobId: 'wiki-local-no-embeddings-1',
      agentRunner,
    });

    expect(result.result.failedWorkUnits).toEqual([]);
    const db = new Database(join(project.projectDir, '.ktx', 'db.sqlite'), { readonly: true });
    try {
      expect(db.prepare('SELECT key, summary, embedding_json IS NOT NULL AS has_embedding FROM knowledge_pages ORDER BY key').all()).toEqual([
        { key: 'orders_context', summary: 'Orders source context', has_embedding: 0 },
      ]);
    } finally {
      db.close();
    }
  });

  it('uses explicit action raw paths to avoid over-attributing work-unit provenance', async () => {
    const sourceDir = join(tempDir, 'source');
    await mkdir(join(sourceDir, 'orders'), { recursive: true });
    await writeFile(join(sourceDir, 'orders', 'orders.json'), '{"name":"orders"}\n', 'utf-8');
    await writeFile(join(sourceDir, 'orders', 'unrelated.json'), '{"name":"unrelated"}\n', 'utf-8');
    const agentRunner = new WikiWritingWithRawPathAgentRunner();

    const result = await runLocalIngest({
      project,
      adapters: [new FakeSourceAdapter()],
      adapter: 'fake',
      connectionId: 'warehouse',
      sourceDir,
      jobId: 'wiki-raw-path-local-1',
      agentRunner,
    });

    expect(result.result.failedWorkUnits).toEqual([]);
    expect(result.report.body.provenanceRows).toEqual([
      {
        rawPath: 'orders/orders.json',
        artifactKind: 'wiki',
        artifactKey: 'orders_context',
        targetConnectionId: null,
        actionType: 'wiki_written',
      },
      {
        rawPath: 'orders/unrelated.json',
        artifactKind: null,
        artifactKey: null,
        targetConnectionId: null,
        actionType: 'skipped',
      },
    ]);
  });

  it('runs historic-SQL evidence projection through local bundle finalization', async () => {
    const projectDir = join(tempDir, 'historic-sql-project');
    await initKtxProject({ projectDir });
    await writeFile(
      join(projectDir, 'ktx.yaml'),
      [
        'connections:',
        '  warehouse:',
        '    driver: postgres',
        'ingest:',
        '  adapters:',
        '    - historic-sql',
        '  embeddings:',
        '    backend: none',
        'storage:',
        '  state: sqlite',
        '  search: sqlite-fts5',
        '  git:',
        '    author: ktx Test <system@ktx.local>',
        '',
      ].join('\n'),
      'utf-8',
    );
    const historicProject = await loadKtxProject({ projectDir });
    await historicProject.fileStore.writeFile(
      'semantic-layer/warehouse/_schema/public.yaml',
      YAML.stringify({ tables: { orders: { table: 'public.orders', columns: [{ name: 'id', type: 'string' }] } } }),
      'ktx Test',
      'system@ktx.local',
      'Seed schema shard',
    );

    const sourceDir = join(tempDir, 'historic-sql-source');
    await mkdir(join(sourceDir, 'tables'), { recursive: true });
    await writeFile(
      join(sourceDir, 'manifest.json'),
      `${JSON.stringify(
        {
          source: 'historic-sql',
          connectionId: 'warehouse',
          dialect: 'postgres',
          fetchedAt: '2026-05-11T00:00:00.000Z',
          windowStart: '2026-02-10T00:00:00.000Z',
          windowEnd: '2026-05-11T00:00:00.000Z',
          snapshotRowCount: 1,
          touchedTableCount: 1,
          parseFailures: 0,
          warnings: [],
          probeWarnings: [],
          staleArchiveAfterDays: 90,
        },
        null,
        2,
      )}\n`,
      'utf-8',
    );
    await writeFile(join(sourceDir, 'tables/public.orders.json'), '{"table":"public.orders"}\n', 'utf-8');
    await writeFile(join(sourceDir, 'patterns-input.json'), '{"templates":[]}\n', 'utf-8');
    const agentRunner = new HistoricSqlEvidenceAgentRunner();

    const result = await runLocalIngest({
      project: historicProject,
      adapters: [new HistoricSqlEvidenceTestAdapter()],
      adapter: 'historic-sql',
      connectionId: 'warehouse',
      sourceDir,
      jobId: 'historic-sql-local-projection',
      agentRunner,
    });

    expect(result.result.failedWorkUnits).toEqual([]);
    expect(result.report.body.finalization).toMatchObject({
      sourceKey: 'historic-sql',
      status: 'success',
      result: { tableUsageMerged: 1 },
      declaredTouchedSources: [{ connectionId: 'warehouse', sourceName: 'orders' }],
      derivedTouchedSources: [{ connectionId: 'warehouse', sourceName: 'orders' }],
    });
    await expect(readFile(join(projectDir, 'semantic-layer/warehouse/_schema/public.yaml'), 'utf-8')).resolves.toContain(
      'Orders are repeatedly queried by lifecycle status.',
    );
  });

  it('rejects direct Metabase scheduled pulls before requiring a local ingest LLM provider', async () => {
    const projectDir = join(tempDir, 'metabase-project');
    await initKtxProject({ projectDir });
    await writeFile(
      join(projectDir, 'ktx.yaml'),
      [
        'connections:',
        '  warehouse:',
        '    driver: postgres',
        'ingest:',
        '  adapters:',
        '    - metabase',
        '  embeddings:',
        '    backend: none',
        '',
      ].join('\n'),
      'utf-8',
    );
    const metabaseProject = await loadKtxProject({ projectDir });

    await expect(
      runLocalIngest({
        project: metabaseProject,
        adapters: createDefaultLocalIngestAdapters(metabaseProject),
        adapter: 'metabase',
        connectionId: 'warehouse',
        jobId: 'metabase-local',
      }),
    ).rejects.toThrow('Metabase scheduled pulls fan out by mapping');
  });

  it('runs full MetricFlow local ingest from a dbt repo fixture through the canonical runner', async () => {
    const projectDir = join(tempDir, 'metricflow-run-project');
    await initKtxProject({ projectDir });

    const fixtureDir = join(tempDir, 'metricflow-fixture');
    await mkdir(join(fixtureDir, 'models'), { recursive: true });
    await writeFile(
      join(fixtureDir, 'dbt_project.yml'),
      [
        'name: analytics',
        'version: "1.0.0"',
        'config-version: 2',
        'profile: analytics',
        'model-paths: ["models"]',
        '',
      ].join('\n'),
      'utf-8',
    );
    await writeFile(
      join(fixtureDir, 'models/orders.yml'),
      [
        'semantic_models:',
        '  - name: orders',
        '    model: ref("orders")',
        '    entities:',
        '      - name: order',
        '        type: primary',
        '        expr: order_id',
        '    dimensions:',
        '      - name: ordered_at',
        '        type: time',
        '        expr: ordered_at',
        '    measures:',
        '      - name: revenue',
        '        agg: sum',
        '        expr: revenue',
        'metrics:',
        '  - name: total_revenue',
        '    type: simple',
        '    type_params:',
        '      measure: revenue',
        '',
      ].join('\n'),
      'utf-8',
    );
    const repo = await makeLocalGitRepo(fixtureDir, join(tempDir, 'metricflow-origin'));

    await writeFile(
      join(projectDir, 'ktx.yaml'),
      [
        'connections:',
        '  warehouse:',
        '    driver: postgres',
        '    metricflow:',
        `      repoUrl: ${repo.repoUrl}`,
        '      branch: main',
        'ingest:',
        '  adapters:',
        '    - metricflow',
        '  embeddings:',
        '    backend: none',
        'storage:',
        '  state: sqlite',
        '  search: sqlite-fts5',
        '  git:',
        '    author: ktx Test <system@ktx.local>',
        '',
      ].join('\n'),
      'utf-8',
    );

    const metricflowProject = await loadKtxProject({ projectDir });
    const agentRunner = new TestAgentRunner();
    const result = await runLocalIngest({
      project: metricflowProject,
      adapters: createDefaultLocalIngestAdapters(metricflowProject),
      adapter: 'metricflow',
      connectionId: 'warehouse',
      jobId: 'metricflow-local-full',
      agentRunner,
    });

    expect(agentRunner.runLoop).toHaveBeenCalledTimes(1);
    expect(result.result).toMatchObject({
      jobId: 'metricflow-local-full',
      workUnitCount: 1,
      failedWorkUnits: [],
    });
    expect(result.report).toMatchObject({
      jobId: 'metricflow-local-full',
      connectionId: 'warehouse',
      sourceKey: 'metricflow',
      body: {
        failedWorkUnits: [],
        workUnits: [
          expect.objectContaining({
            unitKey: 'metricflow-orders',
            status: 'success',
            rawFiles: ['models/orders.yml'],
          }),
        ],
      },
    });
    expect(result.report.body.isolatedDiff).toMatchObject({
      enabled: true,
      acceptedPatches: 0,
      projectionSha: expect.any(String),
    });

    const projectedSourcePath = join(metricflowProject.projectDir, 'semantic-layer/warehouse/orders.yaml');
    await expect(readFile(projectedSourcePath, 'utf-8')).resolves.toContain('name: orders');

    const stagedRawPath = join(
      metricflowProject.projectDir,
      'raw-sources',
      'warehouse',
      'metricflow',
      result.report.body.syncId,
      'models',
      'orders.yml',
    );
    await expect(readFile(stagedRawPath, 'utf-8')).resolves.toContain('semantic_models:');
  });

  it('local metricflow ingest can fetch from connection metricflow config without sourceDir', async () => {
    const projectDir = await mkdtemp(join(tmpdir(), 'ktx-local-mf-fetch-'));
    const fixtureDir = join(projectDir, 'fixture-src');
    await mkdir(join(fixtureDir, 'models'), { recursive: true });
    await writeFile(join(fixtureDir, 'dbt_project.yml'), 'name: analytics\n', 'utf-8');
    await writeFile(
      join(fixtureDir, 'models/orders.yml'),
      'semantic_models:\n  - name: orders\n    model: ref("orders")\n',
      'utf-8',
    );
    const repo = await makeLocalGitRepo(fixtureDir, join(projectDir, 'origin'));
    await writeFile(
      join(projectDir, 'ktx.yaml'),
      [
        'connections:',
        '  warehouse:',
        '    driver: postgres',
        '    metricflow:',
        `      repoUrl: ${repo.repoUrl}`,
        '      branch: main',
        'storage:',
        '  state: sqlite',
        '  search: sqlite-fts5',
        '  git:',
        '    author: ktx Test <system@ktx.local>',
        '',
      ].join('\n'),
      'utf-8',
    );

    const metricflowProject = await loadKtxProject({ projectDir });
    const adapters = createDefaultLocalIngestAdapters(metricflowProject);
    const metricflow = adapters.find((adapter) => adapter.source === 'metricflow');

    expect(metricflow?.fetch).toBeTypeOf('function');
    await expect(localPullConfigForAdapter(metricflowProject, metricflow!, 'warehouse')).resolves.toMatchObject({
      repoUrl: repo.repoUrl,
      branch: 'main',
      path: null,
      authToken: null,
      parsedTargetTables: {},
    });
  });

  it('runs scheduled Looker ingest through the canonical local runner and records SL target evidence', async () => {
    const projectDir = join(tempDir, 'looker-project');
    await initKtxProject({ projectDir });
    await writeFile(
      join(projectDir, 'ktx.yaml'),
      [
        'connections:',
        '  prod-looker:',
        '    driver: looker',
        '    base_url: https://looker.example.test',
        '    client_id: client',
        '  prod-warehouse:',
        '    driver: postgres',
        '    url: postgresql://readonly@warehouse.example.test/analytics',
        'ingest:',
        '  adapters:',
        '    - looker',
        '  embeddings:',
        '    backend: none',
        'storage:',
        '  state: sqlite',
        '  search: sqlite-fts5',
        '  git:',
        '    author: ktx Test <system@ktx.local>',
        '',
      ].join('\n'),
      'utf-8',
    );

    const lookerProject = await loadKtxProject({ projectDir });
    const localStore = new LocalLookerRuntimeStore({ dbPath: join(lookerProject.projectDir, '.ktx', 'db.sqlite') });
    await localStore.setCursors('prod-looker', {
      dashboardsLastSyncedAt: null,
      looksLastSyncedAt: null,
    });
    await localStore.upsertConnectionMapping({
      lookerConnectionId: 'prod-looker',
      lookerConnectionName: 'analytics',
      ktxConnectionId: 'prod-warehouse',
      source: 'cli',
    });

    const runtimeClient = makeLookerRuntimeClient();
    const parser = makeLookerParser();
    const agentRunner = new LookerSlWritingAgentRunner();

    const result = await runLocalIngest({
      project: lookerProject,
      adapters: createDefaultLocalIngestAdapters(lookerProject, { looker: { runtimeClient } }),
      adapter: 'looker',
      connectionId: 'prod-looker',
      jobId: 'looker-local-report-parity',
      agentRunner,
      pullConfigOptions: {
        looker: {
          client: runtimeClient,
          parser,
        },
      },
    });

    expect(runtimeClient.cleanup).toHaveBeenCalledTimes(1);
    expect(parser.parse).toHaveBeenCalledWith([
      { key: 'ecommerce.orders', sql_table_name: 'public.orders', dialect: 'postgres' },
      { key: 'ecommerce.orders.users', sql_table_name: 'public.users', dialect: 'postgres' },
    ]);
    expect(result.result).toMatchObject({
      jobId: 'looker-local-report-parity',
      workUnitCount: 3,
      failedWorkUnits: [],
    });
    expect(result.report).toMatchObject({
      jobId: 'looker-local-report-parity',
      connectionId: 'prod-looker',
      sourceKey: 'looker',
      body: {
        fetch: {
          status: 'success',
          retryRecommended: false,
          skipped: [],
          warnings: [],
        },
        failedWorkUnits: [],
      },
    });

    const exploreWorkUnit = result.report.body.workUnits.find((wu) => wu.unitKey === 'looker-explore-ecommerce-orders');
    expect(exploreWorkUnit).toMatchObject({
      status: 'success',
      rawFiles: expect.arrayContaining(['explores/ecommerce/orders.json']),
      actions: [
        expect.objectContaining({
          target: 'sl',
          type: 'created',
          key: 'looker__ecommerce__orders',
          targetConnectionId: 'prod-warehouse',
        }),
      ],
      touchedSlSources: [{ connectionId: 'prod-warehouse', sourceName: 'looker__ecommerce__orders' }],
    });

    expect(result.report.body.provenanceRows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          rawPath: 'explores/ecommerce/orders.json',
          artifactKind: 'sl',
          artifactKey: 'looker__ecommerce__orders',
          targetConnectionId: 'prod-warehouse',
          actionType: 'source_created',
        }),
      ]),
    );

    const rawRoot = join(
      lookerProject.projectDir,
      'raw-sources',
      'prod-looker',
      'looker',
      result.report.body.syncId,
    );
    const explore = JSON.parse(await readFile(join(rawRoot, 'explores/ecommerce/orders.json'), 'utf-8'));
    expect(explore).toMatchObject({
      targetWarehouseConnectionId: 'prod-warehouse',
      targetTable: {
        ok: true,
        schema: 'public',
        name: 'orders',
        canonicalTable: 'public.orders',
      },
      joins: [
        expect.objectContaining({
          name: 'users',
          targetTable: expect.objectContaining({
            ok: true,
            schema: 'public',
            name: 'users',
            canonicalTable: 'public.users',
          }),
        }),
      ],
    });

    const dashboard = JSON.parse(await readFile(join(rawRoot, 'dashboards/10.json'), 'utf-8'));
    expect(dashboard.tiles[0].query).toMatchObject({
      targetWarehouseConnectionId: 'prod-warehouse',
      targetTable: expect.objectContaining({ ok: true, canonicalTable: 'public.orders' }),
    });

    const sourceYaml = await readFile(
      join(lookerProject.projectDir, 'semantic-layer/prod-warehouse/looker__ecommerce__orders.yaml'),
      'utf-8',
    );
    expect(sourceYaml).toContain('table: public.orders');
    expect(sourceYaml).toContain('total_revenue');
  });
});
