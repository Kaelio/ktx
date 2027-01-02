import type { SemanticLayerSource } from '../../../../context/sl/types.js';
import { type Formula, NEGATE_PRECEDENCE, NOT_PRECEDENCE, parseFormula, PRECEDENCE, UnsupportedFormulaError } from './formula.js';

type Measure = SemanticLayerSource['measures'][number];

interface SigmaMetric {
  name?: string;
  formula: string;
  description?: string;
}

/** What a name in a formula stands for: a column of the source, or the formula of a calculated column. */
type FormulaColumn = { sql: string; type?: string } | { formula: string };

interface MetricScope {
  /** The column a reference such as `Price` or `ORDERS/Price` names, if there is one. */
  findColumn: (path: string) => FormulaColumn | undefined;
  nameFor: (base: string) => string;
}

/**
 * A formula as SQL. `row` has a value for each row, `aggregate` one for each group, and
 * `constant` is the same everywhere.
 */
interface Sql {
  sql: string;
  level: 'row' | 'aggregate' | 'constant';
  /** Type of the value, if it's known. */
  type?: string;
  /** How tightly its operator binds, if it's an operation. */
  precedence?: number;
}

const AGGREGATES: Record<string, string> = {
  SUM: 'sum',
  AVG: 'avg',
  MIN: 'min',
  MAX: 'max',
  MEDIAN: 'median',
  COUNT: 'count',
  COUNTDISTINCT: 'count',
  NDV: 'count',
};

const COMPARISON_PRECEDENCE = PRECEDENCE['='] ?? 0;

interface Aggregate {
  call: (value: string) => string;
  value: string;
  condition?: string;
}

/** Translates the metrics of one table into measures. */
class MetricTranslator {
  private readonly names = new Map<SigmaMetric, string>();
  private readonly results = new Map<SigmaMetric, Measure | UnsupportedFormulaError>();
  private readonly inProgress = new Set<unknown>();

  constructor(
    private readonly metrics: SigmaMetric[],
    private readonly scope: MetricScope,
  ) {
    for (const metric of metrics) {
      this.names.set(metric, scope.nameFor(metric.name ?? metric.formula));
    }
  }

  measureFor(metric: SigmaMetric): Measure {
    let result = this.results.get(metric);
    if (!result) {
      try {
        result = this.once(metric, () => this.translateMetric(metric));
      } catch (error) {
        if (!(error instanceof UnsupportedFormulaError)) throw error;
        result = error;
      }
      this.results.set(metric, result);
    }
    if (result instanceof UnsupportedFormulaError) throw result;
    return result;
  }

  private translateMetric(metric: SigmaMetric): Measure {
    const formula = parseFormula(metric.formula);
    const base = { name: this.names.get(metric) ?? '', ...(metric.description ? { description: metric.description } : {}) };
    const aggregate = this.aggregate(formula);
    if (aggregate) {
      const { call, value, condition } = aggregate;
      return { ...base, expr: call(value), ...(condition ? { filter: condition } : {}) };
    }
    const { sql, level } = this.translate(formula);
    if (level !== 'aggregate') throw new UnsupportedFormulaError("it doesn't aggregate its rows");
    return { ...base, expr: sql };
  }

  /** Runs `translate`, unless it's already running for `item`, which then refers to itself. */
  private once<T>(item: unknown, translate: () => T): T {
    if (this.inProgress.has(item)) throw new UnsupportedFormulaError('it refers to itself');
    this.inProgress.add(item);
    try {
      return translate();
    } finally {
      this.inProgress.delete(item);
    }
  }

  private translate(formula: Formula): Sql {
    switch (formula.kind) {
      case 'literal':
        return translateLiteral(formula.value);
      case 'reference':
        return this.translateReference(formula.path);
      case 'not':
      case 'negate': {
        const isNot = formula.kind === 'not';
        const precedence = isNot ? NOT_PRECEDENCE : NEGATE_PRECEDENCE;
        const { sql, level } = this.translateOperand(formula.operand, precedence);
        return { sql: `${isNot ? 'NOT ' : '-'}${sql}`, level, type: isNot ? 'boolean' : 'number', precedence };
      }
      case 'binary':
        return this.translateBinary(formula);
      case 'call':
        return this.translateCall(formula);
    }
  }

  /** In parentheses if it's an operation that doesn't bind tighter than `precedence`. */
  private translateOperand(formula: Formula, precedence: number): Sql {
    const translated = this.translate(formula);
    if ((translated.precedence ?? Infinity) > precedence) return translated;
    return { ...translated, sql: `(${translated.sql})`, precedence: undefined };
  }

  private translateBinary({ operator, left, right }: Extract<Formula, { kind: 'binary' }>): Sql {
    const precedence = PRECEDENCE[operator] ?? 0;
    const isComparison = precedence === COMPARISON_PRECEDENCE;
    const a = this.translateOperand(left, isComparison ? precedence : precedence - 1);
    const b = this.translateOperand(right, precedence);
    const level = commonLevel([a, b]);
    if (isComparison && (a.sql === 'NULL' || b.sql === 'NULL')) {
      throw new UnsupportedFormulaError('it compares a value with Null');
    }
    const type = precedence <= COMPARISON_PRECEDENCE ? 'boolean' : 'number';
    if (operator === '/' && level !== 'aggregate') {
      // Sigma keeps the fraction of two whole numbers, and a division by zero is Null. The
      // semantic layer does this by itself, except within an aggregate.
      const divisor = right.kind === 'literal' && right.value !== 0 ? b.sql : `NULLIF(${this.translate(right).sql}, 0)`;
      return { sql: `${a.sql} * 1.0 / ${divisor}`, level, type, precedence };
    }
    return { sql: `${a.sql} ${operator} ${b.sql}`, level, type, precedence };
  }

  private translateReference(path: string): Sql {
    const column = this.scope.findColumn(path);
    if (column && 'sql' in column) return { ...column, level: 'row' };
    if (column) {
      const translated = this.once(column.formula, () => this.translate(parseFormula(column.formula)));
      if (translated.level === 'aggregate') {
        throw new UnsupportedFormulaError(`the calculated column [${path}] aggregates rows itself`);
      }
      return { ...translated, level: 'row' };
    }
    const metricName = path.replace(/^Metrics\//i, '').toLowerCase();
    const metric = this.metrics.find(({ name }) => name?.toLowerCase() === metricName);
    if (!metric) throw new UnsupportedFormulaError(`[${path}] isn't a column or metric of the table`);
    try {
      return { sql: this.measureFor(metric).name, level: 'aggregate' };
    } catch (error) {
      if (!(error instanceof UnsupportedFormulaError) || this.inProgress.has(metric)) throw error;
      throw new UnsupportedFormulaError(`the metric "${metric.name}" that it uses is left out`);
    }
  }

  private translateCall(formula: Extract<Formula, { kind: 'call' }>): Sql {
    const aggregate = this.aggregate(formula);
    if (aggregate) {
      const { call, value, condition } = aggregate;
      const counted = value === '*' ? '1' : value;
      return {
        sql: call(condition ? `CASE WHEN ${condition} THEN ${counted} END` : value),
        level: 'aggregate',
      };
    }

    const args = formula.args.map((arg) => this.translate(arg));
    const values = args.map(({ sql }) => sql);
    const level = commonLevel(args);
    const needs = (isValid: boolean) => {
      if (!isValid) throw new UnsupportedFormulaError(`${formula.name}() has ${args.length} arguments`);
    };
    switch (formula.name.toUpperCase()) {
      case 'IF': {
        needs(args.length >= 2);
        const branches: string[] = [];
        for (let index = 0; index + 1 < values.length; index += 2) {
          branches.push(`WHEN ${values[index]} THEN ${values[index + 1]}`);
        }
        const otherwise = values.length % 2 === 1 ? ` ELSE ${values.at(-1)}` : '';
        return { sql: `CASE ${branches.join(' ')}${otherwise} END`, level, type: args[1]?.type };
      }
      case 'ISNULL':
      case 'ISNOTNULL': {
        needs(args.length === 1);
        const [arg] = formula.args.map((operand) => this.translateOperand(operand, COMPARISON_PRECEDENCE).sql);
        return { sql: `${arg} IS ${/not/i.test(formula.name) ? 'NOT ' : ''}NULL`, level, type: 'boolean', precedence: COMPARISON_PRECEDENCE };
      }
      case 'IN': {
        needs(args.length >= 2);
        const [value] = formula.args.map((operand) => this.translateOperand(operand, COMPARISON_PRECEDENCE).sql);
        return { sql: `${value} IN (${values.slice(1).join(', ')})`, level, type: 'boolean', precedence: COMPARISON_PRECEDENCE };
      }
      case 'COALESCE':
        needs(args.length >= 1);
        return { sql: `COALESCE(${values.join(', ')})`, level, type: args[0]?.type };
      case 'ZN':
        needs(args.length === 1);
        return { sql: `COALESCE(${values[0]}, 0)`, level, type: 'number' };
      default:
        throw new UnsupportedFormulaError(`${formula.name}() isn't supported`);
    }
  }

  /** The parts of an aggregate such as `SumIf([Price], [State] = "TX")`, or null for other formulas. */
  private aggregate(formula: Formula): Aggregate | null {
    if (formula.kind !== 'call') return null;
    const name = formula.name.toUpperCase();
    const isConditional = name.endsWith('IF') && name !== 'IF' && name !== 'NULLIF';
    const baseName = isConditional ? name.slice(0, -2) : name;
    const sqlName = AGGREGATES[baseName];
    if (!sqlName) return null;

    const countsRows = name === 'COUNTIF' || (name === 'COUNT' && formula.args.length === 0);
    const fields = countsRows ? [] : formula.args.slice(0, 1);
    const conditions = isConditional ? formula.args.slice(fields.length) : [];
    if (
      (!countsRows && fields.length === 0) ||
      (isConditional && conditions.length === 0) ||
      (!isConditional && formula.args.length > 1)
    ) {
      throw new UnsupportedFormulaError(`${formula.name}() has ${formula.args.length} arguments`);
    }

    const perRow = (arg: Formula, translated: Sql) => {
      if (translated.level === 'aggregate') {
        throw new UnsupportedFormulaError(`${formula.name}() contains another aggregate`);
      }
      return translated.sql;
    };
    const [field] = fields.map((arg) => this.translate(arg));
    const value = field && fields[0] ? perRow(fields[0], field) : '*';
    const condition = conditions
      .map((arg) => perRow(arg, this.translateOperand(arg, conditions.length > 1 ? (PRECEDENCE.OR ?? 0) : 0)))
      .join(' AND ');
    const isDistinct = baseName === 'COUNTDISTINCT' || baseName === 'NDV';
    return {
      call: (argument) => `${sqlName}(${isDistinct ? 'distinct ' : ''}${argument})`,
      value: sqlName === 'count' && field ? withoutEmptyText(field) : value,
      ...(condition ? { condition } : {}),
    };
  }
}

/** Sigma's counts leave out empty text, like Null. */
function withoutEmptyText({ sql, type }: Sql): string {
  if (type === 'string') return `NULLIF(${sql}, '')`;
  return type ? sql : `CASE WHEN CAST(${sql} AS VARCHAR) != '' THEN ${sql} END`;
}

function translateLiteral(value: string | number | boolean | null): Sql {
  if (value === null) return { sql: 'NULL', level: 'constant' };
  if (typeof value === 'string') {
    return { sql: `'${value}'`, level: 'constant', type: 'string' };
  }
  return { sql: String(value).toUpperCase(), level: 'constant', type: typeof value };
}

function commonLevel(parts: Sql[]): Sql['level'] {
  const levels = new Set(parts.map(({ level }) => level));
  if (levels.has('aggregate') && levels.has('row')) {
    throw new UnsupportedFormulaError('it combines an aggregate with the values of single rows');
  }
  return levels.has('aggregate') ? 'aggregate' : levels.has('row') ? 'row' : 'constant';
}

/** The measures for a table's metrics. A metric that can't be translated is left out with a warning. */
export function measuresFor(metrics: SigmaMetric[], scope: MetricScope): { measures: Measure[]; warnings: string[] } {
  const translator = new MetricTranslator(metrics, scope);
  const measures: Measure[] = [];
  const warnings: string[] = [];
  for (const metric of metrics) {
    try {
      measures.push(translator.measureFor(metric));
    } catch (error) {
      if (!(error instanceof UnsupportedFormulaError)) throw error;
      warnings.push(`left out the metric "${metric.name ?? metric.formula}", because ${error.message}.`);
    }
  }
  return { measures, warnings };
}
