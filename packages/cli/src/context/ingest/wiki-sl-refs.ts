import type { SemanticLayerService } from '../../context/sl/semantic-layer.service.js';
import type { SemanticLayerSource } from '../../context/sl/types.js';

export interface ConnectionSlRefs {
  connectionId: string;
  refs: Set<string>;
  /** See `LoadAllSourcesResult.unloadedSources`. */
  unloadedSources: Array<string | null>;
}

/** Every `sl_refs` entry that names the source or one of its entities, with and without its connection. */
function slRefsForSource(connectionId: string, source: SemanticLayerSource): string[] {
  const entities = [...(source.measures ?? []), ...(source.segments ?? []), ...(source.columns ?? [])];
  const refs = [source.name, ...entities.map((entity) => `${source.name}.${entity.name}`)];
  return refs.flatMap((ref) => [ref, `${connectionId}/${ref}`]);
}

export async function loadConnectionSlRefs(
  semanticLayerService: SemanticLayerService,
  connectionId: string,
): Promise<ConnectionSlRefs> {
  const { sources, unloadedSources } = await semanticLayerService.loadAllSources(connectionId);
  return {
    connectionId,
    refs: new Set(sources.flatMap((source) => slRefsForSource(connectionId, source))),
    unloadedSources,
  };
}

function mayNameUnloadedSource(ref: string, { connectionId, unloadedSources }: ConnectionSlRefs): boolean {
  const target = ref.startsWith(`${connectionId}/`) ? ref.slice(connectionId.length + 1) : ref;
  return unloadedSources.some((name) =>
    name === null ? !target.includes('/') : target === name || target.startsWith(`${name}.`),
  );
}

/** A ref that may name a source whose file did not load is not stale: its target can still be there. */
export function isStaleSlRef(ref: string, connections: ConnectionSlRefs[]): boolean {
  return !connections.some((connection) => connection.refs.has(ref) || mayNameUnloadedSource(ref, connection));
}
