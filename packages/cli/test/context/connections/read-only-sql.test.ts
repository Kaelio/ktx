import { describe, expect, it } from 'vitest';
import { KtxExpectedError, KtxQueryError } from '../../../src/errors.js';
import {
  assertNoMysqlExecutableComment,
  assertReadOnlySql,
  hoistLeadingCte,
  limitSqlForExecution,
  stripTrailingSqlNoise,
} from '../../../src/context/connections/read-only-sql.js';

describe('assertReadOnlySql', () => {
  it('allows select and with queries', () => {
    expect(assertReadOnlySql('select * from orders')).toBe('select * from orders');
    expect(assertReadOnlySql('with paid as (select * from orders) select * from paid')).toContain('with paid');
  });

  it('rejects mutating statements before opening a database connection', () => {
    expect(() => assertReadOnlySql('delete from orders')).toThrow(
      'Only read-only SELECT/WITH queries can be executed locally',
    );
    expect(() => assertReadOnlySql('create table x(id int)')).toThrow(
      'Only read-only SELECT/WITH queries can be executed locally',
    );
  });

  // A guard refusing the agent's SQL is an expected outcome; classifying it as
  // KtxQueryError keeps reportException from filing it as a ktx fault.
  it('rejects with an expected KtxQueryError, not a bare Error', () => {
    expect(() => assertReadOnlySql('delete from orders')).toThrow(KtxQueryError);
    expect(() => assertReadOnlySql('describe orders')).toThrow(KtxQueryError);
    expect(() => assertReadOnlySql('select 1; drop table orders')).toThrow(KtxQueryError);
    try {
      assertReadOnlySql('describe orders');
      expect.unreachable('expected a throw');
    } catch (error) {
      expect(error).toBeInstanceOf(KtxExpectedError);
    }
  });

  it('accepts read-only queries that begin with leading comments', () => {
    expect(assertReadOnlySql('-- daily widget sales\nselect count(*) from public.widget_sales')).toBe(
      'select count(*) from public.widget_sales',
    );
    expect(assertReadOnlySql('/* block */\n  with paid as (select 1) select * from paid')).toContain('with paid');
  });

  it('still rejects mutating statements hidden behind leading comments', () => {
    expect(() => assertReadOnlySql('-- harmless\n  delete from orders')).toThrow(
      'Only read-only SELECT/WITH queries can be executed locally',
    );
  });

  it('rejects a second statement smuggled after a semicolon', () => {
    expect(() => assertReadOnlySql('select 1; drop table orders')).toThrow(
      'Only one SQL statement can be executed.',
    );
    expect(() => assertReadOnlySql('select 1;\n-- pad\ndelete from orders')).toThrow(
      'Only one SQL statement can be executed.',
    );
    expect(() => assertReadOnlySql('select 1; /* pad */ truncate orders;')).toThrow(
      'Only one SQL statement can be executed.',
    );
  });

  it('accepts trailing semicolons, including repeated ones followed by comments', () => {
    expect(assertReadOnlySql('select 1;')).toBe('select 1;');
    expect(assertReadOnlySql('select 1 ;; \n')).toBe('select 1 ;;');
    expect(assertReadOnlySql('select 1; -- done')).toBe('select 1; -- done');
  });

  it('ignores semicolons inside string literals, quoted identifiers, and comments', () => {
    expect(assertReadOnlySql("select string_agg(name, '; ') from t")).toBe("select string_agg(name, '; ') from t");
    expect(assertReadOnlySql("select 'it''s; quoted' from t")).toBe("select 'it''s; quoted' from t");
    expect(assertReadOnlySql('select ";" from "t;u"')).toBe('select ";" from "t;u"');
    expect(assertReadOnlySql('select 1 -- tail; comment')).toBe('select 1 -- tail; comment');
    expect(assertReadOnlySql('select 1 /* a;b */ + 2')).toBe('select 1 /* a;b */ + 2');
  });

  it('rejects statements smuggled after a string literal that closes a semicolon early', () => {
    expect(() => assertReadOnlySql("select 'a'; delete from orders")).toThrow(
      'Only one SQL statement can be executed.',
    );
  });
});

describe('assertReadOnlySql with leading parentheses', () => {
  it.each([
    '(select 1 as a)',
    '((select 1 as a))',
    '(select 1 as a limit 1) union all (select 2 limit 1)',
    '( -- first branch\n /* note */ ( select 1 ) )',
    '(with paid as (select 1) select * from paid)',
  ])('allows %s unchanged', (sql) => {
    expect(assertReadOnlySql(sql)).toBe(sql);
  });

  it.each([
    '(delete from orders)',
    '((( delete from orders )))',
    '( /* select */ -- select\n (insert into orders values (1)))',
    '(drop table orders)',
    '(values (1))',
    '(selection)',
    '((',
  ])('rejects %s', (sql) => {
    expect(() => assertReadOnlySql(sql)).toThrow('Only read-only SELECT/WITH queries can be executed locally');
  });

  it.each(['(select 1); drop table orders', '(select 1; drop table orders)', '((select 1; (delete from orders)))'])(
    'rejects several statements in %s',
    (sql) => {
      expect(() => assertReadOnlySql(sql)).toThrow('Only one SQL statement can be executed.');
    },
  );
});

describe('hoistLeadingCte', () => {
  it('leaves non-CTE SQL untouched', () => {
    expect(hoistLeadingCte('select * from orders')).toEqual({
      withPrefix: '',
      body: 'select * from orders',
    });
  });

  it('splits a single leading CTE from the main query', () => {
    expect(hoistLeadingCte('WITH paid AS (SELECT * FROM orders) SELECT * FROM paid')).toEqual({
      withPrefix: 'WITH paid AS (SELECT * FROM orders) ',
      body: 'SELECT * FROM paid',
    });
  });

  it('splits multiple CTEs, recursive CTEs, column lists, and UNION bodies', () => {
    expect(
      hoistLeadingCte(
        'WITH RECURSIVE nodes(id, parent_id) AS (SELECT id, parent_id FROM roots UNION ALL SELECT child.id, child.parent_id FROM child JOIN nodes ON child.parent_id = nodes.id), totals AS (SELECT count(*) AS total FROM nodes) SELECT total FROM totals',
      ),
    ).toEqual({
      withPrefix:
        'WITH RECURSIVE nodes(id, parent_id) AS (SELECT id, parent_id FROM roots UNION ALL SELECT child.id, child.parent_id FROM child JOIN nodes ON child.parent_id = nodes.id), totals AS (SELECT count(*) AS total FROM nodes) ',
      body: 'SELECT total FROM totals',
    });
  });

  it('ignores WITH, commas, and closing parens inside literals, identifiers, and comments', () => {
    expect(
      hoistLeadingCte(
        `WITH tricky AS (
          SELECT 'WITH x AS (SELECT 1), nope' AS "value, )"
          FROM orders
          WHERE note = ')'
          /* comment ), next AS (SELECT 1) */
        ) SELECT * FROM tricky`,
      ),
    ).toEqual({
      withPrefix: `WITH tricky AS (
          SELECT 'WITH x AS (SELECT 1), nope' AS "value, )"
          FROM orders
          WHERE note = ')'
          /* comment ), next AS (SELECT 1) */
        ) `,
      body: 'SELECT * FROM tricky',
    });
  });

  it('falls back to the legacy whole-query body when the CTE is malformed', () => {
    const malformed = 'WITH broken AS (SELECT * FROM orders SELECT * FROM broken';
    expect(hoistLeadingCte(malformed)).toEqual({ withPrefix: '', body: malformed });
  });
});

describe('limitSqlForExecution', () => {
  it('wraps compiled SQL and strips trailing semicolons', () => {
    expect(limitSqlForExecution('select * from public.orders; ', 25)).toBe(
      'select * from (select * from public.orders) as ktx_query_result limit 25',
    );
  });

  it('returns the trimmed SQL when no maxRows value is provided', () => {
    expect(limitSqlForExecution('select * from orders; ', undefined)).toBe('select * from orders');
  });

  it('strips leading comments before wrapping with a row limit', () => {
    expect(limitSqlForExecution('-- top customers\nselect * from public.orders', 25)).toBe(
      'select * from (select * from public.orders) as ktx_query_result limit 25',
    );
  });

  it('hoists leading CTEs before applying the generic LIMIT wrapper', () => {
    expect(limitSqlForExecution('WITH paid AS (SELECT * FROM orders) SELECT * FROM paid', 25)).toBe(
      'WITH paid AS (SELECT * FROM orders) select * from (SELECT * FROM paid) as ktx_query_result limit 25',
    );
  });

  it('keeps the generic wrapper byte-identical for non-CTE SQL', () => {
    expect(limitSqlForExecution('select id, status from public.orders', 25)).toBe(
      'select * from (select id, status from public.orders) as ktx_query_result limit 25',
    );
  });

  it('wraps parenthesized UNION branches with a row limit', () => {
    expect(limitSqlForExecution('(select 1 as a limit 1) union all (select 2 limit 1);', 25)).toBe(
      'select * from ((select 1 as a limit 1) union all (select 2 limit 1)) as ktx_query_result limit 25',
    );
  });

  it('drops a trailing semicolon followed by a comment so the subquery stays valid', () => {
    // The single-statement gate accepts `select 1; -- done`; without stripping
    // the terminator the wrapper would embed `select 1; -- done` and comment out
    // the closing paren and limit clause.
    expect(limitSqlForExecution('select 1; -- done', 5)).toBe(
      'select * from (select 1) as ktx_query_result limit 5',
    );
    expect(limitSqlForExecution('select 1; /* note */', 5)).toBe(
      'select * from (select 1) as ktx_query_result limit 5',
    );
  });

  it('drops a trailing line comment with no semicolon before wrapping', () => {
    expect(limitSqlForExecution('select 1 -- done', 5)).toBe('select * from (select 1) as ktx_query_result limit 5');
  });
});

describe('assertNoMysqlExecutableComment', () => {
  // MySQL/MariaDB execute the opener `/*!` or `/*M!` wherever it appears, and
  // quoting rules are sql_mode-dependent, so the guard refuses the sequence
  // anywhere rather than trying to decide whether it is inside a string.
  it('rejects the /*! and /*M! openers anywhere, including evasions', () => {
    expect(() => assertNoMysqlExecutableComment('select * from (select id from t /*! for update */) q')).toThrow(
      KtxQueryError,
    );
    expect(() => assertNoMysqlExecutableComment('select * from (select id from t /*M! for update */) q')).toThrow(
      'MySQL conditional comments',
    );
    expect(() => assertNoMysqlExecutableComment('select id from t /*!50000 for update */')).toThrow(KtxQueryError);
    expect(() => assertNoMysqlExecutableComment('select id from t /*m! lock in share mode */')).toThrow(KtxQueryError);
    // `--` is a comment only when whitespace follows, and quote/backslash
    // handling varies by sql_mode; refusing the raw sequence covers both.
    expect(() => assertNoMysqlExecutableComment('select 5--/*!50000 1+*/ 1')).toThrow(KtxQueryError);
    expect(() => assertNoMysqlExecutableComment("select 'a\\'' /*!50000 , 2*/")).toThrow(KtxQueryError);
    // The opener is refused even where it genuinely sits inside a quote/comment.
    expect(() => assertNoMysqlExecutableComment("select '/*! for update */' as s")).toThrow(KtxQueryError);
    expect(() => assertNoMysqlExecutableComment('select id from t -- /*! for update */\n')).toThrow(KtxQueryError);
  });

  it('allows ordinary comments and optimizer hints', () => {
    expect(() => assertNoMysqlExecutableComment('select id from t /* plain */')).not.toThrow();
    expect(() => assertNoMysqlExecutableComment('select /*+ BKA(t) */ id from t')).not.toThrow();
    expect(() => assertNoMysqlExecutableComment('select id from t -- a note\n')).not.toThrow();
    expect(() => assertNoMysqlExecutableComment("select '/* nested */' as s")).not.toThrow();
  });
});

describe('stripTrailingSqlNoise', () => {
  it('removes trailing semicolons, comments, and whitespace', () => {
    expect(stripTrailingSqlNoise('select 1;')).toBe('select 1');
    expect(stripTrailingSqlNoise('select 1 ;; ')).toBe('select 1');
    expect(stripTrailingSqlNoise('select 1; -- done')).toBe('select 1');
    expect(stripTrailingSqlNoise('select 1 -- done')).toBe('select 1');
    expect(stripTrailingSqlNoise('select 1; /* trailing */')).toBe('select 1');
  });

  it('preserves semicolons and comment markers inside literals and mid-statement', () => {
    expect(stripTrailingSqlNoise("select 'a; -- b'")).toBe("select 'a; -- b'");
    expect(stripTrailingSqlNoise('select 1 /* a;b */ + 2')).toBe('select 1 /* a;b */ + 2');
    expect(stripTrailingSqlNoise('select ";" from "t;u"')).toBe('select ";" from "t;u"');
  });

  it('reads backtick identifiers as quoted names', () => {
    expect(stripTrailingSqlNoise('select `a--b` from t')).toBe('select `a--b` from t');
    expect(stripTrailingSqlNoise("select `Owner's name` from t; -- done")).toBe("select `Owner's name` from t");
    expect(limitSqlForExecution('with x as (select `a)b` from t) select * from x', 10)).toBe(
      'with x as (select `a)b` from t) select * from (select * from x) as ktx_query_result limit 10',
    );
  });

  it('treats a backtick that is never closed as an ordinary character', () => {
    expect(stripTrailingSqlNoise('select `a from t; -- done')).toBe('select `a from t');
  });

  it('refuses a second statement hidden behind a backtick name', () => {
    const sql = 'select `a--b` from t; select 1';
    for (const maxRows of [10, undefined]) {
      expect(() => limitSqlForExecution(sql, maxRows)).toThrow('Only one SQL statement can be executed.');
    }
  });
});

describe('backslash escapes', () => {
  const wrap = (sql: string, driver?: string) => limitSqlForExecution(sql, 10, driver);
  const wrapped = (body: string) => `select * from (${body}) as ktx_query_result limit 10`;

  it.each(['mysql', 'bigquery', 'clickhouse', 'snowflake', 'MYSQL'])('reads \\\' as part of a string on %s', (driver) => {
    for (const body of [
      "select * from t where name = 'O\\'Brien'",
      "select * from t where name <> 'O\\'Brien -- x'",
      "select * from t where name = 'O\\'Brien; x'",
    ]) {
      expect(wrap(`${body};`, driver)).toBe(wrapped(body));
    }
    expect(wrap("with x as (select ')\\')' as a) select * from x", driver)).toBe(
      "with x as (select ')\\')' as a) select * from (select * from x) as ktx_query_result limit 10",
    );
  });

  it.each([undefined, 'postgres', 'sqlite', 'duckdb', 'athena'])('keeps a backslash literal on %s', (driver) => {
    expect(wrap("select 'C:\\';", driver)).toBe(wrapped("select 'C:\\'"));
  });

  it('follows each driver for double quotes and backticks', () => {
    expect(wrap('select "a\\"--b";', 'mysql')).toBe(wrapped('select "a\\"--b"'));
    expect(wrap('select `a\\`--b`;', 'bigquery')).toBe(wrapped('select `a\\`--b`'));
    expect(wrap('select `a\\`;', 'mysql')).toBe(wrapped('select `a\\`'));
    expect(wrap('select "a\\";', 'snowflake')).toBe(wrapped('select "a\\"'));
  });

  it.each(['mysql', 'bigquery', 'clickhouse', 'snowflake'])('still refuses a second statement on %s', (driver) => {
    for (const sql of ["select 'a\\\\'; drop table t", "select 'a\\''; drop table t; -- '", 'select `a--b` from t; select 1']) {
      expect(() => wrap(sql, driver)).toThrow('Only one SQL statement can be executed.');
    }
  });
});

describe('comment syntax by driver', () => {
  const wrap = (sql: string, driver?: string) => limitSqlForExecution(sql, 10, driver);
  const wrapped = (body: string) => `select * from (${body}) as ktx_query_result limit 10`;

  it.each([
    ['mysql', '#'],
    ['bigquery', '#'],
    ['clickhouse', '# '],
    ['clickhouse', '#!'],
    ['snowflake', '//'],
  ])('%s reads %j as a comment before, inside and after a query', (driver, marker) => {
    const note = `${marker} it's; a note`;
    expect(wrap(`select 1 ${note}`, driver)).toBe(wrapped('select 1'));
    expect(wrap(`select 1; ${note}`, driver)).toBe(wrapped('select 1'));
    expect(wrap(`${note}\nselect 1`, driver)).toBe(wrapped('select 1'));
    expect(wrap(`select 1 ${note}\n, 2`, driver)).toBe(wrapped(`select 1 ${note}\n, 2`));
    expect(wrap(`with x as ${note}\n(select 1) select * from x`, driver)).toContain(
      'select * from (select * from x) as ktx_query_result limit 10',
    );
    expect(() => wrap(`select 1 ${note}\n; drop table t`, driver)).toThrow('Only one SQL statement can be executed.');
  });

  it('needs a space or control character after -- on MySQL', () => {
    expect(wrap('select 5--1 as n', 'mysql')).toBe(wrapped('select 5--1 as n'));
    expect(wrap('select 5 -- five', 'mysql')).toBe(wrapped('select 5'));
    expect(wrap('select 5 --\tfive', 'mysql')).toBe(wrapped('select 5'));
    expect(wrap('select 5 --', 'mysql')).toBe(wrapped('select 5'));
    expect(() => wrap('select 5--1; drop table t', 'mysql')).toThrow('Only one SQL statement can be executed.');
    expect(wrap('select 5--1 as n', 'postgres')).toBe(wrapped('select 5'));
  });

  it.each([undefined, 'postgres', 'sqlite', 'duckdb', 'athena'])('keeps # and // as query text on %s', (driver) => {
    expect(wrap('select 6 # 3', driver)).toBe(wrapped('select 6 # 3'));
    expect(wrap('select 6 // 3', driver)).toBe(wrapped('select 6 // 3'));
    expect(() => assertReadOnlySql('# note\nselect 1', driver)).toThrow('Only read-only SELECT/WITH queries');
  });

  it('keeps #word as query text on ClickHouse', () => {
    expect(wrap('select 1 as x #a', 'clickhouse')).toBe(wrapped('select 1 as x #a'));
  });
});

describe('dollar-quoted, triple-quoted and escape strings', () => {
  const wrap = (sql: string, driver?: string) => limitSqlForExecution(sql, 10, driver);
  const wrapped = (body: string) => `select * from (${body}) as ktx_query_result limit 10`;
  const unchanged = (body: string, driver: string) => expect(wrap(`${body};`, driver)).toBe(wrapped(body));

  it.each(['postgres', 'POSTGRESQL', 'duckdb', 'clickhouse', 'snowflake'])('reads $$ strings on %s', (driver) => {
    unchanged("select $$it's; -- ) $$ as s", driver);
    expect(wrap('with x as (select $$)$$ as a) select * from x', driver)).toContain('select $$)$$ as a');
    expect(() => wrap("select $$'$$; drop table t", driver)).toThrow('Only one SQL statement can be executed.');
  });

  it.each(['postgres', 'duckdb', 'clickhouse'])('reads tagged dollar strings on %s', (driver) => {
    unchanged("select $t$it's; $$ --$t$ as s", driver);
  });

  it('leaves dollar signs in names and parameters alone', () => {
    unchanged('select a$b$c from t', 'postgres');
    unchanged('select $1, $2 from t', 'postgres');
    expect(() => wrap('select a$$; drop table t; --$$', 'postgres')).toThrow('Only one SQL statement');
    expect(() => wrap('select $$ as s; drop table t', 'postgres')).toThrow('Only one SQL statement');
    expect(() => wrap("select $t$'$t$; drop table t; -- '", 'snowflake')).not.toThrow();
  });

  it('reads triple-quoted and raw strings on BigQuery', () => {
    for (const body of [
      "select '\'\'it's; --'\'\' as s",
      'select """say "hi"; #""" as s',
      "select r'\'\'a\\'b; c'\'\' as s",
    ]) {
      unchanged(body, 'bigquery');
    }
    expect(() => wrap("select '\'\'a'\'\'; drop table t", 'bigquery')).toThrow('Only one SQL statement');
  });

  it.each(['postgres', 'duckdb'])("reads E'...' strings on %s", (driver) => {
    unchanged("select E'it\\'s; x' as s", driver);
    unchanged("select e'it\\'s; x' as s", driver);
    unchanged("select type'C:\\' from t", driver);
    expect(() => wrap("select E'a\\\\'; drop table t", driver)).toThrow('Only one SQL statement');
  });
});
