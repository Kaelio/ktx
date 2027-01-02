import { KtxQueryError } from '../../errors.js';

const READ_SQL = /^(select|with)\b/i;

// Agents (and the daemon's sqlglot validator, which ignores comments) routinely
// emit read-only queries prefixed with `-- ...` or `/* ... */`. Strip leading
// comments so the prefix check sees the real statement; otherwise valid SELECT/WITH
// SQL is rejected here while the parser-backed validator accepts it.
function stripLeadingSqlComments(sql: string): string {
  let index = 0;
  while (index < sql.length) {
    while (/\s/.test(sql[index] ?? '')) {
      index += 1;
    }
    if (sql.startsWith('--', index)) {
      const end = sql.indexOf('\n', index + 2);
      index = end === -1 ? sql.length : end + 1;
      continue;
    }
    if (sql.startsWith('/*', index)) {
      const end = sql.indexOf('*/', index + 2);
      if (end === -1) {
        return sql.slice(index);
      }
      index = end + 2;
      continue;
    }
    break;
  }
  return sql.slice(index);
}

// Only for finding the first keyword of `(select ...) union all (select ...)`:
// the result is unbalanced and must not be executed.
function stripLeadingParentheses(sql: string): string {
  let rest = sql;
  while (rest.startsWith('(')) {
    rest = stripLeadingSqlComments(rest.slice(1));
  }
  return rest;
}

// The quote characters inside which each driver reads `\` as an escape. Other
// drivers follow standard SQL, where `'C:\'` is a complete string.
const BACKSLASH_QUOTES: Record<string, string> = {
  bigquery: `'"\``,
  clickhouse: `'"\``,
  mysql: `'"`,
  snowflake: `'`,
};

function backslashQuotesFor(driver: string | undefined): string {
  return BACKSLASH_QUOTES[(driver ?? '').toLowerCase()] ?? '';
}

// Lexes past one string literal, quoted identifier, or comment starting at
// `index`, using standard-SQL rules ('' and "" escapes; no dollar quoting) plus
// backslash escapes inside `backslashQuotes`. Returns the index after the token,
// or `index` unchanged when no quoted/comment token starts there.
function skipQuotedOrComment(sql: string, index: number, backslashQuotes: string): number {
  const quote = sql[index];
  if (quote === "'" || quote === '"') {
    let i = index + 1;
    while (i < sql.length) {
      if (sql[i] === '\\' && backslashQuotes.includes(quote)) {
        i += 2;
        continue;
      }
      if (sql[i] === quote) {
        if (sql[i + 1] === quote) {
          i += 2;
          continue;
        }
        return i + 1;
      }
      i += 1;
    }
    return sql.length;
  }
  if (sql.startsWith('--', index)) {
    const end = sql.indexOf('\n', index + 2);
    return end === -1 ? sql.length : end + 1;
  }
  if (sql.startsWith('/*', index)) {
    const end = sql.indexOf('*/', index + 2);
    return end === -1 ? sql.length : end + 2;
  }
  return index;
}

// Backstop against statement smuggling (`select 1; drop table x`): reject any
// semicolon that is followed by real content. Semicolons inside string
// literals, quoted identifiers, and comments are fine, as are trailing
// semicolons (optionally followed by whitespace and comments). The canonical
// gate is the daemon's sqlglot-backed validateReadOnly.
function assertSingleSqlStatement(sql: string, backslashQuotes: string): void {
  let index = 0;
  let sawSemicolon = false;
  while (index < sql.length) {
    const skipped = skipQuotedOrComment(sql, index, backslashQuotes);
    if (skipped > index) {
      index = skipped;
      continue;
    }
    if (sql[index] === ';') {
      sawSemicolon = true;
    } else if (sawSemicolon && !/\s/.test(sql[index])) {
      throw new KtxQueryError('Only one SQL statement can be executed.');
    }
    index += 1;
  }
}

export function assertReadOnlySql(sql: string, driver?: string): string {
  const trimmed = stripLeadingSqlComments(sql).trim();
  if (!READ_SQL.test(stripLeadingParentheses(trimmed))) {
    throw new KtxQueryError('Only read-only SELECT/WITH queries can be executed locally.');
  }
  assertSingleSqlStatement(trimmed, backslashQuotesFor(driver));
  return trimmed;
}

// MySQL/MariaDB run the body of a conditional comment (`/*!`, `/*M!`) wherever the
// opener appears, and quote parsing is sql_mode-dependent, so the sequence is
// refused anywhere rather than lexed. Other engines read `/*!` as a plain comment.
const MYSQL_CONDITIONAL_COMMENT = /\/\*[Mm]?!/;

export function assertNoMysqlExecutableComment(sql: string): void {
  if (MYSQL_CONDITIONAL_COMMENT.test(sql)) {
    throw new KtxQueryError(
      'MySQL conditional comments (/*! ... */) are not allowed in read-only SQL, even inside string literals or comments.',
    );
  }
}

function isSqlIdentifierPart(char: string | undefined): boolean {
  return char !== undefined && /[A-Za-z0-9_$]/.test(char);
}

function keywordAt(sql: string, index: number, keyword: string): boolean {
  if (sql.slice(index, index + keyword.length).toLowerCase() !== keyword.toLowerCase()) {
    return false;
  }
  return !isSqlIdentifierPart(sql[index - 1]) && !isSqlIdentifierPart(sql[index + keyword.length]);
}

function skipWhitespaceAndComments(sql: string, index: number): number {
  let current = index;
  while (current < sql.length) {
    while (/\s/.test(sql[current] ?? '')) {
      current += 1;
    }
    if (sql.startsWith('--', current) || sql.startsWith('/*', current)) {
      current = skipQuotedOrComment(sql, current, '');
      continue;
    }
    return current;
  }
  return current;
}

function skipBracketIdentifier(sql: string, index: number): number {
  let current = index + 1;
  while (current < sql.length) {
    if (sql[current] === ']') {
      if (sql[current + 1] === ']') {
        current += 2;
        continue;
      }
      return current + 1;
    }
    current += 1;
  }
  return -1;
}

function skipBacktickIdentifier(sql: string, index: number, backslashQuotes: string): number {
  let current = index + 1;
  while (current < sql.length) {
    if (sql[current] === '\\' && backslashQuotes.includes('`')) {
      current += 2;
      continue;
    }
    if (sql[current] === '`') {
      if (sql[current + 1] === '`') {
        current += 2;
        continue;
      }
      return current + 1;
    }
    current += 1;
  }
  return -1;
}

// skipQuotedOrComment plus backtick identifiers, for rewriting SQL that already
// passed the gate. A backtick that is never closed is an ordinary character, so
// the database reports the error for the query as it was written.
function skipQuotedCommentOrBacktick(sql: string, index: number, backslashQuotes: string): number {
  if (sql[index] === '`') {
    const end = skipBacktickIdentifier(sql, index, backslashQuotes);
    return end < 0 ? index : end;
  }
  return skipQuotedOrComment(sql, index, backslashQuotes);
}

function skipIdentifier(sql: string, index: number, backslashQuotes: string): number {
  if (sql[index] === '"') {
    const skipped = skipQuotedOrComment(sql, index, backslashQuotes);
    return skipped > index ? skipped : -1;
  }
  if (sql[index] === '[') {
    return skipBracketIdentifier(sql, index);
  }
  if (sql[index] === '`') {
    return skipBacktickIdentifier(sql, index, backslashQuotes);
  }
  let current = index;
  while (isSqlIdentifierPart(sql[current])) {
    current += 1;
  }
  return current > index ? current : -1;
}

function skipBalancedParentheses(sql: string, index: number, backslashQuotes: string): number {
  if (sql[index] !== '(') {
    return -1;
  }

  let current = index;
  let depth = 0;
  while (current < sql.length) {
    const skipped = skipQuotedCommentOrBacktick(sql, current, backslashQuotes);
    if (skipped > current) {
      current = skipped;
      continue;
    }

    if (sql[current] === '(') {
      depth += 1;
    } else if (sql[current] === ')') {
      depth -= 1;
      if (depth === 0) {
        return current + 1;
      }
    }
    current += 1;
  }

  return -1;
}

/** @internal */
export function hoistLeadingCte(sql: string, driver?: string): { withPrefix: string; body: string } {
  const backslashQuotes = backslashQuotesFor(driver);
  const trimmed = sql.trim();
  if (!keywordAt(trimmed, 0, 'with')) {
    return { withPrefix: '', body: sql };
  }

  let current = skipWhitespaceAndComments(trimmed, 4);
  if (keywordAt(trimmed, current, 'recursive')) {
    current = skipWhitespaceAndComments(trimmed, current + 'recursive'.length);
  }

  while (current < trimmed.length) {
    current = skipIdentifier(trimmed, current, backslashQuotes);
    if (current < 0) {
      return { withPrefix: '', body: trimmed };
    }

    current = skipWhitespaceAndComments(trimmed, current);
    if (trimmed[current] === '(') {
      current = skipBalancedParentheses(trimmed, current, backslashQuotes);
      if (current < 0) {
        return { withPrefix: '', body: trimmed };
      }
      current = skipWhitespaceAndComments(trimmed, current);
    }

    if (!keywordAt(trimmed, current, 'as')) {
      return { withPrefix: '', body: trimmed };
    }

    current = skipWhitespaceAndComments(trimmed, current + 2);
    current = skipBalancedParentheses(trimmed, current, backslashQuotes);
    if (current < 0) {
      return { withPrefix: '', body: trimmed };
    }

    current = skipWhitespaceAndComments(trimmed, current);
    if (trimmed[current] === ',') {
      current = skipWhitespaceAndComments(trimmed, current + 1);
      continue;
    }

    const body = trimmed.slice(current).trimStart();
    if (!body) {
      return { withPrefix: '', body: trimmed };
    }
    return { withPrefix: `${trimmed.slice(0, current).trimEnd()} `, body };
  }

  return { withPrefix: '', body: trimmed };
}

// `assertReadOnlySql` deliberately keeps trailing semicolons, comments, and
// whitespace (e.g. `select 1; -- done`) — harmless for direct single-statement
// execution. A row-limit subquery wrapper needs a bare expression instead: a
// trailing `;` would sit illegally inside the subquery, and a trailing line
// comment would comment out the closing paren and limit clause. Lex forward with
// the same rules as the single-statement gate and truncate at the
// end of the last meaningful token, dropping trailing semicolons, comments, and
// whitespace. Characters inside string literals and quoted identifiers stay
// meaningful, so a `;` or `--` within a literal is never mistaken for a
// terminator (a plain regex cannot make that distinction).
export function stripTrailingSqlNoise(sql: string, driver?: string): string {
  const backslashQuotes = backslashQuotesFor(driver);
  let index = 0;
  let meaningfulEnd = 0;
  let sawSemicolon = false;
  // The gate does not read backtick names, so a `--` in one hides a following
  // statement from it. Refuse that statement here.
  const keep = (end: number): void => {
    if (sawSemicolon) {
      throw new KtxQueryError('Only one SQL statement can be executed.');
    }
    meaningfulEnd = end;
  };
  while (index < sql.length) {
    if (sql.startsWith('--', index) || sql.startsWith('/*', index)) {
      index = skipQuotedOrComment(sql, index, backslashQuotes);
      continue;
    }
    const afterQuoted = skipQuotedCommentOrBacktick(sql, index, backslashQuotes);
    if (afterQuoted > index) {
      keep(afterQuoted);
      index = afterQuoted;
      continue;
    }
    if (sql[index] === ';') {
      sawSemicolon = true;
    } else if (!/\s/.test(sql[index] ?? '')) {
      keep(index + 1);
    }
    index += 1;
  }
  return sql.slice(0, meaningfulEnd);
}

export function limitSqlForExecution(sql: string, maxRows: number | undefined, driver?: string): string {
  const trimmed = stripTrailingSqlNoise(assertReadOnlySql(sql, driver), driver);
  if (!maxRows) {
    return trimmed;
  }
  if (!Number.isInteger(maxRows) || maxRows <= 0) {
    throw new KtxQueryError('maxRows must be a positive integer.');
  }
  const { withPrefix, body } = hoistLeadingCte(trimmed, driver);
  return `${withPrefix}select * from (${body}) as ktx_query_result limit ${maxRows}`;
}
