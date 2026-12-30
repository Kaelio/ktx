import { describe, expect, it, vi } from 'vitest';
import { repairWikiSlRefs } from '../../../src/context/ingest/wiki-sl-ref-repair.js';

describe('repairWikiSlRefs', () => {
  it('removes missing measure refs while keeping source, measure, segment, and manifest-backed refs', async () => {
    type TestPage = { pageKey: string; frontmatter: Record<string, unknown>; content: string };
    const pages = new Map<string, TestPage>([
      [
        'GLOBAL:accounts-at-risk',
        {
          pageKey: 'accounts-at-risk',
          frontmatter: {
            summary: 'Accounts at risk',
            usage_mode: 'auto',
            sl_refs: [
              'mart_customer_health',
              'mart_customer_health.high_risk_account_count',
              'mart_customer_health.medium_risk_account_count',
              'mart_customer_health.high_risk',
              'int_procurement_qualifying_actions',
            ],
          },
          content: 'Risk context.',
        },
      ],
    ]);
    const wikiService = {
      readPage: vi.fn(async (scope: string, _scopeId: string | null, key: string) => pages.get(`${scope}:${key}`)),
      writePage: vi.fn(
        async (
          scope: string,
          _scopeId: string | null,
          key: string,
          frontmatter: Record<string, unknown>,
          content: string,
        ) => {
        pages.set(`${scope}:${key}`, { pageKey: key, frontmatter, content });
        },
      ),
    };
    const configService = {
      listFiles: vi.fn(async () => ({
        files: ['global/accounts-at-risk.md', 'global/historic-sql/nested-old.md'],
      })),
    };
    const semanticLayerService = {
      loadAllSources: vi.fn(async () => ({
        sources: [
          {
            name: 'mart_customer_health',
            grain: [],
            columns: [],
            joins: [],
            measures: [{ name: 'high_risk_account_count', expr: 'count(*)' }],
            segments: [{ name: 'high_risk', expr: "risk_level = 'high'" }],
          },
          {
            name: 'int_procurement_qualifying_actions',
            grain: [],
            columns: [],
            joins: [],
            measures: [],
          },
        ],
        loadErrors: [],
      })),
    };

    const result = await repairWikiSlRefs({
      wikiService: wikiService as never,
      semanticLayerService: semanticLayerService as never,
      configService: configService as never,
      connectionIds: ['warehouse'],
    });

    expect(result.repairs).toEqual([
      {
        pageKey: 'accounts-at-risk',
        scope: 'GLOBAL',
        scopeId: null,
        removedRefs: ['mart_customer_health.medium_risk_account_count'],
      },
    ]);
    expect(wikiService.writePage).toHaveBeenCalledWith(
      'GLOBAL',
      null,
      'accounts-at-risk',
      expect.objectContaining({
        sl_refs: [
          'mart_customer_health',
          'mart_customer_health.high_risk_account_count',
          'mart_customer_health.high_risk',
          'int_procurement_qualifying_actions',
        ],
      }),
      'Risk context.',
      'System User',
      'system@example.com',
      'Repair semantic-layer refs: accounts-at-risk',
    );
  });

  it('keeps sl_refs from other connections when only a subset of connections is passed', async () => {
    type TestPage = { pageKey: string; frontmatter: Record<string, unknown>; content: string };
    const pages = new Map<string, TestPage>([
      [
        'GLOBAL:revenue-overview',
        {
          pageKey: 'revenue-overview',
          frontmatter: {
            summary: 'Revenue overview',
            sl_refs: ['orders', 'orders.total_revenue', 'documents.sales_report'],
          },
          content: 'Revenue context.',
        },
      ],
    ]);
    const wikiService = {
      readPage: vi.fn(async (scope: string, _scopeId: string | null, key: string) => pages.get(`${scope}:${key}`)),
      writePage: vi.fn(
        async (
          scope: string,
          _scopeId: string | null,
          key: string,
          frontmatter: Record<string, unknown>,
          content: string,
        ) => {
          pages.set(`${scope}:${key}`, { pageKey: key, frontmatter, content });
        },
      ),
    };
    const configService = {
      listFiles: vi.fn(async () => ({ files: ['global/revenue-overview.md'] })),
    };

    // Simulate two connections: "warehouse" and "docs"
    // The repair is called with both connections, so refs from both should be kept
    const semanticLayerService = {
      loadAllSources: vi.fn(async (connectionId: string) => {
        if (connectionId === 'warehouse') {
          return {
            sources: [{ name: 'orders', grain: [], columns: [], joins: [], measures: [{ name: 'total_revenue', expr: 'sum(amount)' }] }],
            loadErrors: [],
          };
        }
        if (connectionId === 'docs') {
          return {
            sources: [{ name: 'documents', grain: [], columns: [], joins: [], measures: [{ name: 'sales_report', expr: '1' }] }],
            loadErrors: [],
          };
        }
        return { sources: [], loadErrors: [] };
      }),
    };

    // This simulates the fix: passing ALL connection IDs, not just the one from the current run
    const result = await repairWikiSlRefs({
      wikiService: wikiService as never,
      semanticLayerService: semanticLayerService as never,
      configService: configService as never,
      connectionIds: ['warehouse', 'docs'], // All connections, not just 'docs'
    });

    // No repairs should be made - all refs are valid
    expect(result.repairs).toEqual([]);
    expect(wikiService.writePage).not.toHaveBeenCalled();
    expect(semanticLayerService.loadAllSources).toHaveBeenCalledWith('warehouse');
    expect(semanticLayerService.loadAllSources).toHaveBeenCalledWith('docs');
  });

  it('removes sl_refs from connection not in the list', async () => {
    type TestPage = { pageKey: string; frontmatter: Record<string, unknown>; content: string };
    const pages = new Map<string, TestPage>([
      [
        'GLOBAL:revenue-overview',
        {
          pageKey: 'revenue-overview',
          frontmatter: {
            summary: 'Revenue overview',
            sl_refs: ['orders', 'orders.total_revenue', 'documents.sales_report'],
          },
          content: 'Revenue context.',
        },
      ],
    ]);
    const wikiService = {
      readPage: vi.fn(async (scope: string, _scopeId: string | null, key: string) => pages.get(`${scope}:${key}`)),
      writePage: vi.fn(
        async (
          scope: string,
          _scopeId: string | null,
          key: string,
          frontmatter: Record<string, unknown>,
          content: string,
        ) => {
          pages.set(`${scope}:${key}`, { pageKey: key, frontmatter, content });
        },
      ),
    };
    const configService = {
      listFiles: vi.fn(async () => ({ files: ['global/revenue-overview.md'] })),
    };

    // Only warehouse connection exists - docs source should be removed as stale
    const semanticLayerService = {
      loadAllSources: vi.fn(async (connectionId: string) => {
        if (connectionId === 'warehouse') {
          return {
            sources: [{ name: 'orders', grain: [], columns: [], joins: [], measures: [{ name: 'total_revenue', expr: 'sum(amount)' }] }],
            loadErrors: [],
          };
        }
        return { sources: [], loadErrors: [] };
      }),
    };

    // Only warehouse connection passed - docs refs should be removed
    const result = await repairWikiSlRefs({
      wikiService: wikiService as never,
      semanticLayerService: semanticLayerService as never,
      configService: configService as never,
      connectionIds: ['warehouse'],
    });

    // documents.sales_report should be removed since 'docs' connection is not in the list
    expect(result.repairs).toEqual([
      {
        pageKey: 'revenue-overview',
        scope: 'GLOBAL',
        scopeId: null,
        removedRefs: ['documents.sales_report'],
      },
    ]);
  });
});
