export const KTX_DATA_DICTIONARY_MAX_DISTINCT_VALUES = 200;

/** Longer values are free text or documents, not values that a question names. */
export const KTX_DATA_DICTIONARY_MAX_VALUE_LENGTH = 200;

const EXCLUDED_COLUMN_NAMES = [
  /_id$/i,
  /_uuid$/i,
  /_key$/i,
  /_hash$/i,
  /_token$/i,
  /^id$/i,
  /^uuid$/i,
  /_at$/i,
  /_date$/i,
  /_time$/i,
  /description$/i,
  /comment$/i,
  /notes?$/i,
  /message$/i,
  /body$/i,
  /content$/i,
  /_url$/i,
  /_path$/i,
  /email$/i,
  /^phone/i,
  /address$/i,
];

// ClickHouse wraps the type name, as in LowCardinality(Nullable(String)).
const CATEGORICAL_TYPE =
  /^(?:(?:nullable|lowcardinality)\()*(?:n?varchar|n?char|n?text|(?:tiny|medium|long)text|(?:fixed)?string|character|enum|bool(?:ean)?)/i;

export function isKtxDataDictionaryCandidate(columnType: string, columnName: string): boolean {
  return CATEGORICAL_TYPE.test(columnType) && !EXCLUDED_COLUMN_NAMES.some((pattern) => pattern.test(columnName));
}
