import { describe, expect, it } from 'vitest';
import type { IngestProvenanceRow } from '../../../../src/context/ingest/ports.js';
import { createEvictionListTool } from '../../../../src/context/ingest/tools/eviction-list.tool.js';

function listEvictions(pending: Map<string, IngestProvenanceRow[]>): Promise<string> {
  const tool = createEvictionListTool({ findPending: async () => pending });
  return (tool.execute as (...args: unknown[]) => Promise<string>)({}, { toolCallId: 't', messages: [] });
}

describe('eviction_list tool', () => {
  it('returns the artifacts left from each deleted raw path', async () => {
    const out = await listEvictions(
      new Map([
        ['views/old.lkml', [{ artifact_kind: 'sl', artifact_key: 'old_metric', action_type: 'source_created' } as never]],
        ['views/gone.lkml', []],
      ]),
    );
    expect(out).toContain('- raw_path: views/old.lkml\n  artifacts:\n  - kind: sl key: old_metric');
    expect(out).toContain('- raw_path: views/gone.lkml\n  artifacts: (none)');
  });

  it('returns empty string when no deletions', async () => {
    await expect(listEvictions(new Map())).resolves.toMatch(/empty/i);
  });

  it('tells curators to record decisions', () => {
    const tool = createEvictionListTool({ findPending: async () => new Map() });

    expect(tool.description).toContain('emit_eviction_decision');
  });
});
