import { parse as parseYaml } from 'yaml';
import { noopLogger, type KtxLogger } from '../../../../context/core/config.js';

interface DimensionDefinition {
  name: string;
  column: string;
  type: string;
  label?: string;
  description?: string;
}

interface SimpleMeasureDefinition {
  type: 'simple';
  name: string;
  column: string;
  aggregation: 'sum' | 'count' | 'count_distinct' | 'avg' | 'min' | 'max' | 'median' | 'none';
  label?: string;
  description?: string;
  filter?: string;
}

type MeasureDefinition =
  | SimpleMeasureDefinition
  | {
      type: 'derived';
      name: string;
      expr: string;
      dependsOn?: string[];
      label?: string;
      description?: string;
      filter?: string;
    };

export interface ParsedMetricflowRelationship {
  fromTable: string;
  fromColumn: string;
  toTable: string;
  toColumn: string;
  fromSchema?: string;
  toSchema?: string;
  description?: string;
}

export interface MetricflowParseOptions {
  logger?: KtxLogger;
}

// ============ MetricFlow YAML Interfaces ============

interface MetricFlowYaml {
  semantic_models?: MetricFlowSemanticModel[];
  metrics?: MetricFlowMetric[];
}

interface MetricFlowSemanticModel {
  name: string;
  description?: string;
  model: string;
  primary_entity?: string;
  entities?: MetricFlowEntity[];
  dimensions?: MetricFlowDimension[];
  measures?: MetricFlowMeasure[];
  defaults?: { agg_time_dimension?: string };
  config?: Record<string, unknown>;
}

interface MetricFlowEntity {
  name: string;
  type: 'primary' | 'foreign' | 'unique' | 'natural';
  expr?: string;
  description?: string;
}

interface MetricFlowDimension {
  name: string;
  type: 'categorical' | 'time';
  description?: string;
  expr?: string;
  label?: string;
  type_params?: {
    time_granularity?: string;
  };
}

interface MetricFlowMeasure {
  name: string;
  agg: string;
  expr?: string;
  description?: string;
  label?: string;
  create_metric?: boolean;
  non_additive_dimension?: Record<string, unknown>;
  agg_params?: {
    percentile?: number;
    use_discrete_percentile?: boolean;
    use_approximate_percentile?: boolean;
  };
}

type MetricFlowFilter = string | string[] | { where_filters: Array<{ where_sql_template: string }> };

interface MetricFlowMetricInput {
  name: string;
  alias?: string;
  offset_window?: string;
  offset_to_grain?: string;
  filter?: MetricFlowFilter;
}

interface MetricFlowMetric {
  name: string;
  label?: string;
  description?: string;
  type: 'simple' | 'derived' | 'cumulative' | 'ratio' | 'conversion';
  type_params: {
    measure?: string | { name: string; filter?: MetricFlowFilter; alias?: string };
    expr?: string;
    metrics?: Array<string | MetricFlowMetricInput>;
    numerator?: string | MetricFlowMetricInput;
    denominator?: string | MetricFlowMetricInput;
    window?: string;
    grain_to_date?: string;
    cumulative_type_params?: {
      window?: string;
      grain_to_date?: string;
      period_agg?: string;
    };
    conversion_type_params?: {
      entity: string;
      calculation?: string;
      base_measure?: string | { name: string };
      conversion_measure?: string | { name: string };
      window?: string;
    };
  };
  filter?: MetricFlowFilter;
}

// ============ Parse Result Types ============

export interface ParsedSemanticModel {
  name: string;
  description: string | null;
  modelRef: string;
  dimensions: DimensionDefinition[];
  measures: MeasureDefinition[];
  entities: MetricFlowEntity[];
  defaultTimeDimension: string | null;
}

export interface ParsedCrossModelMetric {
  name: string;
  label: string | null;
  description: string | null;
  type: 'derived';
  expr: string;
  dependsOn: Array<{ metricName: string; alias?: string }>;
  filter: string | null;
}

export interface MetricFlowParseResult {
  semanticModels: ParsedSemanticModel[];
  crossModelMetrics: ParsedCrossModelMetric[];
  relationships: ParsedMetricflowRelationship[];
  warnings: string[];
}

// ============ Aggregation Mapping ============

const AGG_MAP: Record<string, SimpleMeasureDefinition['aggregation'] | undefined> = {
  sum: 'sum',
  sum_boolean: 'sum',
  count: 'count',
  count_distinct: 'count_distinct',
  average: 'avg',
  avg: 'avg',
  min: 'min',
  max: 'max',
  median: 'median',
};

export function parseMetricflowFiles(
  files: Array<{ content: string; path: string }>,
  options: MetricflowParseOptions = {},
): MetricFlowParseResult {
  const parser = new MetricflowDeepParser(options.logger ?? noopLogger);
  return parser.parseFiles(files);
}

/** @internal */
export function translateMetricflowJinjaFilter(filter: string): string {
  return new MetricflowDeepParser(noopLogger).translateJinjaFilter(filter);
}

class MetricflowDeepParser {
  private modelsByPrimaryEntity = new Map<string, ParsedSemanticModel>();

  constructor(private readonly logger: KtxLogger) {}

  parseFiles(files: Array<{ content: string; path: string }>): MetricFlowParseResult {
    this.logger.log(`Parsing ${files.length} files for MetricFlow definitions`);

    const allSemanticModels: ParsedSemanticModel[] = [];
    const allMetrics: MetricFlowMetric[] = [];
    const allRelationshipModels: MetricFlowSemanticModel[] = [];
    const warnings: string[] = [];

    for (const file of files) {
      const result = this.parseFile(file.content, file.path, warnings);
      allSemanticModels.push(...result.semanticModels);
      allMetrics.push(...result.metrics);
      allRelationshipModels.push(...result.relationshipModels);
    }

    // Build measure→model index for cross-model metric resolution
    const measureToModel = this.buildMeasureIndex(allSemanticModels);

    // Absorb simple metrics as labels on existing measures, identify cross-model derived metrics
    const crossModelMetrics = this.resolveMetrics(allMetrics, measureToModel, allSemanticModels, warnings);
    const relationships = this.deduplicateRelationships(this.extractRelationships(allRelationshipModels));

    this.logger.log(
      `Total: ${allSemanticModels.length} semantic models, ${crossModelMetrics.length} cross-model metrics, ${relationships.length} relationships`,
    );

    return {
      semanticModels: allSemanticModels,
      crossModelMetrics,
      relationships,
      warnings,
    };
  }

  private parseFile(
    yamlContent: string,
    filePath: string | undefined,
    warnings: string[],
  ): {
    semanticModels: ParsedSemanticModel[];
    metrics: MetricFlowMetric[];
    relationshipModels: MetricFlowSemanticModel[];
  } {
    let yaml: MetricFlowYaml;
    try {
      yaml = parseYaml(yamlContent) as MetricFlowYaml;
    } catch (error) {
      const msg = `Failed to parse YAML${filePath ? ` at ${filePath}` : ''}: ${error}`;
      this.logger.warn(msg);
      warnings.push(msg);
      return { semanticModels: [], metrics: [], relationshipModels: [] };
    }

    if (!yaml || typeof yaml !== 'object') {
      return { semanticModels: [], metrics: [], relationshipModels: [] };
    }

    const semanticModels = (yaml.semantic_models ?? []).map((sm) => this.parseSemanticModel(sm, warnings));
    const metrics = yaml.metrics ?? [];

    return { semanticModels, metrics, relationshipModels: yaml.semantic_models ?? [] };
  }

  private parseSemanticModel(sm: MetricFlowSemanticModel, warnings: string[]): ParsedSemanticModel {
    const dimensions = (sm.dimensions ?? []).map((d) => this.convertDimension(d));
    const measures = (sm.measures ?? [])
      .map((m) => this.convertMeasure(m, warnings))
      .filter(Boolean) as MeasureDefinition[];

    this.logger.debug(
      `Parsed semantic model '${sm.name}': ${dimensions.length} dimensions, ${measures.length} measures`,
    );

    return {
      name: sm.name,
      description: sm.description?.trim() || null,
      modelRef: this.extractModelRef(sm.model),
      dimensions,
      measures,
      entities: sm.entities ?? [],
      defaultTimeDimension: sm.defaults?.agg_time_dimension ?? null,
    };
  }

  private convertDimension(dim: MetricFlowDimension): DimensionDefinition {
    const type = dim.type === 'time' ? 'time' : 'string';
    const column = dim.expr ?? dim.name;

    return {
      name: dim.name,
      column,
      type,
      label: dim.label ?? this.toTitleCase(dim.name),
      description: dim.description?.trim() || undefined,
    };
  }

  private convertMeasure(m: MetricFlowMeasure, warnings: string[]): MeasureDefinition | null {
    const column = m.expr ?? m.name;

    // Handle percentile: map p50 to median, others to none with inline SQL
    if (m.agg === 'percentile') {
      const pct = m.agg_params?.percentile ?? 0.5;
      if (pct === 0.5) {
        return {
          type: 'simple' as const,
          name: m.name,
          column,
          aggregation: 'median',
          label: m.label ?? this.toTitleCase(m.name),
          description: m.description?.trim() || undefined,
        };
      }
      // Non-median percentile: store as 'none' with the percentile value in description
      const pctLabel = `p${Math.round(pct * 100)}`;
      warnings.push(`Measure '${m.name}': non-median percentile (${pctLabel}) stored with aggregation 'none'`);
      return {
        type: 'simple' as const,
        name: m.name,
        column,
        aggregation: 'none',
        label: m.label ?? `${this.toTitleCase(m.name)} (${pctLabel})`,
        description: m.description?.trim() || `${pctLabel} of ${column}`,
      };
    }

    const aggregation = AGG_MAP[m.agg];
    if (!aggregation) {
      const msg = `Measure '${m.name}': unsupported aggregation '${m.agg}', skipped`;
      this.logger.warn(msg);
      warnings.push(msg);
      return null;
    }

    return {
      type: 'simple' as const,
      name: m.name,
      column,
      aggregation,
      label: m.label ?? this.toTitleCase(m.name),
      description: m.description?.trim() || undefined,
    };
  }

  private extractRelationships(semanticModels: MetricFlowSemanticModel[]): ParsedMetricflowRelationship[] {
    const relationships: ParsedMetricflowRelationship[] = [];

    // Build a map of primary entity names → (model, column)
    const primaryEntities = new Map<string, { model: string; column: string }>();
    for (const sm of semanticModels) {
      // Handle primary_entity shorthand (top-level field)
      if (sm.primary_entity) {
        primaryEntities.set(sm.primary_entity, {
          model: this.extractModelRef(sm.model),
          column: sm.primary_entity,
        });
      }
      for (const entity of sm.entities ?? []) {
        if (entity.type === 'primary' || entity.type === 'unique') {
          primaryEntities.set(entity.name, {
            model: this.extractModelRef(sm.model),
            column: entity.expr ?? entity.name,
          });
        }
      }
    }

    // Match foreign entities to primary entities by name
    for (const sm of semanticModels) {
      const fromTable = this.extractModelRef(sm.model);
      for (const entity of sm.entities ?? []) {
        if (entity.type !== 'foreign') {
          continue;
        }

        const primary = primaryEntities.get(entity.name);
        if (!primary || primary.model === fromTable) {
          continue;
        }

        relationships.push({
          fromTable,
          fromColumn: entity.expr ?? entity.name,
          toTable: primary.model,
          toColumn: primary.column,
          description: entity.description?.trim() || undefined,
        });
      }
    }

    return relationships;
  }

  private buildMeasureIndex(models: ParsedSemanticModel[]): Map<string, string> {
    const index = new Map<string, string>();
    for (const model of models) {
      for (const measure of model.measures) {
        index.set(measure.name, model.name);
      }
    }
    return index;
  }

  /**
   * Extract measure name from type_params.measure which can be a string or { name: string }.
   */
  private extractMeasureName(measure: string | { name: string } | undefined): string | undefined {
    if (!measure) {
      return undefined;
    }
    if (typeof measure === 'string') {
      return measure;
    }
    return measure.name;
  }

  /**
   * Normalize metric filter to an array of strings.
   * MetricFlow filters can be a string, array of strings, or { where_filters: [{ where_sql_template }] }.
   */
  private normalizeFilter(filter: MetricFlowFilter | undefined): string[] {
    if (!filter) {
      return [];
    }
    if (typeof filter === 'string') {
      return [filter];
    }
    if (Array.isArray(filter)) {
      return filter;
    }
    if (filter.where_filters) {
      return filter.where_filters.map((f) => f.where_sql_template);
    }
    return [];
  }

  /** Combine filters of a measure in `model` into one SQL predicate that requires all of them. */
  private translateFilters(
    model: ParsedSemanticModel | undefined,
    ...filters: Array<MetricFlowFilter | undefined>
  ): string | undefined {
    const clauses = filters
      .flatMap((filter) => this.normalizeFilter(filter))
      .map((clause) => this.translateJinjaFilter(clause, model));
    if (clauses.length < 2) {
      return clauses[0];
    }
    return clauses.map((clause) => (/\bor\b/i.test(clause) ? `(${clause})` : clause)).join(' AND ');
  }

  /** The filter of a simple or cumulative metric: its own and the one on its measure input. */
  private translateMeasureMetricFilter(metric: MetricFlowMetric, model?: ParsedSemanticModel): string | undefined {
    const measure = metric.type_params.measure;
    return this.translateFilters(model, typeof measure === 'object' ? measure.filter : undefined, metric.filter);
  }

  /**
   * The input metrics of a ratio (numerator and denominator) or derived metric.
   * `role` identifies an input within its metric, which can use the same metric twice.
   */
  private getReferencedMetrics(metric: MetricFlowMetric): Array<MetricFlowMetricInput & { role: string }> {
    // dbt accepts a plain metric name as short for `{ name: ... }`.
    const toInput = (ref: string | MetricFlowMetricInput) => (typeof ref === 'string' ? { name: ref } : ref);
    if (metric.type === 'derived') {
      return (metric.type_params.metrics ?? [])
        .map(toInput)
        .map((ref) => ({ ...ref, role: ref.alias ?? ref.name }));
    }
    if (metric.type === 'ratio') {
      const { numerator, denominator } = metric.type_params;
      return [
        ...(numerator ? [{ ...toInput(numerator), role: 'numerator' }] : []),
        ...(denominator ? [{ ...toInput(denominator), role: 'denominator' }] : []),
      ];
    }
    return [];
  }

  /**
   * Leave out metrics without a ktx equivalent, and metrics that use them. Imported as plain
   * measures they would return a number that is not the metric, such as all revenue for
   * revenue to date.
   */
  private dropUnsupportedMetrics(
    metrics: MetricFlowMetric[],
    measureToModel: Map<string, string>,
    models: ParsedSemanticModel[],
    warnings: string[],
  ): MetricFlowMetric[] {
    const reasons = new Map<string, string>();
    for (const metric of metrics) {
      const shifted = this.getReferencedMetrics(metric).find((ref) => ref.offset_window || ref.offset_to_grain);
      if (metric.type === 'conversion' || metric.type === 'cumulative') {
        reasons.set(metric.name, `${metric.type} metrics are not yet supported`);
      } else if (shifted) {
        reasons.set(metric.name, `the time offset of '${shifted.name}' is not yet supported`);
      } else if (this.hasUnresolvableFilter(metric, measureToModel, models)) {
        reasons.set(metric.name, `its filter uses a dimension that import cannot resolve`);
      }
    }

    // A metric can come before the metrics it uses, so repeat until nothing changes.
    let changed = true;
    while (changed) {
      changed = false;
      for (const metric of metrics) {
        const unsupported = this.getReferencedMetrics(metric).find((ref) => reasons.has(ref.name));
        if (unsupported && !reasons.has(metric.name)) {
          reasons.set(metric.name, `it uses '${unsupported.name}', which is not supported`);
          changed = true;
        }
      }
    }

    for (const [name, reason] of reasons) {
      this.logger.debug(`Skipping metric '${name}': ${reason}`);
      warnings.push(`Metric '${name}': ${reason}, skipped`);
    }
    return metrics.filter((metric) => !reasons.has(metric.name));
  }

  /**
   * A simple metric whose own filter references a dimension import can't resolve (e.g. a dimension
   * with an `expr` on another model). Skipped rather than imported with a wrong or missing column.
   */
  private hasUnresolvableFilter(
    metric: MetricFlowMetric,
    measureToModel: Map<string, string>,
    models: ParsedSemanticModel[],
  ): boolean {
    if (metric.type !== 'simple') {
      return false;
    }
    const measureName = this.extractMeasureName(metric.type_params.measure);
    const model = models.find((m) => m.name === measureToModel.get(measureName ?? ''));
    if (!measureName || !model) {
      return false;
    }
    const measure = metric.type_params.measure;
    return !this.filtersResolveAgainst(model, typeof measure === 'object' ? measure.filter : undefined, metric.filter);
  }

  /**
   * The measure that provides an input. An input with a filter needs a measure of its own:
   * the metric that it filters keeps its value everywhere else.
   */
  private resolveInputMeasure(
    metric: MetricFlowMetric,
    ref: MetricFlowMetricInput & { role: string },
    measureName: string,
    model: ParsedSemanticModel,
  ): string {
    const filter = this.translateFilters(model, ref.filter);
    if (!filter) {
      return measureName;
    }
    // MetricFlow reserves double underscores, so no metric or measure can have this name.
    const name = `${metric.name}__${ref.role}`;
    model.measures.push({
      type: 'derived',
      name,
      expr: measureName,
      dependsOn: [measureName],
      label: this.toTitleCase(name),
      description: `${ref.name} as filtered in ${metric.name}`,
      filter,
    });
    return name;
  }

  /**
   * A metric with a filter or formula can have the name of a measure that other metrics use.
   * The metric keeps the name, so rename the measure. Returns the new names by measure name.
   */
  private renameShadowedMeasures(
    metrics: MetricFlowMetric[],
    measureToModel: Map<string, string>,
    models: ParsedSemanticModel[],
  ): Map<string, string> {
    const renamed = new Map<string, string>();
    for (const metric of metrics) {
      const isPlainMeasure = metric.type === 'simple' && !this.translateMeasureMetricFilter(metric);
      const isUsedElsewhere = metrics.some(
        (other) => other !== metric && this.extractMeasureName(other.type_params.measure) === metric.name,
      );
      const model = models.find((m) => m.name === measureToModel.get(metric.name));
      const measure = model?.measures.find((m) => m.name === metric.name);
      if (isPlainMeasure || !isUsedElsewhere || !measure) {
        continue;
      }
      measure.name = `${metric.name}__unfiltered`;
      renamed.set(metric.name, measure.name);
    }
    return renamed;
  }

  /** Add the measure of a metric, in place of a measure with the same name. */
  private putMeasure(model: ParsedSemanticModel, measure: MeasureDefinition): void {
    const index = model.measures.findIndex((m) => m.name === measure.name);
    if (index === -1) {
      model.measures.push(measure);
    } else {
      model.measures[index] = measure;
    }
  }

  private resolveMetrics(
    allMetrics: MetricFlowMetric[],
    measureToModel: Map<string, string>,
    models: ParsedSemanticModel[],
    warnings: string[],
  ): ParsedCrossModelMetric[] {
    const crossModelMetrics: ParsedCrossModelMetric[] = [];
    this.modelsByPrimaryEntity = new Map(
      models.flatMap((model) =>
        model.entities
          .filter((entity) => entity.type === 'primary' || entity.type === 'unique')
          .map((entity) => [entity.name, model] as const),
      ),
    );
    const metrics = this.dropUnsupportedMetrics(allMetrics, measureToModel, models, warnings);
    const renamedMeasures = this.renameShadowedMeasures(metrics, measureToModel, models);

    // Build metric→model index from simple metrics (needed for derived-of-derived resolution)
    const metricToModel = new Map<string, string>();
    for (const metric of metrics) {
      if (metric.type === 'simple') {
        const measureName = this.extractMeasureName(metric.type_params.measure);
        if (measureName) {
          const owner = measureToModel.get(measureName);
          if (owner) {
            metricToModel.set(metric.name, owner);
          }
        }
      }
    }

    // Build metric→measure name index for resolving dependsOn
    // For filtered metrics, the new measure will use the metric's name
    const metricToMeasureName = new Map<string, string>();
    for (const metric of metrics) {
      if (metric.type === 'simple') {
        const measureName = this.extractMeasureName(metric.type_params.measure);
        if (measureName) {
          metricToMeasureName.set(
            metric.name,
            this.translateMeasureMetricFilter(metric) ? metric.name : (renamedMeasures.get(measureName) ?? measureName),
          );
        }
      }
    }

    for (const metric of metrics) {
      if (metric.type === 'simple') {
        const measureName = this.extractMeasureName(metric.type_params.measure);
        if (!measureName) {
          continue;
        }

        const ownerModelName = measureToModel.get(measureName);
        if (!ownerModelName) {
          continue;
        }

        const model = models.find((m) => m.name === ownerModelName);
        if (!model) {
          continue;
        }

        const baseMeasureName = renamedMeasures.get(measureName) ?? measureName;
        const baseMeasure = model.measures.find((m) => m.name === baseMeasureName);
        if (!baseMeasure) {
          continue;
        }

        const filter = this.translateMeasureMetricFilter(metric, model);

        if (filter && baseMeasure.type === 'simple') {
          // Filtered metric: create a NEW measure (copy of base with metric's identity + filter)
          this.putMeasure(model, {
            type: 'simple' as const,
            name: metric.name,
            column: baseMeasure.column,
            aggregation: baseMeasure.aggregation,
            label: metric.label ?? this.toTitleCase(metric.name),
            description: metric.description?.trim() || baseMeasure.description,
            filter,
          });
          measureToModel.set(metric.name, ownerModelName);
        } else {
          // Unfiltered metric: update base measure's label/description in-place
          if (metric.label) {
            (baseMeasure as { label?: string }).label = metric.label;
          }
          if (metric.description) {
            (baseMeasure as { description?: string }).description = metric.description;
          }
        }
      } else if (metric.type === 'derived' || metric.type === 'ratio') {
        const referencedMetrics = this.getReferencedMetrics(metric);
        if (referencedMetrics.length === 0) {
          continue;
        }

        // Find which models own the referenced metrics using metricToModel index
        const ownerModels = new Set<string>();
        for (const ref of referencedMetrics) {
          const owner = metricToModel.get(ref.name);
          if (owner) {
            ownerModels.add(owner);
          }
        }

        if (ownerModels.size <= 1 && ownerModels.size > 0) {
          // Single-model derived/ratio metric — add as derived measure to that model
          const ownerModelName = [...ownerModels][0];
          const model = models.find((m) => m.name === ownerModelName);
          if (!model) {
            continue;
          }

          const dependsOn = referencedMetrics.map((ref) =>
            this.resolveInputMeasure(metric, ref, metricToMeasureName.get(ref.name) ?? ref.name, model),
          );

          let expr: string;
          if (metric.type === 'ratio' && !metric.type_params.expr) {
            // For ratio metrics without an explicit expr, generate "numerator / denominator"
            const [numName, denName] = dependsOn;
            expr = numName && denName ? `${numName} / NULLIF(${denName}, 0)` : dependsOn.join(' / ');
          } else {
            // Replace metric names and aliases with measure names, all at once: a measure can
            // have the name of another input.
            const measureNames = new Map(referencedMetrics.map((ref, i) => [ref.alias ?? ref.name, dependsOn[i]]));
            expr = (metric.type_params.expr ?? '').replace(/\w+/g, (word) => measureNames.get(word) ?? word);
          }
          const filter = this.translateFilters(model, metric.filter);

          const derivedMeasure: MeasureDefinition = {
            type: 'derived' as const,
            name: metric.name,
            expr,
            dependsOn,
            label: metric.label ?? this.toTitleCase(metric.name),
            description: metric.description?.trim() || undefined,
            ...(filter ? { filter } : {}),
          };

          this.putMeasure(model, derivedMeasure);

          // Register this derived metric in metricToModel so derived-of-derived can find it
          metricToModel.set(metric.name, ownerModelName);
        } else {
          // Cross-model or unresolved derived metric
          const dependsOn = referencedMetrics.map((ref) => {
            const ownerModel = metricToModel.get(ref.name);
            return { metricName: ownerModel ?? ref.name, alias: ref.alias };
          });

          crossModelMetrics.push({
            name: metric.name,
            label: metric.label ?? null,
            description: metric.description?.trim() || null,
            type: 'derived',
            expr: metric.type_params.expr ?? '',
            dependsOn,
            filter: this.translateFilters(undefined, metric.filter) ?? null,
          });
        }
      }
    }

    return crossModelMetrics;
  }

  /**
   * Translate MetricFlow Jinja filter syntax to raw SQL.
   * {{ Dimension('entity__dimension') }} → the dimension's column or expression in `model`
   */
  translateJinjaFilter(filter: string, model?: ParsedSemanticModel): string {
    return filter
      .replace(/\{\{\s*Dimension\s*\(\s*'([^']+)'\s*\)\s*\}\}/g, (_match, ref: string) =>
        this.resolveFilterReference(ref, model) ?? this.bareFilterReference(ref),
      )
      .replace(
        /\{\{\s*TimeDimension\s*\(\s*'([^']+)'\s*(?:,\s*'([^']*)'\s*)?\)\s*\}\}/g,
        (_match, ref: string, grain: string | undefined) => {
          const column = this.resolveFilterReference(ref, model) ?? this.bareFilterReference(ref);
          return grain ? `DATE_TRUNC('${grain}', ${column})` : column;
        },
      )
      .replace(/\{\{\s*Entity\s*\(\s*'([^']+)'\s*\)\s*\}\}/g, (_match, ref: string) =>
        this.resolveFilterReference(ref, model) ?? this.bareFilterReference(ref),
      )
      .replace(/\{\{\s*Metric\s*\(\s*'([^']+)'\s*(?:,\s*[^)]+)?\)\s*\}\}/g, (_match, metricName: string) => metricName)
      .trim();
  }

  private bareFilterReference(ref: string): string {
    const path = ref.split('__');
    return path[path.length - 1];
  }

  /**
   * The SQL for a dimension or entity reference such as `order__size`. A reference to another model
   * through a foreign entity (`customer__region` on `orders`) is resolved against that model and
   * qualified with its ref name, which import-semantic-models rewrites to the joined source name.
   * Returns null when it can't be resolved — the caller skips the metric rather than emit a wrong column.
   */
  private resolveFilterReference(ref: string, model: ParsedSemanticModel | undefined): string | null {
    if (!model) {
      return null;
    }
    const path = ref.split('__');
    const name = path[path.length - 1];

    // `fk__dimension`, e.g. `customer__region` on `orders`: resolve against the other model and
    // qualify with its ref name, which import-semantic-models rewrites to the joined source name.
    // A plain column only — an expression dimension would need its inner columns qualified too,
    // which we don't do yet, so leave it unresolved and let the metric be skipped.
    if (path.length === 2) {
      const foreignEntity = model.entities.find((e) => e.type === 'foreign' && e.name === path[0]);
      if (foreignEntity) {
        const target = this.modelsByPrimaryEntity.get(foreignEntity.name);
        const column = target?.dimensions.find((d) => d.name === name)?.column;
        return target && column && /^[\w.`"]+$/.test(column) ? `${target.modelRef}.${column}` : null;
      }
    }
    if (path.length > 2) {
      return null;
    }

    if (name === 'metric_time') {
      const timeDimension = model.defaultTimeDimension
        ? model.dimensions.find((d) => d.name === model.defaultTimeDimension)
        : undefined;
      return this.quoteFilterExpr(timeDimension?.column ?? name);
    }

    // Own model: a declared dimension's column or expression, a declared entity's key, otherwise the
    // bare name (the semantic engine resolves it against the table's real columns).
    const expr =
      model.dimensions.find((d) => d.name === name)?.column ?? model.entities.find((e) => e.name === name)?.expr ?? name;
    return this.quoteFilterExpr(expr);
  }

  private quoteFilterExpr(expr: string): string {
    return /^[\w."`]+$/.test(expr) ? expr : `(${expr})`;
  }

  /** Does every dimension/entity reference in these filters resolve against `model`? */
  private filtersResolveAgainst(model: ParsedSemanticModel, ...filters: Array<MetricFlowFilter | undefined>): boolean {
    const refPattern = /\{\{\s*(?:Time)?Dimension\s*\(\s*'([^']+)'[^}]*\}\}|\{\{\s*Entity\s*\(\s*'([^']+)'\s*\)\s*\}\}/g;
    for (const clause of filters.flatMap((filter) => this.normalizeFilter(filter))) {
      for (const match of clause.matchAll(refPattern)) {
        const ref = match[1] ?? match[2];
        if (ref && this.resolveFilterReference(ref, model) === null) {
          return false;
        }
      }
    }
    return true;
  }

  /**
   * Extract model name from ref('model_name') or source('source', 'table').
   */
  private extractModelRef(modelStr: string): string {
    const refMatch = modelStr.match(/ref\s*\(\s*['"]([^'"]+)['"]\s*\)/);
    if (refMatch) {
      return refMatch[1];
    }

    const sourceMatch = modelStr.match(/source\s*\(\s*['"][^'"]+['"]\s*,\s*['"]([^'"]+)['"]\s*\)/);
    if (sourceMatch) {
      return sourceMatch[1];
    }

    return modelStr;
  }

  private toTitleCase(snakeCase: string): string {
    return snakeCase
      .split('_')
      .filter(Boolean)
      .map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
      .join(' ');
  }

  private deduplicateRelationships(relationships: ParsedMetricflowRelationship[]): ParsedMetricflowRelationship[] {
    const seen = new Set<string>();
    return relationships.filter((rel) => {
      const key = `${rel.fromTable}.${rel.fromColumn}->${rel.toTable}.${rel.toColumn}`.toLowerCase();
      if (seen.has(key)) {
        return false;
      }
      seen.add(key);
      return true;
    });
  }
}
