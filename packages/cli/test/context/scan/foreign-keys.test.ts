import { describe, expect, it } from 'vitest';
import { foreignKeyTarget } from '../../../src/context/scan/foreign-keys.js';

describe('foreignKeyTarget', () => {
  const tables = ['crm', 'ops'].map((db) => ({ catalog: null, db, name: 'notes' }));
  const target = (fromDb: string, toDb: string | null) =>
    foreignKeyTarget(
      tables,
      { catalog: null, db: fromDb, name: 'replies' },
      { toCatalog: null, toDb, toTable: 'notes', fromColumns: ['note_id'], toColumns: ['id'] },
    )?.db;

  it('follows the declared schema', () => {
    expect(target('ops', 'crm')).toBe('crm');
  });

  it('stays in its own schema when none is declared, and does not guess between others', () => {
    expect(target('ops', null)).toBe('ops');
    expect(target('fin', null)).toBeUndefined();
  });
});
