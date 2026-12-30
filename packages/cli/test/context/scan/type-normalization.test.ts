import { describe, expect, it } from 'vitest';
import { inferKtxDimensionType, ktxBaseType, ktxColumnTypeMappingFromNative, normalizeKtxNativeType } from '../../../src/context/scan/type-normalization.js';

describe('ktx scan type normalization', () => {
  it('normalizes native database type strings', () => {
    expect(normalizeKtxNativeType(' NUMERIC(12, 2) ')).toBe('numeric');
    expect(normalizeKtxNativeType('TIMESTAMP WITH TIME ZONE')).toBe('timestamp with time zone');
    expect(normalizeKtxNativeType('')).toBe('unknown');
  });

  it.each([
    ['Nullable(Int32)', 'int32'],
    ['LowCardinality(Nullable(String))', 'string'],
    ["Nullable(DateTime64(3, 'UTC'))", 'datetime64'],
    ['Decimal(10, 2)', 'decimal'],
    ['character varying', 'character varying'],
  ])('reads the base type of %s', (type, expected) => {
    expect(ktxBaseType(type)).toBe(expected);
  });

  it('infers dimension types from native types', () => {
    expect(inferKtxDimensionType('BOOLEAN')).toBe('boolean');
    expect(inferKtxDimensionType('timestamp with time zone')).toBe('time');
    expect(inferKtxDimensionType('decimal(10,2)')).toBe('number');
    expect(inferKtxDimensionType('varchar(255)')).toBe('string');
  });

  it('builds a complete column type mapping', () => {
    expect(ktxColumnTypeMappingFromNative('BIGINT')).toEqual({
      normalizedType: 'bigint',
      dimensionType: 'number',
    });
  });
});
