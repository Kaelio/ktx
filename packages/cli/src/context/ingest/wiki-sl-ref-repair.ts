import type { KtxFileStorePort } from '../../context/core/file-store.js';
import type { SemanticLayerService } from '../../context/sl/semantic-layer.service.js';
import { isFlatWikiKey } from '../wiki/keys.js';
import type { KnowledgeWikiService } from '../../context/wiki/knowledge-wiki.service.js';
import type { WikiFrontmatter } from '../../context/wiki/types.js';
import { type ConnectionSlRefs, isStaleSlRef, loadConnectionSlRefs } from './wiki-sl-refs.js';

const SYSTEM_AUTHOR = 'System User';
const SYSTEM_EMAIL = 'system@example.com';

export interface WikiSlRefRepair {
  pageKey: string;
  scope: 'GLOBAL' | 'USER';
  scopeId: string | null;
  removedRefs: string[];
}

export interface WikiSlRefRepairResult {
  repairs: WikiSlRefRepair[];
  warnings: string[];
}

interface WikiPath {
  scope: 'GLOBAL' | 'USER';
  scopeId: string | null;
  pageKey: string;
}

function parseKnowledgeFilePath(path: string): WikiPath | null {
  if (!path.endsWith('.md')) {
    return null;
  }
  const segments = path.split('/');
  if (segments.length === 2 && segments[0] === 'global') {
    const pageKey = segments[1].replace(/\.md$/, '');
    return isFlatWikiKey(pageKey) ? { scope: 'GLOBAL', scopeId: null, pageKey } : null;
  }
  if (segments.length === 3 && segments[0] === 'user') {
    const pageKey = segments[2].replace(/\.md$/, '');
    return isFlatWikiKey(pageKey) ? { scope: 'USER', scopeId: segments[1], pageKey } : null;
  }
  return null;
}

async function loadVisibleSlRefs(
  semanticLayerService: SemanticLayerService,
  connectionIds: string[],
): Promise<{ connections: ConnectionSlRefs[]; warnings: string[] }> {
  const connections: ConnectionSlRefs[] = [];
  const warnings: string[] = [];
  for (const connectionId of connectionIds) {
    try {
      const connection = await loadConnectionSlRefs(semanticLayerService, connectionId);
      connections.push(connection);
      if (connection.unloadedSources.length > 0) {
        warnings.push(`Kept wiki sl_refs that may name sources of connection ${connectionId} that did not load.`);
      }
    } catch (error) {
      connections.push({ connectionId, refs: new Set(), unloadedSources: [null] });
      warnings.push(
        `Skipped wiki sl_refs repair for connection ${connectionId}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return { connections, warnings };
}

function uniqueStringArray(value: string[] | undefined): string[] {
  return [...new Set((value ?? []).filter((entry) => typeof entry === 'string' && entry.trim().length > 0))];
}

export async function repairWikiSlRefs(input: {
  wikiService: KnowledgeWikiService;
  semanticLayerService: SemanticLayerService;
  configService: KtxFileStorePort;
  connectionIds: string[];
  deferGlobalPageKeys?: string[];
}): Promise<WikiSlRefRepairResult> {
  const { connections, warnings } = await loadVisibleSlRefs(input.semanticLayerService, input.connectionIds);
  const listFiles =
    typeof input.configService.listFiles === 'function'
      ? input.configService.listFiles.bind(input.configService)
      : null;
  if (!listFiles) {
    return {
      repairs: [],
      warnings: [...warnings, 'Skipped wiki sl_refs repair: config service cannot list wiki files.'],
    };
  }
  const listed = await listFiles('wiki', true);
  const repairs: WikiSlRefRepair[] = [];
  const deferredGlobalPageKeys = new Set(input.deferGlobalPageKeys ?? []);

  for (const file of listed.files.sort()) {
    const parsedPath = parseKnowledgeFilePath(file);
    if (!parsedPath) {
      continue;
    }
    if (parsedPath.scope === 'GLOBAL' && deferredGlobalPageKeys.has(parsedPath.pageKey)) {
      continue;
    }
    const page = await input.wikiService.readPage(parsedPath.scope, parsedPath.scopeId, parsedPath.pageKey);
    const refs = uniqueStringArray(page?.frontmatter.sl_refs);
    if (!page || refs.length === 0) {
      continue;
    }
    const keptRefs = refs.filter((ref) => !isStaleSlRef(ref, connections));
    const removedRefs = refs.filter((ref) => isStaleSlRef(ref, connections));
    if (removedRefs.length === 0) {
      continue;
    }

    const frontmatter: WikiFrontmatter = {
      ...page.frontmatter,
      sl_refs: keptRefs,
    };
    await input.wikiService.writePage(
      parsedPath.scope,
      parsedPath.scopeId,
      parsedPath.pageKey,
      frontmatter,
      page.content,
      SYSTEM_AUTHOR,
      SYSTEM_EMAIL,
      `Repair semantic-layer refs: ${parsedPath.pageKey}`,
    );
    repairs.push({ ...parsedPath, removedRefs });
  }

  return {
    repairs,
    warnings: [
      ...warnings,
      ...repairs.map(
        (repair) =>
          `Removed invalid sl_refs from ${repair.pageKey}: ${repair.removedRefs.join(', ')}`,
      ),
    ],
  };
}
