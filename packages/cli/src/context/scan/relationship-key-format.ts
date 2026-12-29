import type { JoinKeyFormat } from '../sl/join-key-format.js';

// An ID has a few separators at most; more distinct ones mean free text.
const MAX_REMOVED_CHARACTERS = 4;
// Quotes and control characters are left out: dialects disagree on how to write them in a string.
const REMOVABLE_CHARACTER = /[^\p{L}\p{M}\p{N}\p{C}'"`\\]/gu;

/** The letters and digits of an ID, which identify it however it is formatted. */
export function keyIdentity(value: string): string {
  return value.toLowerCase().replace(/[^\p{L}\p{M}\p{N}]/gu, '');
}

/** Formats that could make the unmatched values of two key columns match, least lossy first. */
export function candidateKeyFormats(values: readonly string[]): JoinKeyFormat[] {
  const removeCharacters = Array.from(new Set(values.flatMap((value) => value.match(REMOVABLE_CHARACTER) ?? []))).sort();
  if (removeCharacters.length > MAX_REMOVED_CHARACTERS) {
    return [];
  }
  const formats: JoinKeyFormat[] = [];
  if (removeCharacters.length > 0) {
    formats.push({ removeCharacters, ignoreCase: false });
  }
  if (values.some((value) => value !== value.toLowerCase())) {
    formats.push({ removeCharacters, ignoreCase: true });
  }
  return formats;
}

/** The given format with one step left out, once per step. */
export function simplerKeyFormats(format: JoinKeyFormat): JoinKeyFormat[] {
  const simpler = format.removeCharacters.map((character) => ({
    ...format,
    removeCharacters: format.removeCharacters.filter((other) => other !== character),
  }));
  if (format.ignoreCase) {
    simpler.push({ ...format, ignoreCase: false });
  }
  return simpler.filter((item) => item.ignoreCase || item.removeCharacters.length > 0);
}
