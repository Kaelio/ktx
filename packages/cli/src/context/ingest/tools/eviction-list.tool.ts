import { tool, type Tool } from 'ai';
import { z } from 'zod';
import type { IngestProvenanceRow } from '../ports.js';

export interface EvictionListDeps {
  /** Artifacts that still have to be removed, by deleted raw path. */
  findPending: () => Promise<Map<string, IngestProvenanceRow[]>>;
}

const inputSchema = z.object({});

export function createEvictionListTool(deps: EvictionListDeps): Tool<z.infer<typeof inputSchema>, string> {
  return tool({
    description:
      'List every artifact that is left from a now-deleted raw file. Artifacts that a current raw file still produces are not listed and must stay. Remove each listed artifact and record the decision with emit_eviction_decision so the ingest report lists every deleted-source decision.',
    inputSchema,
    execute: async () => {
      const pending = await deps.findPending();
      if (pending.size === 0) {
        return '(empty) — no files were deleted since the last sync';
      }
      return [...pending]
        .map(([path, rows]) => {
          if (rows.length === 0) {
            return `- raw_path: ${path}\n  artifacts: (none)`;
          }
          const artifactLines = rows
            .map((r) => `  - kind: ${r.artifact_kind} key: ${r.artifact_key} (last action: ${r.action_type})`)
            .join('\n');
          return `- raw_path: ${path}\n  artifacts:\n${artifactLines}`;
        })
        .join('\n');
    },
  });
}
