import type { MemoryAction } from '../../context/memory/types.js';
import type { SemanticLayerService } from '../../context/sl/semantic-layer.service.js';
import type { KnowledgeWikiService } from '../../context/wiki/knowledge-wiki.service.js';
import { memoryActionIdentity } from './action-identity.js';
import type { IngestProvenancePort, IngestProvenanceRow } from './ports.js';
import type { StageIndex } from './stages/stage-index.types.js';

export interface PendingEvictionsInput {
  provenance: IngestProvenancePort;
  wikiService: Pick<KnowledgeWikiService, 'listPageKeys'>;
  semanticLayerService: Pick<SemanticLayerService, 'readSourceFile'>;
  connectionId: string;
  sourceKey: string;
  deletedRawPaths: string[];
  currentRawPaths: Set<string>;
  stageIndex: StageIndex;
  /** Writes made after the work units, by reconciliation and finalization. */
  laterActions: MemoryAction[];
}

function rowIdentity(row: IngestProvenanceRow, runConnectionId: string): string {
  const connectionId = row.artifact_kind === 'sl' ? (row.target_connection_id ?? runConnectionId) : runConnectionId;
  return `${row.artifact_kind}:${connectionId}:${row.artifact_key}`;
}

async function artifactsOfCurrentFiles(input: PendingEvictionsInput): Promise<Set<string>> {
  const { connectionId, currentRawPaths, stageIndex } = input;
  const isCurrent = (rawPath: string) => currentRawPaths.has(rawPath);
  const writes = [
    ...stageIndex.workUnits.flatMap((wu) => wu.actions),
    ...input.laterActions.filter((action) => action.rawPaths?.some(isCurrent)),
  ].filter((action) => action.type !== 'removed');
  const earlierRows = await input.provenance.findLatestArtifactsForRawPaths(connectionId, input.sourceKey, [
    ...currentRawPaths,
  ]);
  return new Set([
    ...writes.map((action) => memoryActionIdentity(action, connectionId)),
    ...(stageIndex.artifactResolutions ?? [])
      .filter((resolution) => isCurrent(resolution.rawPath))
      .map((resolution) => `${resolution.artifactKind}:${connectionId}:${resolution.artifactKey}`),
    ...[...earlierRows.values()].flat().map((row) => rowIdentity(row, connectionId)),
  ]);
}

/**
 * The artifacts that still have to be removed for each deleted raw path: they
 * exist, and no file of the current snapshot produces them.
 */
export async function findPendingEvictions(input: PendingEvictionsInput): Promise<Map<string, IngestProvenanceRow[]>> {
  const pending = new Map<string, IngestProvenanceRow[]>(input.deletedRawPaths.map((rawPath) => [rawPath, []]));
  const rowsByPath = await input.provenance.findLatestArtifactsForRawPaths(
    input.connectionId,
    input.sourceKey,
    input.deletedRawPaths,
  );
  if (rowsByPath.size === 0) {
    return pending;
  }
  const stillProduced = await artifactsOfCurrentFiles(input);
  const wikiPageKeys = new Set(await input.wikiService.listPageKeys('GLOBAL', null));
  const exists = async (row: IngestProvenanceRow): Promise<boolean> => {
    if (!row.artifact_key) {
      return false;
    }
    return row.artifact_kind === 'wiki'
      ? wikiPageKeys.has(row.artifact_key)
      : (await input.semanticLayerService.readSourceFile(
          row.target_connection_id ?? input.connectionId,
          row.artifact_key,
        )) !== null;
  };
  for (const [rawPath, rows] of rowsByPath) {
    for (const row of rows) {
      if (!stillProduced.has(rowIdentity(row, input.connectionId)) && (await exists(row))) {
        pending.get(rawPath)?.push(row);
      }
    }
  }
  return pending;
}
