import { parse as parseYaml } from 'yaml';
import { noopLogger, type KtxLogger } from '../../../../context/core/config.js';
import { dbtTableName } from '../../dbt-shared/refs.js';
import { readMetricflowDefinitions } from './latest-spec.js';

interface DimensionDefinition {
  name: string;
  column: string;
  type: string;
  label?: string;
  description?: string;
}

type SimpleMeasureAggregation =
  | { aggregation: 'sum' | 'sum_boolean' | 'count' | 'count_distinct' | 'avg' | 'min' | 'max' | 'median' }
  | { aggregation: 'percentile' | 'percentile_disc'; percentile: number };

/** The other days that a cumulative metric or an earlier input reads, as the fields of a ktx measure. */
type MeasureWindow = { time_column: string; window?: string; grain_to_date?: string; offset?: string };

type SimpleMeasureDefinition = {
  type: 'simple';
  name: string;
  column: string;
  label?: string;
  description?: string;
  filter?: string;
  window?: MeasureWindow;
} & SimpleMeasureAggregation;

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
      /** Only an `offset`, of a formula without a window. */
      window?: MeasureWindow;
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

export interface MetricFlowYaml {
  semantic_models?: MetricFlowSemanticModel[];
  metrics?: MetricFlowMetric[];
}

export interface MetricFlowSemanticModel {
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

export interface MetricFlowEntity {
  name: string;
  type: 'primary' | 'foreign' | 'unique' | 'natural';
  expr?: string;
  description?: string;
}

export interface MetricFlowDimension {
  name: string;
  type: 'categorical' | 'time';
  description?: string;
  expr?: string;
  label?: string;
  type_params?: {
    time_granularity?: string;
  };
}

export interface MetricFlowMeasure {
  name: string;
  agg: string;
  expr?: string;
  description?: string;
  label?: string;
  create_metric?: boolean;
  non_additive_dimension?: Record<string, unknown>;
  agg_time_dimension?: string;
  agg_params?: {
    percentile?: number;
    use_discrete_percentile?: boolean;
    use_approximate_percentile?: boolean;
  };
}

export type MetricFlowFilter = string | string[] | { where_filters: Array<{ where_sql_template: string }> };

export interface MetricFlowMetricInput {
  name: string;
  alias?: string;
  offset_window?: string;
  offset_to_grain?: string;
  filter?: MetricFlowFilter;
}

export interface MetricFlowMetric {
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
      /** The input of the latest spec: a simple metric, whose filter applies too. */
      metric?: string | MetricFlowMetricInput;
    };
    conversion_type_params?: {
      entity?: string;
      calculation?: string;
      base_measure?: string | { name: string };
      conversion_measure?: string | { name: string };
      window?: string;
    };
  };
  filter?: MetricFlowFilter;
  config?: Record<string, unknown>;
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

/** The measure of a semantic model. */
interface MeasureRef {
  model: string;
  measure: string;
}

/**
 * A derived or ratio metric whose inputs span semantic models, or that uses such a metric. Only
 * the importer knows the source names of the models and whether joins connect them, so it adds
 * the measure, to the model of the first input.
 */
export interface CrossModelMetric {
  name: string;
  description?: string;
  /** With `crossModelInput(i)` for each of the inputs. */
  expr: string;
  inputs: MeasureRef[];
  /** Measures that only this metric uses, such as an input with a filter. */
  ownMeasures: MeasureRef[];
}

/** The placeholder of an input in the `expr` of a `CrossModelMetric`. */
export function crossModelInput(index: number): string {
  return `ktx_input_${index}`;
}

export interface MetricFlowParseResult {
  semanticModels: ParsedSemanticModel[];
  relationships: ParsedMetricflowRelationship[];
  /** A metric comes after the ones that it uses. */
  crossModelMetrics: CrossModelMetric[];
  warnings: string[];
}

// ============ Aggregation Mapping ============

const AGG_MAP: Record<string, Exclude<SimpleMeasureAggregation, { percentile: number }>['aggregation'] | undefined> = {
  sum: 'sum',
  sum_boolean: 'sum_boolean',
  count: 'count',
  count_distinct: 'count_distinct',
  average: 'avg',
  avg: 'avg',
  min: 'min',
  max: 'max',
  median: 'median',
};

const TIME_GRAINS = new Set([
  'nanosecond',
  'microsecond',
  'millisecond',
  'second',
  'minute',
  'hour',
  'day',
  'week',
  'month',
  'quarter',
  'year',
]);

/** A window or offset that ktx can have too. */
const TIME_SPAN = /^[1-9]\d{0,3} (day|week|month|quarter|year)s?$/;

/**
 * The units that a window or offset can have when the rows have one date per week or longer. dbt counts a
 * window from that date, and ktx from the last day of the period, so a shorter unit differs.
 */
const WINDOW_UNITS_BY_GRAIN = new Map([
  ['week', ['week']],
  ['month', ['month', 'quarter', 'year']],
  ['quarter', ['quarter', 'year']],
  ['year', ['year']],
]);

/** `{{ Dimension('order__status') }}`, with its arguments and any `.grain('month')` after it. */
const FILTER_TEMPLATE = /\{\{\s*(Dimension|TimeDimension|Entity)\s*\(([^)]*)\)\s*([^}]*?)\s*\}\}/g;

/** The name in the arguments of such a template. */
const FILTER_REFERENCE = /^\s*(?:\w+\s*=\s*)?(['"])(.+?)\1/;

/** What the names in a filter refer to. */
interface FilterScope {
  /** The model of the measures that the filter applies to, if there is only one. */
  model?: ParsedSemanticModel;
  /** The dimension of `model` that `metric_time` stands for. */
  timeDimension?: string;
  timeGrain?: string;
}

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

    const skippedMeasures = new Set(
      allRelationshipModels
        .flatMap((model) => model.measures ?? [])
        .map((measure) => measure.name)
        .filter((name) => !measureToModel.has(name)),
    );
    this.useInputMetrics(allMetrics);
    const scopes = this.buildFilterScopes(allMetrics, allRelationshipModels, allSemanticModels);
    const metrics = this.dropUnsupportedMetrics(allMetrics, skippedMeasures, scopes, warnings);

    // Absorb simple metrics as labels on existing measures; leave cross-model metrics to the importer
    const crossModelMetrics: CrossModelMetric[] = [];
    this.resolveMetrics(metrics, measureToModel, allSemanticModels, scopes, crossModelMetrics, warnings);
    const relationships = this.deduplicateRelationships(this.extractRelationships(allRelationshipModels));

    this.logger.log(
      `Total: ${allSemanticModels.length} semantic models, ${relationships.length} relationships`,
    );

    return {
      semanticModels: allSemanticModels,
      relationships,
      crossModelMetrics,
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
    let yaml: unknown;
    try {
      yaml = parseYaml(yamlContent);
    } catch (error) {
      const msg = `Failed to parse YAML${filePath ? ` at ${filePath}` : ''}: ${error}`;
      this.logger.warn(msg);
      warnings.push(msg);
      return { semanticModels: [], metrics: [], relationshipModels: [] };
    }

    const definitions = readMetricflowDefinitions(yaml);
    const semanticModels = definitions.semantic_models.map((sm) => this.parseSemanticModel(sm, warnings));

    return { semanticModels, metrics: definitions.metrics, relationshipModels: definitions.semantic_models };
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

    // A plain sum would add up a balance once for every day it was recorded.
    if (m.non_additive_dimension) {
      const msg = `Measure '${m.name}': non_additive_dimension is not yet supported, skipped`;
      this.logger.warn(msg);
      warnings.push(msg);
      return null;
    }

    if (m.agg === 'percentile') {
      const percentile = m.agg_params?.percentile;
      // dbt doesn't run such a measure, so don't guess that it is the median.
      if (percentile === undefined || percentile === null) {
        const msg = `Measure '${m.name}': percentile is not set, skipped`;
        this.logger.warn(msg);
        warnings.push(msg);
        return null;
      }
      const discrete = m.agg_params?.use_discrete_percentile === true;
      return {
        type: 'simple' as const,
        name: m.name,
        column,
        ...(discrete
          ? { aggregation: 'percentile_disc' as const, percentile }
          : percentile === 0.5
            ? { aggregation: 'median' as const }
            : { aggregation: 'percentile' as const, percentile }),
        label: m.label ?? this.toTitleCase(m.name),
        description: m.description?.trim() || undefined,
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

  /** Let cumulative metrics of the latest spec read the measure of their input metric, with its filter. */
  private useInputMetrics(metrics: MetricFlowMetric[]): void {
    for (const { type_params: params } of metrics) {
      const ref = params.cumulative_type_params?.metric;
      const input = typeof ref === 'string' ? { name: ref } : ref;
      const metric = metrics.find(({ name, type }) => name === input?.name && type === 'simple');
      const measure = metric?.type_params.measure;
      const name = this.extractMeasureName(measure);
      if (!input || !metric || !name) {
        continue;
      }
      const filters = [typeof measure === 'object' ? measure.filter : undefined, metric.filter, input.filter];
      params.measure = { name, filter: filters.flatMap((filter) => this.normalizeFilter(filter)) };
    }
  }

  /** The filter scope of every metric, and of every measure without a metric of the same name. */
  private buildFilterScopes(
    metrics: MetricFlowMetric[],
    definitions: MetricFlowSemanticModel[],
    models: ParsedSemanticModel[],
  ): Map<string, FilterScope> {
    const measureScopes = new Map<string, FilterScope>();
    definitions.forEach((definition, i) => {
      for (const measure of definition.measures ?? []) {
        const timeDimension = measure.agg_time_dimension ?? definition.defaults?.agg_time_dimension;
        measureScopes.set(measure.name, {
          model: models[i],
          timeDimension,
          timeGrain: definition.dimensions?.find(({ name }) => name === timeDimension)?.type_params?.time_granularity,
        });
      }
    });

    const scopes = new Map<string, FilterScope>();
    const metricsByName = new Map(metrics.map((metric) => [metric.name, metric]));
    const findScope = (name: string): FilterScope => {
      const metric = metricsByName.get(name);
      if (!metric) {
        return measureScopes.get(name) ?? {};
      }
      const known = scopes.get(name);
      if (known) {
        return known;
      }
      scopes.set(name, {}); // For metrics that use each other.
      const measureName = this.extractMeasureName(metric.type_params.measure);
      const inputs = measureName
        ? [measureScopes.get(measureName) ?? {}]
        : this.getReferencedMetrics(metric).map((ref) => findScope(ref.name));
      const model = inputs.every((input) => input.model === inputs[0].model) ? inputs[0]?.model : undefined;
      const sameTime = inputs.every((input) => input.timeDimension === inputs[0].timeDimension);
      const scope = model && sameTime ? inputs[0] : { model };
      scopes.set(name, scope);
      return scope;
    };
    for (const metric of metrics) {
      findScope(metric.name);
    }
    return new Map([...measureScopes, ...scopes]);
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

  /** Combine filters into one SQL predicate that requires all of them. */
  private translateFilters(
    scope: FilterScope | undefined,
    ...filters: Array<MetricFlowFilter | undefined>
  ): string | undefined {
    return this.combineClauses(
      filters
        .flatMap((filter) => this.normalizeFilter(filter))
        .map((clause) => this.translateJinjaFilter(clause, scope)),
    );
  }

  private combineClauses(clauses: string[]): string | undefined {
    if (clauses.length < 2) {
      return clauses[0];
    }
    return clauses.map((clause) => (/\bor\b/i.test(clause) ? `(${clause})` : clause)).join(' AND ');
  }

  /**
   * The ktx window of a cumulative metric, or the reason why ktx can't give the number that dbt
   * gives. By a longer period, ktx gives the value of its last day.
   */
  private readWindow(metric: MetricFlowMetric, scope: FilterScope = {}): MeasureWindow | string {
    const { cumulative_type_params: nested, ...params } = metric.type_params;
    const periodAgg = nested?.period_agg?.toLowerCase();
    const window = (nested?.window ?? params.window)?.trim().toLowerCase();
    const toDate = (nested?.grain_to_date ?? params.grain_to_date)?.toLowerCase();
    if (periodAgg && periodAgg !== 'last') {
      return `\`period_agg: ${periodAgg}\` is not supported`;
    }
    if (!window && !toDate) {
      return 'a running total without a window is not supported';
    }
    const described = window ? `its window of ${window}` : `its grain_to_date '${toDate}'`;
    const unit = (window ? TIME_SPAN : /^(week|month|quarter|year)$/).exec(window ?? toDate ?? '')?.[1];
    if (!unit) {
      return `${described} is not supported`;
    }
    const column = this.findTimeColumn(scope, unit, described);
    return typeof column === 'string' ? column : { ...column, ...(window ? { window } : { grain_to_date: unit }) };
  }

  /** The ktx offset of an input with a time offset, or the reason why there is none. */
  private readOffset(ref: MetricFlowMetricInput, scope: FilterScope = {}): MeasureWindow | string | undefined {
    if (!ref.offset_window && !ref.offset_to_grain) {
      return undefined;
    }
    const offset = ref.offset_window?.trim().toLowerCase() ?? '';
    const unit = TIME_SPAN.exec(offset)?.[1];
    const described = `the time offset of '${ref.name}'`;
    if (!unit || ref.offset_to_grain) {
      return `${described} is not supported`;
    }
    const column = this.findTimeColumn(scope, unit, described);
    return typeof column === 'string' ? column : { ...column, offset };
  }

  /** The column that windows and offsets of a unit read, or the reason why there is none. */
  private findTimeColumn(scope: FilterScope, unit: string, described: string): { time_column: string } | string {
    const column = scope.model?.dimensions.find(({ name }) => name === scope.timeDimension)?.column;
    if (!column) {
      return 'its time dimension is not known';
    }
    if (!/^\w+$/.test(column)) {
      return `its time dimension '${scope.timeDimension}' is an expression, which is not supported`;
    }
    const grain = scope.timeGrain?.toLowerCase() ?? 'day';
    if (WINDOW_UNITS_BY_GRAIN.get(grain)?.includes(unit) === false) {
      return `${described} is not supported with one date per ${grain}`;
    }
    return { time_column: column };
  }

  /** The filter of a simple or cumulative metric: its own and the one on its measure input. */
  private translateMeasureMetricFilter(metric: MetricFlowMetric, scope?: FilterScope): string | undefined {
    const measure = metric.type_params.measure;
    return this.translateFilters(scope, typeof measure === 'object' ? measure.filter : undefined, metric.filter);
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
    skippedMeasures: Set<string>,
    scopes: Map<string, FilterScope>,
    warnings: string[],
  ): MetricFlowMetric[] {
    const reasons = new Map<string, string>();
    const metricsByName = new Map(metrics.map((metric) => [metric.name, metric]));
    const findUnsupportedInput = (metric: MetricFlowMetric): string | undefined => {
      const measureName = this.extractMeasureName(metric.type_params.measure);
      if (measureName && skippedMeasures.has(measureName)) {
        return measureName;
      }
      // With `create_metric: true`, a measure is also a metric that the YAML doesn't list.
      return this.getReferencedMetrics(metric).find(
        ({ name }) => reasons.has(name) || (skippedMeasures.has(name) && !metricsByName.has(name)),
      )?.name;
    };
    for (const metric of metrics) {
      const inputs = this.getReferencedMetrics(metric);
      const offsets = inputs.map((ref) => this.readOffset(ref, scopes.get(ref.name)));
      const unsupportedOffset = offsets.find((offset) => typeof offset === 'string');
      const secondOffset = inputs.find((ref, i) => offsets[i] && this.usesOffset(metricsByName.get(ref.name), metricsByName));
      // With inputs of several models, the filter is translated for each of them.
      const scope = scopes.get(metric.name);
      const filterScopes = scope?.model || inputs.length === 0 ? [scope] : inputs.map((ref) => scopes.get(ref.name));
      const untranslated =
        filterScopes
          .map((filterScope) => this.findUntranslatedTemplate(this.translateMeasureMetricFilter(metric, filterScope)))
          .find(Boolean) ??
        inputs
          .map((ref) => this.findUntranslatedTemplate(this.translateFilters(scopes.get(ref.name), ref.filter)))
          .find(Boolean);
      const window = metric.type === 'cumulative' ? this.readWindow(metric, scopes.get(metric.name)) : undefined;
      const timeFilter = this.findFilteredWindowTime(metric, metricsByName, scopes);
      if (metric.type === 'conversion') {
        reasons.set(metric.name, 'conversion metrics are not yet supported');
      } else if (typeof window === 'string') {
        reasons.set(metric.name, window);
      } else if (timeFilter) {
        reasons.set(metric.name, `\`${timeFilter}\` in its filter chooses the days to show, which is not supported`);
      } else if (unsupportedOffset) {
        reasons.set(metric.name, unsupportedOffset);
      } else if (secondOffset) {
        reasons.set(metric.name, `a second time offset for '${secondOffset.name}' is not supported`);
      } else if (untranslated) {
        reasons.set(metric.name, `\`${untranslated}\` in its filter is not supported`);
      }
    }

    // A metric can come before the metrics it uses, so repeat until nothing changes.
    let changed = true;
    while (changed) {
      changed = false;
      for (const metric of metrics) {
        const unsupported = findUnsupportedInput(metric);
        if (unsupported && !reasons.has(metric.name)) {
          reasons.set(metric.name, `it uses '${unsupported}', which is not supported`);
          changed = true;
        }
      }
    }

    for (const [name, reason] of reasons) {
      this.logger.debug(`Skipping metric '${name}': ${reason}`);
      if (skippedMeasures.has(name)) {
        continue; // The measure already has a warning.
      }
      warnings.push(`Metric '${name}': ${reason}, skipped`);
    }
    return metrics.filter((metric) => !reasons.has(metric.name));
  }

  /** Whether a metric has an input with a time offset, or uses a metric that has one. */
  private usesOffset(
    metric: MetricFlowMetric | undefined,
    metricsByName: Map<string, MetricFlowMetric>,
    path: MetricFlowMetric[] = [],
  ): boolean {
    if (!metric || path.includes(metric)) {
      return false;
    }
    return this.getReferencedMetrics(metric).some(
      (ref) => ref.offset_window || this.usesOffset(metricsByName.get(ref.name), metricsByName, [...path, metric]),
    );
  }

  /**
   * A reference to the time of a window or offset in a filter of a metric that is or uses one.
   * dbt shows only the days that pass such a filter, with their whole window or earlier period. In
   * a ktx measure it would leave out rows of those instead.
   */
  private findFilteredWindowTime(
    metric: MetricFlowMetric,
    metricsByName: Map<string, MetricFlowMetric>,
    scopes: Map<string, FilterScope>,
  ): string | undefined {
    const times = (name: string) => ['metric_time', scopes.get(name)?.timeDimension ?? ''];
    const inputTimes = (ref: MetricFlowMetricInput, path: MetricFlowMetric[] = []): string[] =>
      ref.offset_window ? times(ref.name) : windowTimes(metricsByName.get(ref.name), path);
    const windowTimes = (used: MetricFlowMetric | undefined, path: MetricFlowMetric[] = []): string[] => {
      if (!used || path.includes(used)) {
        return [];
      }
      return used.type === 'cumulative'
        ? times(used.name)
        : this.getReferencedMetrics(used).flatMap((ref) => inputTimes(ref, [...path, used]));
    };
    const ownFilters = ({ filter, type_params: { measure } }: MetricFlowMetric) => [
      filter,
      typeof measure === 'object' ? measure.filter : undefined,
    ];
    const filtered = [
      { times: windowTimes(metric), filters: ownFilters(metric) },
      ...this.getReferencedMetrics(metric).map((ref) => {
        // With an offset, dbt also moves the filter of a simple metric to the days that are shown.
        const input = ref.offset_window ? metricsByName.get(ref.name) : undefined;
        return { times: inputTimes(ref), filters: [ref.filter, ...(input?.type === 'simple' ? ownFilters(input) : [])] };
      }),
    ];
    for (const { times, filters } of filtered) {
      for (const clause of filters.flatMap((filter) => this.normalizeFilter(filter))) {
        for (const [template, , args] of clause.matchAll(FILTER_TEMPLATE)) {
          const name = FILTER_REFERENCE.exec(args)?.[2];
          if (name && times.includes(this.splitReference(name).path.at(-1) ?? '')) {
            return template;
          }
        }
      }
    }
    return undefined;
  }

  /**
   * The measure that provides an input. An input with a filter or time offset needs a measure of
   * its own: the metric that it changes keeps its value everywhere else.
   */
  private resolveInputMeasure(
    metric: MetricFlowMetric,
    ref: MetricFlowMetricInput & { role: string },
    measureName: string,
    model: ParsedSemanticModel,
    scopes: Map<string, FilterScope>,
    metricFilter?: string,
  ): string {
    const inputFilter = this.translateFilters(scopes.get(ref.name), ref.filter);
    const filter = this.combineClauses([inputFilter, metricFilter].filter((clause) => clause !== undefined));
    const offset = this.readOffset(ref, scopes.get(ref.name));
    if (!filter && typeof offset !== 'object') {
      return measureName;
    }
    // MetricFlow reserves double underscores, so no metric or measure can have this name.
    const name = `${metric.name}__${ref.role}`;
    const earlier = typeof offset === 'object' ? offset : undefined;
    const details = [earlier && `${earlier.offset} earlier`, filter && `as filtered in ${metric.name}`].filter(Boolean);
    this.addChangedMeasure(model, measureName, name, `${ref.name} ${details.join(', ')}`, filter, earlier);
    return name;
  }

  /** Add a measure that is another one with a filter, an offset or both. */
  private addChangedMeasure(
    model: ParsedSemanticModel,
    measureName: string,
    name: string,
    description: string,
    filter: string | undefined,
    offset: MeasureWindow | undefined,
  ): void {
    const measure = model.measures.find((m) => m.name === measureName);
    const details = { name, label: this.toTitleCase(name), description };
    if (!measure || !this.hasWindow(model, measureName)) {
      model.measures.push({
        type: 'derived',
        ...details,
        expr: measureName,
        dependsOn: [measureName],
        ...(filter ? { filter } : {}),
        ...(offset ? { window: offset } : {}),
      });
      return;
    }
    // ktx can't filter the value of a window, only the rows that it reads.
    if (measure.type === 'simple' || measure.window) {
      const clauses = [measure.filter, filter].filter((clause) => clause !== undefined);
      const combined = this.combineClauses(clauses);
      const window = measure.window && { ...measure.window, ...(offset ? { offset: offset.offset } : {}) };
      model.measures.push({ ...measure, ...details, ...(combined ? { filter: combined } : {}), window });
      return;
    }
    const inputs = new Map((measure.dependsOn ?? []).map((input) => [input, `${name}__${input}`]));
    for (const [input, changedInput] of inputs) {
      this.addChangedMeasure(model, input, changedInput, description, filter, offset);
    }
    const expr = this.replaceNames(measure.expr, inputs);
    model.measures.push({ ...measure, ...details, expr, dependsOn: [...inputs.values()] });
  }

  /** Whether a measure has a window or offset, or uses one that has. */
  private hasWindow(model: ParsedSemanticModel, measureName: string): boolean {
    const measure = model.measures.find((m) => m.name === measureName);
    const inputs = measure?.type === 'derived' ? (measure.dependsOn ?? []) : [];
    return Boolean(measure?.window) || inputs.some((input) => this.hasWindow(model, input));
  }

  /** Replace names in a formula all at once: a new name can be the name of another input. */
  private replaceNames(expr: string, names: Map<string, string>): string {
    return expr.replace(/\w+/g, (word) => names.get(word) ?? word);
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
    metrics: MetricFlowMetric[],
    measureToModel: Map<string, string>,
    models: ParsedSemanticModel[],
    scopes: Map<string, FilterScope>,
    crossModelMetrics: CrossModelMetric[],
    warnings: string[],
  ): void {
    const renamedMeasures = this.renameShadowedMeasures(metrics, measureToModel, models);

    // Build metric→model index from simple and cumulative metrics (needed for derived-of-derived resolution)
    const metricToModel = new Map<string, string>();
    for (const metric of metrics) {
      if (metric.type === 'simple' || metric.type === 'cumulative') {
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
      if (metric.type !== 'simple' && metric.type !== 'cumulative') {
        continue;
      }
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

      const filter = this.translateMeasureMetricFilter(metric, scopes.get(metric.name));

      const window = metric.type === 'cumulative' ? this.readWindow(metric, scopes.get(metric.name)) : undefined;

      if ((filter || typeof window === 'object') && baseMeasure.type === 'simple') {
        // Filtered or cumulative metric: create a NEW measure (copy of base with metric's identity)
        this.putMeasure(model, {
          ...baseMeasure,
          name: metric.name,
          label: metric.label ?? this.toTitleCase(metric.name),
          description: metric.description?.trim() || baseMeasure.description,
          ...(filter ? { filter } : {}),
          ...(typeof window === 'object' ? { window } : {}),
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
    }

    // An input is a listed metric, or — with dbt `create_metric: true` — a bare measure that no
    // `metrics:` entry lists. A listed metric that did not resolve is unsupported, not a fallback to
    // a measure that happens to share its name.
    const listedMetricNames = new Set(metrics.map((m) => m.name));
    const resolveInput = (name: string): { model: string; measure: string } | undefined => {
      const metricModel = metricToModel.get(name);
      if (metricModel) {
        return { model: metricModel, measure: metricToMeasureName.get(name) ?? name };
      }
      if (listedMetricNames.has(name)) {
        return undefined;
      }
      const measureModel = measureToModel.get(name);
      if (measureModel) {
        return { model: measureModel, measure: renamedMeasures.get(name) ?? name };
      }
      return undefined;
    };

    // A derived or ratio metric can be listed before the inputs it builds on, so resolve in
    // dependency order: handle one only once every derived/ratio input it uses has been handled.
    const derivedMetrics = metrics.filter((m) => m.type === 'derived' || m.type === 'ratio');
    const derivedNames = new Set(derivedMetrics.map((m) => m.name));
    const handled = new Set<string>();
    const inputsReady = (metric: MetricFlowMetric): boolean =>
      this.getReferencedMetrics(metric).every((ref) => !derivedNames.has(ref.name) || handled.has(ref.name));

    let progressed = true;
    while (progressed) {
      progressed = false;
      for (const metric of derivedMetrics) {
        if (handled.has(metric.name) || !inputsReady(metric)) {
          continue;
        }
        handled.add(metric.name);
        progressed = true;
        this.resolveDerivedMetric(metric, resolveInput, metricToModel, scopes, models, crossModelMetrics, warnings);
      }
    }
    // Anything left is part of a dependency cycle; resolve it anyway, and it will skip.
    for (const metric of derivedMetrics) {
      if (!handled.has(metric.name)) {
        this.resolveDerivedMetric(metric, resolveInput, metricToModel, scopes, models, crossModelMetrics, warnings);
      }
    }
  }

  private resolveDerivedMetric(
    metric: MetricFlowMetric,
    resolveInput: (name: string) => { model: string; measure: string } | undefined,
    metricToModel: Map<string, string>,
    scopes: Map<string, FilterScope>,
    models: ParsedSemanticModel[],
    crossModelMetrics: CrossModelMetric[],
    warnings: string[],
  ): void {
    const referencedMetrics = this.getReferencedMetrics(metric);
    if (referencedMetrics.length === 0) {
      return;
    }

    const inputs: Array<{ ref: MetricFlowMetricInput & { role: string }; model: string; measure: string }> = [];
    for (const ref of referencedMetrics) {
      const resolution = resolveInput(ref.name);
      if (!resolution) {
        // An input is neither a listed metric nor a measure ktx imported (itself skipped, or not
        // a metric at all).
        warnings.push(`Metric '${metric.name}': it uses '${ref.name}', which is not supported, skipped`);
        return;
      }
      inputs.push({ ref, model: resolution.model, measure: resolution.measure });
    }

    const ownerModels = new Set(inputs.map(({ model }) => model));
    const crossModelInputs = referencedMetrics.filter((ref) => crossModelMetrics.some(({ name }) => name === ref.name));
    if (ownerModels.size > 1 || crossModelInputs.length > 0) {
      const filtered = crossModelInputs.find((ref) => metric.filter || ref.filter);
      if (filtered) {
        warnings.push(
          `Metric '${metric.name}': a filter on '${filtered.name}', whose inputs span semantic models, is not supported, skipped`,
        );
        return;
      }
      // Each source has its own time column, so no query can show their days next to each other.
      const timed = inputs.find(
        ({ ref, model, measure }) =>
          ref.offset_window || models.some((owner) => owner.name === model && this.hasWindow(owner, measure)),
      );
      if (timed) {
        warnings.push(
          `Metric '${metric.name}': '${timed.ref.name}' with a time window or offset next to an input of another semantic model is not supported, skipped`,
        );
        return;
      }
      crossModelMetrics.push(this.resolveCrossModelMetric(metric, inputs, scopes, models));
      metricToModel.set(metric.name, inputs[0].model);
      return;
    }

    const ownerModelName = [...ownerModels][0];
    const model = models.find((m) => m.name === ownerModelName);
    if (!model) {
      return;
    }

    const filter = this.translateFilters(scopes.get(metric.name), metric.filter);
    const filterInputs = inputs.some(({ ref, measure }) => ref.offset_window || this.hasWindow(model, measure));
    const dependsOn = inputs.map(({ ref, measure }) =>
      this.resolveInputMeasure(metric, ref, measure, model, scopes, filterInputs ? filter : undefined),
    );

    this.putMeasure(model, {
      type: 'derived' as const,
      name: metric.name,
      expr: this.buildFormula(metric, dependsOn),
      dependsOn,
      label: metric.label ?? this.toTitleCase(metric.name),
      description: metric.description?.trim() || undefined,
      ...(filter && !filterInputs ? { filter } : {}),
    });

    // Register this derived metric so a derived-of-derived input can find it.
    metricToModel.set(metric.name, ownerModelName);
  }

  /** The filter of such a metric goes to its inputs, because ktx can't filter a measure of two sources. */
  private resolveCrossModelMetric(
    metric: MetricFlowMetric,
    inputs: Array<{ ref: MetricFlowMetricInput & { role: string }; model: string; measure: string }>,
    scopes: Map<string, FilterScope>,
    models: ParsedSemanticModel[],
  ): CrossModelMetric {
    const existing = new Set(models.flatMap((model) => model.measures));
    const refs = inputs.flatMap(({ ref, model: modelName, measure }) => {
      const model = models.find((m) => m.name === modelName);
      if (!model) {
        return [];
      }
      const filter = this.translateFilters(scopes.get(ref.name), metric.filter);
      const input = this.resolveInputMeasure(metric, ref, measure, model, scopes, filter);
      return [{ model: model.name, measure: input }];
    });
    return {
      name: metric.name,
      description: metric.description?.trim() || undefined,
      expr: this.buildFormula(
        metric,
        refs.map((_, i) => crossModelInput(i)),
      ),
      inputs: refs,
      ownMeasures: models.flatMap((model) =>
        model.measures
          .filter((measure) => !existing.has(measure))
          .map((measure) => ({ model: model.name, measure: measure.name })),
      ),
    };
  }

  /** The formula of a derived or ratio metric, with `names` for its inputs. */
  private buildFormula(metric: MetricFlowMetric, names: string[]): string {
    if (metric.type === 'ratio' && !metric.type_params.expr) {
      const [numerator, denominator] = names;
      return numerator && denominator ? `${numerator} / NULLIF(${denominator}, 0)` : names.join(' / ');
    }
    const inputs = this.getReferencedMetrics(metric).map((ref) => ref.alias ?? ref.name);
    return this.replaceNames(metric.type_params.expr ?? '', new Map(inputs.map((input, i) => [input, names[i]])));
  }

  /**
   * Translate MetricFlow Jinja filter syntax to raw SQL.
   * {{ Dimension('entity__dimension') }} → the dimension's column or expression in the scope's model.
   * A template without a translation stays as it is, see `findUntranslatedTemplate`.
   */
  translateJinjaFilter(filter: string, scope?: FilterScope): string {
    return filter
      .replace(FILTER_TEMPLATE, (template, kind: string, args: string, modifier: string) => {
        const name = FILTER_REFERENCE.exec(args);
        if (!name) {
          return template;
        }
        return this.translateReference(name[2], kind, args.slice(name[0].length), modifier, scope) ?? template;
      })
      .trim();
  }

  /** The first template in a translated filter that has no translation. */
  private findUntranslatedTemplate(filter: string | undefined): string | undefined {
    return /\{\{.*?\}\}|\{%.*?%\}/s.exec(filter ?? '')?.[0];
  }

  /** `order__ordered_at__month` is the same as `order__ordered_at` with the grain `month`. */
  private splitReference(ref: string): { path: string[]; suffix?: string } {
    const path = ref.split('__');
    const hasSuffix = (path.length > 2 || path[0] === 'metric_time') && TIME_GRAINS.has(path[path.length - 1]);
    return hasSuffix ? { path: path.slice(0, -1), suffix: path[path.length - 1] } : { path };
  }

  /** The SQL for a `Dimension`, `TimeDimension` or `Entity`, or undefined if ktx has none. */
  private translateReference(
    ref: string,
    kind: string,
    options: string,
    modifier: string,
    scope: FilterScope | undefined,
  ): string | undefined {
    let { path, suffix } = this.splitReference(ref);
    const grain =
      /^\.\s*grain\s*\(\s*['"](\w+)['"]\s*\)$/.exec(modifier)?.[1] ??
      (kind === 'TimeDimension'
        ? /^\s*,\s*(?:time_granularity_name\s*=\s*)?['"](\w+)['"]/.exec(options)?.[1]
        : undefined) ??
      suffix;
    if ((modifier && !grain) || /date_part_name/.test(options) || (grain && !TIME_GRAINS.has(grain.toLowerCase()))) {
      return undefined;
    }
    if (path[path.length - 1] === 'metric_time') {
      if (!scope?.model || !scope.timeDimension) {
        return undefined;
      }
      path = [scope.timeDimension];
    }
    // An entity path leads to another model.
    const column = this.resolveFilterReference(path, scope?.model, /\[\s*['"]/.test(options));
    return grain ? `DATE_TRUNC('${grain.toLowerCase()}', ${column})` : column;
  }

  /** The SQL for a dimension or entity such as `order__size`. One of another model keeps its bare name. */
  private resolveFilterReference(path: string[], model: ParsedSemanticModel | undefined, otherModel: boolean): string {
    const name = path[path.length - 1];
    const throughForeignEntity = model?.entities.some((e) => e.type === 'foreign' && e.name === path[0]);
    if (!model || otherModel || path.length > 2 || (path.length === 2 && throughForeignEntity)) {
      return name;
    }
    const expr =
      model.dimensions.find((d) => d.name === name)?.column ?? model.entities.find((e) => e.name === name)?.expr ?? name;
    return /^[\w."`]+$/.test(expr) ? expr : `(${expr})`;
  }

  /** The table of a semantic model: a dbt `ref()` or `source()`, or a plain table name. */
  private extractModelRef(modelStr: string): string {
    return dbtTableName(modelStr) ?? modelStr;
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
