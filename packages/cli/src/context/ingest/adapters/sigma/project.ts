import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import type { SemanticLayerService } from '../../../../context/sl/semantic-layer.service.js';
import type { SemanticLayerSource } from '../../../../context/sl/types.js';
import { findScannedTable } from '../../scanned-table.js';
import type { DeterministicProjectionContext, ProjectionResult } from '../../types.js';
import { sigmaProjectionConfigSchema, stagedDataModelFileSchema, STAGED_FILES } from './types.js';

async function readProjectionConfig(stagedDir: string): Promise<Record<string, string>> {
  try {
    const body = await readFile(join(stagedDir, STAGED_FILES.projectionConfig), 'utf-8');
    return sigmaProjectionConfigSchema.parse(JSON.parse(body)).connectionMappings;
  } catch {
    return {};
  }
}

const SIGMA_AUTHOR = { name: 'Sigma', email: 'system@kaelio.dev' } as const;

// Best-effort schema for the raw spec blob stored in staged data model files.
const warehouseTableSourceSchema = z.object({
  kind: z.literal('warehouse-table'),
  connectionId: z.string(),
  path: z.array(z.string()),
});

const specColumnSchema = z
  .object({
    id: z.string(),
    formula: z.string().optional(),
    name: z.string().optional(),
    hidden: z.boolean().optional(),
    description: z.string().optional(),
    format: z.object({ kind: z.string() }).passthrough().optional(),
  })
  .passthrough();

const specElementSchema = z
  .object({
    id: z.string(),
    kind: z.string().optional(),
    name: z.string().optional(),
    hidden: z.boolean().optional(),
    source: z.object({ kind: z.string() }).passthrough().optional(),
    columns: z.array(specColumnSchema).optional(),
  })
  .passthrough();

const specPageSchema = z
  .object({
    id: z.string(),
    name: z.string().optional(),
    elements: z.array(specElementSchema).optional(),
  })
  .passthrough();

const sigmaSpecSchema = z
  .object({
    name: z.string().optional(),
    pages: z.array(specPageSchema).optional(),
  })
  .passthrough();

type SpecColumn = z.infer<typeof specColumnSchema>;

type SlColumn = SemanticLayerSource['columns'][number];

type IdentifierQuoter = Awaited<ReturnType<SemanticLayerService['manifestQuoterFor']>>;

/**
 * The warehouse column that a Sigma column shows, or null if it is calculated.
 *
 * Sigma keeps the warehouse name in the id (`inode-4exq8bs/ORDER_NUMBER`) and a display
 * name in the formula (`[ORDERS/Order Number]`). Columns added through Sigma's API can
 * have any id, so their name is derived from the formula and may not be exact.
 */
function warehouseColumn(col: SpecColumn, table: string): { name: string; isExact: boolean } | null {
  const [, prefix, displayName] = /^\[(?:([^\]/]+)\/)?([^\]]+)\]$/.exec(col.formula?.trim() ?? '') ?? [];
  if (!displayName) return null;
  const exactName = /^inode-[^/]+\/(.+)$/.exec(col.id)?.[1];
  if (exactName) return { name: exactName, isExact: true };
  const isFromTable = prefix !== undefined && slugify(prefix) === slugify(table);
  return isFromTable ? { name: slugify(displayName), isExact: false } : null;
}

function slugify(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

function inferColumnType(col: SpecColumn): string {
  const kind = col.format?.kind;
  if (kind === 'datetime' || kind === 'date') return 'time';
  if (kind === 'number' || kind === 'currency' || kind === 'percent') return 'number';
  return 'string';
}

interface ImportedColumn {
  /** Name in the warehouse, or in the scan if there is one. */
  warehouseName: string;
  column: SlColumn;
}

/**
 * The columns that show a warehouse column, those that Sigma hides last. A renamed column
 * has the name given in Sigma, and reads the warehouse column through its `expr`.
 */
function importColumns(
  specColumns: SpecColumn[],
  table: string,
  scanned: SemanticLayerSource | null,
  quoter: IdentifierQuoter,
): { imported: ImportedColumn[]; missing: string[] } {
  const scannedByName = new Map(scanned?.columns.map((column) => [slugify(column.name), column]));
  const shown = specColumns.flatMap((col) => {
    const warehouse = warehouseColumn(col, table);
    return warehouse ? [{ col, warehouse }] : [];
  });
  shown.sort((a, b) => Number(a.col.hidden ?? false) - Number(b.col.hidden ?? false));
  const warehouseNames = new Set([...scannedByName.keys(), ...shown.map(({ warehouse }) => slugify(warehouse.name))]);

  const imported = new Map<string, ImportedColumn>();
  const missing: string[] = [];
  for (const { col, warehouse } of shown) {
    const match =
      scanned?.columns.find((column) => column.name === warehouse.name) ?? scannedByName.get(slugify(warehouse.name));
    if (scanned && !match) {
      if (!col.hidden) missing.push(warehouse.name);
      continue;
    }
    const warehouseName = match?.name ?? warehouse.name;
    // Quoted, because the name can be a reserved word. That needs the exact name.
    const quotedName = match?.expr ?? (match || warehouse.isExact ? quoter?.quote(warehouseName) : undefined);
    const sigmaName = slugify(col.name ?? '');
    // A name that another warehouse column has would be read as that column.
    const isRenamed = !col.hidden && sigmaName !== '' && !warehouseNames.has(sigmaName) && quotedName !== undefined;
    const expr = isRenamed ? quotedName : match?.expr;
    const column: SlColumn = {
      name: isRenamed ? sigmaName : warehouseName,
      type: match?.type ?? inferColumnType(col),
      ...(col.hidden ? { visibility: 'hidden' } : {}),
      ...(expr ? { expr } : {}),
      ...(col.description ? { descriptions: { user: col.description } } : {}),
    };
    if (!imported.has(column.name)) imported.set(column.name, { warehouseName, column });
  }
  return { imported: [...imported.values()], missing };
}

/**
 * The grain of the scanned table, or else every column. Columns of the grain that Sigma
 * doesn't show are added as hidden.
 */
function withGrain(
  imported: ImportedColumn[],
  scanned: SemanticLayerSource | null,
): Pick<SemanticLayerSource, 'columns' | 'grain'> {
  if (!scanned) {
    const columns = imported.map(({ column }) => column);
    return { columns, grain: columns.map((column) => column.name) };
  }
  const columns = imported.filter(({ column }) => column.visibility !== 'hidden').map(({ column }) => column);
  const grain = scanned.grain.map((name) => {
    const shown = imported.find((candidate) => candidate.warehouseName === name)?.column;
    if (shown && shown.visibility !== 'hidden') return shown.name;
    const { type = 'string', expr } = scanned.columns.find((column) => column.name === name) ?? {};
    columns.push({ ...(shown ?? { name, type, ...(expr ? { expr } : {}) }), visibility: 'hidden' });
    return name;
  });
  return { columns, grain };
}

function sourceNameFor(dataModelName: string, elementName: string | undefined, elementId: string): string {
  const modelSlug = slugify(dataModelName || elementId);
  const elemSlug = elementName ? slugify(elementName) : '';
  return elemSlug && elemSlug !== modelSlug ? `${modelSlug}_${elemSlug}` : modelSlug;
}

type SlWriter = Pick<SemanticLayerService, 'findManifestEntryByTableRef' | 'manifestQuoterFor' | 'writeSource'>;

type SlService = SlWriter & {
  forWorktree(workdir: string): SlWriter;
};

/** @internal */
export async function projectSigmaDataModels(
  ctx: DeterministicProjectionContext,
  slService: SlService,
): Promise<ProjectionResult> {
  const svc = ctx.workdir ? slService.forWorktree(ctx.workdir) : slService;
  const warnings: string[] = [];
  const errors: string[] = [];
  const touchedSources: Array<{ connectionId: string; sourceName: string }> = [];

  const connectionMappings = await readProjectionConfig(ctx.stagedDir);

  const dmDir = join(ctx.stagedDir, STAGED_FILES.dataModelsDir);
  let entries: string[];
  try {
    entries = await readdir(dmDir);
  } catch {
    return { warnings, errors, touchedSources, changedWikiPageKeys: [] };
  }

  for (const entry of entries) {
    if (!entry.endsWith('.json')) continue;

    let stagedFile: z.infer<typeof stagedDataModelFileSchema>;
    try {
      const body = await readFile(join(dmDir, entry), 'utf-8');
      stagedFile = stagedDataModelFileSchema.parse(JSON.parse(body));
    } catch {
      warnings.push(`Skipping malformed staged file: ${entry}`);
      continue;
    }

    if (!stagedFile.spec) continue;

    let spec: z.infer<typeof sigmaSpecSchema>;
    try {
      spec = sigmaSpecSchema.parse(stagedFile.spec);
    } catch {
      warnings.push(`Skipping unparseable spec for data model "${stagedFile.name}"`);
      continue;
    }

    for (const page of spec.pages ?? []) {
      for (const element of page.elements ?? []) {
        if (element.hidden) continue;

        const warehouseSource = warehouseTableSourceSchema.safeParse(element.source);
        if (!warehouseSource.success) continue;

        const table = warehouseSource.data.path.join('.');
        const sourceName = sourceNameFor(stagedFile.name, element.name, element.id);
        if (!table || !sourceName) continue;

        // Only write SL sources for elements whose Sigma connection is mapped to a warehouse connection.
        // Writing under an unmapped connection produces gate failures because the Sigma connection
        // is not a warehouse connection and cannot be validated.
        const targetConnectionId = connectionMappings[warehouseSource.data.connectionId];
        if (!targetConnectionId) {
          warnings.push(
            `Skipping SL source for "${stagedFile.name}" / "${element.name ?? element.id}": ` +
              `no connectionMappings entry for Sigma connection ${warehouseSource.data.connectionId}. ` +
              `Add a connectionMappings entry in ktx.yaml to enable SL projection for this element.`,
          );
          continue;
        }

        try {
          const path = warehouseSource.data.path;
          const tableName = path.at(-1) ?? table;
          const scanned = await findScannedTable(svc, targetConnectionId, {
            name: tableName,
            db: path.at(-2) ?? null,
            catalog: path.slice(0, -2).join('.') || null,
          });
          const quoter = await svc.manifestQuoterFor(targetConnectionId);
          const { imported, missing } = importColumns(element.columns ?? [], tableName, scanned, quoter);
          const label = `"${stagedFile.name}" / "${element.name ?? element.id}"`;
          if (missing.length > 0) {
            warnings.push(`${label}: left out columns that ${table} doesn't have: ${missing.join(', ')}.`);
          }
          if (imported.every(({ column }) => column.visibility === 'hidden')) {
            warnings.push(`Skipping SL source for ${label}: it shows no columns of ${table}.`);
            continue;
          }
          const source: SemanticLayerSource = {
            name: sourceName,
            table: scanned?.table ?? table,
            ...withGrain(imported, scanned),
            joins: [],
            measures: [],
            ...(stagedFile.name ? { descriptions: { user: stagedFile.name } } : {}),
          };
          const result = await svc.writeSource(
            targetConnectionId,
            source,
            SIGMA_AUTHOR.name,
            SIGMA_AUTHOR.email,
            `Sigma: import data model "${stagedFile.name}"`,
          );
          touchedSources.push({ connectionId: targetConnectionId, sourceName: source.name });
          warnings.push(...result.warnings);
        } catch (err) {
          errors.push(`Failed to write source "${sourceName}": ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
  }

  return { warnings, errors, touchedSources, changedWikiPageKeys: [] };
}
