import { describe, expect, it } from 'vitest';
import { relatedTablesFinder } from '../../../src/context/scan/related-tables.js';
import type { KtxSchemaForeignKey, KtxSchemaSnapshot, KtxSchemaTable } from '../../../src/context/scan/types.js';

function table(name: string, columns: string[], db = 'public', foreignKeys: KtxSchemaForeignKey[] = []): KtxSchemaTable {
  return {
    catalog: null,
    db,
    name,
    kind: 'table',
    comment: null,
    estimatedRows: null,
    foreignKeys,
    columns: columns.map((column) => ({
      name: column,
      nativeType: 'text',
      normalizedType: 'text',
      dimensionType: 'string',
      nullable: true,
      primaryKey: false,
      comment: null,
    })),
  };
}

function neighbors(tables: KtxSchemaTable[], of: KtxSchemaTable) {
  const snapshot: KtxSchemaSnapshot = {
    connectionId: 'warehouse',
    driver: 'postgres',
    extractedAt: '2026-01-01T00:00:00.000Z',
    scope: {},
    tables,
    metadata: {},
  };
  const { related, others, keyTargets } = relatedTablesFinder(snapshot)(of);
  return { related: related.map(({ name }) => name), others, keyTargets: Object.fromEntries(keyTargets) };
}

describe('relatedTablesFinder', () => {
  it('puts the table whose key is shared before tables that only repeat the column', () => {
    const lines = table('fol', ['fid', 'cnf']);
    const tables = [lines, table('msg', ['mid', 'cnf']), table('rsv', ['cnf', 'arr']), table('rms', ['rno'])];

    expect(neighbors(tables, lines)).toMatchObject({ related: ['rsv', 'msg'], others: ['rms'] });
  });

  it('finds a table that a key column is named after', () => {
    const orders = table('orders', ['id', 'customer_id']);

    expect(neighbors([orders, table('regions', ['code']), table('customers', ['nr'])], orders).related).toEqual([
      'customers',
    ]);
  });

  it('follows declared keys in both directions', () => {
    const parent = table('p', ['a']);
    const child = table('c', ['b'], 'public', [
      { fromColumn: 'b', toCatalog: null, toDb: 'public', toTable: 'p', toColumn: 'a', constraintName: null },
    ]);

    expect(neighbors([parent, child], parent).related).toEqual(['c']);
    expect(neighbors([parent, child], child)).toMatchObject({ related: ['p'], keyTargets: { b: 'p.a' } });
  });

  it('ignores columns that most tables have', () => {
    const tables = Array.from({ length: 12 }, (_, index) => table(`t${index}`, [`k${index}`, 'created_at']));

    expect(neighbors(tables, tables[0]!).related).toEqual([]);
  });

  it('names a table once when schemas repeat it, and never the table itself', () => {
    const orders = table('orders', ['order_id', 'cust'], 'tenant_a');
    const tables = [
      orders,
      table('clients', ['cust'], 'tenant_a'),
      table('orders', ['order_id', 'cust'], 'tenant_b'),
      table('clients', ['cust'], 'tenant_b'),
    ];

    expect(neighbors(tables, orders)).toMatchObject({ related: ['clients'], others: [] });
  });
});
