import { DuckDBInstance } from '@duckdb/node-api';
import { describe, expect, it } from 'vitest';
import { jsonSafeBigint, jsonSafeRows } from '../../../src/connectors/shared/duckdb-json-safe.js';

async function firstRow(sql: string): Promise<unknown[]> {
  const instance = await DuckDBInstance.create(':memory:');
  const connection = await instance.connect();
  try {
    return jsonSafeRows(await connection.runAndReadAll(sql))[0];
  } finally {
    connection.closeSync();
    instance.closeSync();
  }
}

describe('duckdb json-safe values', () => {
  it('keeps safe-range bigints as numbers', () => {
    expect(jsonSafeBigint(42n)).toBe(42);
  });

  it('stringifies bigints beyond Number.MAX_SAFE_INTEGER', () => {
    const big = BigInt(Number.MAX_SAFE_INTEGER) + 10n;
    expect(jsonSafeBigint(big)).toBe(big.toString());
  });

  it('keeps integers, text, booleans, and nulls readable', async () => {
    expect(await firstRow("SELECT 1::BIGINT, 9007199254740993::BIGINT, 7::HUGEINT, 'a', true, NULL, 1.5::DOUBLE")).toEqual([
      1,
      '9007199254740993',
      7,
      'a',
      true,
      null,
      1.5,
    ]);
  });

  it('returns decimals and temporal values as exact strings', async () => {
    expect(
      await firstRow(
        "SELECT 12.30::DECIMAL(10,2), 1234567890123456.78::DECIMAL(20,2), DATE '2026-01-02', TIMESTAMP '2026-01-02 03:04:05', TIME '03:04:05'",
      ),
    ).toEqual(['12.30', '1234567890123456.78', '2026-01-02', '2026-01-02 03:04:05', '03:04:05']);
  });

  it('converts values nested in lists, structs, and maps', async () => {
    expect(
      await firstRow(
        "SELECT [1.50::DECIMAL(4,2)], {'id': 9007199254740993::BIGINT, 'day': DATE '2026-01-02'}, MAP {'k': 1::BIGINT}",
      ),
    ).toEqual([['1.50'], { id: '9007199254740993', day: '2026-01-02' }, [{ key: 'k', value: 1 }]]);
  });
});
