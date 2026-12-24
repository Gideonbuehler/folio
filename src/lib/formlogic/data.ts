/**
 * Form values as data: reading and writing CSV and JSON, matching columns to
 * fields, and turning a cell into the value a field keeps.
 */
import { editText, numberIn, parseInput } from './format';
import type { FormField, FormModel } from './model';

export type Cell = string | number | boolean;

export interface Table {
  columns: string[];
  /** One cell per column in every row. */
  rows: Cell[][];
}

/** Why a file can't be used, worded for the person who picked it. */
export class DataError extends Error {}

/* ------------------------------------------------------------------ */
/* CSV                                                                  */
/* ------------------------------------------------------------------ */

/** Text in the encodings spreadsheets save: UTF-8, UTF-16 with its mark, or Windows' Western European. */
export function decodeText(bytes: Uint8Array): string {
  const mark = (...b: number[]) => b.every((x, i) => bytes[i] === x);
  if (mark(0xff, 0xfe)) return new TextDecoder('utf-16le').decode(bytes);
  if (mark(0xfe, 0xff)) return new TextDecoder('utf-16be').decode(bytes);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder('windows-1252').decode(bytes);
  }
}

/** Reads delimited text into records; quotes may hold the delimiter, line breaks and doubled quotes. */
function records(text: string, delimiter: string): string[][] {
  const out: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  let started = false;
  const endCell = () => {
    row.push(cell);
    cell = '';
    started = false;
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c !== '"') cell += c;
      else if (text[i + 1] === '"') {
        cell += '"';
        i++;
      } else quoted = false;
    } else if (c === '"' && !started && !cell.trim()) {
      quoted = true;
      started = true;
      cell = '';
    } else if (c === delimiter) endCell();
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      endCell();
      out.push(row);
      row = [];
    } else cell += c;
  }
  if (cell || row.length) {
    endCell();
    out.push(row);
  }
  return out;
}

/** Spreadsheets run a cell that starts like this as a formula. */
const FORMULA = /^'*[=+\-@\t\r]/;
const PLAIN_NUMBER = /^[+-]?[\d.,]+%?$/;
const guarded = (s: string) => (FORMULA.test(s) && !PLAIN_NUMBER.test(s) ? `'${s}` : s);
const unguarded = (s: string) => (/^'+[=+\-@\t\r]/.test(s) ? s.slice(1) : s);

export function parseCsv(source: string): Table {
  let text = source.replace(/^\uFEFF/, '');
  // Excel's own way to say which delimiter a file uses.
  const said = /^sep=(.)\r?\n/i.exec(text);
  if (said) text = text.slice(said[0].length);
  let delimiter = said?.[1] ?? ',';
  if (!said) {
    // The one that splits the header row into the most columns.
    let most = 1;
    for (const d of [',', ';', '\t', '|']) {
      const n = records(text, d).find((r) => r.some((c) => c.trim()))?.length ?? 0;
      if (n > most) [most, delimiter] = [n, d];
    }
  }
  const all = records(text, delimiter).filter((r) => r.some((c) => c.trim()));
  if (!all.length) throw new DataError('The file is empty.');
  const [head, ...rest] = all;
  if (!rest.length) throw new DataError('The file has column names but no rows below them.');
  const columns = head.map((c, i) => unguarded(c.trim()) || `Column ${i + 1}`);
  return { columns, rows: rest.map((r) => columns.map((_, i) => unguarded(r[i] ?? ''))) };
}

export function writeCsv(t: Table): string {
  const cell = (c: Cell) => {
    const s = typeof c === 'boolean' ? (c ? 'Yes' : 'No') : guarded(String(c));
    return /[",;\t\r\n]|^\s|\s$/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  // With the mark, Excel reads it as UTF-8.
  return `\uFEFF${[t.columns, ...t.rows].map((r) => r.map(cell).join(',')).join('\r\n')}\r\n`;
}

/* ------------------------------------------------------------------ */
/* JSON                                                                 */
/* ------------------------------------------------------------------ */

/** Names and values of an object; what is nested gets names like "Address.City", as PDF fields have. */
function flatten(o: object, into: Map<string, Cell>, prefix = '', depth = 0) {
  for (const [key, v] of Object.entries(o)) {
    const name = prefix + key;
    if (v === null || v === undefined) into.set(name, '');
    else if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') into.set(name, v);
    else if (Array.isArray(v) && v.every((x) => typeof x !== 'object')) into.set(name, v.join('\n'));
    else if (typeof v === 'object' && depth < 20) flatten(v, into, `${name}.`, depth + 1);
  }
}

/** One object with a value per field, or a list of them. */
export function parseJson(source: string): Table {
  let data: unknown;
  try {
    data = JSON.parse(source.replace(/^\uFEFF/, ''));
  } catch {
    throw new DataError('The file isn’t valid JSON.');
  }
  const list = Array.isArray(data) ? data : [data];
  if (!list.length) throw new DataError('The file is empty.');
  if (!list.every((x) => x && typeof x === 'object' && !Array.isArray(x))) throw new DataError('The file needs an object with a value for each field, or a list of such objects.');
  const rows = list.map((x) => {
    const m = new Map<string, Cell>();
    flatten(x as object, m);
    return m;
  });
  const columns = [...new Set(rows.flatMap((r) => [...r.keys()]))];
  if (!columns.length) throw new DataError('The file is empty.');
  return { columns, rows: rows.map((r) => columns.map((c) => r.get(c) ?? '')) };
}

export function writeJson(t: Table): string {
  // Null prototype: a field may be called "__proto__".
  const objects = t.rows.map((r) => {
    const o = Object.create(null) as Record<string, Cell>;
    t.columns.forEach((c, i) => (o[c] = r[i]));
    return o;
  });
  return `${JSON.stringify(objects.length === 1 ? objects[0] : objects, null, 2)}\n`;
}

/** Reads a data file by its content: what starts like JSON is JSON. */
export function readTable(bytes: Uint8Array, name: string): Table {
  const text = decodeText(bytes);
  if (text.includes('\0')) throw new DataError('This isn’t a CSV or JSON file.');
  return /\.json$/i.test(name) || /^\uFEFF?\s*[[{]/.test(text) ? parseJson(text) : parseCsv(text);
}

/* ------------------------------------------------------------------ */
/* Fields                                                               */
/* ------------------------------------------------------------------ */

const holdsData = (f: FormField) => f.type !== 'button' && f.type !== 'signature';

/** Fields a value can be put into: all but buttons, signatures and what the form works out itself. */
export const fillable = (models: FormModel[]) => models.flatMap((m) => [...m.fields.values()].filter((f) => holdsData(f) && !f.calc));

/** The values "on" of a check box or group, each once. */
const onValues = (f: FormField) => [...new Set(f.widgets.map((w) => w.on ?? ''))].filter(Boolean);

/** The form's values as one row. JSON keeps numbers and yes/no as such; a percentage is always written with its sign. */
export function formTable(models: FormModel[], kind: 'csv' | 'json'): Table {
  const values = new Map<string, Cell>();
  for (const m of models) {
    for (const f of m.fields.values()) {
      if (!holdsData(f) || values.has(f.name)) continue;
      const raw = m.raw(f);
      let v: Cell = raw;
      if (f.type === 'checkbox' && onValues(f).length <= 1) v = !!raw;
      else if (f.type === 'text' && f.format && raw && !m.problem(f)) {
        const n = f.format.kind === 'number' ? numberIn(raw, f.format) : null;
        if (kind === 'json' && n !== null) v = n;
        else v = f.format.kind === 'percent' ? `${editText(f.format, raw)}%` : editText(f.format, raw);
      }
      values.set(f.name, v);
    }
  }
  return { columns: [...values.keys()], rows: [[...values.values()]] };
}

/** Names compared without case, accents, spaces and punctuation. */
const plainName = (s: string) =>
  s
    .normalize('NFKD')
    .replace(/[^\p{L}\p{N}]+/gu, '')
    .toLowerCase();

/** The field each column goes to: the one with its name, or else one whose name differs only in case and punctuation. */
export function matchColumns(columns: string[], fields: string[]): (string | null)[] {
  const taken = new Set<string>();
  const claim = (name: string | undefined) => {
    if (name === undefined || taken.has(name)) return null;
    taken.add(name);
    return name;
  };
  const known = new Set(fields);
  const out = columns.map((c) => (known.has(c) ? claim(c) : null));
  const loose = new Map<string, string>();
  for (const f of fields) if (plainName(f) && !loose.has(plainName(f)) && !taken.has(f)) loose.set(plainName(f), f);
  return out.map((m, i) => m ?? claim(loose.get(plainName(columns[i]))));
}

/** A cell as the value a field keeps, and what is wrong with it if it doesn't fit. */
export function readCell(f: FormField, cell: Cell): { value: string; problem?: string } {
  const text = typeof cell === 'boolean' ? (cell ? 'Yes' : 'No') : String(cell);
  const t = text.trim();
  const pick = (choices: { value: string; label: string }[]) =>
    choices.find((c) => c.value === t || c.label === t) ?? (plainName(t) ? choices.find((c) => plainName(c.label) === plainName(t) || plainName(c.value) === plainName(t)) : undefined);
  const unknown = (choices: { label: string }[]) => {
    const names = choices.slice(0, 5).map((c) => c.label);
    return { value: '', problem: `Not one of the choices (${names.join(', ')}${choices.length > names.length ? ', …' : ''})` };
  };

  if (f.type === 'checkbox' || f.type === 'radio') {
    const on = onValues(f);
    const choices = on.map((v) => ({ value: v, label: v }));
    const hit = t ? pick(choices) : undefined;
    if (hit) return { value: hit.value };
    if (!t || (f.type === 'checkbox' && /^(no|n|false|off|0|unchecked)$/i.test(t)) || /^off$/i.test(t)) return { value: '' };
    if (f.type === 'checkbox' && on.length === 1) return /^(yes|y|true|on|1|x|checked|✓|✔)$/i.test(t) ? { value: on[0] } : { value: '', problem: 'Neither yes nor no' };
    return unknown(choices);
  }
  if (f.type === 'combo' || f.type === 'list') {
    const choices = f.choices ?? [];
    if (!t) return { value: '' };
    const whole = pick(choices);
    if (whole) return { value: whole.value };
    if (f.type === 'list') {
      const several = t.split(/\r?\n/).map((s) => choices.find((c) => c.value === s.trim() || c.label === s.trim()));
      if (several.every((c) => c)) return { value: several.map((c) => c!.value).join('\n') };
    }
    return unknown(choices);
  }

  if (f.format) {
    // A number from JSON is written the way the field writes numbers before it is read.
    const typed = typeof cell === 'number' && f.format.kind === 'number' ? editText(f.format, String(cell)) : f.multiline ? text : t;
    const p = parseInput(f.format, typed);
    return 'raw' in p ? { value: p.raw } : { value: t, problem: p.problem };
  }
  const value = f.multiline ? text.replace(/\r\n?/g, '\n') : text.replace(/\s*[\r\n]+\s*/g, ' ');
  if (f.maxLength && value.length > f.maxLength) return { value: value.slice(0, f.maxLength), problem: `At most ${f.maxLength} character${f.maxLength === 1 ? '' : 's'}; the rest is cut off` };
  return { value };
}

export interface CellProblem {
  /** Zero-based. */
  row: number;
  column: string;
  text: string;
  problem: string;
}

/** Every value that doesn't fit its field. `map` gives each column's field, or null for columns not used. */
export function checkRows(table: Table, map: (FormField | null)[]): CellProblem[] {
  return table.rows.flatMap((cells, row) =>
    map.flatMap((f, i) => {
      const problem = f && readCell(f, cells[i]).problem;
      return problem ? [{ row, column: table.columns[i], text: String(cells[i]), problem }] : [];
    }),
  );
}

/**
 * Puts a row's values into a form, with the calculations that follow from
 * them. An empty cell empties its field; fields without a column keep theirs.
 */
export function fillRow(models: FormModel[], cells: Cell[], fields: (string | null)[]) {
  for (const m of models) {
    const changed: string[] = [];
    fields.forEach((name, i) => {
      const f = name === null ? undefined : m.fields.get(name);
      if (!f || !holdsData(f) || f.calc) return;
      const { value, problem } = readCell(f, cells[i]);
      // Only what changes counts: an empty line of an invoice stays empty rather than coming to $0.00.
      if (value !== m.raw(f)) {
        m.put(f, value, !problem);
        changed.push(f.name);
      }
    });
    if (changed.length) m.changed(changed);
  }
}

/** File names for the rows: after a column's values, or numbered. Each is used once, whatever its case. */
export function rowNames(table: Table, column: number | null, stem: string): string[] {
  const clean = (s: string) =>
    s
      // eslint-disable-next-line no-control-regex
      .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '-')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 80)
      .replace(/[. ]+$/, '');
  const width = Math.max(2, String(table.rows.length).length);
  const taken = new Set<string>();
  return table.rows.map((cells, i) => {
    const value = column === null ? '' : clean(String(cells[column]));
    const base = `${clean(stem) || 'Form'} - ${value || String(i + 1).padStart(width, '0')}`;
    let name = base;
    for (let k = 2; taken.has(name.toLowerCase()); k++) name = `${base} (${k})`;
    taken.add(name.toLowerCase());
    return `${name}.pdf`;
  });
}

/** The column that tells rows apart best, for naming files: names first, then numbers and ids, then any that never repeats. */
export function namingColumn(table: Table): number | null {
  const distinct = table.columns.map((_, i) => {
    const values = table.rows.map((r) => String(r[i]).trim().toLowerCase());
    return values.every((v) => v && v.length <= 80) && new Set(values).size === values.length;
  });
  const find = (re: RegExp) => table.columns.findIndex((c, i) => distinct[i] && re.test(c));
  for (const re of [/name/i, /\b(id|no|number|invoice|email)\b|#/i, /./]) if (find(re) >= 0) return find(re);
  return null;
}
