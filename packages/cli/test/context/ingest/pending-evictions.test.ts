import { describe, expect, it, vi } from 'vitest';
import type { IngestProvenanceRow } from '../../../src/context/ingest/ports.js';
import { findPendingEvictions, type PendingEvictionsInput } from '../../../src/context/ingest/pending-evictions.js';

function row(kind: 'sl' | 'wiki', key: string, targetConnectionId: string | null = null): IngestProvenanceRow {
  return {
    sync_id: 'sync-1',
    raw_path: 'old.lkml',
    raw_content_hash: 'hash',
    artifact_kind: kind,
    artifact_key: key,
    target_connection_id: targetConnectionId,
    artifact_content_hash: null,
    action_type: kind === 'sl' ? 'source_created' : 'wiki_written',
  };
}

async function pendingKeys(
  deletedFileRows: IngestProvenanceRow[],
  overrides: {
    otherFileRows?: IngestProvenanceRow[];
    pages?: string[];
    sources?: string[];
    unitActions?: PendingEvictionsInput['laterActions'];
    laterActions?: PendingEvictionsInput['laterActions'];
    artifactResolutions?: PendingEvictionsInput['stageIndex']['artifactResolutions'];
  } = {},
): Promise<string[]> {
  const rows = new Map([
    ['old.lkml', deletedFileRows],
    ['kept.lkml', overrides.otherFileRows ?? []],
  ]);
  const sources = overrides.sources ?? ['warehouse/orders', 'crm/orders'];
  const pending = await findPendingEvictions({
    provenance: {
      insertMany: vi.fn(),
      findLatestHashesForCompletedSyncs: vi.fn(),
      findLatestArtifactsForRawPaths: async (_connectionId, _sourceKey, rawPaths) =>
        new Map([...rows].filter(([rawPath]) => rawPaths.includes(rawPath))),
    },
    wikiService: { listPageKeys: async () => overrides.pages ?? ['orders', 'refunds'] },
    semanticLayerService: {
      readSourceFile: async (connectionId, name) =>
        sources.includes(`${connectionId}/${name}`) ? { content: '', path: name } : null,
    },
    connectionId: 'looker',
    sourceKey: 'lookml',
    deletedRawPaths: ['old.lkml'],
    currentRawPaths: new Set(['kept.lkml', 'new.lkml']),
    stageIndex: {
      jobId: 'job',
      connectionId: 'looker',
      workUnits: [
        {
          unitKey: 'new',
          rawFiles: ['new.lkml'],
          status: 'success',
          actions: overrides.unitActions ?? [],
          touchedSlSources: [],
        },
      ],
      conflictsResolved: [],
      evictionsApplied: [],
      unmappedFallbacks: [],
      artifactResolutions: overrides.artifactResolutions,
    },
    laterActions: overrides.laterActions ?? [],
  });
  expect([...pending.keys()]).toEqual(['old.lkml']);
  return (pending.get('old.lkml') ?? []).map((artifact) => `${artifact.artifact_kind}:${artifact.artifact_key}`);
}

describe('findPendingEvictions', () => {
  it('returns what the deleted file produced', async () => {
    await expect(pendingKeys([row('wiki', 'orders'), row('sl', 'orders', 'warehouse')])).resolves.toEqual([
      'wiki:orders',
      'sl:orders',
    ]);
  });

  it('leaves out artifacts that are gone', async () => {
    await expect(
      pendingKeys([row('wiki', 'orders'), row('wiki', 'refunds'), row('sl', 'orders', 'warehouse')], {
        pages: ['refunds'],
        sources: ['crm/orders'],
      }),
    ).resolves.toEqual(['wiki:refunds']);
  });

  it('leaves out artifacts that an unchanged file produces', async () => {
    await expect(
      pendingKeys([row('wiki', 'orders'), row('wiki', 'refunds')], { otherFileRows: [row('wiki', 'orders')] }),
    ).resolves.toEqual(['wiki:refunds']);
  });

  it('leaves out artifacts that this run writes from a current file', async () => {
    const wiki = { target: 'wiki' as const, detail: '' };
    await expect(
      pendingKeys([row('wiki', 'orders'), row('wiki', 'refunds')], {
        unitActions: [{ ...wiki, type: 'updated', key: 'orders' }],
        laterActions: [{ ...wiki, type: 'updated', key: 'refunds', rawPaths: ['kept.lkml'] }],
      }),
    ).resolves.toEqual([]);
    await expect(
      pendingKeys([row('wiki', 'orders'), row('wiki', 'refunds')], {
        unitActions: [{ ...wiki, type: 'removed', key: 'orders' }],
        laterActions: [{ ...wiki, type: 'updated', key: 'refunds', rawPaths: ['old.lkml'] }],
      }),
    ).resolves.toEqual(['wiki:orders', 'wiki:refunds']);
  });

  it('leaves out artifacts that a current file was merged into', async () => {
    await expect(
      pendingKeys([row('wiki', 'orders')], {
        artifactResolutions: [
          { rawPath: 'new.lkml', artifactKind: 'wiki', artifactKey: 'orders', actionType: 'subsumed', reason: '' },
        ],
      }),
    ).resolves.toEqual([]);
  });

  it('tells apart semantic-layer sources with the same name in two connections', async () => {
    await expect(
      pendingKeys([row('sl', 'orders', 'warehouse')], { otherFileRows: [row('sl', 'orders', 'crm')] }),
    ).resolves.toEqual(['sl:orders']);
  });
});
