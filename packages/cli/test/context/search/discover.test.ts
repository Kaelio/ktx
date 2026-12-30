import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { initKtxProject, type KtxLocalProject } from '../../../src/context/project/project.js';
import { writeLocalKnowledgePage } from '../../../src/context/wiki/local-knowledge.js';
import { createKtxDiscoverDataService } from '../../../src/context/search/discover.js';

describe('createKtxDiscoverDataService', () => {
  let tempDir: string;
  let project: KtxLocalProject;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'ktx-discover-data-'));
    project = await initKtxProject({ projectDir: join(tempDir, 'project') });
    project.config.connections.warehouse = { driver: 'postgres', url: 'env:DATABASE_URL' };
    project.config.connections.billing = { driver: 'postgres', url: 'env:BILLING_DATABASE_URL' };
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  async function seedWiki(): Promise<void> {
    await writeLocalKnowledgePage(project, {
      key: 'orders-playbook',
      scope: 'GLOBAL',
      summary: 'Paid order operations',
      content: 'Use paid orders and order_count to inspect monthly customer activity for Acme Corp.',
      tags: ['orders'],
    });
  }

  async function seedSl(): Promise<void> {
    await project.fileStore.writeFile(
      'semantic-layer/warehouse/orders.yaml',
      [
        'name: orders',
        'descriptions:',
        '  user: Paid order facts',
        'table: public.orders',
        'grain: [id]',
        'columns:',
        '  - name: status',
        '    type: string',
        '    descriptions:',
        '      user: Payment status for the order',
        '  - name: ordered_at',
        '    type: time',
        'measures:',
        '  - name: order_count',
        '    expr: count(*)',
        '    description: Number of paid orders',
        '',
      ].join('\n'),
      'ktx',
      'ktx@example.com',
      'seed sl source',
    );
  }

  async function seedSchema(): Promise<void> {
    await project.fileStore.writeFile(
      'semantic-layer/warehouse/_schema/public.yaml',
      [
        'tables:',
        '  orders:',
        '    table: public.orders',
        '    descriptions:',
        '      db: Orders table from warehouse',
        '      ai: Purchases with freight charges',
        '    columns:',
        '      - name: id',
        '        type: number',
        '      - name: status',
        '        type: string',
        '        descriptions:',
        '          db: Order status',
        '          ai: Fulfilment stage of the parcel',
        '',
      ].join('\n'),
      'ktx',
      'ktx@example.com',
      'seed manifest',
    );
  }

  async function seedScan(input: {
    connectionId?: string;
    syncId: string;
    runId?: string;
    tableName?: string;
    comment?: string;
  }): Promise<void> {
    const connectionId = input.connectionId ?? 'warehouse';
    const root = `raw-sources/${connectionId}/live-database/${input.syncId}`;
    const tableName = input.tableName ?? 'orders';
    await project.fileStore.writeFile(
      `${root}/connection.json`,
      JSON.stringify(
        {
          connectionId,
          driver: 'postgres',
          extractedAt: `2026-05-14T09:00:00.000Z`,
          scope: { schemas: ['public'] },
        },
        null,
        2,
      ),
      'ktx',
      'ktx@example.com',
      'seed scan connection',
    );
    await project.fileStore.writeFile(
      `${root}/tables/public-${tableName}.json`,
      JSON.stringify(
        {
          catalog: null,
          db: 'public',
          name: tableName,
          kind: 'table',
          comment: input.comment ?? 'Orders table from warehouse',
          estimatedRows: 123,
          columns: [
            {
              name: 'id',
              nativeType: 'integer',
              normalizedType: 'integer',
              dimensionType: 'number',
              nullable: false,
              primaryKey: true,
              comment: 'Order id',
            },
            {
              name: 'status',
              nativeType: 'text',
              normalizedType: 'text',
              dimensionType: 'string',
              nullable: false,
              primaryKey: false,
              comment: 'Order status',
            },
          ],
          foreignKeys: [],
        },
        null,
        2,
      ),
      'ktx',
      'ktx@example.com',
      'seed table',
    );
    await project.fileStore.writeFile(
      `${root}/scan-report.json`,
      JSON.stringify(
        {
          connectionId,
          driver: 'postgres',
          syncId: input.syncId,
          runId: input.runId ?? `scan-${input.syncId}`,
          trigger: 'mcp',
          mode: 'enriched',
          dryRun: false,
          artifactPaths: {
            rawSourcesDir: root,
            reportPath: `${root}/scan-report.json`,
            manifestShards: [],
            enrichmentArtifacts: [],
          },
          diffSummary: {
            tablesAdded: 1,
            tablesModified: 0,
            tablesDeleted: 0,
            tablesUnchanged: 0,
            columnsAdded: 0,
            columnsModified: 0,
            columnsDeleted: 0,
          },
          manifestShardsWritten: 0,
          structuralSyncStats: {
            tablesCreated: 0,
            tablesUpdated: 0,
            tablesDeleted: 0,
            columnsCreated: 0,
            columnsUpdated: 0,
            columnsDeleted: 0,
          },
          enrichment: {
            dataDictionary: 'completed',
            tableDescriptions: 'completed',
            columnDescriptions: 'completed',
            embeddings: 'skipped',
            deterministicRelationships: 'skipped',
            llmRelationshipValidation: 'skipped',
            statisticalValidation: 'skipped',
          },
          capabilityGaps: [],
          warnings: [],
          relationships: { accepted: 0, review: 0, rejected: 0, skipped: 0 },
          enrichmentState: { resumedStages: [], completedStages: [], failedStages: [] },
          createdAt: '2026-05-14T09:00:00.000Z',
        },
        null,
        2,
      ),
      'ktx',
      'ktx@example.com',
      'seed scan report',
    );
  }

  it('returns unified ranked refs across wiki, semantic-layer, and raw schema', async () => {
    await seedWiki();
    await seedSl();
    await seedScan({ syncId: 'sync-1' });
    const service = createKtxDiscoverDataService(project, { userId: 'local-user' });

    const results = await service.search({ query: 'paid orders', connectionId: 'warehouse', limit: 10 });

    expect(results.map((result) => result.kind)).toEqual(
      expect.arrayContaining(['wiki', 'sl_source', 'sl_measure', 'sl_dimension', 'column']),
    );
    expect(results.every((result) => result.score >= 0 && result.score <= 1)).toBe(true);
    expect(results.every((result) => result.snippet === null || result.snippet.length <= 200)).toBe(true);
    expect(results).toContainEqual(
      expect.objectContaining({
        kind: 'sl_source',
        id: 'orders',
        connectionId: 'warehouse',
        tableRef: { catalog: null, db: 'public', name: 'orders' },
        matchedOn: expect.stringMatching(/name|description|comment|display/),
      }),
    );
    expect(results).toContainEqual(
      expect.objectContaining({
        kind: 'column',
        id: 'public.orders.id',
        connectionId: 'warehouse',
        columnName: 'id',
        matchedOn: expect.stringMatching(/name|display|comment|description/),
      }),
    );
    expect(results).toContainEqual(
      expect.objectContaining({
        kind: 'sl_measure',
        id: 'orders.order_count',
        connectionId: 'warehouse',
        summary: 'Number of paid orders',
        snippet: 'count(*)',
        matchedOn: expect.stringMatching(/name|description|expr/),
      }),
    );
  });

  it('finds raw tables and columns by their ktx description', async () => {
    await seedScan({ syncId: 'sync-1' });
    await seedSchema();
    const service = createKtxDiscoverDataService(project);
    const search = (query: string) =>
      service.search({ query, connectionId: 'warehouse', kinds: ['table', 'column'] });

    await expect(search('freight')).resolves.toEqual([
      expect.objectContaining({
        kind: 'table',
        id: 'public.orders',
        summary: 'Purchases with freight charges',
        matchedOn: 'description',
      }),
    ]);
    await expect(search('parcel')).resolves.toEqual([
      expect.objectContaining({
        kind: 'column',
        id: 'public.orders.status',
        summary: 'Fulfilment stage of the parcel',
        matchedOn: 'description',
      }),
    ]);
  });

  it('lists a scanned table and its columns once across the semantic layer and the raw schema', async () => {
    await seedScan({ syncId: 'sync-1' });
    await seedSchema();

    const results = await createKtxDiscoverDataService(project).search({ query: 'orders', connectionId: 'warehouse' });

    expect(results.map((result) => [result.kind, result.id, result.tableRef?.name, result.columnName])).toEqual([
      ['sl_source', 'orders', 'orders', undefined],
      ['sl_dimension', 'orders.id', 'orders', 'id'],
      ['sl_dimension', 'orders.status', 'orders', 'status'],
    ]);
  });

  describe('refs named by the query', () => {
    const column = (name: string, description: string) =>
      `      - { name: ${name}, type: string, descriptions: { ai: ${description} } }`;

    async function seedLibrary(): Promise<void> {
      await project.fileStore.writeFile(
        'semantic-layer/warehouse/_schema/public.yaml',
        [
          'tables:',
          '  shelves:',
          '    table: public.shelves',
          '    columns:',
          column('loss_total', 'Shelf loss index input'),
          column('status', 'Shelf state'),
          '  overdue_loans:',
          '    table: public.overdue_loans',
          '    columns:',
          column('renewal_count', 'Times renewed'),
          column('status', 'Loan state'),
          '',
        ].join('\n'),
        'ktx',
        'ktx@example.com',
        'seed library manifest',
      );
      const pages = {
        'note-01-shelf-loss-index': '# Shelf Loss Index\n\nCopies lost per shelf.',
        'status-codes': '# Status codes\n\nEvery status, with overdue loans and the renewal count.',
      };
      for (const [key, content] of Object.entries(pages)) {
        await writeLocalKnowledgePage(project, { key, scope: 'GLOBAL', summary: 'Library note', content });
      }
    }

    it.each([
      ['Shelf Loss Index', 'note-01-shelf-loss-index'],
      ['overdue loan', 'overdue_loans'],
      ['renewal count', 'overdue_loans.renewal_count'],
      ['renewal count of overdue loans', 'overdue_loans.renewal_count'],
      ['overdue_loans.status', 'overdue_loans.status'],
      ['status of overdue loans', 'overdue_loans.status'],
      ['public.shelves.status', 'shelves.status'],
    ])('puts the match for "%s" first', async (query, expected) => {
      await seedLibrary();

      const results = await createKtxDiscoverDataService(project).search({ query, connectionId: 'warehouse' });

      expect(results.length).toBeGreaterThan(1);
      expect(results[0]).toMatchObject({ id: expected, score: 1 });
      const scores = results.map((result) => result.score);
      expect(scores).toEqual([...scores].sort((left, right) => right - left));
    });

    it('does not favor a table that a question only mentions', async () => {
      await seedLibrary();

      const results = await createKtxDiscoverDataService(project).search({
        query: 'which shelf loss index input includes overdue loans',
        connectionId: 'warehouse',
        kinds: ['sl_source', 'sl_dimension'],
      });

      const ids = results.map((result) => result.id);
      expect(ids).toContain('overdue_loans');
      expect(ids[0]).toBe('shelves.loss_total');
    });

    it('ranks by the words that set an item apart, not by common ones', async () => {
      await seedLibrary();
      await writeLocalKnowledgePage(project, {
        key: 'write-off-policy',
        scope: 'GLOBAL',
        summary: 'When a copy is written off',
        content: '# Write-off policy\n\nA copy is written off after 90 days without a trace.',
      });
      await writeLocalKnowledgePage(project, {
        key: 'team-handbook',
        scope: 'GLOBAL',
        summary: 'How we work',
        content: `# Team handbook\n\n${'When a shelf is full, the state of each copy is what we do after a day in the week. '.repeat(20)}`,
      });
      const search = async (query: string) =>
        (await createKtxDiscoverDataService(project).search({ query, connectionId: 'warehouse' }))[0]?.id;

      await expect(search('when is a copy written off after a loan')).resolves.toBe('write-off-policy');
    });

    it('keeps the matching table in sight when many pages cover the subject', async () => {
      await seedLibrary();
      for (let index = 0; index < 12; index += 1) {
        await writeLocalKnowledgePage(project, {
          key: `renewal-rule-${index}`,
          scope: 'GLOBAL',
          summary: 'Renewed loans',
          content: `# Renewal rule ${index}\n\nTimes a loan is renewed before it is overdue, case ${index}.`,
        });
      }

      const results = await createKtxDiscoverDataService(project).search({
        query: 'how many times was each loan renewed before it was overdue',
        connectionId: 'warehouse',
      });

      const kinds = results.map((result) => result.kind);
      expect(kinds.filter((kind) => kind === 'wiki').length).toBeGreaterThan(4);
      expect(results.slice(0, 3).map((result) => result.id)).toContain('overdue_loans.renewal_count');
      const scores = results.map((result) => result.score);
      expect(scores).toEqual([...scores].sort((left, right) => right - left));
    });

    it('ranks a source by the words of its physical table', async () => {
      for (const [name, table, description] of [
        ['activity', 'public.activity', 'Monthly activity'],
        ['z_fact', 'public.monthly_customer_orders', 'Main fact'],
      ]) {
        await project.fileStore.writeFile(
          `semantic-layer/warehouse/${name}.yaml`,
          `name: ${name}\ndescriptions:\n  user: ${description}\ntable: ${table}\ngrain: [id]\ncolumns:\n  - name: id\n    type: number\n`,
          'ktx',
          'ktx@example.com',
          'seed source',
        );
      }

      const results = await createKtxDiscoverDataService(project).search({
        query: 'monthly customer orders',
        connectionId: 'warehouse',
        kinds: ['sl_source'],
      });

      expect(results.map((result) => result.id)).toEqual(['z_fact', 'activity']);
    });

    it('uses the similarity of pages and sources when embeddings are available', async () => {
      await seedLibrary();
      const loanLike = /overdue|lent/i;
      const embed = (text: string) => (loanLike.test(text) && !/Status codes/.test(text) ? [1, 0] : [0, 1]);
      const embeddingService = {
        maxBatchSize: 10,
        computeEmbedding: async (text: string) => embed(text),
        computeEmbeddingsBulk: async (texts: string[]) => texts.map(embed),
      };
      const search = async (options: { embeddingService?: typeof embeddingService }) =>
        (
          await createKtxDiscoverDataService(project, options).search({
            query: 'lent item state',
            connectionId: 'warehouse',
            kinds: ['sl_dimension'],
          })
        ).map((result) => [result.id, result.score]);

      const [first, second] = await search({ embeddingService });
      expect(first).toEqual(['overdue_loans.status', 1]);
      expect(second?.[0]).toBe('shelves.status');
      expect(Number(second?.[1])).toBeLessThan(0.6);
    });

    it('embeds the query once for pages and sources', async () => {
      await seedLibrary();
      const embedded: string[] = [];
      const embeddingService = {
        maxBatchSize: 8,
        computeEmbedding: async (text: string) => {
          embedded.push(text);
          return [1, 0];
        },
        computeEmbeddingsBulk: async (texts: string[]) => texts.map(() => [1, 0]),
      };

      await createKtxDiscoverDataService(project, { embeddingService }).search({ query: 'refund window' });

      expect(embedded.filter((text) => text === 'refund window')).toHaveLength(1);
    });

    it('does not favor a column name that several tables share', async () => {
      await seedLibrary();

      const results = await createKtxDiscoverDataService(project).search({
        query: 'status codes',
        connectionId: 'warehouse',
      });

      expect(results[0]).toMatchObject({ kind: 'wiki', id: 'status-codes' });
      const shared = results.filter((result) => result.id.endsWith('.status'));
      expect(shared).toHaveLength(2);
      expect(shared.every((result) => result.score < 0.6)).toBe(true);
    });
  });

  it('honors kind filters and connection scope', async () => {
    await seedWiki();
    await seedSl();
    await seedScan({ syncId: 'sync-1', connectionId: 'warehouse', tableName: 'orders' });
    await seedScan({ syncId: 'sync-2', connectionId: 'billing', tableName: 'invoices', comment: 'Billing invoices' });
    const service = createKtxDiscoverDataService(project);

    const results = await service.search({
      query: 'orders',
      connectionId: 'warehouse',
      kinds: ['table', 'column'],
      limit: 10,
    });

    expect(results.every((result) => result.kind === 'table' || result.kind === 'column')).toBe(true);
    expect(results.every((result) => result.connectionId === 'warehouse')).toBe(true);
    expect(results.some((result) => result.id.includes('invoices'))).toBe(false);
    expect(results.some((result) => result.kind === 'wiki')).toBe(false);
  });

  it.each(['sqlite-fts5', 'scan'])('leaves out wiki pages of other connections (%s search)', async (search) => {
    Object.assign(project.config.storage, { search });
    project.config.connections.events = { driver: 'bigquery' };
    const pages: Record<string, string[] | undefined> = {
      'revenue-everywhere': undefined,
      'revenue-warehouse': ['warehouse'],
      'revenue-billing': ['billing'],
      'revenue-events': ['events'],
      'revenue-shared': ['events', 'warehouse'],
    };
    for (const [key, connections] of Object.entries(pages)) {
      await writeLocalKnowledgePage(project, {
        key,
        scope: 'GLOBAL',
        summary: 'How revenue is counted',
        content: 'Revenue rule.',
        connections,
      });
    }
    const service = createKtxDiscoverDataService(project);
    const found = async (connectionId?: string) =>
      (await service.search({ query: 'revenue', connectionId, kinds: ['wiki'] })).map((ref) => ref.id).sort();

    await expect(found('warehouse')).resolves.toEqual(['revenue-everywhere', 'revenue-shared', 'revenue-warehouse']);
    await expect(found('_ktx_federated')).resolves.toEqual([
      'revenue-billing',
      'revenue-everywhere',
      'revenue-shared',
      'revenue-warehouse',
    ]);
    await expect(found()).resolves.toEqual(Object.keys(pages).sort());
  });

  it('reports a semantic-layer load error instead of returning no sources', async () => {
    await seedSl();
    await project.fileStore.writeFile(
      'semantic-layer/warehouse/_schema/public.yaml',
      'tables: [',
      'ktx',
      'ktx@example.com',
      'seed broken manifest',
    );

    await expect(
      createKtxDiscoverDataService(project).search({ query: 'orders', connectionId: 'warehouse' }),
    ).rejects.toThrow('semantic-layer/warehouse/_schema/public.yaml');
  });

  it('sees an edited semantic-layer file in the next search', async () => {
    const write = (description: string) =>
      project.fileStore.writeFile(
        'semantic-layer/warehouse/_schema/public.yaml',
        [
          'tables:',
          '  parcels:',
          '    table: public.parcels',
          '    descriptions:',
          `      ai: ${description}`,
          '    columns:',
          '      - name: id',
          '        type: number',
          '',
        ].join('\n'),
        'ktx',
        'ktx@example.com',
        'Seed schema',
      );
    const service = createKtxDiscoverDataService(project);
    const summaries = async () =>
      (await service.search({ query: 'parcels', kinds: ['sl_source'] })).map((ref) => ref.summary);

    await write('Boxes in transit');
    await expect(summaries()).resolves.toEqual(['Boxes in transit']);
    await write('Boxes at the depot');
    await expect(summaries()).resolves.toEqual(['Boxes at the depot']);
  });

  describe('column embeddings of the scan', () => {
    const embeddings = { backend: 'openai' as const, model: 'embedder', dimensions: 2 };
    const embeddingService = {
      maxBatchSize: 10,
      computeEmbedding: async () => [1, 0],
      computeEmbeddingsBulk: async (texts: string[]) => texts.map(() => [0, 1]),
    };

    async function seedColumnEmbeddings(
      syncId: string,
      vectors: Record<string, number[]>,
      model: typeof embeddings | null = embeddings,
    ): Promise<void> {
      await project.fileStore.writeFile(
        `raw-sources/warehouse/live-database/${syncId}/enrichment/embeddings.json`,
        JSON.stringify({
          model,
          columns: Object.entries(vectors).map(([columnId, embedding]) => ({ columnId, text: columnId, embedding })),
        }),
        'ktx',
        'ktx@example.com',
        'seed column embeddings',
      );
    }

    const search = async (query: string) =>
      (
        await createKtxDiscoverDataService(project, { embeddingService }).search({
          query,
          connectionId: 'warehouse',
          kinds: ['sl_dimension', 'column'],
        })
      ).map((result) => result.id);

    beforeEach(async () => {
      project.config.ingest.embeddings = embeddings;
      await seedSchema();
      await seedScan({ syncId: 'sync-1' });
      await seedColumnEmbeddings('sync-1', { 'public.orders.id': [0, 3], 'public.orders.status': [2, 0] });
    });

    it('finds a column by meaning when it shares no word with the query', async () => {
      expect((await search('how far along is it'))[0]).toBe('orders.status');
    });

    it('follows the latest scan', async () => {
      await search('how far along is it');
      await seedScan({ syncId: 'sync-2' });
      await seedColumnEmbeddings('sync-2', { 'public.orders.id': [1, 0], 'public.orders.status': [0, 1] });

      expect((await search('how far along is it'))[0]).toBe('orders.id');
    });

    it('follows a later run that rewrites the same scan', async () => {
      await search('how far along is it');
      await seedScan({ syncId: 'sync-1', runId: 'rerun' });
      await seedColumnEmbeddings('sync-1', { 'public.orders.id': [1, 0], 'public.orders.status': [0, 1] });

      expect((await search('how far along is it'))[0]).toBe('orders.id');
    });

    it('ignores vectors of another model', async () => {
      await seedScan({ syncId: 'sync-1', runId: 'rerun' });
      await seedColumnEmbeddings('sync-1', { 'public.orders.status': [1, 0] }, { ...embeddings, model: 'other' });

      await expect(search('how far along is it')).resolves.toEqual([]);
    });
  });

  it('re-reads the latest scan artifacts on each call', async () => {
    await seedScan({ syncId: 'sync-1', tableName: 'orders', comment: 'Old orders table' });
    const service = createKtxDiscoverDataService(project);
    await expect(
      service.search({ query: 'orders', connectionId: 'warehouse', kinds: ['table'], limit: 10 }),
    ).resolves.toEqual(expect.arrayContaining([expect.objectContaining({ id: 'public.orders' })]));

    await seedScan({ syncId: 'sync-2', tableName: 'invoices', comment: 'Invoice facts' });
    const fresh = await service.search({ query: 'invoice', connectionId: 'warehouse', kinds: ['table'], limit: 10 });

    expect(fresh).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'public.invoices' })]));
    expect(fresh.some((result) => result.id === 'public.orders')).toBe(false);
  });
});
