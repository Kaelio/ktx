import { KtxQueryError } from '../../errors.js';

const READ_SQL = /^(select|with)\b/i;

// How a driver's SQL differs from standard SQL in ways that change where a token ends.
interface SqlSyntax {
  /** Quote characters inside which `\` escapes the next character. */
  backslashQuotes: string;
  /** What starts a comment that runs to the end of the line. */
  lineComments: readonly string[];
  /** MySQL reads `--` as a comment only before a space or control character, so `5--1` is 6. */
  dashCommentNeedsSpace?: boolean;
  /** `$$...$$` strings, and with `tagged` also `$tag$...$tag$`. */
  dollarQuotes?: 'untagged' | 'tagged';
  /** `\'\'\'...\'\'\'` and `"""..."""` strings. */
  tripleQuotes?: boolean;
  /** `E'...'` strings, in which `\` escapes the next character. */
  escapeStrings?: boolean;
}

const STANDARD_SYNTAX: SqlSyntax = { backslashQuotes: '', lineComments: ['--'] };

const POSTGRES_SYNTAX: SqlSyntax = { ...STANDARD_SYNTAX, dollarQuotes: 'tagged', escapeStrings: true };

const DRIVER_SYNTAX: Record<string, SqlSyntax> = {
  bigquery: { backslashQuotes: `'"\``, lineComments: ['--', '#'], tripleQuotes: true },
  clickhouse: { backslashQuotes: `'"\``, lineComments: ['--', '# ', '#!'], dollarQuotes: 'tagged' },
  duckdb: POSTGRES_SYNTAX,
  mysql: { backslashQuotes: `'"`, lineComments: ['--', '#'], dashCommentNeedsSpace: true },
  postgres: POSTGRES_SYNTAX,
  // The connection-type spelling, as in KtxConnectionInfo.connectionType.
  postgresql: POSTGRES_SYNTAX,
  snowflake: { backslashQuotes: `'`, lineComments: ['--', '//'], dollarQuotes: 'untagged' },
};

function syntaxFor(driver: string | undefined): SqlSyntax {
  return DRIVER_SYNTAX[(driver ?? '').toLowerCase()] ?? STANDARD_SYNTAX;
}

// Returns the index after the comment starting at `index`, or `index` unchanged
// when no comment starts there.
function skipComment(sql: string, index: number, syntax: SqlSyntax): number {
  if (sql.startsWith('/*', index)) {
    const end = sql.indexOf('*/', index + 2);
    return end === -1 ? sql.length : end + 2;
  }
  const marker = syntax.lineComments.find((candidate) => sql.startsWith(candidate, index));
  if (!marker) {
    return index;
  }
  // Every character up to and including the space is a space or a control character.
  if (marker === '--' && syntax.dashCommentNeedsSpace && (sql[index + 2] ?? ' ') > ' ') {
    return index;
  }
  const end = sql.indexOf('\n', index);
  return end === -1 ? sql.length : end + 1;
}

// Agents (and the daemon's sqlglot validator, which ignores comments) routinely
// emit read-only queries prefixed with comments. Strip leading comments so the
// prefix check sees the real statement; otherwise valid SELECT/WITH SQL is
// rejected here while the parser-backed validator accepts it.
function stripLeadingSqlComments(sql: string, syntax: SqlSyntax): string {
  let index = 0;
  while (index < sql.length) {
    while (/\s/.test(sql[index] ?? '')) {
      index += 1;
    }
    // Left in place so that the keyword check refuses it.
    if (sql.startsWith('/*', index) && sql.indexOf('*/', index + 2) === -1) {
      break;
    }
    const end = skipComment(sql, index, syntax);
    if (end === index) {
      break;
    }
    index = end;
  }
  return sql.slice(index);
}

// Only for finding the first keyword of `(select ...) union all (select ...)`:
// the result is unbalanced and must not be executed.
function stripLeadingParentheses(sql: string, syntax: SqlSyntax): string {
  let rest = sql;
  while (rest.startsWith('(')) {
    rest = stripLeadingSqlComments(rest.slice(1), syntax);
  }
  return rest;
}

// A `$` inside a name, as in `a$b$c`, opens nothing.
const NAME_CHARACTER = /[\p{L}\p{N}_$]/u;
const TAGGED_DOLLAR_QUOTE = /\$(?:[\p{L}_][\p{L}\p{N}_]*)?\$/uy;

// Returns the index after the dollar-quoted string starting at `index`, or
// `index` unchanged when there is none. One that is never closed is ordinary
// text, so a `;` after it is still seen.
function skipDollarQuoted(sql: string, index: number, syntax: SqlSyntax): number {
  if (!syntax.dollarQuotes || sql[index] !== '$' || NAME_CHARACTER.test(sql[index - 1] ?? '')) {
    return index;
  }
  TAGGED_DOLLAR_QUOTE.lastIndex = index;
  const delimiter = TAGGED_DOLLAR_QUOTE.exec(sql)?.[0];
  if (!delimiter || (syntax.dollarQuotes === 'untagged' && delimiter !== '$$')) {
    return index;
  }
  const end = sql.indexOf(delimiter, index + delimiter.length);
  return end === -1 ? index : end + delimiter.length;
}

// `E'...'`, where the E is not the end of a longer name.
function isEscapeString(sql: string, quoteIndex: number): boolean {
  return /e/i.test(sql[quoteIndex - 1] ?? '') && !NAME_CHARACTER.test(sql[quoteIndex - 2] ?? '');
}

// Lexes past one string literal, quoted identifier, or comment starting at
// `index`, using standard-SQL rules ('' and "" escapes) plus the driver's
// `syntax`. Returns the index after the token, or `index` unchanged
// when no quoted/comment token starts there.
function skipQuotedOrComment(sql: string, index: number, syntax: SqlSyntax): number {
  const quote = sql[index];
  if (quote === "'" || quote === '"') {
    const escapes =
      syntax.backslashQuotes.includes(quote) ||
      (syntax.escapeStrings === true && quote === "'" && isEscapeString(sql, index));
    const triple = syntax.tripleQuotes === true && sql.startsWith(quote.repeat(3), index);
    const closer = triple ? quote.repeat(3) : quote;
    let i = index + closer.length;
    while (i < sql.length) {
      if (sql[i] === '\\' && escapes) {
        i += 2;
        continue;
      }
      if (sql.startsWith(closer, i)) {
        if (!triple && sql[i + 1] === quote) {
          i += 2;
          continue;
        }
        return i + closer.length;
      }
      i += 1;
    }
    return sql.length;
  }
  const afterDollar = skipDollarQuoted(sql, index, syntax);
  return afterDollar > index ? afterDollar : skipComment(sql, index, syntax);
}

// Backstop against statement smuggling (`select 1; drop table x`): reject any
// semicolon that is followed by real content. Semicolons inside string
// literals, quoted identifiers, and comments are fine, as are trailing
// semicolons (optionally followed by whitespace and comments). The canonical
// gate is the daemon's sqlglot-backed validateReadOnly.
function assertSingleSqlStatement(sql: string, syntax: SqlSyntax): void {
  let index = 0;
  let sawSemicolon = false;
  while (index < sql.length) {
    const skipped = skipQuotedOrComment(sql, index, syntax);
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
  const syntax = syntaxFor(driver);
  const trimmed = stripLeadingSqlComments(sql, syntax).trim();
  if (!READ_SQL.test(stripLeadingParentheses(trimmed, syntax))) {
    throw new KtxQueryError('Only read-only SELECT/WITH queries can be executed locally.');
  }
  assertSingleSqlStatement(trimmed, syntax);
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

function skipWhitespaceAndComments(sql: string, index: number, syntax: SqlSyntax): number {
  let current = index;
  while (current < sql.length) {
    while (/\s/.test(sql[current] ?? '')) {
      current += 1;
    }
    const end = skipComment(sql, current, syntax);
    if (end > current) {
      current = end;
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

function skipBacktickIdentifier(sql: string, index: number, syntax: SqlSyntax): number {
  let current = index + 1;
  while (current < sql.length) {
    if (sql[current] === '\\' && syntax.backslashQuotes.includes('`')) {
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
function skipQuotedCommentOrBacktick(sql: string, index: number, syntax: SqlSyntax): number {
  if (sql[index] === '`') {
    const end = skipBacktickIdentifier(sql, index, syntax);
    return end < 0 ? index : end;
  }
  return skipQuotedOrComment(sql, index, syntax);
}

function skipIdentifier(sql: string, index: number, syntax: SqlSyntax): number {
  if (sql[index] === '"') {
    const skipped = skipQuotedOrComment(sql, index, syntax);
    return skipped > index ? skipped : -1;
  }
  if (sql[index] === '[') {
    return skipBracketIdentifier(sql, index);
  }
  if (sql[index] === '`') {
    return skipBacktickIdentifier(sql, index, syntax);
  }
  let current = index;
  while (isSqlIdentifierPart(sql[current])) {
    current += 1;
  }
  return current > index ? current : -1;
}

function skipBalancedParentheses(sql: string, index: number, syntax: SqlSyntax): number {
  if (sql[index] !== '(') {
    return -1;
  }

  let current = index;
  let depth = 0;
  while (current < sql.length) {
    const skipped = skipQuotedCommentOrBacktick(sql, current, syntax);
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
  const syntax = syntaxFor(driver);
  const trimmed = sql.trim();
  if (!keywordAt(trimmed, 0, 'with')) {
    return { withPrefix: '', body: sql };
  }

  let current = skipWhitespaceAndComments(trimmed, 4, syntax);
  if (keywordAt(trimmed, current, 'recursive')) {
    current = skipWhitespaceAndComments(trimmed, current + 'recursive'.length, syntax);
  }

  while (current < trimmed.length) {
    current = skipIdentifier(trimmed, current, syntax);
    if (current < 0) {
      return { withPrefix: '', body: trimmed };
    }

    current = skipWhitespaceAndComments(trimmed, current, syntax);
    if (trimmed[current] === '(') {
      current = skipBalancedParentheses(trimmed, current, syntax);
      if (current < 0) {
        return { withPrefix: '', body: trimmed };
      }
      current = skipWhitespaceAndComments(trimmed, current, syntax);
    }

    if (!keywordAt(trimmed, current, 'as')) {
      return { withPrefix: '', body: trimmed };
    }

    current = skipWhitespaceAndComments(trimmed, current + 2, syntax);
    current = skipBalancedParentheses(trimmed, current, syntax);
    if (current < 0) {
      return { withPrefix: '', body: trimmed };
    }

    current = skipWhitespaceAndComments(trimmed, current, syntax);
    if (trimmed[current] === ',') {
      current = skipWhitespaceAndComments(trimmed, current + 1, syntax);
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
  const syntax = syntaxFor(driver);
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
    const afterComment = skipComment(sql, index, syntax);
    if (afterComment > index) {
      index = afterComment;
      continue;
    }
    const afterQuoted = skipQuotedCommentOrBacktick(sql, index, syntax);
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
