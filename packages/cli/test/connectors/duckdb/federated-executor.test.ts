import { describe, expect, it } from 'vitest';
import { buildAttachStatements } from '../../../src/connectors/duckdb/federated-executor.js';
import { attachTypeForDriver, type FederatedMember } from '../../../src/context/connections/federation.js';

const member = (
  connectionId: string,
  driver: string,
  connection: FederatedMember['connection'],
): FederatedMember => ({ connectionId, driver, projectDir: '/proj', connection });

describe('attachTypeForDriver', () => {
  it('maps drivers to DuckDB attach extension types', () => {
    expect(attachTypeForDriver('postgres')).toBe('postgres');
    expect(attachTypeForDriver('mysql')).toBe('mysql');
    expect(attachTypeForDriver('sqlite')).toBe('sqlite');
  });

  it('throws for an unsupported driver', () => {
    expect(() => attachTypeForDriver('snowflake')).toThrow(/cannot be attached/i);
  });
});

describe('buildAttachStatements', () => {
  it('loads each driver type once, then emits READ_ONLY ATTACH aliased by connectionId, resolving env refs', () => {
    const stmts = buildAttachStatements(
      [
        member('pg_books', 'postgres', { driver: 'postgres', url: 'env:PG_URL' }),
        member('sqlite_reviews', 'sqlite', { driver: 'sqlite', path: '/data/reviews.db' }),
      ],
      { PG_URL: 'postgresql://localhost/books' },
    );
    expect(stmts).toEqual([
      'SET allow_persistent_secrets = false;',
      'INSTALL postgres; LOAD postgres;',
      'INSTALL sqlite; LOAD sqlite;',
      `CREATE TEMPORARY SECRET "pg_books" (TYPE postgres, uri 'postgresql://localhost/books');`,
      `ATTACH '' AS "pg_books" (TYPE postgres, READ_ONLY, SECRET "pg_books");`,
      'ATTACH \'/data/reviews.db\' AS "sqlite_reviews" (TYPE sqlite, READ_ONLY);',
    ]);
  });

  it('loads a shared driver type only once across members', () => {
    const stmts = buildAttachStatements(
      [
        member('pg_a', 'postgres', { driver: 'postgres', url: 'postgresql://h/a' }),
        member('pg_b', 'postgres', { driver: 'postgres', url: 'postgresql://h/b' }),
      ],
      {},
    );
    expect(stmts).toEqual([
      'SET allow_persistent_secrets = false;',
      'INSTALL postgres; LOAD postgres;',
      `CREATE TEMPORARY SECRET "pg_a" (TYPE postgres, uri 'postgresql://h/a');`,
      `ATTACH '' AS "pg_a" (TYPE postgres, READ_ONLY, SECRET "pg_a");`,
      `CREATE TEMPORARY SECRET "pg_b" (TYPE postgres, uri 'postgresql://h/b');`,
      `ATTACH '' AS "pg_b" (TYPE postgres, READ_ONLY, SECRET "pg_b");`,
    ]);
  });

  it('keeps grouping in DuckDB for mysql members before attaching them', () => {
    const stmts = buildAttachStatements(
      [
        member('my', 'mysql', { driver: 'mysql', url: 'mysql://u@h/db' }),
        member('pg', 'postgres', { driver: 'postgres', url: 'postgresql://h/db' }),
      ],
      {},
    );
    expect(stmts.map((s) => s.split(' ').slice(0, 2).join(' '))).toEqual([
      'SET allow_persistent_secrets',
      'INSTALL mysql;',
      'INSTALL postgres;',
      'SET mysql_enable_remote_pushdown',
      'CREATE TEMPORARY',
      "ATTACH ''",
      'CREATE TEMPORARY',
      "ATTACH ''",
    ]);
  });

  it('quotes a hyphenated connection id as a DuckDB identifier', () => {
    const stmts = buildAttachStatements(
      [member('postgres-warehouse', 'postgres', { driver: 'postgres', url: 'postgresql://h/db' })],
      {},
    );
    expect(stmts.at(-1)).toBe(`ATTACH '' AS "postgres-warehouse" (TYPE postgres, READ_ONLY, SECRET "postgres-warehouse");`);
  });

  it('escapes single quotes in a secret value', () => {
    const stmts = buildAttachStatements(
      [member('pg', 'postgres', { driver: 'postgres', url: "postgresql://u:it's@h/db" })],
      {},
    );
    expect(stmts.at(-2)).toBe(`CREATE TEMPORARY SECRET "pg" (TYPE postgres, uri 'postgresql://u:it''s@h/db');`);
  });

  it('attaches a native duckdb member with no TYPE and no INSTALL/LOAD', () => {
    const statements = buildAttachStatements(
      [{ connectionId: 'dux', driver: 'duckdb', projectDir: '/p', connection: { driver: 'duckdb', path: '/p/a.duckdb' } }],
      {},
    );
    expect(statements.some((s) => s.startsWith('INSTALL'))).toBe(false);
    expect(statements.find((s) => s.startsWith('ATTACH'))).toContain('(READ_ONLY)');
    expect(statements.find((s) => s.startsWith('ATTACH'))).not.toContain('TYPE');
  });

  it('mixes a duckdb member with a postgres member, loading only postgres', () => {
    const statements = buildAttachStatements(
      [
        { connectionId: 'dux', driver: 'duckdb', projectDir: '/p', connection: { driver: 'duckdb', path: '/p/a.duckdb' } },
        { connectionId: 'pg', driver: 'postgres', projectDir: '/p', connection: { driver: 'postgres', url: 'postgres://h/db' } },
      ],
      {},
    );
    expect(statements).toContain('INSTALL postgres; LOAD postgres;');
    expect(statements.some((s) => s.includes('INSTALL duckdb'))).toBe(false);
    expect(statements.filter((s) => s.startsWith('ATTACH')).length).toBe(2);
  });
});
