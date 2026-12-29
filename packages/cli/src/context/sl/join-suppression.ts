import { joinConditionColumns } from './join-key-format.js';
import type { SemanticLayerSource } from './types.js';

export interface DisabledJoin {
  /** Source whose overlay declares the `disable_joins` entry. */
  source: string;
  on: string;
}

function normalizeWs(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

const IDENTIFIER = String.raw`(?:\w+|"[^"]+")`;
const COLUMN_REF = new RegExp(String.raw`^(?:${IDENTIFIER}\.)*?(?:(${IDENTIFIER})\.)?(${IDENTIFIER})$`);

function unquote(identifier: string): string {
  return identifier.startsWith('"') ? identifier.slice(1, -1) : identifier;
}

function columnRef(text: string, declaringSource: string): { qualified: boolean; ref: string } | null {
  const match = text.trim().match(COLUMN_REF);
  if (!match?.[2]) {
    return null;
  }
  const table = match[1] ? unquote(match[1]) : null;
  return { qualified: table !== null, ref: `${table ?? declaringSource}.${unquote(match[2])}` };
}

/**
 * Direction-independent identity of an equi-join: `a.x = b.y` and `b.y = a.x`
 * share a key. Unqualified columns belong to `declaringSource`; only the last
 * qualifier of `schema.table.column` counts, and LOWER or REPLACE around a
 * column does not. Returns null for anything other
 * than column equalities joined by AND, which then match by exact text only.
 */
function joinRelationshipKey(on: string, declaringSource: string): string | null {
  const terms: string[] = [];
  for (const term of normalizeWs(joinConditionColumns(on)).split(/ AND /i)) {
    const sides = term.split('=');
    if (sides.length !== 2) {
      return null;
    }
    const left = columnRef(sides[0] ?? '', declaringSource);
    const right = columnRef(sides[1] ?? '', declaringSource);
    if (!left || !right || (!left.qualified && !right.qualified)) {
      return null;
    }
    terms.push([left.ref, right.ref].sort().join('='));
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
 * Removes every disabled join from one connection's manifest sources. A
 * disabled relationship is dropped from both endpoints, since the scan manifest
 * declares each join once per direction and the planner treats either
 * declaration as a two-way edge.
 */
export function applyDisabledJoins(
  sources: SemanticLayerSource[],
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
