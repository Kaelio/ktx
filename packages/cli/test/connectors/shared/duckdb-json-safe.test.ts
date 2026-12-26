import { DuckDBDecimalValue } from '@duckdb/node-api';
import { describe, expect, it } from 'vitest';
import { jsonSafeBigint, toJsonSafeRows } from '../../../src/connectors/shared/duckdb-json-safe.js';

describe('duckdb json-safe values', () => {
  it('keeps safe-range bigints as numbers', () => {
    expect(jsonSafeBigint(42n)).toBe(42);
  });

  it('stringifies bigints beyond Number.MAX_SAFE_INTEGER', () => {
    const big = BigInt(Number.MAX_SAFE_INTEGER) + 10n;
    expect(jsonSafeBigint(big)).toBe(big.toString());
  });

  it('converts only bigint cells in a row matrix', () => {
    expect(toJsonSafeRows([[1n, 'a', null]])).toEqual([[1, 'a', null]]);
  });

  it('stringifies decimal cells with their exact scale', () => {
    const amount = new DuckDBDecimalValue(1230n, 10, 2);
    const large = new DuckDBDecimalValue(123456789012345678n, 20, 2);

    expect(toJsonSafeRows([[amount, large, 'ok']])).toEqual([['12.30', '1234567890123456.78', 'ok']]);
  });
});
