/**
 * True for a SQLSTATE that rejects the statement itself (class 22 data exception, class 42 invalid statement).
 * 42501 is a missing permission, and 42S02 is an object that is missing or not permitted.
 */
export function isRejectedQuerySqlState(sqlState: unknown): boolean {
  return typeof sqlState === 'string' && /^(?:22|42)/u.test(sqlState) && sqlState !== '42501' && sqlState !== '42S02';
}
