import type { SemanticLayerService } from '../../../../context/sl/semantic-layer.service.js';
import type { SemanticLayerSource } from '../../../../context/sl/types.js';
import { addTouchedSlSource, createTouchedSlSources, listTouchedSlSources, type TouchedSlSource } from '../../../../context/tools/touched-sl-sources.js';
import { findScannedTable } from '../../scanned-table.js';
import { type CrossModelMetric, crossModelInput, type MetricFlowParseResult } from './deep-parse.js';
import {
  buildMetricflowJoinsForModel,
  buildMetricflowSemanticModelSource,
  filterValidMetricflowRelationships,
  findMatchingMetricflowTable,
  getMetricflowAvailableColumnNames,
  mergeMetricflowSemanticModels,
  resolveMetricflowSemanticModelSourceName,
  useScannedTimeColumns,
  type MetricflowHostTable,
  type MetricflowSemanticModelImportContext,
} from './semantic-models.js';

export interface MetricFlowImportResult {
  sourcesCreated: number;
  sourcesUpdated: number;
  sourcesSkipped: number;
  relationshipsImported: number;
  warnings: string[];
  errors: string[];
  touchedSources: TouchedSlSource[];
}

type MetricflowSemanticLayerWriter = Pick<
  SemanticLayerService,
  | 'findManifestEntryByTableRef'
  | 'getManifestEntry'
  | 'isManifestBacked'
  | 'loadAllSources'
  | 'loadSource'
  | 'manifestQuoterFor'
  | 'writeSource'
>;

type MetricflowSemanticLayerService = MetricflowSemanticLayerWriter & {
  forWorktree(workdir: string): MetricflowSemanticLayerWriter;
};

export interface ImportMetricflowSemanticModelsDeps {
  semanticLayerService: MetricflowSemanticLayerService;
}

const DBT_METRICFLOW_AUTHOR = {
  name: 'dbt MetricFlow',
  email: ['system@kae', 'lio.dev'].join(''),
} as const;

export interface ImportMetricflowSemanticModelsInput {
  connectionId: string;
  parseResult: MetricFlowParseResult;
  targetSchema?: string | null;
  hostTables: MetricflowHostTable[];
  workdir?: string;
}

export async function importMetricflowSemanticModels(
  deps: ImportMetricflowSemanticModelsDeps,
  input: ImportMetricflowSemanticModelsInput,
): Promise<MetricFlowImportResult> {
  const semanticLayerService = input.workdir
    ? deps.semanticLayerService.forWorktree(input.workdir)
    : deps.semanticLayerService;
  const warnings = [...input.parseResult.warnings];
  const errors: string[] = [];
  const touched = createTouchedSlSources();
  let sourcesCreated = 0;
  let sourcesUpdated = 0;
  let sourcesSkipped = 0;

  const preexistingSources = (await semanticLayerService.loadAllSources(input.connectionId)).sources;
  const preexistingSourceNames = new Set(preexistingSources.map((source) => source.name));
  // Semantic models of one table share a source, so they share its context.
  const contextBySourceName = new Map<string, MetricflowSemanticModelImportContext>();
  const contextByModelName = new Map<string, MetricflowSemanticModelImportContext>();
  const sourceNameByModelRef = new Map<string, string>();
  const sourceNameByManifestName = new Map<string, string>();
  const availableColumnNamesByModelRef = new Map<string, Set<string>>();

  for (const semanticModel of input.parseResult.semanticModels) {
    const matchedTable = findMatchingMetricflowTable(semanticModel.modelRef, input.hostTables, input.targetSchema);
    const renamedSource = await findRenamedManifestSource(semanticLayerService, input.connectionId, matchedTable);
    const sourceName = renamedSource?.name ?? resolveMetricflowSemanticModelSourceName(semanticModel, matchedTable);
    sourceNameByModelRef.set(semanticModel.modelRef, sourceName);
    if (matchedTable) {
      sourceNameByManifestName.set(renamedSource?.name ?? matchedTable.name, sourceName);
    }
    const manifestSource =
      renamedSource ?? (await resolveManifestSource(semanticLayerService, input.connectionId, sourceName, matchedTable));
    const { model, skipped } = manifestSource
      ? useScannedTimeColumns(semanticModel, manifestSource.columns)
      : { model: semanticModel, skipped: new Map<string, string>() };
    for (const [name, reason] of skipped) {
      // The parser adds measures with double underscores, which are part of another metric.
      if (!name.includes('__')) {
        warnings.push(`Metric '${name}': ${reason}, skipped`);
      }
    }
    const shared = contextBySourceName.get(sourceName);
    const context = shared ?? { model, matchedTable, sourceName, manifestSource };
    if (shared) {
      shared.model = mergeMetricflowSemanticModels(shared.model, model);
    }
    contextBySourceName.set(sourceName, context);
    contextByModelName.set(model.name, context);
  }

  const modelContexts = [...contextBySourceName.values()];
  for (const context of modelContexts) {
    availableColumnNamesByModelRef.set(context.model.modelRef, getMetricflowAvailableColumnNames(context));
  }
  // A table can also be named in two ways, such as `ref('orders')` and `analytics.orders`.
  const sharedModelRef = (modelRef: string) =>
    contextBySourceName.get(sourceNameByModelRef.get(modelRef) ?? '')?.model.modelRef ?? modelRef;
  const validRelationships = filterValidMetricflowRelationships(
    input.parseResult.relationships
      .map((relationship) => ({
        ...relationship,
        fromTable: sharedModelRef(relationship.fromTable),
        toTable: sharedModelRef(relationship.toTable),
      }))
      .filter((relationship) => relationship.fromTable !== relationship.toTable),
    availableColumnNamesByModelRef,
  );
  if (input.parseResult.crossModelMetrics.length > 0) {
    const joins = [
      ...preexistingSources.flatMap((source) =>
        source.joins.map((join) => [source.name, join.to].map((name) => sourceNameByManifestName.get(name) ?? name)),
      ),
      ...modelContexts.flatMap((context) =>
        buildMetricflowJoinsForModel(context.model, validRelationships, sourceNameByModelRef).map((join) => [
          context.sourceName,
          join.to,
        ]),
      ),
    ];
    warnings.push(
      ...addCrossModelMetrics({
        metrics: input.parseResult.crossModelMetrics,
        contextByModelName,
        joins,
        quoter: await semanticLayerService.manifestQuoterFor(input.connectionId),
      }),
    );
  }

  const availableTargetModelRefs = new Set(
    modelContexts
      .filter(
        (context) =>
          preexistingSourceNames.has(context.sourceName) || context.manifestSource?.name === context.sourceName,
      )
      .map((context) => context.model.modelRef),
  );
  const successfulModelContexts: MetricflowSemanticModelImportContext[] = [];

  for (const context of modelContexts) {
    try {
      const joins = buildMetricflowJoinsForModel(context.model, validRelationships, sourceNameByModelRef);
      const source = buildMetricflowSemanticModelSource(context, joins, sourceNameByManifestName);
      const existing =
        preexistingSourceNames.has(context.sourceName) ||
        context.manifestSource?.name === context.sourceName ||
        Boolean(await semanticLayerService.loadSource(input.connectionId, context.sourceName));

      await semanticLayerService.writeSource(
        input.connectionId,
        source as SemanticLayerSource,
        DBT_METRICFLOW_AUTHOR.name,
        DBT_METRICFLOW_AUTHOR.email,
        `dbt MetricFlow sync: ${existing ? 'update' : 'create'} source ${context.sourceName}`,
        { skipValidation: true },
      );

      if (existing) {
        sourcesUpdated++;
      } else {
        sourcesCreated++;
      }
      availableTargetModelRefs.add(context.model.modelRef);
      successfulModelContexts.push(context);
      addTouchedSlSource(touched, input.connectionId, context.sourceName);
    } catch (error) {
      errors.push(
        `Failed to import semantic model '${context.model.name}': ${error instanceof Error ? error.message : String(error)}`,
      );
      sourcesSkipped++;
    }
  }

  if (successfulModelContexts.length > 0) {
    try {
      await repairSourcesAfterPartialImportFailures({
        semanticLayerService,
        connectionId: input.connectionId,
        contexts: successfulModelContexts,
        relationships: validRelationships,
        sourceNameByModelRef,
        sourceNameByManifestName,
        availableTargetModelRefs,
        touched,
      });
    } catch (error) {
      errors.push(
        `Failed to repair semantic-model joins after partial import: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  const relationshipsImported = successfulModelContexts.reduce((count, context) => {
    return (
      count +
      buildMetricflowJoinsForModel(context.model, validRelationships, sourceNameByModelRef, availableTargetModelRefs)
        .length
    );
  }, 0);

  return {
    sourcesCreated,
    sourcesUpdated,
    sourcesSkipped,
    relationshipsImported,
    warnings,
    errors,
    touchedSources: listTouchedSlSources(touched),
  };
}

/**
 * Add the metrics whose inputs span semantic models to the model of their first input. An input of
 * another model goes by `source.measure`. Without joins between the sources, ktx can't query them
 * together, so such a metric is left out, like one with an input that is. Returns the warnings.
 */
function addCrossModelMetrics({
  metrics,
  contextByModelName,
  joins,
  quoter,
}: {
  metrics: CrossModelMetric[];
  contextByModelName: Map<string, MetricflowSemanticModelImportContext>;
  joins: string[][];
  quoter: Awaited<ReturnType<SemanticLayerService['manifestQuoterFor']>>;
}): string[] {
  const warnings: string[] = [];
  const skipped = new Set<string>();
  const quote = (name: string) => (/^\w+$/.test(name) ? name : (quoter?.quote(name) ?? name));

  for (const metric of metrics) {
    const inputs = metric.inputs.flatMap(({ model, measure }) => {
      const context = contextByModelName.get(model);
      return context ? [{ context, measure }] : [];
    });
    const [owner] = inputs;
    const skippedInput = metric.inputs.find(({ measure }) => skipped.has(measure))?.measure;
    let reason: string | undefined;
    if (skippedInput) {
      reason = `it uses '${skippedInput}', which is not supported`;
    } else if (!owner || !areConnected(new Set(inputs.map(({ context }) => context.sourceName)), joins)) {
      const names = inputs.map(({ context, measure }) => `${context.sourceName}.${measure}`).join(', ');
      reason = `its inputs are in sources that no join connects (${names})`;
    }

    if (reason || !owner) {
      skipped.add(metric.name);
      warnings.push(`Metric '${metric.name}': ${reason}, skipped`);
      for (const { model, measure } of metric.ownMeasures) {
        const context = contextByModelName.get(model);
        if (context) {
          context.model = { ...context.model, measures: context.model.measures.filter(({ name }) => name !== measure) };
        }
      }
      continue;
    }

    const names = new Map(
      inputs.map(({ context, measure }, i) => [
        crossModelInput(i),
        context === owner.context ? measure : `${quote(context.sourceName)}.${measure}`,
      ]),
    );
    const { model } = owner.context;
    owner.context.model = {
      ...model,
      measures: [
        ...model.measures.filter(({ name }) => name !== metric.name),
        {
          type: 'derived',
          name: metric.name,
          expr: metric.expr.replace(/\w+/g, (word) => names.get(word) ?? word),
          description: metric.description,
        },
      ],
    };
  }
  return warnings;
}

/** Whether joins lead from each source to each other one. */
function areConnected(sources: Set<string>, joins: string[][]): boolean {
  const reached = new Set([...sources].slice(0, 1));
  for (const name of reached) { // grows while it is read
    for (const join of joins) {
      if (join.includes(name)) {
        join.forEach((end) => reached.add(end));
      }
    }
  }
  return [...sources].every((name) => reached.has(name));
}

/** A table that shares its name with one in another schema has a source with another name than the table. */
async function findRenamedManifestSource(
  semanticLayerService: MetricflowSemanticLayerWriter,
  connectionId: string,
  matchedTable: MetricflowHostTable | undefined,
) {
  if (!matchedTable?.db) {
    return null;
  }
  const source = await findScannedTable(semanticLayerService, connectionId, matchedTable);
  return source && source.name.toLowerCase() !== matchedTable.name.toLowerCase() ? source : null;
}

async function resolveManifestSource(
  semanticLayerService: MetricflowSemanticLayerWriter,
  connectionId: string,
  sourceName: string,
  matchedTable: MetricflowHostTable | undefined,
) {
  if (await semanticLayerService.isManifestBacked(connectionId, sourceName)) {
    return semanticLayerService.getManifestEntry(connectionId, sourceName);
  }

  const matchedTableName = matchedTable?.name;
  if (!matchedTableName || matchedTableName === sourceName) {
    return null;
  }
  if (await semanticLayerService.isManifestBacked(connectionId, matchedTableName)) {
    return semanticLayerService.getManifestEntry(connectionId, matchedTableName);
  }
  return null;
}

async function repairSourcesAfterPartialImportFailures(input: {
  semanticLayerService: MetricflowSemanticLayerWriter;
  connectionId: string;
  contexts: MetricflowSemanticModelImportContext[];
  relationships: Parameters<typeof buildMetricflowJoinsForModel>[1];
  sourceNameByModelRef: Map<string, string>;
  sourceNameByManifestName: Map<string, string>;
  availableTargetModelRefs: Set<string>;
  touched: ReturnType<typeof createTouchedSlSources>;
}): Promise<void> {
  for (const context of input.contexts) {
    const fullJoins = buildMetricflowJoinsForModel(context.model, input.relationships, input.sourceNameByModelRef);
    const repairedJoins = buildMetricflowJoinsForModel(
      context.model,
      input.relationships,
      input.sourceNameByModelRef,
      input.availableTargetModelRefs,
    );
    if (fullJoins.length === repairedJoins.length) {
      continue;
    }
    const repairedSource = buildMetricflowSemanticModelSource(
      context,
      repairedJoins,
      input.sourceNameByManifestName,
    );
    await input.semanticLayerService.writeSource(
      input.connectionId,
      repairedSource as SemanticLayerSource,
      DBT_METRICFLOW_AUTHOR.name,
      DBT_METRICFLOW_AUTHOR.email,
      `dbt MetricFlow sync: repair source ${context.sourceName} after partial import`,
      { skipValidation: true },
    );
    addTouchedSlSource(input.touched, input.connectionId, context.sourceName);
  }
}
