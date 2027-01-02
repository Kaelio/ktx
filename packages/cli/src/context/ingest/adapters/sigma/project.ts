import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import type { SemanticLayerService } from '../../../../context/sl/semantic-layer.service.js';
import type { SemanticLayerSource } from '../../../../context/sl/types.js';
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

/**
 * The warehouse column that a Sigma column shows, or null if it is calculated.
 *
 * Sigma keeps the warehouse name in the id (`inode-4exq8bs/ORDER_NUMBER`) and a display
 * name in the formula (`[ORDERS/Order Number]`). Columns added through Sigma's API can
 * have any id, so their name is derived from the formula.
 */
function warehouseColumnName(col: SpecColumn, table: string): string | null {
  const [, prefix, displayName] = /^\[(?:([^\]/]+)\/)?([^\]]+)\]$/.exec(col.formula?.trim() ?? '') ?? [];
  if (!displayName) return null;
  const physicalName = /^inode-[^/]+\/(.+)$/.exec(col.id)?.[1];
  if (physicalName) return physicalName;
  return prefix && slugify(prefix) === slugify(table) ? slugify(displayName) : null;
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

/** Columns of the source: under their warehouse name, or under the name given in Sigma with that one as `expr`. */
function buildColumns(
  columns: SpecColumn[],
  table: string,
  scanned: SemanticLayerSource | null,
): { columns: SlColumn[]; missing: string[] } {
  const scannedByName = new Map(scanned?.columns.map((column) => [slugify(column.name), column]));
  const shown = columns.flatMap((col) => {
    const warehouseName = col.hidden ? null : warehouseColumnName(col, table);
    return warehouseName ? [{ col, warehouseName }] : [];
  });
  const warehouseNames = new Set([...scannedByName.keys(), ...shown.map(({ warehouseName }) => slugify(warehouseName))]);

  const result = new Map<string, SlColumn>();
  const missing: string[] = [];
  for (const { col, warehouseName } of shown) {
    const match =
      scanned?.columns.find((column) => column.name === warehouseName) ?? scannedByName.get(slugify(warehouseName));
    if (scanned && !match) {
      missing.push(warehouseName);
      continue;
    }
    const name = match?.name ?? warehouseName;
    const expr = match?.expr ?? name;
    const sigmaName = slugify(col.name ?? '');
    // A name that another warehouse column has would be read as that column.
    const renamed = sigmaName !== '' && !warehouseNames.has(sigmaName) && (match?.expr || /^\w+$/.test(name));
    const column: SlColumn = {
      name: renamed ? sigmaName : name,
      type: match?.type ?? inferColumnType(col),
      ...(renamed || match?.expr ? { expr } : {}),
      ...(col.description ? { descriptions: { user: col.description } } : {}),
    };
    if (!result.has(column.name)) result.set(column.name, column);
  }
  return { columns: [...result.values()], missing };
}

/** The grain of the scanned table. Its columns that Sigma doesn't show are added as hidden. */
function applyGrain(columns: SlColumn[], scanned: SemanticLayerSource | null): string[] {
  if (!scanned) return columns.map((column) => column.name);
  return scanned.grain.map((name) => {
    const scannedColumn = scanned.columns.find((column) => column.name === name);
    const reads = scannedColumn?.expr ?? name;
    const shown = columns.find((column) => (column.expr ?? column.name) === reads);
    if (shown) return shown.name;
    columns.push({
      name,
      type: scannedColumn?.type ?? 'string',
      visibility: 'hidden',
      ...(scannedColumn?.expr ? { expr: scannedColumn.expr } : {}),
    });
    return name;
  });
}

function sourceNameFor(dataModelName: string, elementName: string | undefined, elementId: string): string {
  const modelSlug = slugify(dataModelName || elementId);
  const elemSlug = elementName ? slugify(elementName) : '';
  return elemSlug && elemSlug !== modelSlug ? `${modelSlug}_${elemSlug}` : modelSlug;
}

type SlWriter = Pick<SemanticLayerService, 'findManifestEntryByTableRef' | 'writeSource'>;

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
          const scanned = await svc.findManifestEntryByTableRef(targetConnectionId, table);
          const tableName = warehouseSource.data.path.at(-1) ?? table;
          const { columns, missing } = buildColumns(element.columns ?? [], tableName, scanned);
          const label = `"${stagedFile.name}" / "${element.name ?? element.id}"`;
          if (missing.length > 0) {
            warnings.push(`${label}: left out columns that ${table} doesn't have: ${missing.join(', ')}.`);
          }
          if (columns.length === 0) {
            warnings.push(`Skipping SL source for ${label}: it shows no columns of ${table}.`);
            continue;
          }
          const grain = applyGrain(columns, scanned);
          const source: SemanticLayerSource = {
            name: sourceName,
            table: scanned?.table ?? table,
            grain,
            columns,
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
