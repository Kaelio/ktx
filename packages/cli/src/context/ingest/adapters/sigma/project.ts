import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import type { SemanticLayerService } from '../../../../context/sl/semantic-layer.service.js';
import type { SemanticLayerSource } from '../../../../context/sl/types.js';
import { findScannedTable } from '../../scanned-table.js';
import type { DeterministicProjectionContext, ProjectionResult } from '../../types.js';
import { measuresFor } from './metrics.js';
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

const specRelationshipSchema = z.object({
  name: z.string().optional(),
  targetElementId: z.string(),
  keys: z.array(z.object({ sourceColumnId: z.string(), targetColumnId: z.string() })).min(1),
});

const specMetricSchema = z.object({
  name: z.string().optional(),
  formula: z.string(),
  description: z.string().optional(),
});

const disabledFilterSchema = z.object({ state: z.literal('disabled') });

const specElementSchema = z
  .object({
    id: z.string(),
    kind: z.string().optional(),
    name: z.string().optional(),
    hidden: z.boolean().optional(),
    source: z.object({ kind: z.string() }).passthrough().optional(),
    columns: z.array(specColumnSchema).optional(),
    relationships: z.array(z.unknown()).optional(),
    metrics: z.array(z.unknown()).optional(),
    filters: z.array(z.unknown()).optional(),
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

type SpecElement = z.infer<typeof specElementSchema>;

type SlColumn = SemanticLayerSource['columns'][number];

type IdentifierQuoter = Awaited<ReturnType<SemanticLayerService['manifestQuoterFor']>>;

/** The parts of a formula that only names a column, such as `[ORDERS/Order Number]`. */
function warehouseReference(col: SpecColumn): { prefix?: string; displayName: string } | null {
  const [, prefix, displayName] = /^\[(?:([^\]/]+)\/)?([^\]]+)\]$/.exec(col.formula?.trim() ?? '') ?? [];
  return displayName ? { displayName, ...(prefix === undefined ? {} : { prefix }) } : null;
}

/**
 * The warehouse column that a Sigma column shows, or null if it is calculated.
 *
 * Sigma keeps the warehouse name in the id (`inode-4exq8bs/ORDER_NUMBER`) and a display
 * name in the formula (`[ORDERS/Order Number]`). Columns added through Sigma's API can
 * have any id, so their name is derived from the formula and may not be exact.
 */
function warehouseColumn(col: SpecColumn, table: string): { name: string; isExact: boolean } | null {
  const reference = warehouseReference(col);
  if (!reference) return null;
  const { prefix, displayName } = reference;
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
): { imported: ImportedColumn[]; byId: Map<string, ImportedColumn>; missing: string[] } {
  const scannedByName = new Map(scanned?.columns.map((column) => [slugify(column.name), column]));
  const shown = specColumns.flatMap((col) => {
    const warehouse = warehouseColumn(col, table);
    return warehouse ? [{ col, warehouse }] : [];
  });
  shown.sort((a, b) => Number(a.col.hidden ?? false) - Number(b.col.hidden ?? false));
  const warehouseNames = new Set([...scannedByName.keys(), ...shown.map(({ warehouse }) => slugify(warehouse.name))]);

  const imported = new Map<string, ImportedColumn>();
  const byId = new Map<string, ImportedColumn>();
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
    const importedColumn = imported.get(column.name) ?? { warehouseName, column };
    imported.set(column.name, importedColumn);
    byId.set(col.id, importedColumn);
  }
  return { imported: [...imported.values()], byId, missing };
}

/** A table of a data model that becomes a source. */
interface ImportedElement {
  element: SpecElement;
  label: string;
  connectionId: string;
  sourceName: string;
  table: string;
  scanned: SemanticLayerSource | null;
  quoter: IdentifierQuoter;
  columns: ImportedColumn[];
  columnsById: Map<string, ImportedColumn>;
  /** Columns that joins and measures read. They stay in the source if Sigma hides them. */
  usedColumns: Set<ImportedColumn>;
}

/**
 * The grain of the scanned table, or else every column. Columns that Sigma
 * doesn't show are added as hidden if the grain, a join or a measure needs them.
 */
function columnsAndGrain({
  columns: imported,
  scanned,
  usedColumns,
}: ImportedElement): Pick<SemanticLayerSource, 'columns' | 'grain'> {
  if (!scanned) {
    const columns = imported.map(({ column }) => column);
    return { columns, grain: columns.map((column) => column.name) };
  }
  const columns = imported
    .filter((candidate) => candidate.column.visibility !== 'hidden' || usedColumns.has(candidate))
    .map(({ column }) => column);
  const grain = scanned.grain.map((name) => {
    const shown = imported.find((candidate) => candidate.warehouseName === name)?.column;
    if (shown && columns.includes(shown)) return shown.name;
    const { type = 'string', expr } = scanned.columns.find((column) => column.name === name) ?? {};
    columns.push({ ...(shown ?? { name, type, ...(expr ? { expr } : {}) }), visibility: 'hidden' });
    return name;
  });
  return { columns, grain };
}

/** The measures of a table, from its metrics in Sigma. */
function measuresOf(source: ImportedElement): { measures: SemanticLayerSource['measures']; warnings: string[] } {
  const { metrics = [], filters = [], columns: specColumns = [] } = source.element;
  if (metrics.length === 0) return { measures: [], warnings: [] };
  if (filters.some((filter) => !disabledFilterSchema.safeParse(filter).success)) {
    // The source has all rows of the table, so its totals would be higher than in Sigma.
    return { measures: [], warnings: [`${source.label}: left out its metrics, because the table has a filter in Sigma.`] };
  }

  const warnings: string[] = [];
  const readable = metrics.flatMap((entry, index) => {
    const metric = specMetricSchema.safeParse(entry);
    if (metric.success) return [metric.data];
    warnings.push(`left out metric ${index + 1}, because it has no formula.`);
    return [];
  });
  const displayName = (col: SpecColumn) => col.name ?? warehouseReference(col)?.displayName;
  const tableName = source.table.split('.').at(-1) ?? '';
  const taken = new Set<string>();
  const { measures, warnings: metricWarnings } = measuresFor(readable, {
    // A name can't start with a digit in SQL, as in `2026 Sales`.
    nameFor: (name) => uniqueName(slugify(name).replace(/^(?=\d|$)/, 'metric_').replace(/_$/, ''), taken),
    findColumn: (path) => {
      const isNamed = (name: string | undefined) => name?.toLowerCase() === path.toLowerCase();
      const col =
        specColumns.find((candidate) => isNamed(displayName(candidate))) ??
        specColumns.find((candidate) => {
          const reference = warehouseReference(candidate);
          return reference && isNamed(`${reference.prefix ?? tableName}/${reference.displayName}`);
        });
      const imported = col && source.columnsById.get(col.id);
      if (imported) {
        source.usedColumns.add(imported);
        return {
          sql: quoteName(imported.column.name, source.quoter),
          // Without a scan it's a guess from the format.
          ...(source.scanned ? { type: imported.column.type } : {}),
        };
      }
      // One that names a warehouse column isn't in the scan. Others are calculated.
      const isMissing = col && warehouseReference(col)?.prefix !== undefined;
      return col?.formula && !isMissing ? { formula: col.formula } : undefined;
    },
  });
  warnings.push(...metricWarnings);
  return { measures, warnings: warnings.map((warning) => `${source.label}: ${warning}`) };
}

function quoteName(name: string, quoter: IdentifierQuoter): string {
  return /^[a-z_]\w*$/i.test(name) ? name : (quoter?.quote(name) ?? name);
}

/** An unnamed element goes by its table, as in Sigma. */
function sourceNameFor(dataModelName: string, element: SpecElement, tableName: string, taken: Set<string>): string {
  const modelSlug = slugify(dataModelName || element.id);
  const elemSlug = slugify(element.name || tableName);
  const base = elemSlug && elemSlug !== modelSlug ? `${modelSlug}_${elemSlug}` : modelSlug;
  return uniqueName(base, taken);
}

function uniqueName(base: string, taken: Set<string>): string {
  let name = base;
  for (let suffix = 2; taken.has(name); suffix += 1) {
    name = `${base}_${suffix}`;
  }
  taken.add(name);
  return name;
}

/**
 * The joins of a table, from its relationships in Sigma. Those go from the more detailed
 * table to one that has a single row per key, which is checked with the scan.
 */
function joinsFor(
  source: ImportedElement,
  elements: Map<string, ImportedElement>,
  takenNames: Set<string>,
): { joins: SemanticLayerSource['joins']; warnings: string[] } {
  const warnings: string[] = [];
  const resolved: Array<{ name: string; target: ImportedElement; keys: Array<[ImportedColumn, ImportedColumn]> }> = [];

  for (const [index, entry] of (source.element.relationships ?? []).entries()) {
    const relationship = specRelationshipSchema.safeParse(entry);
    const name = (relationship.success && relationship.data.name) || `relationship ${index + 1}`;
    const skip = (reason: string) => warnings.push(`${source.label}: left out the join "${name}", because ${reason}.`);
    if (!relationship.success) {
      skip('its target or keys are missing');
      continue;
    }
    const target = elements.get(relationship.data.targetElementId);
    if (!target) {
      skip("its target isn't imported");
      continue;
    }
    if (target.connectionId !== source.connectionId) {
      skip(`${target.table} is in another connection`);
      continue;
    }
    const keys = relationship.data.keys.flatMap(({ sourceColumnId, targetColumnId }) => {
      const from = source.columnsById.get(sourceColumnId);
      const to = target.columnsById.get(targetColumnId);
      return from && to ? [[from, to] as [ImportedColumn, ImportedColumn]] : [];
    });
    if (keys.length < relationship.data.keys.length) {
      skip("it compares a column that isn't a column of the warehouse table");
      continue;
    }
    if (!target.scanned) {
      skip(`${target.table} isn't scanned, so its key isn't known`);
      continue;
    }
    const targetKeys = new Set(keys.map(([, to]) => to.warehouseName));
    if (!target.scanned.grain.every((column) => targetKeys.has(column))) {
      const columns = [...targetKeys].join(', ');
      skip(`${columns} isn't the primary key of ${target.table} in the scan, so the join could repeat rows`);
      continue;
    }
    resolved.push({ name, target, keys });
  }

  const joins = resolved.map(({ name, target, keys }) => {
    for (const [from, to] of keys) {
      source.usedColumns.add(from);
      target.usedColumns.add(to);
    }
    // Two joins to one table, or a table joined to itself, need names to tell them apart.
    // All sources of a connection share their aliases, so it starts with the name of this one.
    const needsAlias = target === source || resolved.filter((other) => other.target === target).length > 1;
    const alias = needsAlias ? uniqueName(`${source.sourceName}_${slugify(name)}`, takenNames) : undefined;
    const quote = (identifier: string) => quoteName(identifier, source.quoter);
    const on = keys.map(
      ([from, to]) =>
        `${quote(source.sourceName)}.${quote(from.column.name)} = ` +
        `${quote(alias ?? target.sourceName)}.${quote(to.column.name)}`,
    );
    return {
      to: target.sourceName,
      on: on.join(' AND '),
      relationship: 'many_to_one',
      ...(alias ? { alias } : {}),
    };
  });
  return { joins, warnings };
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

    const elements = new Map<string, ImportedElement>();
    // The names of the sources and aliases of this data model.
    const takenNames = new Set<string>();
    for (const element of (spec.pages ?? []).flatMap((page) => page.elements ?? [])) {
      if (element.hidden) continue;

      const warehouseSource = warehouseTableSourceSchema.safeParse(element.source);
      if (!warehouseSource.success) continue;

      const { path, connectionId: sigmaConnectionId } = warehouseSource.data;
      const table = path.join('.');
      const tableName = path.at(-1);
      if (!tableName) continue;
      const label = `"${stagedFile.name}" / "${element.name ?? element.id}"`;

      // Only write SL sources for elements whose Sigma connection is mapped to a warehouse connection.
      // Writing under an unmapped connection produces gate failures because the Sigma connection
      // is not a warehouse connection and cannot be validated.
      const connectionId = connectionMappings[sigmaConnectionId];
      if (!connectionId) {
        warnings.push(
          `Skipping SL source for ${label}: ` +
            `no connectionMappings entry for Sigma connection ${sigmaConnectionId}. ` +
            `Add a connectionMappings entry in ktx.yaml to enable SL projection for this element.`,
        );
        continue;
      }

      try {
        const scanned = await findScannedTable(svc, connectionId, {
          name: tableName,
          db: path.at(-2) ?? null,
          catalog: path.slice(0, -2).join('.') || null,
        });
        const quoter = await svc.manifestQuoterFor(connectionId);
        const { imported, byId, missing } = importColumns(element.columns ?? [], tableName, scanned, quoter);
        if (missing.length > 0) {
          warnings.push(`${label}: left out columns that ${table} doesn't have: ${missing.join(', ')}.`);
        }
        if (imported.every(({ column }) => column.visibility === 'hidden')) {
          warnings.push(`Skipping SL source for ${label}: it shows no columns of ${table}.`);
          continue;
        }
        elements.set(element.id, {
          element,
          label,
          connectionId,
          sourceName: sourceNameFor(stagedFile.name, element, tableName, takenNames),
          table: scanned?.table ?? table,
          scanned,
          quoter,
          columns: imported,
          columnsById: byId,
          usedColumns: new Set(),
        });
      } catch (err) {
        errors.push(`Failed to import ${label}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    // Before any source is built, because a join can need a hidden column of its target.
    const joins = new Map([...elements.values()].map((element) => [element, joinsFor(element, elements, takenNames)]));
    for (const [element, { joins: elementJoins, warnings: joinWarnings }] of joins) {
      const { measures, warnings: metricWarnings } = measuresOf(element);
      warnings.push(...joinWarnings, ...metricWarnings);
      const source: SemanticLayerSource = {
        name: element.sourceName,
        table: element.table,
        ...columnsAndGrain(element),
        joins: elementJoins,
        measures,
        ...(stagedFile.name ? { descriptions: { user: stagedFile.name } } : {}),
      };
      try {
        const result = await svc.writeSource(
          element.connectionId,
          source,
          SIGMA_AUTHOR.name,
          SIGMA_AUTHOR.email,
          `Sigma: import data model "${stagedFile.name}"`,
        );
        touchedSources.push({ connectionId: element.connectionId, sourceName: source.name });
        warnings.push(...result.warnings);
      } catch (err) {
        errors.push(`Failed to write source "${source.name}": ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  return { warnings, errors, touchedSources, changedWikiPageKeys: [] };
}
