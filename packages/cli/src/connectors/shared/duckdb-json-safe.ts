import { type DuckDBResultReader, type DuckDBValueConverter, type Json, JsonDuckDBValueConverter } from '@duckdb/node-api';

const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

// DuckDB returns integer columns as JS bigint (unserializable by JSON). Values
// in Number's safe range become Number; larger magnitudes become strings so a
// BIGINT beyond 2^53 keeps its exact value instead of silently rounding.
// BigQuery and Snowflake whole numbers follow the same rule.
export function jsonSafeBigint(value: bigint): number | string {
  return value >= MIN_SAFE_BIGINT && value <= MAX_SAFE_BIGINT ? Number(value) : value.toString();
}

const jsonSafeConverter: DuckDBValueConverter<Json> = (value, type, converter) =>
  typeof value === 'bigint' ? jsonSafeBigint(value) : JsonDuckDBValueConverter(value, type, converter);

/** Converts every DuckDB type, nested values included; decimals and dates become exact strings. */
export function jsonSafeRows(reader: DuckDBResultReader): Json[][] {
  return reader.convertRows(jsonSafeConverter);
}
