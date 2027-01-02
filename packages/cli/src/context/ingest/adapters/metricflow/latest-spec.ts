import type {
  MetricFlowDimension,
  MetricFlowEntity,
  MetricFlowFilter,
  MetricFlowMeasure,
  MetricFlowMetric,
  MetricFlowMetricInput,
  MetricFlowSemanticModel,
  MetricFlowYaml,
} from './deep-parse.js';

/** An entity or dimension on a column. The column gives it a name and description if it has none. */
interface ColumnField<Type extends string> {
  type: Type;
  name?: string;
  description?: string;
  label?: string;
}

interface Column {
  name: string;
  description?: string;
  /** The grain of a time dimension on this column. */
  granularity?: string;
  /** The settings, or only the type, such as `entity: primary`. */
  entity?: MetricFlowEntity['type'] | ColumnField<MetricFlowEntity['type']>;
  dimension?: MetricFlowDimension['type'] | ColumnField<MetricFlowDimension['type']>;
}

interface LatestMetric {
  name: string;
  label?: string;
  description?: string;
  type?: MetricFlowMetric['type'];
  filter?: MetricFlowFilter;
  agg?: string;
  expr?: string;
  percentile?: number;
  percentile_type?: string;
  non_additive_dimension?: Record<string, unknown>;
  agg_time_dimension?: string;
  input_metrics?: Array<string | MetricFlowMetricInput>;
  numerator?: string | MetricFlowMetricInput;
  denominator?: string | MetricFlowMetricInput;
  input_metric?: string | MetricFlowMetricInput;
  window?: string;
  grain_to_date?: string;
  period_agg?: string;
  entity?: string;
  calculation?: string;
  base_metric?: string | MetricFlowMetricInput;
  conversion_metric?: string | MetricFlowMetricInput;
  config?: Record<string, unknown>;
}

type LatestDimension = MetricFlowDimension & { granularity?: string };

interface DbtModel {
  name: string;
  description?: string;
  semantic_model?: boolean | { name?: string; enabled?: boolean } | null;
  agg_time_dimension?: string;
  primary_entity?: string;
  columns?: Column[];
  derived_semantics?: { entities?: MetricFlowEntity[]; dimensions?: LatestDimension[] };
  metrics?: LatestMetric[];
}

interface DbtYaml {
  models?: DbtModel[];
  semantic_models?: MetricFlowSemanticModel[];
  metrics?: Array<MetricFlowMetric | LatestMetric>;
}

/**
 * The semantic models and metrics of a parsed YAML file, in the shape of dbt's legacy spec.
 * In the latest spec (dbt 1.12 and later) a semantic model is part of its dbt model, simple
 * metrics replace measures, and metrics have no `type_params`.
 * Semantic models and metrics with `config: { enabled: false }` are left out, as in dbt.
 * See https://docs.getdbt.com/docs/build/latest-metrics-spec
 */
export function readMetricflowDefinitions(yaml: unknown): Required<MetricFlowYaml> {
  const file = (isObject(yaml) ? yaml : {}) as DbtYaml;
  const models = objects(file.models).filter(hasSemanticModel);
  return {
    semantic_models: [...enabled(file.semantic_models), ...models.map(toLegacySemanticModel)],
    // Metrics outside a model can use the ones inside it, so they come last.
    metrics: [...models.flatMap((model) => enabled(model.metrics)), ...enabled(file.metrics)].map(toLegacyMetric),
  };
}

function isObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function objects<T>(values: T[] | undefined): T[] {
  return Array.isArray(values) ? values.filter(isObject) : [];
}

function enabled<T extends { config?: Record<string, unknown> }>(values: T[] | undefined): T[] {
  return objects(values).filter((value) => value.config?.enabled !== false);
}

function hasSemanticModel({ semantic_model: semanticModel }: DbtModel): boolean {
  // `semantic_model:` with nothing after it is null, which dbt reads as not set.
  return isObject(semanticModel) ? semanticModel.enabled !== false : semanticModel === true;
}

/** A simple metric of the latest spec, which is a measure and a metric in the legacy spec. */
function isAggregation(metric: LatestMetric): metric is LatestMetric & { agg: string } {
  return (metric.type ?? 'simple') === 'simple' && Boolean(metric.agg);
}

function toLegacySemanticModel(model: DbtModel): MetricFlowSemanticModel {
  const settings = isObject(model.semantic_model) ? model.semantic_model : undefined;
  const columns = objects(model.columns);
  return {
    name: settings?.name ?? model.name,
    description: model.description,
    model: `ref('${model.name}')`,
    defaults: { agg_time_dimension: model.agg_time_dimension },
    primary_entity: model.primary_entity,
    entities: [
      ...columns.flatMap((column) => fromColumn(column, column.entity)),
      ...objects(model.derived_semantics?.entities),
    ],
    dimensions: [
      ...columns.flatMap((column) =>
        fromColumn(column, column.dimension).map((dimension) => ({ ...dimension, granularity: column.granularity })),
      ),
      ...objects(model.derived_semantics?.dimensions),
    ].map(toLegacyDimension),
    measures: enabled(model.metrics).filter(isAggregation).map(toLegacyMeasure),
  };
}

function toLegacyDimension({ granularity, ...dimension }: LatestDimension): MetricFlowDimension {
  return granularity ? { ...dimension, type_params: { time_granularity: granularity } } : dimension;
}

function fromColumn<Type extends string>(column: Column, field: Type | ColumnField<Type> | undefined) {
  if (!field) {
    return [];
  }
  const settings: ColumnField<Type> = typeof field === 'object' ? field : { type: field };
  return [
    {
      ...settings,
      name: settings.name ?? column.name,
      description: settings.description ?? column.description,
      expr: column.name,
    },
  ];
}

function toLegacyMeasure(metric: LatestMetric & { agg: string }): MetricFlowMeasure {
  return {
    name: metric.name,
    label: metric.label,
    description: metric.description,
    agg: metric.agg,
    expr: metric.expr,
    non_additive_dimension: metric.non_additive_dimension,
    agg_time_dimension: metric.agg_time_dimension,
    agg_params: {
      percentile: metric.percentile,
      use_discrete_percentile: metric.percentile_type?.toLowerCase() === 'discrete',
    },
  };
}

function toLegacyMetric(metric: MetricFlowMetric | LatestMetric): MetricFlowMetric {
  if ('type_params' in metric) {
    return metric;
  }
  return {
    name: metric.name,
    label: metric.label,
    description: metric.description,
    type: metric.type ?? 'simple',
    filter: metric.filter,
    type_params: {
      measure: isAggregation(metric) ? metric.name : metric.input_metric,
      expr: metric.expr,
      metrics: metric.input_metrics,
      numerator: metric.numerator,
      denominator: metric.denominator,
      cumulative_type_params: {
        metric: metric.input_metric,
        window: metric.window,
        grain_to_date: metric.grain_to_date,
        period_agg: metric.period_agg,
      },
      conversion_type_params: {
        entity: metric.entity,
        calculation: metric.calculation,
        base_measure: metric.base_metric,
        conversion_measure: metric.conversion_metric,
        window: metric.window,
      },
    },
  };
}
