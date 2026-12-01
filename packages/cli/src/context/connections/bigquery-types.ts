import type { KtxConnectionDriver } from '../scan/types.js';

export function bigQueryBaseType(nativeType: string | undefined): string {
  if (nativeType === undefined) {
    throw new Error('BigQuery requires a native column type for SQL generation');
  }
  return nativeType.trim().toUpperCase().replace(/^(BYTES|STRING)\s*\(\s*\d+\s*\)$/u, '$1');
}

export function isBigQueryArray(driver: KtxConnectionDriver | undefined, nativeType: string): boolean {
  return driver === 'bigquery' && /^\s*ARRAY\s*</iu.test(nativeType);
}

export function incompatibleBigQueryKeyTypes(driver: KtxConnectionDriver | undefined, leftType: string, rightType: string): boolean {
  if (isBigQueryArray(driver, leftType) || isBigQueryArray(driver, rightType)) {
    return true;
  }
  if (driver !== 'bigquery' || !leftType || !rightType) {
    return false;
  }
  return (bigQueryBaseType(leftType) === 'BYTES') !== (bigQueryBaseType(rightType) === 'BYTES');
}
