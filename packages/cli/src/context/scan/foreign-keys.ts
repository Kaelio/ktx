import type { KtxSchemaForeignKey, KtxTableRef } from './types.js';

export interface KtxForeignKeyConstraint {
  toCatalog: string | null;
  toDb: string | null;
  toTable: string;
  fromColumns: string[];
  toColumns: string[];
}

/**
 * Connectors return one row per foreign key column. Rows with the same constraint name form one key,
 * which only identifies a parent row when all of its columns are compared.
 */
export function groupForeignKeyColumns(foreignKeys: readonly KtxSchemaForeignKey[]): KtxForeignKeyConstraint[] {
  const constraints: KtxForeignKeyConstraint[] = [];
  const byName = new Map<string, KtxForeignKeyConstraint>();
  for (const { fromColumn, toCatalog, toDb, toTable, toColumn, constraintName } of foreignKeys) {
    const known = constraintName === null ? undefined : byName.get(constraintName);
    if (known) {
      known.fromColumns.push(fromColumn);
      known.toColumns.push(toColumn);
      continue;
    }
    const constraint = { toCatalog, toDb, toTable, fromColumns: [fromColumn], toColumns: [toColumn] };
    constraints.push(constraint);
    if (constraintName !== null) {
      byName.set(constraintName, constraint);
    }
  }
  return constraints;
}

/** Connectors that leave the target's catalog or schema out read one schema, or cannot say which one it is. */
export function foreignKeyTarget<T extends KtxTableRef>(
  tables: readonly T[],
  from: KtxTableRef,
  { toCatalog, toDb, toTable }: KtxForeignKeyConstraint,
): T | undefined {
  const matches = tables.filter(
    ({ catalog, db, name }) =>
      name === toTable && (toCatalog === null || catalog === toCatalog) && (toDb === null || db === toDb),
  );
  return matches.length === 1
    ? matches[0]
    : matches.find(({ catalog, db }) => catalog === from.catalog && db === from.db);
}
