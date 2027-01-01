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
        unloadedSources: [],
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

  it('keeps refs that name their connection and removes those whose target is not on it', async () => {
    const validRefs = [
      'warehouse/orders',
      'warehouse/orders.revenue',
      'warehouse/orders.paid',
      'warehouse/orders.status',
      'crm/accounts.v2',
      'orders.status',
      'accounts.v2.account_count',
    ];
    const staleRefs = [
      'crm/orders',
      'crm/orders.revenue',
      'billing/orders',
      'warehouse/refunds',
      'warehouse/orders.margin',
      'warehouse/',
      '/orders',
    ];
    const page = {
      pageKey: 'revenue',
      frontmatter: { summary: 'Revenue', usage_mode: 'auto', sl_refs: [...validRefs, ...staleRefs] },
      content: 'Revenue excludes refunds.',
    };
    const writePage = vi.fn();
    const sourcesByConnection: Record<string, unknown[]> = {
      crm: [{ name: 'accounts.v2', measures: [{ name: 'account_count', expr: 'count(*)' }] }],
      warehouse: [
        {
          name: 'orders',
          columns: [{ name: 'status', type: 'string' }],
          measures: [{ name: 'revenue', expr: 'sum(amount)' }],
          segments: [{ name: 'paid', expr: "status = 'paid'" }],
        },
      ],
    };

    const result = await repairWikiSlRefs({
      wikiService: { readPage: vi.fn(async () => page), writePage } as never,
      semanticLayerService: {
        loadAllSources: vi.fn(async (connectionId: string) => ({
          sources: sourcesByConnection[connectionId],
          loadErrors: [],
          unloadedSources: [],
        })),
      } as never,
      configService: { listFiles: vi.fn(async () => ({ files: ['global/revenue.md'] })) } as never,
      connectionIds: ['crm', 'warehouse'],
    });

    expect(result.repairs).toEqual([{ pageKey: 'revenue', scope: 'GLOBAL', scopeId: null, removedRefs: staleRefs }]);
    expect(writePage.mock.calls[0]?.[3]).toEqual({ ...page.frontmatter, sl_refs: validRefs });
  });

  it.each([
    {
      failure: 'one source did not load',
      loadOrders: async () => ({ sources: [], loadErrors: ['orders.yaml'], unloadedSources: ['orders'] }),
      staleRefs: ['orders_old', 'refunds', 'warehouse/refunds', 'crm/orders', 'billing/orders'],
    },
    {
      failure: 'the names of the sources that did not load are unknown',
      loadOrders: async () => ({ sources: [], loadErrors: ['_schema/public.yaml'], unloadedSources: [null] }),
      staleRefs: ['crm/orders', 'billing/orders'],
    },
    {
      failure: 'the connection could not be read',
      loadOrders: async () => Promise.reject(new Error('permission denied')),
      staleRefs: ['crm/orders', 'billing/orders'],
    },
  ])('keeps refs that can not be checked because $failure', async ({ loadOrders, staleRefs }) => {
    const refs = [
      'orders',
      'orders.revenue',
      'warehouse/orders',
      'warehouse/orders.revenue',
      'customers',
      'orders_old',
      'refunds',
      'warehouse/refunds',
      'crm/orders',
      'billing/orders',
    ];
    const page = { pageKey: 'revenue', frontmatter: { summary: 'Revenue', usage_mode: 'auto', sl_refs: refs }, content: '' };
    const writePage = vi.fn();

    const result = await repairWikiSlRefs({
      wikiService: { readPage: vi.fn(async () => page), writePage } as never,
      semanticLayerService: {
        loadAllSources: vi.fn(async (connectionId: string) =>
          connectionId === 'warehouse'
            ? loadOrders()
            : { sources: [{ name: 'customers' }], loadErrors: [], unloadedSources: [] },
        ),
      } as never,
      configService: { listFiles: vi.fn(async () => ({ files: ['global/revenue.md'] })) } as never,
      connectionIds: ['crm', 'warehouse'],
    });

    expect(result.repairs.map((repair) => repair.removedRefs)).toEqual([staleRefs]);
    expect(writePage.mock.calls[0]?.[3].sl_refs).toEqual(refs.filter((ref) => !staleRefs.includes(ref)));
    expect(result.warnings[0]).toContain('connection warehouse');
  });
});
