/** A part of a Sigma formula, such as `Sum([Price]) / Count()`. */
export type Formula =
  | { kind: 'reference'; path: string }
  | { kind: 'literal'; value: string | number | boolean | null }
  | { kind: 'call'; name: string; args: Formula[] }
  | { kind: 'not' | 'negate'; operand: Formula }
  | { kind: 'binary'; operator: string; left: Formula; right: Formula };

/** Why a formula can't be imported, as the end of a sentence: "because ...". */
export class UnsupportedFormulaError extends Error {}

const TOKEN = /\s*(?:(\[[^\]]+\])|("(?:[^"\\]|\\.)*")|(\d+(?:\.\d+)?|\.\d+)|([a-z_]\w*)|(!=|<=|>=|[-+*/=<>(),]))/iy;

/** How tightly operators bind, in Sigma and in SQL. */
export const PRECEDENCE: Record<string, number> = {
  OR: 1,
  AND: 2,
  '=': 4,
  '!=': 4,
  '<': 4,
  '<=': 4,
  '>': 4,
  '>=': 4,
  '+': 5,
  '-': 5,
  '*': 6,
  '/': 6,
};
export const NOT_PRECEDENCE = 3;
export const NEGATE_PRECEDENCE = 7;

const CONSTANTS = new Map<string, boolean | null>([
  ['TRUE', true],
  ['FALSE', false],
  ['NULL', null],
]);

type Token = { kind: 'reference' | 'text' | 'number' | 'word' | 'symbol'; value: string };

function tokenize(text: string): Token[] {
  const tokens: Token[] = [];
  const end = text.trimEnd().length;
  for (let position = 0; position < end; position = TOKEN.lastIndex) {
    TOKEN.lastIndex = position;
    const match = TOKEN.exec(text);
    if (!match) {
      throw new UnsupportedFormulaError(`the "${text.slice(position).trim().charAt(0)}" in "${text}" isn't supported`);
    }
    const [, reference, quoted, number, word, symbol] = match;
    const unsupported = /\\/.exec(reference ?? '') ?? /[\\']/.exec(quoted ?? '');
    if (unsupported) {
      // Databases don't agree on how to write these in a text.
      throw new UnsupportedFormulaError(`the ${unsupported[0]} in ${reference ?? quoted} isn't supported`);
    }
    if (reference) tokens.push({ kind: 'reference', value: reference.slice(1, -1).trim() });
    else if (quoted) tokens.push({ kind: 'text', value: quoted.slice(1, -1) });
    else if (number) tokens.push({ kind: 'number', value: number });
    else if (word) tokens.push({ kind: 'word', value: word });
    else tokens.push({ kind: 'symbol', value: symbol ?? '' });
  }
  return tokens;
}

export function parseFormula(text: string): Formula {
  const tokens = tokenize(text);
  let position = 0;

  const isNext = (value: string) => {
    const token = tokens[position];
    return (token?.kind === 'symbol' || token?.kind === 'word') && token.value.toUpperCase() === value;
  };
  const skip = (value: string) => {
    if (!isNext(value)) return false;
    position += 1;
    return true;
  };
  const expect = (value: string) => {
    if (!skip(value)) throw new UnsupportedFormulaError(`"${text}" has no ${value} where one is expected`);
  };

  function parseArguments(): Formula[] {
    const args: Formula[] = [];
    if (skip(')')) return args;
    do args.push(parseExpression(0));
    while (skip(','));
    expect(')');
    return args;
  }

  function parseOperand(): Formula {
    if (skip('NOT')) return { kind: 'not', operand: parseExpression(NOT_PRECEDENCE) };
    if (skip('-')) return { kind: 'negate', operand: parseExpression(NEGATE_PRECEDENCE) };
    if (skip('(')) {
      const inner = parseExpression(0);
      expect(')');
      return inner;
    }
    const token = tokens[position];
    position += 1;
    if (token?.kind === 'reference') return { kind: 'reference', path: token.value };
    if (token?.kind === 'text') return { kind: 'literal', value: token.value };
    if (token?.kind === 'number') return { kind: 'literal', value: Number(token.value) };
    if (token?.kind === 'word') {
      if (skip('(')) return { kind: 'call', name: token.value, args: parseArguments() };
      const constant = CONSTANTS.get(token.value.toUpperCase());
      if (constant !== undefined) return { kind: 'literal', value: constant };
    }
    throw new UnsupportedFormulaError(
      token ? `"${token.value}" isn't expected in "${text}"` : `"${text}" is incomplete`,
    );
  }

  function parseExpression(minimum: number): Formula {
    let left = parseOperand();
    for (;;) {
      const operator = tokens[position]?.kind === 'text' ? '' : (tokens[position]?.value.toUpperCase() ?? '');
      const precedence = PRECEDENCE[operator];
      if (precedence === undefined || precedence <= minimum) return left;
      position += 1;
      left = { kind: 'binary', operator, left, right: parseExpression(precedence) };
    }
  }

  const formula = parseExpression(0);
  const rest = tokens[position];
  if (rest) throw new UnsupportedFormulaError(`"${rest.value}" isn't expected in "${text}"`);
  return formula;
}
