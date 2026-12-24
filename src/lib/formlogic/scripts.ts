/**
 * Field rules as the actions Acrobat writes and runs. Folio writes the calls
 * Acrobat's own format dialog would (AFNumber_Format and so on), and reads the
 * same calls back by taking their arguments apart.
 *
 * Nothing here evaluates JavaScript. A script that isn't one of these calls,
 * with literal arguments, is reported as foreign and left alone in the file.
 */
import type { FieldFormat, Negative, Separators } from './format';

/** Scripts by trigger, as Acrobat names them: keystroke, format, validate, calculate. */
export interface FieldScripts {
  K?: string;
  F?: string;
  V?: string;
  C?: string;
}

/** A JavaScript string literal in plain ASCII, so the script survives any encoding. */
export const literal = (s: string) => `"${s.replace(/["\\]/g, '\\$&').replace(/[^\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)}"`;

/* ------------------------------------------------------------------ */
/* Writing                                                             */
/* ------------------------------------------------------------------ */

/** Marks a check of ours that Acrobat has no function for; the script after it does the same in Acrobat. */
const MARK = { email: '/* Folio: email */', phone: '/* Folio: phone */' };

const check = (mark: string, test: string, message: string) => `${mark}\nif (event.value && !${test}) {\n  app.alert(${literal(message)});\n  event.rc = false;\n}`;

export function formatScripts(f: FieldFormat): FieldScripts {
  const both = (name: string, args: string, ex = ''): FieldScripts => ({ K: `${name}_Keystroke${ex}(${args});`, F: `${name}_Format${ex}(${args});` });
  switch (f.kind) {
    case 'number':
    case 'percent': {
      const s =
        f.kind === 'number'
          ? both('AFNumber', [f.decimals, f.sep, f.negative ?? 0, 0, literal(f.currency ?? ''), !f.after].join(', '))
          : both('AFPercent', `${f.decimals}, ${f.sep}${f.before ? ', true' : ''}`);
      if (f.min !== undefined || f.max !== undefined) s.V = `AFRange_Validate(${f.min !== undefined}, ${f.min ?? 0}, ${f.max !== undefined}, ${f.max ?? 0});`;
      return s;
    }
    case 'date':
      return both(/[ymd]/.test(f.pattern) ? 'AFDate' : 'AFTime', literal(f.pattern), 'Ex');
    case 'zip':
      return both('AFSpecial', '0');
    case 'zip4':
      return both('AFSpecial', '1');
    case 'phone':
      if (!f.any) return both('AFSpecial', '2');
      return { V: check(MARK.phone, '/^\\+?[\\d\\s().\\-\\/]{7,}(\\s*(x|ext\\.?)\\s*\\d+)?$/i.test(event.value)', 'Enter a phone number, like +1 555 123 4567.') };
    case 'ssn':
      return both('AFSpecial', '3');
    case 'email':
      return { V: check(MARK.email, 'eMailValidate(event.value)', 'Enter an email address, like name@example.com.') };
  }
}

/* ------------------------------------------------------------------ */
/* Reading                                                             */
/* ------------------------------------------------------------------ */

type Literal = string | number | boolean | Literal[];

export interface Call {
  name: string;
  args: Literal[];
}

/** Reads literals and nothing else: strings, numbers, true, false, arrays of them. */
export class Reader {
  at = 0;
  /** `gap`: what may stand between the parts; in scripts that includes comments. */
  constructor(
    readonly s: string,
    private readonly gap = /(?:\s+|\/\/[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)*/y,
  ) {}
  space() {
    this.gap.lastIndex = this.at;
    this.at += this.gap.exec(this.s)?.[0].length ?? 0;
  }
  eat(t: string) {
    this.space();
    if (!this.s.startsWith(t, this.at)) return false;
    this.at += t.length;
    return true;
  }
  match(re: RegExp) {
    this.space();
    const m = new RegExp(re.source, `${re.flags.replace(/[gy]/g, '')}y`);
    m.lastIndex = this.at;
    const r = m.exec(this.s);
    if (!r) return null;
    this.at += r[0].length;
    return r[0];
  }
  get done() {
    this.space();
    return this.at >= this.s.length;
  }
  string(): string | null {
    const raw = this.match(/"(?:[^"\\\n]|\\[\s\S])*"|'(?:[^'\\\n]|\\[\s\S])*'/);
    if (raw === null) return null;
    return raw.slice(1, -1).replace(/\\(u[\da-f]{4}|x[\da-f]{2}|[0-3]?[0-7]{1,2}|\r\n|[\s\S])/gi, (_, e: string) => {
      if (/^[ux]/i.test(e) && e.length > 2) return String.fromCharCode(parseInt(e.slice(1), 16));
      if (/^[0-7]+$/.test(e)) return String.fromCharCode(parseInt(e, 8));
      return ({ n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', v: '\v' } as Record<string, string>)[e] ?? (/^[\r\n]/.test(e) ? '' : e);
    });
  }
  literal(depth = 0): Literal | null {
    const str = this.string();
    if (str !== null) return str;
    const num = this.match(/[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?(?![\w.])/i);
    if (num !== null) return Number(num);
    const word = this.match(/(?:true|false)\b/);
    if (word) return word === 'true';
    if (depth > 1) return null;
    const array = this.match(/new\s+Array\s*\(/) ? ')' : this.eat('[') ? ']' : null;
    return array ? this.list(array, depth + 1) : null;
  }
  list(end: string, depth = 0): Literal[] | null {
    const out: Literal[] = [];
    if (this.eat(end)) return out;
    for (;;) {
      const v = this.literal(depth);
      if (v === null) return null;
      out.push(v);
      if (this.eat(end)) return out;
      if (!this.eat(',')) return null;
    }
  }
}

/** A script that is one call to an Acrobat function with literal arguments; null for anything else. */
export function readCall(js: string): Call | null {
  const r = new Reader(js);
  const name = r.match(/AF[A-Za-z]+(?:_[A-Za-z]+)?/);
  if (!name || !r.eat('(')) return null;
  const args = r.list(')');
  if (!args) return null;
  while (r.eat(';'));
  return r.done ? { name, args } : null;
}

/** Acrobat's numbered date and time patterns, for the functions that take a number. */
const DATES = ['m/d', 'm/d/yy', 'mm/dd/yy', 'mm/yy', 'd-mmm', 'd-mmm-yy', 'dd-mmm-yy', 'yy-mm-dd', 'mmm-yy', 'mmmm-yy', 'mmm d, yyyy', 'mmmm d, yyyy', 'm/d/yy h:MM tt', 'm/d/yy HH:MM'];
const TIMES = ['HH:MM', 'h:MM tt', 'HH:MM:ss', 'h:MM:ss tt'];

const int = (v: Literal | undefined, max: number): number => (typeof v === 'number' || typeof v === 'string' ? Math.min(max, Math.max(0, Math.floor(Number(v)) || 0)) : 0);
const num = (v: Literal | undefined): number | null => (typeof v === 'number' ? v : typeof v === 'string' && v.trim() && Number.isFinite(Number(v.replace(',', '.'))) ? Number(v.replace(',', '.')) : null);

function formatOf(c: Call): FieldFormat | null {
  const [a, b] = c.args;
  switch (c.name) {
    case 'AFNumber_Format':
    case 'AFNumber_Keystroke': {
      const currency = typeof c.args[4] === 'string' ? c.args[4] : '';
      const f: FieldFormat = { kind: 'number', decimals: int(a, 15), sep: int(b, 4) as Separators };
      const negative = int(c.args[2], 3) as Negative;
      if (negative) f.negative = negative;
      if (currency) {
        f.currency = currency;
        if (!c.args[5]) f.after = true;
      }
      return f;
    }
    case 'AFPercent_Format':
    case 'AFPercent_Keystroke':
      return { kind: 'percent', decimals: int(a, 15), sep: int(b, 4) as Separators, ...(c.args[2] === true ? { before: true } : {}) };
    case 'AFDate_FormatEx':
    case 'AFDate_KeystrokeEx':
    case 'AFTime_FormatEx':
    case 'AFTime_KeystrokeEx':
      return typeof a === 'string' && a && a.length < 60 ? { kind: 'date', pattern: a } : null;
    case 'AFDate_Format':
    case 'AFDate_Keystroke':
      return typeof a === 'number' && DATES[a] ? { kind: 'date', pattern: DATES[a] } : null;
    case 'AFTime_Format':
    case 'AFTime_Keystroke':
      return typeof a === 'number' && TIMES[a] ? { kind: 'date', pattern: TIMES[a] } : null;
    case 'AFSpecial_Format':
    case 'AFSpecial_Keystroke': {
      const kind = ([{ kind: 'zip' }, { kind: 'zip4' }, { kind: 'phone' }, { kind: 'ssn' }] as const)[int(a, 4)];
      return kind ? { ...kind } : null;
    }
  }
  return null;
}

/**
 * The format a field's scripts describe. `foreign` lists the triggers whose
 * scripts are something else: Folio doesn't follow those.
 */
export function readFormat(s: FieldScripts): { format?: FieldFormat; foreign: ('K' | 'F' | 'V')[] } {
  const foreign: ('K' | 'F' | 'V')[] = [];
  let format: FieldFormat | undefined;
  for (const key of ['F', 'K'] as const) {
    if (!s[key]?.trim()) continue;
    const call = readCall(s[key]);
    const f = call && formatOf(call);
    if (f) format ??= f;
    else foreign.push(key);
  }
  const v = s.V?.trim();
  if (v) {
    const call = readCall(v);
    if (call?.name === 'AFRange_Validate' && (format?.kind === 'number' || format?.kind === 'percent')) {
      const [low, min, high, max] = call.args;
      if (low === true && num(min) !== null) format.min = num(min)!;
      if (high === true && num(max) !== null) format.max = num(max)!;
    } else if (!format && v.startsWith(MARK.email)) format = { kind: 'email' };
    else if (!format && v.startsWith(MARK.phone)) format = { kind: 'phone', any: true };
    else foreign.push('V');
  }
  return { format, foreign };
}
