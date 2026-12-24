/**
 * Calculated fields. A calculation is kept as a small tree of numbers, fields
 * and arithmetic. It comes from what someone typed in the field's dialog
 * ("[Qty] * [Price]") or from the calculate action of a PDF, and is written
 * back as the JavaScript Acrobat runs.
 *
 * Folio itself never runs JavaScript: `readCalc` takes a script apart with a
 * grammar that knows arithmetic, a few functions and reading a field, and gives
 * up on anything else.
 */
import { numberIn, type FieldFormat } from './format';
import { literal, readCall, Reader } from './scripts';

export type ListOp = 'SUM' | 'PRD' | 'AVG' | 'MIN' | 'MAX';

/** A calculation as it is set up in the field's dialog. */
export type Calculation = { op: ListOp; fields: string[] } | { expr: string };

const MATH = ['round', 'floor', 'ceil', 'abs', 'min', 'max'] as const;
type MathName = (typeof MATH)[number];

export type Expr =
  | { t: 'num'; v: number }
  | { t: 'str'; v: string }
  /** A field's value; `num`: read as a number, blank as 0. */
  | { t: 'field'; name: string; num: boolean }
  | { t: 'neg'; a: Expr }
  | { t: 'bin'; op: '+' | '-' | '*' | '/'; a: Expr; b: Expr }
  | { t: 'math'; fn: MathName; args: Expr[] }
  /** The number at 12 digits, so that 1.005 * 100 rounds like 100.5. */
  | { t: 'tidy'; a: Expr };

/** A calculation Folio can carry out. */
export type Program = { op: ListOp; fields: string[] } | { expr: Expr };

/** Deeper or longer than any form needs; keeps a hostile file from using up the stack. */
const MAX_DEPTH = 60;
const MAX_SCRIPT = 20_000;

const num = (v: number): Expr => ({ t: 'num', v });
const bin = (op: '+' | '-' | '*' | '/', a: Expr, b: Expr): Expr => ({ t: 'bin', op, a, b });

/* ------------------------------------------------------------------ */
/* What people type                                                    */
/* ------------------------------------------------------------------ */

/** A field's name in an expression. */
export const nameRef = (name: string) => `[${name.replace(/[\\\]]/g, '\\$&')}]`;

const FUNCTIONS = 'SUM, AVERAGE, MIN, MAX, ROUND and ABS';

class Problem extends Error {}

/** Reads an expression like `[Subtotal] * 8.25%`. Problems are worded for the person typing. */
export function parseExpression(text: string): { expr: Expr } | { problem: string } {
  const r = new Reader(text, /\s*/y);
  let depth = 0;

  const list = (): Expr[] => {
    const out: Expr[] = [];
    if (r.eat(')')) return out;
    for (;;) {
      out.push(sum());
      if (r.eat(')')) return out;
      if (!r.eat(',') && !r.eat(';')) throw new Problem(r.done ? 'A ) is missing' : `“${r.s.slice(r.at, r.at + 8)}” doesn’t fit there`);
    }
  };
  const call = (name: string): Expr => {
    const args = list();
    const total = () => args.reduce((a, b) => bin('+', a, b));
    const some = () => {
      if (!args.length) throw new Problem(`${name.toUpperCase()} needs something in its parentheses`);
    };
    switch (name.toUpperCase()) {
      case 'SUM':
        some();
        return total();
      case 'AVG':
      case 'AVERAGE':
        some();
        return bin('/', total(), num(args.length));
      case 'MIN':
      case 'MAX':
        some();
        return { t: 'math', fn: name.toLowerCase() as MathName, args };
      case 'ABS':
        if (args.length !== 1) throw new Problem('ABS takes one value');
        return { t: 'math', fn: 'abs', args };
      case 'ROUND': {
        const [a, places] = args;
        if (!a || args.length > 2 || (places && (places.t !== 'num' || !Number.isInteger(places.v) || places.v < 0 || places.v > 10))) throw new Problem('ROUND takes a value and a number of decimals, like ROUND([Total], 2)');
        const scale = 10 ** (places?.t === 'num' ? places.v : 0);
        const round = (x: Expr): Expr => ({ t: 'math', fn: 'round', args: [{ t: 'tidy', a: x }] });
        return scale === 1 ? round(a) : bin('/', round(bin('*', a, num(scale))), num(scale));
      }
    }
    throw new Problem(`There is no function “${name}”. Folio knows ${FUNCTIONS}.`);
  };
  const value = (): Expr => {
    if (++depth > MAX_DEPTH) throw new Problem('That is nested too deeply');
    try {
      if (r.eat('-') || r.eat('−')) return { t: 'neg', a: value() };
      if (r.eat('+')) return value();
      let v: Expr;
      if (r.eat('(')) {
        v = sum();
        if (!r.eat(')')) throw new Problem('A ) is missing');
      } else if (r.eat('[')) {
        const m = /^((?:\\.|[^\\\]])*)\]/.exec(r.s.slice(r.at));
        if (!m) throw new Problem('A ] is missing after a field’s name');
        r.at += m[0].length;
        const name = m[1].replace(/\\(.)/g, '$1').trim();
        if (!name) throw new Problem('A field’s name goes between [ and ]');
        v = { t: 'field', name, num: true };
      } else {
        const n = r.match(/\d+(?:\.\d+)?|\.\d+/);
        const word = n === null ? r.match(/[\p{L}_][\p{L}\p{N}_]*(?:\.[\p{L}\p{N}_]+)*/u) : null;
        if (n !== null) v = num(Number(n));
        else if (word !== null) v = r.eat('(') ? call(word) : { t: 'field', name: word, num: true };
        else throw new Problem(r.done ? 'Something is missing at the end' : `“${r.s.slice(r.at, r.at + 8)}” doesn’t fit there`);
      }
      while (r.eat('%')) v = v.t === 'num' ? num(Number((v.v / 100).toPrecision(12))) : bin('/', v, num(100));
      return v;
    } finally {
      depth--;
    }
  };
  const product = (): Expr => {
    let a = value();
    for (;;) {
      if (r.eat('*') || r.eat('×')) a = bin('*', a, value());
      else if (r.eat('/') || r.eat('÷')) a = bin('/', a, value());
      else return a;
    }
  };
  const sum = (): Expr => {
    let a = product();
    for (;;) {
      if (r.eat('+')) a = bin('+', a, product());
      else if (r.eat('-') || r.eat('−')) a = bin('-', a, product());
      else return a;
    }
  };

  if (!text.trim()) return { problem: 'Type an expression, like [Qty] * [Price]' };
  if (text.length > MAX_SCRIPT) return { problem: 'That is too long' };
  try {
    const expr = sum();
    if (!r.done) return { problem: `“${r.s.slice(r.at, r.at + 8)}” doesn’t fit there` };
    // A long chain of + is deep as a tree, and the tree is walked recursively.
    if (depthOf(expr) > 2000) return { problem: 'That is too long' };
    return { expr };
  } catch (e) {
    if (e instanceof Problem) return { problem: e.message };
    throw e;
  }
}

/** The tree's depth, without recursion. */
function depthOf(e: Expr) {
  let max = 0;
  const todo: [Expr, number][] = [[e, 1]];
  while (todo.length) {
    const [x, d] = todo.pop()!;
    max = Math.max(max, d);
    for (const c of children(x)) todo.push([c, d + 1]);
  }
  return max;
}

const children = (e: Expr): Expr[] => (e.t === 'bin' ? [e.a, e.b] : e.t === 'neg' || e.t === 'tidy' ? [e.a] : e.t === 'math' ? e.args : []);

function mapFields(e: Expr, fn: (name: string) => string): Expr {
  switch (e.t) {
    case 'field':
      return { ...e, name: fn(e.name) };
    case 'neg':
    case 'tidy':
      return { ...e, a: mapFields(e.a, fn) };
    case 'bin':
      return { ...e, a: mapFields(e.a, fn), b: mapFields(e.b, fn) };
    case 'math':
      return { ...e, args: e.args.map((a) => mapFields(a, fn)) };
  }
  return e;
}

/** The fields a calculation reads, each once. */
export function inputsOf(p: Program): string[] {
  if ('op' in p) return [...new Set(p.fields)];
  const out = new Set<string>();
  const todo = [p.expr];
  while (todo.length) {
    const e = todo.pop()!;
    if (e.t === 'field') out.add(e.name);
    todo.push(...children(e).reverse());
  }
  return [...out];
}

/** The calculation set up in the dialog as something to carry out; null while its expression has a mistake. */
export function programOf(c: Calculation): Program | null {
  if ('op' in c) return c;
  const p = parseExpression(c.expr);
  return 'expr' in p ? p : null;
}

export const renameInputs = (p: Program, fn: (name: string) => string): Program => ('op' in p ? { ...p, fields: p.fields.map(fn) } : { expr: mapFields(p.expr, fn) });

/** The same calculation after fields got new names. The expression keeps its spelling otherwise. */
export function renameIn(c: Calculation, fn: (name: string) => string): Calculation {
  if ('op' in c) return { ...c, fields: c.fields.map(fn) };
  return {
    expr: c.expr.replace(/\[((?:\\.|[^\\\]])*)\]|[\p{L}_][\p{L}\p{N}_]*(?:\.[\p{L}\p{N}_]+)*(?![\p{L}\p{N}_]|\s*\()/gu, (all, inner: string | undefined) => {
      const name = inner === undefined ? all : inner.replace(/\\(.)/g, '$1').trim();
      const to = fn(name);
      return to === name ? all : nameRef(to);
    }),
  };
}

/* ------------------------------------------------------------------ */
/* Acrobat's JavaScript                                                */
/* ------------------------------------------------------------------ */

const RANK = { '+': 1, '-': 1, '*': 2, '/': 2 };

/** Writes a tree with as few parentheses as it needs. */
function write(e: Expr, leaf: (e: Expr) => string, rank = 0): string {
  if (e.t === 'bin') {
    const own = RANK[e.op];
    const s = `${write(e.a, leaf, own)} ${e.op} ${write(e.b, leaf, own + 1)}`;
    return own < rank ? `(${s})` : s;
  }
  // "- -x" would read as a decrement, and "a - -b" is easier on the eyes in parentheses.
  if (e.t === 'neg') return rank ? `(-${write(e.a, leaf, 3)})` : `-${write(e.a, leaf, 3)}`;
  return leaf(e);
}

const toJs = (e: Expr, rank = 0): string =>
  write(
    e,
    (x) => {
      switch (x.t) {
        case 'num':
          return String(x.v);
        case 'str':
          return literal(x.v);
        case 'field':
          return x.num ? `AFMakeNumber(getField(${literal(x.name)}).value)` : `getField(${literal(x.name)}).value`;
        case 'math':
          return `Math.${x.fn}(${x.args.map((a) => toJs(a)).join(', ')})`;
        case 'tidy':
          return `parseFloat((${toJs(x.a)}).toPrecision(12))`;
      }
      return '';
    },
    rank,
  );

/** Acrobat's "simplified field notation", which its own dialog shows for editing; null when it can't say this. */
function simplified(e: Expr): string | null {
  let ok = true;
  const s = write(e, (x) => {
    if (x.t === 'num') return String(x.v);
    // Everything but letters and digits is escaped there, which also keeps "*/" out of the comment.
    if (x.t === 'field' && x.num && /^[\p{L}_][\p{L}\p{N}_ .*/+()-]*$/u.test(x.name)) return x.name.replace(/[^\p{L}\p{N}_.]/gu, '\\$&');
    ok = false;
    return '';
  });
  return ok ? s : null;
}

const divides = (e: Expr): boolean => (e.t === 'bin' && e.op === '/' && e.b.t !== 'num') || children(e).some(divides);

/** The calculate action. */
export function calcScript(p: Program): string {
  if ('op' in p) return `AFSimple_Calculate("${p.op}", new Array(${p.fields.map(literal).join(', ')}));`;
  const note = simplified(p.expr);
  const head = note === null ? '' : `/** BVCALC ${note} EVCALC **/ `;
  const js = toJs(p.expr);
  // Dividing by an empty field leaves the result empty instead of an error.
  return divides(p.expr) ? `${head}var result = ${js}; event.value = isFinite(result) ? result : "";` : `${head}event.value = ${js};`;
}

/**
 * Reads a calculate action. Understood are AFSimple_Calculate and straight
 * arithmetic over fields, with `var` steps in between; null for anything else.
 */
export function readCalc(js: string): Program | null {
  if (js.length > MAX_SCRIPT) return null;
  const call = readCall(js);
  if (call) {
    const [op, list] = call.args;
    if (call.name !== 'AFSimple_Calculate' || typeof op !== 'string' || !/^(SUM|PRD|AVG|MIN|MAX)$/.test(op) || call.args.length !== 2) return null;
    const fields = typeof list === 'string' ? list.split(',').map((s) => s.trim()) : Array.isArray(list) ? list : null;
    return fields?.every((f): f is string => typeof f === 'string') ? { op: op as ListOp, fields } : null;
  }

  const r = new Reader(js);
  /** `var` names: a value worked out before, or a field (`var f = getField("x")`). */
  const vars = new Map<string, Expr | { ref: string }>();
  const NAME = /[A-Za-z_$][\w$]*/;
  let depth = 0;
  let size = 0;
  const no = (): never => {
    throw new Problem();
  };
  const need = (t: string) => void (r.eat(t) || no());

  /** `getField("x")`, or a variable that holds one. */
  const field = (): string | null => {
    const from = r.at;
    if (r.match(/(?:this\s*\.\s*|event\s*\.\s*target\s*\.\s*doc\s*\.\s*)?getField\s*\(/)) {
      const name = r.string();
      if (name === null) return no();
      need(')');
      return name;
    }
    const name = r.match(NAME);
    const v = name === null ? undefined : vars.get(name);
    if (v && 'ref' in v) return v.ref;
    r.at = from;
    return null;
  };
  const args = (): Expr[] => {
    const out = [sum()];
    while (r.eat(',')) out.push(sum());
    need(')');
    return out;
  };
  const one = (): Expr => {
    const a = args();
    return a.length === 1 ? a[0] : no();
  };
  const value = (): Expr => {
    if (++depth > MAX_DEPTH || ++size > 3000) no();
    try {
      if (r.match(/-(?!-)/)) return { t: 'neg', a: value() };
      if (r.match(/\+(?!\+)/)) return { t: 'neg', a: { t: 'neg', a: value() } };
      if (r.eat('(')) {
        const v = sum();
        need(')');
        return r.match(/\.\s*toPrecision\s*\(\s*12\s*\)/) ? { t: 'tidy', a: v } : v;
      }
      const n = r.match(/(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?(?![\w.])/i);
      if (n !== null) return /^0\d/.test(n) ? no() : num(Number(n));
      const s = r.string();
      if (s !== null) return { t: 'str', v: s };
      if (r.match(/AFMakeNumber\s*\(/)) {
        const a = one();
        return a.t === 'field' ? { ...a, num: true } : a.t === 'str' || a.t === 'bin' ? no() : a;
      }
      if (r.match(/(?:Number|parseFloat)\s*\(/)) {
        const a = one();
        return a.t === 'field' ? { ...a, num: true } : a.t === 'tidy' ? a : no();
      }
      const fn = r.match(/Math\s*\.\s*(?:round|floor|ceil|abs|min|max)\s*\(/);
      if (fn) {
        const name = MATH.find((m) => fn.includes(m))!;
        const a = args();
        return a.length === 1 || name === 'min' || name === 'max' ? { t: 'math', fn: name, args: a } : no();
      }
      const ref = field();
      if (ref !== null) return r.match(/\.\s*value\b(?!\s*[(.[=])/) ? { t: 'field', name: ref, num: false } : no();
      const v = vars.get(r.match(NAME) ?? '');
      return v && 't' in v ? v : no();
    } finally {
      depth--;
    }
  };
  const product = (): Expr => {
    let a = value();
    for (;;) {
      const op = r.match(/[*/](?![*/=])/) as '*' | '/' | null;
      if (!op) return a;
      a = bin(op, a, value());
    }
  };
  const sum = (): Expr => {
    let a = product();
    for (;;) {
      const op = r.match(/[+-](?![+\-=])/) as '+' | '-' | null;
      if (!op) return a;
      a = bin(op, a, product());
    }
  };

  try {
    let result: Expr | null = null;
    while (!r.done) {
      if (r.eat(';')) continue;
      // Nothing may follow the result: it could change it.
      if (result) return null;
      if (r.match(/var\s/)) {
        do {
          const name = r.match(NAME) ?? no();
          if (vars.has(name) || /^(?:event|this|Math|Number|parseFloat|isFinite|getField|AFMakeNumber)$/.test(name)) no();
          need('=');
          const from = r.at;
          const ref = field();
          if (ref !== null && /^\s*(?:[;,\n]|$)/.test(r.s.slice(r.at, r.at + 200))) vars.set(name, { ref });
          else {
            r.at = from;
            vars.set(name, sum());
          }
        } while (r.eat(','));
      } else if (r.match(/event\s*\.\s*value\s*=(?!=)/)) {
        const guard = /^\s*isFinite\(\s*([\w$]+)\s*\)\s*\?\s*\1\s*:\s*(?:""|'')/.exec(r.s.slice(r.at, r.at + 400));
        const v = guard && vars.get(guard[1]);
        if (guard && v && 't' in v) {
          r.at += guard[0].length;
          result = v;
        } else result = sum();
      } else return null;
      // The end of a statement: a semicolon, a new line, or the end.
      if (!r.done && !/[;\n]/.test(r.s.slice(Math.max(0, r.at - 1), r.at + 1)) && !/\n\s*$/.test(r.s.slice(0, r.at))) return null;
    }
    return result && depthOf(result) <= 2000 ? { expr: result } : null;
  } catch (e) {
    if (e instanceof Problem) return null;
    throw e;
  }
}

/* ------------------------------------------------------------------ */
/* Working it out                                                      */
/* ------------------------------------------------------------------ */

export interface FieldValue {
  raw: string;
  format?: FieldFormat;
}

/** The values behind a name: one field's, or those of every field under it ("Items" for "Items.1", "Items.2"). */
export type Values = (name: string) => FieldValue[];

const numeric = (v: number | string): number => (typeof v === 'number' ? v : v.trim() ? Number(v) : 0);

function evaluate(e: Expr, values: Values): number | string {
  switch (e.t) {
    case 'num':
    case 'str':
      return e.v;
    case 'field': {
      const [v] = values(e.name);
      if (!v) return e.num ? 0 : '';
      const n = numberIn(v.raw, v.format);
      return e.num ? (n ?? 0) : (n ?? v.raw);
    }
    case 'neg':
      return -numeric(evaluate(e.a, values));
    case 'tidy':
      return Number(numeric(evaluate(e.a, values)).toPrecision(12));
    case 'math':
      return (Math[e.fn] as (...n: number[]) => number)(...e.args.map((a) => numeric(evaluate(a, values))));
    case 'bin': {
      const a = evaluate(e.a, values);
      const b = evaluate(e.b, values);
      // Text joins, as in Acrobat; nothing typed yet counts as nothing.
      if (e.op === '+') return (typeof a === 'string' && a) || (typeof b === 'string' && b) ? `${a}${b}` : numeric(a) + numeric(b);
      const [x, y] = [numeric(a), numeric(b)];
      return e.op === '-' ? x - y : e.op === '*' ? x * y : x / y;
    }
  }
}

/** The result as the value to keep: a plain number, text, or nothing when there is no answer (a division by 0). */
export function calculate(p: Program, values: Values): string {
  let v: number | string;
  if ('op' in p) {
    const all = p.fields.flatMap(values).map((x) => numberIn(x.raw, x.format) ?? 0);
    const total = () => all.reduce((a, b) => a + b, 0);
    v = !all.length ? 0 : p.op === 'SUM' ? total() : p.op === 'AVG' ? total() / all.length : p.op === 'PRD' ? all.reduce((a, b) => a * b, 1) : p.op === 'MIN' ? Math.min(...all) : Math.max(...all);
    // As Acrobat's own function does.
    v = Math.round(v * 1e6) / 1e6;
  } else v = evaluate(p.expr, values);
  if (typeof v === 'string') return v;
  return Number.isFinite(v) ? String(Number(v.toPrecision(12)) || 0) : '';
}

/**
 * The order to work calculations out in: each after the ones it reads. Fields
 * that depend on themselves, directly or through others, are left out.
 */
export function calcOrder(inputs: Map<string, string[]>): { order: string[]; circular: string[] } {
  // A name may stand for a group: "Items" reads "Items.1" and "Items.2".
  const uses = new Map([...inputs].map(([name, read]) => [name, [...inputs.keys()].filter((k) => read.some((r) => k === r || k.startsWith(`${r}.`)))]));
  const order: string[] = [];
  const placed = new Set<string>();
  let left = [...inputs.keys()];
  for (;;) {
    const ready = left.filter((n) => uses.get(n)!.every((u) => placed.has(u)));
    if (!ready.length) return { order, circular: left };
    for (const n of ready) {
      order.push(n);
      placed.add(n);
    }
    left = left.filter((n) => !placed.has(n));
  }
}

/* ------------------------------------------------------------------ */
/* Setting one up                                                      */
/* ------------------------------------------------------------------ */

const inGroup = (name: string, all: Iterable<string>) => [...all].some((n) => n === name || n.startsWith(`${name}.`));

/**
 * What keeps a calculation from working, for the person setting it up.
 * `known` are the fields there are, `others` what the other calculated fields read.
 */
export function calcProblem(self: string, c: Calculation, known: Set<string>, others: Map<string, string[]>): string | null {
  if ('op' in c && !c.fields.length) return 'Choose the fields to calculate with.';
  const p = 'op' in c ? c : parseExpression(c.expr);
  if ('problem' in p) return `${p.problem}.`.replace(/\.\.$/, '.');
  const inputs = inputsOf(p);
  if (inputs.includes(self)) return 'A field can’t be part of its own calculation.';
  const missing = inputs.find((n) => !inGroup(n, known));
  if (missing !== undefined) return `There is no field called “${missing}”.`;
  if (!inputs.length) return 'Use at least one field, like [Qty] * [Price].';
  // Follow what the inputs read in turn.
  const seen = new Set<string>();
  const todo = inputs.map((n) => [n, n]);
  while (todo.length) {
    const [name, via] = todo.pop()!;
    if (name === self) return `“${via}” is itself worked out from “${self}”.`;
    if (seen.has(name)) continue;
    seen.add(name);
    for (const [other, read] of others) if (other === name || other.startsWith(`${name}.`)) todo.push(...read.map((n) => [n, via]));
  }
  return null;
}

/**
 * The same calculation for the other rows of a table: "[Qty 1] * [Price 1]" on
 * "Amount 1" gives "[Qty 2] * [Price 2]" for "Amount 2", as far as there are
 * such fields.
 */
export function otherRows(self: string, c: Calculation, names: Iterable<string>): { name: string; calc: Calculation }[] {
  const m = /^(.*\D)(\d+)$/.exec(self);
  const p = programOf(c);
  if (!m || !p) return [];
  const [, stem, row] = m;
  const all = new Set(names);
  const inRow = inputsOf(p).filter((n) => /\d+$/.exec(n)?.[0] === row);
  if (!inRow.length) return [];
  const out: { name: string; calc: Calculation; row: number }[] = [];
  for (const name of all) {
    const k = name.startsWith(stem) && name !== self ? name.slice(stem.length) : '';
    if (!/^\d+$/.test(k)) continue;
    const to = (n: string) => (inRow.includes(n) ? n.slice(0, -row.length) + k : n);
    if (inRow.every((n) => all.has(to(n)) && to(n) !== name)) out.push({ name, calc: renameIn(c, to), row: Number(k) });
  }
  return out.sort((a, b) => a.row - b.row).map(({ name, calc }) => ({ name, calc }));
}
