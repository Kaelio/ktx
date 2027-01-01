import { describe, expect, it } from 'vitest';
import { isKtxDataDictionaryCandidate } from '../../../src/context/scan/data-dictionary.js';

describe('ktx scan data dictionary policy', () => {
  it('includes text-like and boolean categorical types', () => {
    expect(isKtxDataDictionaryCandidate('varchar(50)', 'status')).toBe(true);
    expect(isKtxDataDictionaryCandidate('VARCHAR', 'category')).toBe(true);
    expect(isKtxDataDictionaryCandidate('text', 'region')).toBe(true);
    expect(isKtxDataDictionaryCandidate('string', 'payment_method')).toBe(true);
    expect(isKtxDataDictionaryCandidate('nvarchar(100)', 'tier')).toBe(true);
    expect(isKtxDataDictionaryCandidate('enum', 'status')).toBe(true);
    expect(isKtxDataDictionaryCandidate('boolean', 'active')).toBe(true);
    expect(isKtxDataDictionaryCandidate('bool', 'verified')).toBe(true);
    expect(isKtxDataDictionaryCandidate('character varying(50)', 'region')).toBe(true);
    expect(isKtxDataDictionaryCandidate('character(1)', 'flag')).toBe(true);
    expect(isKtxDataDictionaryCandidate('ntext', 'category')).toBe(true);
    expect(isKtxDataDictionaryCandidate('mediumtext', 'category')).toBe(true);
    expect(isKtxDataDictionaryCandidate('Nullable(String)', 'status')).toBe(true);
    expect(isKtxDataDictionaryCandidate('LowCardinality(Nullable(String))', 'status')).toBe(true);
    expect(isKtxDataDictionaryCandidate("Enum8('a' = 1)", 'status')).toBe(true);
  });

  it('excludes non-categorical primitive types', () => {
    expect(isKtxDataDictionaryCandidate('integer', 'count')).toBe(false);
    expect(isKtxDataDictionaryCandidate('bigint', 'total')).toBe(false);
    expect(isKtxDataDictionaryCandidate('timestamp', 'created')).toBe(false);
    expect(isKtxDataDictionaryCandidate('date', 'birth')).toBe(false);
    expect(isKtxDataDictionaryCandidate('numeric', 'amount')).toBe(false);
    expect(isKtxDataDictionaryCandidate('decimal(10,2)', 'price')).toBe(false);
    expect(isKtxDataDictionaryCandidate('float', 'rate')).toBe(false);
    expect(isKtxDataDictionaryCandidate('Nullable(Int32)', 'count')).toBe(false);
  });

  it('excludes high-cardinality or sensitive name patterns', () => {
    expect(isKtxDataDictionaryCandidate('varchar', 'user_id')).toBe(false);
    expect(isKtxDataDictionaryCandidate('varchar', 'session_uuid')).toBe(false);
    expect(isKtxDataDictionaryCandidate('varchar', 'api_key')).toBe(false);
    expect(isKtxDataDictionaryCandidate('varchar', 'password_hash')).toBe(false);
    expect(isKtxDataDictionaryCandidate('varchar', 'auth_token')).toBe(false);
    expect(isKtxDataDictionaryCandidate('varchar', 'id')).toBe(false);
    expect(isKtxDataDictionaryCandidate('varchar', 'created_at')).toBe(false);
    expect(isKtxDataDictionaryCandidate('varchar', 'birth_date')).toBe(false);
    expect(isKtxDataDictionaryCandidate('text', 'description')).toBe(false);
    expect(isKtxDataDictionaryCandidate('text', 'email_body')).toBe(false);
    expect(isKtxDataDictionaryCandidate('varchar', 'image_url')).toBe(false);
    expect(isKtxDataDictionaryCandidate('varchar', 'email')).toBe(false);
    expect(isKtxDataDictionaryCandidate('varchar', 'phone_number')).toBe(false);
    expect(isKtxDataDictionaryCandidate('varchar', 'street_address')).toBe(false);
  });

  it('keeps business categorical names eligible', () => {
    expect(isKtxDataDictionaryCandidate('varchar', 'status')).toBe(true);
    expect(isKtxDataDictionaryCandidate('varchar', 'region')).toBe(true);
    expect(isKtxDataDictionaryCandidate('varchar', 'country')).toBe(true);
    expect(isKtxDataDictionaryCandidate('varchar', 'payment_method')).toBe(true);
    expect(isKtxDataDictionaryCandidate('varchar', 'currency')).toBe(true);
    expect(isKtxDataDictionaryCandidate('varchar', 'plan')).toBe(true);
    expect(isKtxDataDictionaryCandidate('varchar', 'category')).toBe(true);
    expect(isKtxDataDictionaryCandidate('varchar', 'tier')).toBe(true);
    expect(isKtxDataDictionaryCandidate('varchar', 'gender')).toBe(true);
    expect(isKtxDataDictionaryCandidate('varchar', 'language')).toBe(true);
    expect(isKtxDataDictionaryCandidate('varchar', 'order_type')).toBe(true);
    expect(isKtxDataDictionaryCandidate('varchar', 'order_status')).toBe(true);
  });
});
