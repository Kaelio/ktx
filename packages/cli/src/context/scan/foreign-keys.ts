import type { KtxSchemaForeignKey } from './types.js';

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
