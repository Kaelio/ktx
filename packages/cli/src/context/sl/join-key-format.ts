/** How to rewrite the values of both join columns when they spell the same ID differently. */
export interface JoinKeyFormat {
  removeCharacters: string[];
  ignoreCase: boolean;
}

/** LOWER and REPLACE read the same in every supported SQL dialect, so this needs no dialect hook. */
export function joinKeySql(columnSql: string, format: JoinKeyFormat | undefined): string {
  if (!format) {
    return columnSql;
  }
  return format.removeCharacters.reduce(
    (sql, character) => `REPLACE(${sql}, '${character}', '')`,
    format.ignoreCase ? `LOWER(${columnSql})` : columnSql,
  );
}

// The first alternatives consume quoted text, so that a call inside a quoted name or literal is left alone.
const FORMATTED_COLUMN =
  /"[^"]*"|`[^`]*`|\[[^\]]*\]|'[^']*'|\bLOWER\(((?:"[^"]*"|[^(),"'])+)\)|\bREPLACE\(((?:"[^"]*"|[^(),"'])+), *'[^']', *''\)/giu;

/** A join condition with the calls that `joinKeySql` adds removed, leaving the columns it compares. */
export function joinConditionColumns(on: string): string {
  const bare = on.replace(FORMATTED_COLUMN, (match, lowered?: string, replaced?: string) => lowered ?? replaced ?? match);
  return bare === on ? on : joinConditionColumns(bare);
}
