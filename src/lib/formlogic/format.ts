/**
 * What a text field accepts and how it shows it: numbers, currency, percent,
 * dates, phone numbers, email addresses. Each format turns what someone types
 * into the value kept in the file (`raw`), and that into what the field shows.
 *
 * The rules are Acrobat's own (AFNumber_Format and friends, see scripts.ts),
 * written out here so nothing from a file is ever run.
 */

/** 1,234.56 | 1234.56 | 1.234,56 | 1234,56 | 1'234.56, numbered as Acrobat does. */
export type Separators = 0 | 1 | 2 | 3 | 4;
/** -5 | red 5 | (5) | red (5), numbered as Acrobat does. */
export type Negative = 0 | 1 | 2 | 3;

export type FieldFormat =
  | {
      kind: 'number';
      decimals: number;
      sep: Separators;
      negative?: Negative;
      /** Printed with the number, spaces included: "$", " €". */
      currency?: string;
      /** The currency goes after the number. */
      after?: boolean;
      min?: number;
      max?: number;
    }
  /** Kept as a fraction (0.0825), typed and shown as a percentage (8.25%). */
  | { kind: 'percent'; decimals: number; sep: Separators; before?: boolean; min?: number; max?: number }
  /** Acrobat's pattern, also for times: "mm/dd/yyyy", "d mmm yyyy", "h:MM tt". */
  | { kind: 'date'; pattern: string }
  /** US numbers get the usual punctuation; `any` takes numbers from everywhere. */
  | { kind: 'phone'; any?: boolean }
  | { kind: 'zip' }
  | { kind: 'zip4' }
  | { kind: 'ssn' }
  | { kind: 'email' };

export type Parsed =
  | { raw: string }
  /** `partial`: more typing could still make it right. */
  | { problem: string; partial: boolean };

/* ------------------------------------------------------------------ */
/* Numbers                                                             */
/* ------------------------------------------------------------------ */

const commaDecimal = (sep: Separators) => sep === 2 || sep === 3;
const groupMark = (sep: Separators) => (sep === 0 ? ',' : sep === 2 ? '.' : sep === 4 ? "'" : '');

/** Rounded half up on the decimal digits, so 1.005 with two decimals is 1.01. */
export function roundTo(n: number, decimals: number): number {
  if (!Number.isFinite(n)) return n;
  const p = Math.min(15, Math.max(0, decimals));
  const [m, e = '0'] = Math.abs(n).toString().split('e');
  const up = Math.round(Number(`${m}e${Number(e) + p}`));
  const [um, ue = '0'] = up.toString().split('e');
  const r = Number(`${um}e${Number(ue) - p}`);
  return n < 0 ? -r : r;
}

function digits(n: number, decimals: number, sep: Separators) {
  const [int, frac] = Math.abs(roundTo(n, decimals)).toFixed(Math.min(15, Math.max(0, decimals))).split('.');
  const mark = groupMark(sep);
  const grouped = mark ? int.replace(/\B(?=(\d{3})+(?!\d))/g, mark) : int;
  return frac ? `${grouped}${commaDecimal(sep) ? ',' : '.'}${frac}` : grouped;
}

export function showNumber(n: number, f: Extract<FieldFormat, { kind: 'number' }>): string {
  const body = digits(n, f.decimals, f.sep);
  const zero = !/[1-9]/.test(body);
  const cur = f.currency ?? '';
  const text = f.after ? body + cur : cur + body;
  if (n >= 0 || zero) return text;
  return f.negative === 2 || f.negative === 3 ? `(${text})` : f.negative === 1 ? text : `-${text}`;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A number as people write it: currency, thousands marks, a minus or parentheses. Null when it isn't one. */
export function readNumber(text: string, sep: Separators = 0, currency = ''): number | null {
  let t = text.replace(/[\s\u00a0\u202f]/g, '').replace(/[\u2212\u2013]/g, '-').replace(/\u2019/g, "'");
  const cur = currency.replace(/\s/g, '');
  if (cur) t = t.replace(new RegExp(escapeRe(cur), 'i'), '');
  t = t.replace(/\p{Sc}/u, '').replace(/%$/, '');
  let negative = false;
  if (/^\(.*\)$/.test(t)) [t, negative] = [t.slice(1, -1), true];
  else if (/^[+-]/.test(t)) [t, negative] = [t.slice(1), t[0] === '-'];
  else if (/-$/.test(t)) [t, negative] = [t.slice(0, -1), true];
  if (!/\d/.test(t) || /[^\d.,']/.test(t)) return null;
  const [point, group] = commaDecimal(sep) ? [',', '.'] : ['.', ','];
  const grouped = (mark: string) => new RegExp(`^\\d{1,3}(?:${escapeRe(mark)}\\d{3})+(?:${escapeRe(point)}\\d*)?$`);
  const plain = new RegExp(`^(?:\\d+(?:${escapeRe(point)}\\d*)?|${escapeRe(point)}\\d+)$`);
  let clean: string;
  if (plain.test(t)) clean = t;
  else if (grouped(group).test(t) || grouped("'").test(t)) clean = t.replace(new RegExp(`[${escapeRe(group)}']`, 'g'), '');
  // The other decimal mark, where it can't be a thousands mark.
  else if (new RegExp(`^\\d*${escapeRe(group)}\\d+$`).test(t) && !new RegExp(`${escapeRe(group)}\\d{3}$`).test(t)) return finish(t.replace(group, '.'));
  else return null;
  return finish(clean.replace(point, '.'));

  function finish(s: string) {
    const n = Number(s);
    return Number.isFinite(n) ? (negative && n ? -n : n) : null;
  }
}

/** The number in a stored value, as Acrobat's calculations read it; null when there is none. */
export function numberIn(raw: unknown, f?: FieldFormat): number | null {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const t = raw.trim();
  if (/^[+-]?(\d+([.,]\d*)?|[.,]\d+)$/.test(t)) return Number(t.replace(',', '.'));
  // A value kept as shown, by a program that doesn't separate the two.
  if (f?.kind === 'percent' && /%/.test(t)) {
    const n = readNumber(t, f.sep);
    return n === null ? null : n / 100;
  }
  return readNumber(t, f?.kind === 'number' || f?.kind === 'percent' ? f.sep : 0, f?.kind === 'number' ? f.currency : '');
}

/** A number as it is kept in the file. */
export const rawNumber = (n: number) => (Object.is(n, -0) ? '0' : String(Number(n.toPrecision(15))));

function rangeProblem(n: number, f: { min?: number; max?: number }, show: (n: number) => string): Parsed | null {
  const { min, max } = f;
  const under = min !== undefined && n < min;
  const over = max !== undefined && n > max;
  if (!under && !over) return null;
  const problem = min !== undefined && max !== undefined ? `Enter a number from ${show(min)} to ${show(max)}` : under ? `Enter ${show(min!)} or more` : `Enter ${show(max!)} or less`;
  // "1" may become "15"; "150" won't get smaller.
  return { problem, partial: under ? n >= 0 : n < 0 };
}

/* ------------------------------------------------------------------ */
/* Dates                                                               */
/* ------------------------------------------------------------------ */

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const TOKEN = /\\.|yyyy|yy|mmmm|mmm|mm|m|dddd|ddd|dd|d|HH|H|hh|h|MM|M|ss|s|tt|t/g;

interface When {
  y: number;
  m: number;
  d: number;
  h: number;
  min: number;
  s: number;
}

export function showDate(pattern: string, w: When): string {
  const two = (n: number) => String(n).padStart(2, '0');
  const week = DAYS[new Date(new Date(0).setUTCFullYear(w.y, w.m - 1, w.d)).getUTCDay()];
  const of: Record<string, string> = {
    yyyy: String(w.y).padStart(4, '0'),
    yy: two(w.y % 100),
    mmmm: MONTHS[w.m - 1],
    mmm: MONTHS[w.m - 1].slice(0, 3),
    mm: two(w.m),
    m: String(w.m),
    dddd: week,
    ddd: week.slice(0, 3),
    dd: two(w.d),
    d: String(w.d),
    HH: two(w.h),
    H: String(w.h),
    hh: two(w.h % 12 || 12),
    h: String(w.h % 12 || 12),
    MM: two(w.min),
    M: String(w.min),
    ss: two(w.s),
    s: String(w.s),
    tt: w.h < 12 ? 'am' : 'pm',
    t: w.h < 12 ? 'a' : 'p',
  };
  return pattern.replace(TOKEN, (t) => of[t] ?? t.slice(1));
}

const has = (pattern: string, what: RegExp) => (pattern.match(TOKEN) ?? []).some((t) => what.test(t));
const wantsTime = (pattern: string) => has(pattern, /^(H|h|M|s)/);
const wantsDate = (pattern: string) => has(pattern, /^(y|m|d)/);
const daysIn = (y: number, m: number) => new Date(Date.UTC(2000 + (((y % 400) + 400) % 400), m, 0)).getUTCDate();

/** The day a date pattern is shown with in messages: one where day and month can't be confused. */
export const exampleDate = (pattern: string) => showDate(pattern, { y: new Date().getFullYear(), m: 12, d: 31, h: 14, min: 30, s: 0 });

type ReadDate = When | 'incomplete' | 'impossible' | null;

/** Reads a date typed in the pattern's order, with any separators, or as yyyy-mm-dd. */
export function readDate(pattern: string, text: string): ReadDate {
  let t = text.trim();
  const when: When = { y: new Date().getFullYear(), m: 1, d: 1, h: 0, min: 0, s: 0 };
  if (wantsTime(pattern)) {
    const time = t.match(/(?:^|[\sT,])(\d{1,2})(?:[:.](\d{1,2})(?:[:.](\d{1,2}))?)?\s*([ap])?\.?(?:m\.?)?$/i);
    if (!time || (!time[2] && !time[4])) return /^[\d\s:./,\p{L}-]*$/u.test(t) ? 'incomplete' : null;
    const [h, min, s] = [Number(time[1]), Number(time[2] ?? 0), Number(time[3] ?? 0)];
    const half = time[4]?.toLowerCase();
    if (h > (half ? 12 : 23) || min > 59 || s > 59 || (half && h === 0)) return 'impossible';
    Object.assign(when, { h: half ? (h % 12) + (half === 'p' ? 12 : 0) : h, min, s });
    t = t.slice(0, time.index).replace(/[\s,]+$/, '');
    if (!wantsDate(pattern)) return t ? null : when;
  }
  if (/[^\p{L}\d\s,./'’-]/u.test(t)) return null;
  // Weekday names say nothing new.
  t = t.replace(/\p{L}{3,}\.?/gu, (word) => (DAYS.some((d) => d.toLowerCase().startsWith(word.toLowerCase().replace('.', ''))) ? '' : word));
  const words = t.match(/\p{L}+/gu) ?? [];
  let named = 0;
  for (const word of words) {
    if (/^(st|nd|rd|th|of|de)$/i.test(word)) continue;
    const i = MONTHS.findIndex((m) => word.length >= 3 && (m.toLowerCase().startsWith(word.toLowerCase()) || word.toLowerCase() === 'sept') && (word.toLowerCase() !== 'sept' || m === 'September'));
    if (i < 0 || named) return word.length < 3 && word === words[words.length - 1] ? 'incomplete' : null;
    named = i + 1;
  }
  let parts: string[] = t.match(/\d+/g) ?? [];
  let order = [...new Set((pattern.match(TOKEN) ?? []).filter((k) => /^(y+|m+|dd?)$/.test(k)).map((k) => k[0]))];
  // Around a month's name the year comes last, unless it's written out first.
  if (named) order = (/^\D*\d{4}/.test(t) ? ['y', 'd'] : ['d', 'y']).filter((k) => order.includes(k));
  if (parts.length === 1 && !named && order.length > 1 && parts[0].length >= order.length * 2) {
    // "03042026": two digits each, and the year takes the rest.
    const all = parts[0];
    const year = all.length - 2 * (order.length - 1);
    if (order.includes('y') ? year !== 2 && year !== 4 : year !== 2) return 'incomplete';
    let at = 0;
    parts = order.map((k) => all.slice(at, (at += k === 'y' ? year : 2)));
  }
  if (!named && parts.length === 3 && parts[0].length === 4 && order.length === 3) order = ['y', 'm', 'd'];
  if (parts.length < order.length || !parts.length) return 'incomplete';
  if (parts.length > order.length) return null;
  if (named) when.m = named;
  for (const [i, k] of order.entries()) {
    const n = Number(parts[i]);
    if (k === 'y') {
      if (parts[i].length === 1 || parts[i].length === 3) return 'incomplete';
      if (parts[i].length > 4) return null;
      when.y = parts[i].length === 2 ? (n < 50 ? 2000 : 1900) + n : n;
    } else if (k === 'm') when.m = n;
    else when.d = n;
  }
  if (when.m < 1 || when.m > 12 || when.d < 1 || when.d > daysIn(when.y, when.m)) return 'impossible';
  return when;
}

/* ------------------------------------------------------------------ */
/* Phone, ZIP, Social Security number, email                           */
/* ------------------------------------------------------------------ */

const onlyDigits = (s: string) => s.replace(/\D/g, '');

/** A US number in its usual punctuation; null when the digit count is off. */
function usPhone(text: string): string | null {
  let d = onlyDigits(text);
  if (d.length === 11 && d[0] === '1') d = d.slice(1);
  return d.length === 10 ? `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}` : d.length === 7 ? `${d.slice(0, 3)}-${d.slice(3)}` : null;
}

const EMAIL = /^[\w.!#$%&'*+/=?^`{|}~-]+@[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?(?:\.[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?)+$/i;

/* ------------------------------------------------------------------ */
/* The three things a format does                                      */
/* ------------------------------------------------------------------ */

/** What was typed, as the value to keep; or what is wrong with it. An empty field is always fine. */
export function parseInput(f: FieldFormat, text: string): Parsed {
  const t = text.trim();
  if (!t) return { raw: '' };
  switch (f.kind) {
    case 'number': {
      const show = (n: number) => showNumber(n, { ...f, decimals: Number.isInteger(n) && f.decimals ? 0 : f.decimals });
      const n = readNumber(t, f.sep, f.currency);
      if (n === null) {
        const what = f.currency ? 'an amount' : 'a number';
        const rest = f.currency ? t.replace(f.currency.trim(), '') : t;
        return { problem: `Enter ${what}, like ${showNumber(1234.5, f)}`, partial: /^[-+(]?[\s\p{Sc}]*[\d.,'\s]*[\s\p{Sc}]*\)?$/u.test(rest) && !/[.,']{2}/.test(rest) };
      }
      return rangeProblem(n, f, show) ?? { raw: rawNumber(n) };
    }
    case 'percent': {
      const n = readNumber(t, f.sep);
      if (n === null) return { problem: `Enter a percentage, like ${digits(7.5, Math.max(1, f.decimals), f.sep)}`, partial: /^[-+]?[\d.,'\s]*%?$/.test(t) && !/[.,']{2}/.test(t) };
      const part = Number((n / 100).toPrecision(15));
      return rangeProblem(part, f, (v) => `${digits(v * 100, Number.isInteger(roundTo(v * 100, 6)) ? 0 : f.decimals, f.sep)}%`) ?? { raw: rawNumber(part) };
    }
    case 'date': {
      const w = readDate(f.pattern, t);
      const like = exampleDate(f.pattern);
      const what = wantsDate(f.pattern) ? 'a date' : 'a time';
      if (w === 'impossible') return { problem: `${what === 'a date' ? 'That date' : 'That time'} doesn’t exist. Enter it like ${like}`, partial: false };
      if (w === 'incomplete' || w === null) return { problem: `Enter ${what} like ${like}`, partial: w !== null };
      return { raw: showDate(f.pattern, w) };
    }
    case 'phone': {
      const d = onlyDigits(t);
      if (f.any) {
        const fits = /^\+?[\d\s().\-/]+(?:\s*(?:x|ext\.?)\s*\d+)?$/i.test(t);
        if (fits && d.length >= 7 && d.length <= 18) return { raw: t.replace(/\s+/g, ' ') };
        return { problem: 'Enter a phone number, like +1 555 123 4567', partial: /^\+?[\d\s().\-/]*(?:[ext.\s]*\d*)$/i.test(t) && d.length < 7 };
      }
      const us = /^[\d\s().+\-/]+$/.test(t) ? usPhone(t) : null;
      if (us) return { raw: us };
      return { problem: 'Enter a phone number with area code, like (555) 123-4567', partial: /^[\d\s().+\-/]*$/.test(t) && d.length < 10 };
    }
    case 'zip': {
      if (/^\d{5}$/.test(t)) return { raw: t };
      return { problem: 'Enter a ZIP code with 5 digits, like 44303', partial: /^\d{0,4}$/.test(t) };
    }
    case 'zip4': {
      const d = onlyDigits(t);
      if (/^[\d\s-]+$/.test(t) && d.length === 9) return { raw: `${d.slice(0, 5)}-${d.slice(5)}` };
      return { problem: 'Enter a ZIP code with 9 digits, like 44303-1234', partial: /^[\d\s-]*$/.test(t) && d.length < 9 };
    }
    case 'ssn': {
      const d = onlyDigits(t);
      if (/^[\d\s-]+$/.test(t) && d.length === 9) return { raw: `${d.slice(0, 3)}-${d.slice(3, 5)}-${d.slice(5)}` };
      return { problem: 'Enter 9 digits, like 123-45-6789', partial: /^[\d\s-]*$/.test(t) && d.length < 9 };
    }
    case 'email': {
      if (EMAIL.test(t)) return { raw: t };
      return { problem: 'Enter an email address, like name@example.com', partial: !/\s|@.*@|\.\.|[,;:<>()[\]\\"]/.test(t) };
    }
  }
}

/** How a field shows the value it keeps. A value that doesn't fit the format is shown as it is. */
export function showValue(f: FieldFormat | undefined, raw: string): string {
  if (!f || !raw.trim()) return raw;
  switch (f.kind) {
    case 'number': {
      const n = numberIn(raw, f);
      return n === null ? raw : showNumber(n, f);
    }
    case 'percent': {
      const n = numberIn(raw, f);
      if (n === null) return raw;
      const body = `${n < 0 && /[1-9]/.test(digits(n * 100, f.decimals, f.sep)) ? '-' : ''}${digits(Number((n * 100).toPrecision(15)), f.decimals, f.sep)}`;
      return f.before ? `%${body}` : `${body}%`;
    }
    default: {
      const p = parseInput(f, raw);
      return 'raw' in p ? p.raw : raw;
    }
  }
}

/** The text to edit: a plain number without its decoration, everything else as shown. */
export function editText(f: FieldFormat | undefined, raw: string): string {
  if (!f || !raw.trim()) return raw;
  if (f.kind !== 'number' && f.kind !== 'percent') return showValue(f, raw);
  const n = numberIn(raw, f);
  if (n === null) return raw;
  const text = rawNumber(f.kind === 'percent' ? Number((n * 100).toPrecision(15)) : n);
  return commaDecimal(f.sep) ? text.replace('.', ',') : text;
}

/** A value from outside (typed as a default, imported from a file) as the value to keep, or null when it doesn't fit. */
export function acceptValue(f: FieldFormat | undefined, text: string): string | null {
  if (!f) return text;
  // Plain numbers and fractions come back from an export unchanged.
  if (f.kind === 'percent' && !/%/.test(text)) {
    const n = numberIn(text, f);
    return text.trim() ? (n === null || rangeProblem(n, f, String) ? null : rawNumber(n)) : '';
  }
  const p = parseInput(f, text);
  return 'raw' in p ? p.raw : null;
}

/** A default value as typed in the field's dialog, the way the field will show it. */
export function shownAs(f: FieldFormat | undefined, text: string): string {
  const p = f ? parseInput(f, text) : null;
  return p && 'raw' in p ? showValue(f, p.raw) : text;
}
