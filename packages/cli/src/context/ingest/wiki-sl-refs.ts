import type { SemanticLayerService } from '../../context/sl/semantic-layer.service.js';
import type { SemanticLayerSource } from '../../context/sl/types.js';

/** Every `sl_refs` entry that names the source or one of its entities, with and without its connection. */
function slRefsForSource(connectionId: string, source: SemanticLayerSource): string[] {
  const entities = [...(source.measures ?? []), ...(source.segments ?? []), ...(source.columns ?? [])];
  const refs = [source.name, ...entities.map((entity) => `${source.name}.${entity.name}`)];
  return refs.flatMap((ref) => [ref, `${connectionId}/${ref}`]);
}

export async function loadConnectionSlRefs(
  semanticLayerService: SemanticLayerService,
  connectionId: string,
): Promise<string[]> {
  const { sources } = await semanticLayerService.loadAllSources(connectionId);
  return sources.flatMap((source) => slRefsForSource(connectionId, source));
}
