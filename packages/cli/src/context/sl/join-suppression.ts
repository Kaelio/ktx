import type { SemanticLayerSource } from './types.js';

export interface DisabledJoin {
  /** Source whose overlay declares the `disable_joins` entry. */
  source: string;
  on: string;
}

function normalizeWs(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

/**
 * Direction-independent identity of an equi-join: `a.x = b.y` and `b.y = a.x`
 * share a key. Unqualified columns belong to `declaringSource`. Returns null
 * for anything other than `[table.]column = [table.]column [AND ...]`.
 */
function joinRelationshipKey(on: string, declaringSource: string): string | null {
  const terms: string[] = [];
  for (const term of normalizeWs(on).split(/ AND /i)) {
    const match = term.match(/^(?:(\w+)\.)?(\w+) ?= ?(?:(\w+)\.)?(\w+)$/);
    if (!match) {
      return null;
    }
    const [, leftTable, leftColumn, rightTable, rightColumn] = match;
    if (!leftTable && !rightTable) {
      return null;
    }
    const sides = [
      `${leftTable ?? declaringSource}.${leftColumn}`,
      `${rightTable ?? declaringSource}.${rightColumn}`,
    ].sort();
    terms.push(sides.join('='));
  }
  return terms.sort().join('&');
}

export function formatUnmatchedDisabledJoin(entry: DisabledJoin, declaredJoins: ReadonlyArray<{ on: string }>): string {
  const declared = declaredJoins.map((join) => `"${join.on}"`).join(', ') || '(none)';
  return (
    `${entry.source}: disable_joins entry "${entry.on}" matches no join. ` +
    `Copy the join's "on" condition exactly; joins on '${entry.source}': ${declared}.`
  );
}

export function disabledJoinsOf(sourceName: string, overlay: Record<string, unknown>): DisabledJoin[] {
  const entries = Array.isArray(overlay.disable_joins) ? overlay.disable_joins : [];
  return entries.filter((on): on is string => typeof on === 'string').map((on) => ({ source: sourceName, on }));
}

/**
 * Removes every disabled join from the manifest-backed sources of one
 * connection. A disabled relationship is dropped from both endpoints, since
 * the scan manifest declares each join once per direction and the planner
 * treats either declaration as a two-way edge. Standalone sources are left
 * untouched: their joins are authored directly in their own file.
 */
export function applyDisabledJoins(
  sources: SemanticLayerSource[],
  manifestBacked: ReadonlySet<string>,
  disabled: readonly DisabledJoin[],
): { sources: SemanticLayerSource[]; unmatched: DisabledJoin[] } {
  if (disabled.length === 0) {
    return { sources, unmatched: [] };
  }

  const entries = disabled.map((entry) => ({
    entry,
    key: joinRelationshipKey(entry.on, entry.source),
    literal: normalizeWs(entry.on),
    matched: false,
  }));

  const result = sources.map((source) => {
    if (!manifestBacked.has(source.name)) {
      return source;
    }
    const joins = source.joins.filter((join) => {
      const key = joinRelationshipKey(join.on, source.name);
      let suppressed = false;
      for (const candidate of entries) {
        const hit =
          candidate.key !== null && key !== null
            ? candidate.key === key
            : candidate.entry.source === source.name && candidate.literal === normalizeWs(join.on);
        if (hit) {
          candidate.matched = true;
          suppressed = true;
        }
      }
      return !suppressed;
    });
    return joins.length === source.joins.length ? source : { ...source, joins };
  });

  return {
    sources: result,
    unmatched: entries.filter((candidate) => !candidate.matched).map((candidate) => candidate.entry),
  };
}
