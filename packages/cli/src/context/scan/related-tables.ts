import { RELATIONSHIP_SUFFIX_TOKENS } from './relationship-locality.js';
import { normalizeKtxRelationshipName, tokenizeKtxRelationshipName } from './relationship-name-similarity.js';
import { type KtxTableRefKey, tableRefKey } from './table-ref.js';
import type { KtxSchemaSnapshot, KtxSchemaTable } from './types.js';

export interface KtxRelatedTables {
  /** Closest first, with the columns that show what each table is about. */
  related: Array<{ name: string; columns: string[] }>;
  /** Names of further tables, which show the subject of the database. */
  others: string[];
  /** What each column with a declared key points to, as table.column. */
  keyTargets: Map<string, string>;
}

const MAX_RELATED_TABLES = 5;
const MAX_RELATED_COLUMNS = 15;
const MAX_OTHER_TABLES = 20;
const DECLARED_KEY_SCORE = 3;
const NAMED_BY_COLUMN_SCORE = 2;

const singular = (name: string): string => normalizeKtxRelationshipName(name).singular;

/** What a key column is named after: customer for customer_id. */
function columnSubject(column: string): string {
  const tokens = tokenizeKtxRelationshipName(column);
  return singular(tokens.filter((token, index) => index < tokens.length - 1 || !RELATIONSHIP_SUFFIX_TOKENS.has(token)).join('_'));
}

function push<K, V>(index: Map<K, V[]>, key: K, value: V): void {
  const values = index.get(key);
  if (values) {
    values.push(value);
  } else {
    index.set(key, [value]);
  }
}

/** Finds each table's neighbors by declared keys, table names inside column names, and shared column names. */
export function relatedTablesFinder(snapshot: KtxSchemaSnapshot): (table: KtxSchemaTable) => KtxRelatedTables {
  const byKey = new Map<KtxTableRefKey, KtxSchemaTable>();
  const byName = new Map<string, KtxSchemaTable[]>();
  const byColumn = new Map<string, KtxSchemaTable[]>();
  const referencedBy = new Map<KtxTableRefKey, KtxSchemaTable[]>();
  for (const table of snapshot.tables) {
    byKey.set(tableRefKey(table), table);
    push(byName, singular(table.name), table);
    for (const column of new Set(table.columns.map(({ name }) => name.toLowerCase()))) {
      push(byColumn, column, table);
    }
  }
  const targetKey = (key: KtxSchemaTable['foreignKeys'][number]): KtxTableRefKey =>
    tableRefKey({ catalog: key.toCatalog, db: key.toDb, name: key.toTable });
  for (const table of snapshot.tables) {
    for (const key of table.foreignKeys) {
      push(referencedBy, targetKey(key), table);
    }
  }
  // Columns such as created_at are nearly everywhere and connect nothing.
  const sharedColumnLimit = Math.max(5, snapshot.tables.length / 2);

  return (table) => {
    const scores = new Map<KtxSchemaTable, number>();
    const add = (other: KtxSchemaTable | undefined, score: number): void => {
      if (other && other.name.toLowerCase() !== table.name.toLowerCase()) {
        scores.set(other, (scores.get(other) ?? 0) + (other.db === table.db ? score : score / 2));
      }
    };
    for (const key of table.foreignKeys) {
      add(byKey.get(targetKey(key)), DECLARED_KEY_SCORE);
    }
    for (const other of referencedBy.get(tableRefKey(table)) ?? []) {
      add(other, DECLARED_KEY_SCORE);
    }
    for (const column of new Set(table.columns.map(({ name }) => name.toLowerCase()))) {
      const sharing = byColumn.get(column) ?? [];
      if (sharing.length > sharedColumnLimit) {
        continue;
      }
      for (const other of sharing) {
        // A table's own key usually comes first in it.
        const isKey = other.columns[0]?.name.toLowerCase() === column;
        add(other, (isKey ? 2 : 1) / Math.max(1, sharing.length - 1));
      }
    }

    for (const subject of new Set(table.columns.map(({ name }) => columnSubject(name)))) {
      for (const other of byName.get(subject) ?? []) {
        add(other, NAMED_BY_COLUMN_SCORE);
      }
    }

    // Copies of a schema, such as one per tenant, repeat the same table names.
    const names = new Set([table.name.toLowerCase()]);
    const takeNew = ({ name }: KtxSchemaTable): boolean => {
      const isNew = !names.has(name.toLowerCase());
      names.add(name.toLowerCase());
      return isNew;
    };
    const related = [...scores]
      .sort(([, left], [, right]) => right - left)
      .map(([other]) => other)
      .filter(takeNew)
      .slice(0, MAX_RELATED_TABLES)
      .map((other) => ({
        name: other.name,
        columns: other.columns.slice(0, MAX_RELATED_COLUMNS).map((column) => column.name),
      }));
    const relatedNames = new Set(related.map(({ name }) => name.toLowerCase()));

    const others = new Set<string>();
    const position = snapshot.tables.indexOf(table);
    for (let step = 1; step < snapshot.tables.length && others.size < MAX_OTHER_TABLES; step += 1) {
      const other = snapshot.tables[(position + step) % snapshot.tables.length]!;
      const name = other.name.toLowerCase();
      if (other.db === table.db && name !== table.name.toLowerCase() && !relatedNames.has(name)) {
        others.add(other.name);
      }
    }
    const keyTargets = new Map(
      table.foreignKeys.map((key) => [key.fromColumn.toLowerCase(), `${key.toTable}.${key.toColumn}`]),
    );
    return { related, others: [...others], keyTargets };
  };
}
