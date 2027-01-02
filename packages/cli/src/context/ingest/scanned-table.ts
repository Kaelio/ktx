import type { SemanticLayerService } from '../sl/semantic-layer.service.js';
import type { SemanticLayerSource } from '../sl/types.js';
import { buildTableRef } from './adapters/live-database/manifest.js';

/** The scanned source of a table that another tool names with its catalog and schema. */
export async function findScannedTable(
  semanticLayerService: Pick<SemanticLayerService, 'findManifestEntryByTableRef'>,
  connectionId: string,
  { name, catalog, db }: { name: string; catalog: string | null; db: string | null },
): Promise<SemanticLayerSource | null> {
  const source = await semanticLayerService.findManifestEntryByTableRef(connectionId, buildTableRef(name, catalog, db));
  if (source || !catalog) {
    return source;
  }
  // Scans of single-database connections leave the catalog out. A table found in another catalog is a different one.
  const refWithoutCatalog = buildTableRef(name, null, db);
  const candidate = await semanticLayerService.findManifestEntryByTableRef(connectionId, refWithoutCatalog);
  const candidateRef = candidate?.table?.replace(/["`[\]]/g, '').toLowerCase();
  return candidateRef === refWithoutCatalog.toLowerCase() ? candidate : null;
}
