import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { federatedAttachTarget } from '../../../src/connectors/duckdb/federated-attach.js';
import type { FederatedMember } from '../../../src/context/connections/federation.js';

const member = (over: Partial<FederatedMember>): FederatedMember => ({
  connectionId: 'm',
  driver: 'sqlite',
  projectDir: '/proj',
  connection: { driver: 'sqlite' },
  ...over,
});

describe('federatedAttachTarget', () => {
  it('resolves a sqlite path: config to an absolute filesystem path against projectDir', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ktx-attach-'));
    writeFileSync(join(dir, 'reviews.db'), '');
    try {
      const target = federatedAttachTarget(
        member({ driver: 'sqlite', projectDir: dir, connection: { driver: 'sqlite', path: './reviews.db' } }),
        {},
      );
      expect(target).toEqual({ path: join(dir, 'reviews.db') });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('resolves a sqlite file:// url to a filesystem path', () => {
    const target = federatedAttachTarget(
      member({ driver: 'sqlite', connection: { driver: 'sqlite', url: 'file:///data/reviews.db' } }),
      {},
    );
    expect(target).toEqual({ path: '/data/reviews.db' });
  });

  it('puts postgres host/database/user in the secret, built from host/database/user', () => {
    const target = federatedAttachTarget(
      member({
        driver: 'postgres',
        connection: { driver: 'postgres', host: 'h', port: 5433, database: 'books', username: 'u', password: 'p' },
      }),
      {},
    );
    expect(target.path).toBe('');
    expect(target.secret).toMatchObject({ host: 'h', port: '5433', dbname: 'books', user: 'u', password: 'p' }); // pragma: allowlist secret
  });

  it('passes a postgres url through in the secret', () => {
    const target = federatedAttachTarget(
      member({ driver: 'postgres', connection: { driver: 'postgres', url: 'env:PG_URL' } }),
      { PG_URL: 'postgresql://localhost/books' },
    );
    expect(target).toEqual({ path: '', secret: { uri: 'postgresql://localhost/books' } });
  });

  it('adds sslmode=require to a postgres url when the member sets ssl', () => {
    const target = federatedAttachTarget(
      member({ driver: 'postgres', connection: { driver: 'postgres', url: 'env:PG_URL', ssl: true } }),
      { PG_URL: 'postgresql://localhost/books' },
    );
    expect(target.secret?.uri).toContain('sslmode=require');
  });

  it('keeps a stronger sslmode already pinned in a postgres url', () => {
    const target = federatedAttachTarget(
      member({ driver: 'postgres', connection: { driver: 'postgres', url: 'env:PG_URL', ssl: true } }),
      { PG_URL: 'postgresql://localhost/books?sslmode=verify-full' },
    );
    expect(target.secret?.uri).toContain('sslmode=verify-full');
    expect(target.secret?.uri).not.toContain('sslmode=require');
  });

  it('puts mysql host/database/user in the secret', () => {
    const target = federatedAttachTarget(
      member({
        driver: 'mysql',
        connection: { driver: 'mysql', host: 'h', port: 3307, database: 'app', username: 'u', password: 'p' },
      }),
      {},
    );
    expect(target).toEqual({
      path: '',
      secret: { host: 'h', port: '3307', database: 'app', user: 'u', password: 'p' }, // pragma: allowlist secret
    });
  });

  it('emits sslmode=require for a postgres member configured with discrete fields and ssl', () => {
    const target = federatedAttachTarget(
      member({
        driver: 'postgres',
        connection: { driver: 'postgres', host: 'h', database: 'db', username: 'u', ssl: true },
      }),
      {},
    );
    expect(target.secret?.sslmode).toBe('require');
  });

  it('passes through the postgres search_path as options', () => {
    const target = federatedAttachTarget(
      member({
        driver: 'postgres',
        connection: { driver: 'postgres', host: 'h', database: 'db', username: 'u', schema: 'analytics' },
      }),
      {},
    );
    expect(target.secret?.options).toContain('search_path="analytics"');
  });

  it('emits ssl_mode=REQUIRED for a mysql member with ssl', () => {
    const target = federatedAttachTarget(
      member({
        driver: 'mysql',
        connection: { driver: 'mysql', host: 'h', database: 'db', username: 'u', ssl: true },
      }),
      {},
    );
    expect(target.secret?.ssl_mode).toBe('REQUIRED');
  });

  it('resolves a duckdb member to its database file path', () => {
    const target = federatedAttachTarget(
      { connectionId: 'dux', driver: 'duckdb', projectDir: '/p', connection: { driver: 'duckdb', path: 'a.duckdb' } },
      {},
    );
    expect(target).toEqual({ path: '/p/a.duckdb' });
  });

  it('throws for an unsupported driver', () => {
    expect(() => federatedAttachTarget(member({ driver: 'snowflake', connection: { driver: 'snowflake' } }), {})).toThrow(
      /cannot be attached/i,
    );
  });
});
