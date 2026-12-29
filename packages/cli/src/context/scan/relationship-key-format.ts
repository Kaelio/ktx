import type { JoinKeyFormat } from '../sl/join-key-format.js';

// An ID has a few separators at most; more distinct ones mean free text.
const MAX_REMOVED_CHARACTERS = 4;
// Quotes and control characters are left out: dialects disagree on how to write them in a string.
const REMOVABLE_CHARACTER = /[^\p{L}\p{M}\p{N}\p{C}'"`\\]/gu;

/** The letters and digits of an ID, which identify it however it is formatted. */
export function keyIdentity(value: string): string {
  return value.toLowerCase().replace(/[^\p{L}\p{M}\p{N}]/gu, '');
}

function changesValues(format: JoinKeyFormat): boolean {
  return format.ignoreCase || format.removeCharacters.length > 0;
}

/** The rewrite that evens out every difference in formatting among the given keys, or null when none would help. */
export function broadestKeyFormat(values: readonly string[]): JoinKeyFormat | null {
  const removeCharacters = Array.from(new Set(values.flatMap((value) => value.match(REMOVABLE_CHARACTER) ?? []))).sort();
  if (removeCharacters.length > MAX_REMOVED_CHARACTERS) {
    return null;
  }
  const format = { removeCharacters, ignoreCase: values.some((value) => value !== value.toLowerCase()) };
  return changesValues(format) ? format : null;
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
  return simpler.filter(changesValues);
}

export function keyFormatSteps(format: JoinKeyFormat): number {
  return format.removeCharacters.length + Number(format.ignoreCase);
}
