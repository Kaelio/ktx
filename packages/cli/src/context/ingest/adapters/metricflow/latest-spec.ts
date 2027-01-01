type YamlObject = Record<string, unknown>;

interface MetricflowDefinitions {
  semantic_models: YamlObject[];
  metrics: YamlObject[];
}

/**
 * The semantic models and metrics of a parsed YAML file, in the shape of dbt's legacy spec.
 * In the latest spec (dbt 1.12 and later) a semantic model is part of its dbt model, simple
 * metrics replace measures, and metrics have no `type_params`.
 * See https://docs.getdbt.com/docs/build/latest-metrics-spec
 */
export function readMetricflowDefinitions(yaml: unknown): MetricflowDefinitions {
  const file = isObject(yaml) ? yaml : {};
  const semanticModels = objects(file.semantic_models);
  const metrics: YamlObject[] = [];
  for (const model of objects(file.models).filter(hasSemanticModel)) {
    const modelMetrics = objects(model.metrics);
    semanticModels.push(toLegacySemanticModel(model, modelMetrics.filter(isAggregation)));
    // The import skips a measure that can't be added up over time, and every metric that uses it.
    metrics.push(...modelMetrics.filter((metric) => !metric.non_additive_dimension));
  }
  // Metrics outside a model can use the ones inside it, so they come last.
  metrics.push(...objects(file.metrics));
  return { semantic_models: semanticModels, metrics: metrics.map(toLegacyMetric) };
}

function isObject(value: unknown): value is YamlObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function objects(value: unknown): YamlObject[] {
  return Array.isArray(value) ? value.filter(isObject) : [];
}

function hasSemanticModel({ semantic_model: semanticModel }: YamlObject): boolean {
  return semanticModel === true || (isObject(semanticModel) && semanticModel.enabled !== false);
}

/** A simple metric of the latest spec, which is a measure and a metric in the legacy spec. */
function isAggregation(metric: YamlObject): boolean {
  return metricType(metric) === 'simple' && metric.agg !== undefined;
}

function metricType(metric: YamlObject): unknown {
  return metric.type ?? 'simple';
}

function toLegacySemanticModel(model: YamlObject, aggregations: YamlObject[]): YamlObject {
  const semanticModel = isObject(model.semantic_model) ? model.semantic_model : {};
  const derived = isObject(model.derived_semantics) ? model.derived_semantics : {};
  const columns = objects(model.columns);
  return {
    name: semanticModel.name ?? model.name,
    description: model.description,
    model: `ref('${model.name}')`,
    defaults: { agg_time_dimension: model.agg_time_dimension },
    primary_entity: model.primary_entity,
    entities: [...columns.flatMap((column) => fromColumn(column, 'entity')), ...objects(derived.entities)],
    dimensions: [...columns.flatMap((column) => fromColumn(column, 'dimension')), ...objects(derived.dimensions)],
    measures: aggregations.map((metric) => ({
      name: metric.name,
      label: metric.label,
      description: metric.description,
      agg: metric.agg,
      expr: metric.expr,
      non_additive_dimension: metric.non_additive_dimension,
      agg_params: {
        percentile: metric.percentile,
        use_discrete_percentile: metric.percentile_type === 'discrete',
      },
    })),
  };
}

/** The entity or dimension on a column: its settings, or only its type, such as `entity: primary`. */
function fromColumn(column: YamlObject, key: 'entity' | 'dimension'): YamlObject[] {
  const value = column[key];
  if (!value) {
    return [];
  }
  const settings = isObject(value) ? value : { type: value };
  return [
    {
      ...settings,
      name: settings.name ?? column.name,
      description: settings.description ?? column.description,
      expr: column.name,
    },
  ];
}

function toLegacyMetric(metric: YamlObject): YamlObject {
  if (metric.type_params !== undefined) {
    return metric;
  }
  return {
    name: metric.name,
    label: metric.label,
    description: metric.description,
    type: metricType(metric),
    filter: metric.filter,
    type_params: {
      measure: isAggregation(metric) ? metric.name : metric.input_metric,
      expr: metric.expr,
      metrics: metric.input_metrics,
      numerator: metric.numerator,
      denominator: metric.denominator,
      cumulative_type_params: {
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
