/**
 * Finds where a flat form wants to be filled in: blank lines, empty boxes and
 * table cells, one-character grids, check boxes and radio buttons, each with
 * the label that belongs to it.
 *
 * Pure geometry over the page's words and marks (see raster.ts), in page
 * space: points, origin at the top left.
 */
import type { Rect } from '../../types';
import type { Marks, Rule } from './raster';

export interface Word {
  text: string;
  x: number;
  w: number;
  /** Baseline. */
  base: number;
  size: number;
  bold?: boolean;
  /** Left and right edge of each character, when known (recognized text). */
  chars?: number[];
}

export interface DetectInput {
  w: number;
  h: number;
  words: Word[];
  marks: Marks;
  /** Light filled areas, for forms that shade their boxes instead of outlining them. */
  tints?: Rect[];
  /** Places already taken: fields in the file, fields being designed. */
  taken?: Rect[];
}

export interface Detected extends Rect {
  kind: 'text' | 'multiline' | 'checkbox' | 'radio' | 'signature';
  /** The label, cleaned up; radio buttons: the question their group answers. */
  name: string;
  /** The label as printed, when `name` had to be shortened. */
  full?: string;
  /** Radio buttons: what this one stands for. */
  choice?: string;
  /** Characters a one-per-box field takes. */
  comb?: number;
}

/** Words on one line that read together. */
interface Seg {
  text: string;
  x1: number;
  x2: number;
  top: number;
  bottom: number;
  base: number;
  size: number;
  bold: boolean;
}

interface Cell extends Rect {
  /** Its left or right side isn't drawn: a band between two long rules. */
  open?: boolean;
}

const r2 = (r: Rect) => r.x + r.w;
const b2 = (r: Rect) => r.y + r.h;
const overlap = (a1: number, a2: number, b1: number, b2: number) => Math.min(a2, b2) - Math.max(a1, b1);
const hit = (a: Rect, b: Rect) => {
  const w = overlap(a.x, r2(a), b.x, r2(b));
  const h = overlap(a.y, b2(a), b.y, b2(b));
  return w > 0 && h > 0 ? (w * h) / Math.min(a.w * a.h, b.w * b.h) : 0;
};
/** `a` lies mostly on `b`. */
const within = (a: Rect, b: Rect) => Math.max(0, overlap(a.x, r2(a), b.x, r2(b))) * Math.max(0, overlap(a.y, b2(a), b.y, b2(b))) > 0.8 * a.w * a.h;
const inside = (r: Rect, x: number, y: number, pad = 0) => x >= r.x - pad && x <= r2(r) + pad && y >= r.y - pad && y <= b2(r) + pad;
const median = (v: number[]) => (v.length ? [...v].sort((a, b) => a - b)[v.length >> 1] : 0);

/** Lines closer than this are taken to meet. */
const JOIN = 2.6;
const MIN_W = 14;
const MIN_H = 8;

const SIGNATURE = /\b(signature|signed|sign here|firma|unterschrift)\b/i;
/** Labels that ask for something even without a colon after them. */
const ASKS = /\b(name|address|city|town|state|province|zip|postal|country|phone|tel|telephone|mobile|cell|fax|e-?mail|date|dob|birth|signature|signed|title|company|employer|occupation|department|amount|total|account|number|no\.?|ssn|initials|relationship|witness|age|print(ed)? name)\b/i;
const GENERIC = /^(yes|no|n\/?a|true|false|male|female|other|none|y|n|m|f|x|unknown|maybe)$/i;

/* ------------------------------------------------------------------ */
/* Labels                                                              */
/* ------------------------------------------------------------------ */

const squeeze = (s: string) =>
  s
    .replace(/[_.…·]{3,}/g, ' ')
    .replace(/(?:\s[.·]){2,}(?=\s|$)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

const LONGEST = 60;

/** A field name out of a printed label: no colon, numbering, currency signs or note in parentheses. */
export function cleanLabel(raw: string): string {
  let t = squeeze(raw)
    .replace(/^[\s•●▪◦*\-–—:;,.)\]|]+/, '')
    .replace(/[\s:;,.$€£*\-–—|([]+$/, '');
  // The last sentence is the one that asks.
  const cut = t.length > LONGEST ? t.match(/^.{12,}[.;!]\s+(\p{Lu}.{2,})$/u) : null;
  if (cut) t = cut[1];
  const plain = t.replace(/\s*\([^)]*\)?\s*$/, '').replace(/[\s:;,*]+$/, '');
  if (plain.length >= 2 && !/\b(or|and|of|the|for|to|in|per)$/i.test(plain)) t = plain;
  const unnumbered = t.replace(/^(?:\(?\d{1,3}[a-z]?[.)]?|\(?[a-zA-Z][.)])\s+(?=[\p{L}])/u, '');
  if (unnumbered.length >= 2) t = unnumbered;
  if (t.length > LONGEST) t = t.slice(0, LONGEST + 1).replace(/\s+\S*$/, '');
  // Dots would nest the field in Acrobat.
  return t.replace(/\.(?=\S)/g, '').replace(/\./g, '').trim();
}

/* ------------------------------------------------------------------ */

class Finder {
  readonly out: Detected[] = [];
  readonly body: number;
  readonly marksOnPage: { r: Rect; round: boolean }[];
  readonly segs: Seg[];
  private rows: { base: number; segs: Seg[] }[] = [];

  constructor(private inp0: DetectInput) {
    const inp = inp0;
    this.body = median(inp.words.filter((w) => /[\p{L}\p{N}]/u.test(w.text)).map((w) => w.size)) || 10;
    const letters = inp.words.filter((w) => /[\p{L}\p{N}]/u.test(w.text));
    // A letter O looks like a radio button; one inside a word isn't.
    const inWord = (r: Rect) =>
      letters.some((w) => w.text.length > 1 && !misread(w, r) && overlap(r.x, r2(r), w.x, w.x + w.w) > r.w * 0.6 && r.h < w.size * 0.82 && Math.abs(b2(r) - w.base) < w.size * 0.3 && r.x > w.x - 1 && r2(r) < w.x + w.w + 1);
    this.marksOnPage = [
      ...inp.marks.squares.filter((r) => !inWord(r)).map((r) => ({ r, round: false })),
      ...inp.marks.circles.filter((r) => !inWord(r)).map((r) => ({ r, round: true })),
      ...brackets(inp.words),
    ].sort((a, b) => a.r.y - b.r.y || a.r.x - b.r.x);
    // Recognition reads a box and the word after it as one, "[1Yes" or "OYes".
    if (inp.words.some((w) => w.chars)) this.inp0 = { ...inp, words: inp.words.map((w) => this.unboxed(w)).filter((w) => w.text) };
    this.segs = this.segments();
  }

  get inp() {
    return this.inp0;
  }

  /** A recognized word without the characters that are really a check box. */
  private unboxed(w: Word): Word {
    const letters = [...w.text];
    if (!w.chars || w.chars.length !== letters.length * 2) return w;
    const mid = w.base - w.size * 0.35;
    const over = this.marksOnPage.filter((m) => m.r.x < w.x + w.w && r2(m.r) > w.x && mid > m.r.y && mid < b2(m.r));
    if (!over.length) return w;
    const kept = letters.map((ch, i) => ({ ch, a: w.chars![i * 2], b: w.chars![i * 2 + 1] })).filter((c) => !over.some((m) => (c.a + c.b) / 2 > m.r.x - 1 && (c.a + c.b) / 2 < r2(m.r) + 1));
    if (!kept.length) return { ...w, text: '' };
    const x = kept[0].a;
    return { ...w, text: kept.map((c) => c.ch).join(''), x, w: kept[kept.length - 1].b - x, chars: undefined };
  }

  /** Groups words into runs of text, cut at wide gaps, marks and upright lines. */
  private segments(): Seg[] {
    const words = this.inp.words
      .filter((w) => /[\p{L}\p{N}$€£#%&?:/*+]/u.test(w.text) && !/^[_.…·]{3,}$/.test(w.text))
      // A box recognized as a letter by OCR.
      .filter((w) => !(w.text.length <= 2 && this.marksOnPage.some((m) => hit(m.r, { x: w.x, y: w.base - w.size * 0.75, w: Math.max(1, w.w), h: w.size * 0.75 }) > 0.6)));
    const rows: { base: number; words: Word[] }[] = [];
    for (const w of [...words].sort((a, b) => a.base - b.base)) {
      const row = rows.find((r) => Math.abs(r.base - w.base) < Math.max(2, w.size * 0.28));
      if (row) row.words.push(w);
      else rows.push({ base: w.base, words: [w] });
    }
    const out: Seg[] = [];
    for (const row of rows) {
      row.words.sort((a, b) => a.x - b.x);
      const mine: Seg[] = [];
      let cur: Seg | null = null;
      for (const w of row.words) {
        const gapFrom = cur?.x2 ?? 0;
        const between =
          cur &&
          (w.x - gapFrom > Math.max(6, w.size * 0.95) ||
            this.marksOnPage.some((m) => m.r.x > gapFrom - 2 && r2(m.r) < w.x + 2 && inside(m.r, m.r.x, w.base - w.size * 0.3, 3)) ||
            this.inp.marks.v.some((v) => v.at > gapFrom - 1 && v.at < w.x + 1 && v.a < w.base - w.size * 0.6 && v.b > w.base) ||
            // "Name: ____ Date:", with the two close together.
            (w.x - gapFrom > w.size * 0.45 && this.inp.marks.h.some((h) => h.a > gapFrom - 2 && h.b < w.x + 2 && h.at > w.base - 3 && h.at < w.base + w.size * 0.5)));
        const seg = (): Seg => ({ text: w.text, x1: w.x, x2: w.x + w.w, top: w.base - w.size * 0.74, bottom: w.base + w.size * 0.2, base: w.base, size: w.size, bold: !!w.bold });
        if (!cur || between) {
          cur = seg();
          mine.push(cur);
        } else {
          cur.text += (w.x - cur.x2 > w.size * 0.12 ? ' ' : '') + w.text;
          cur.x2 = Math.max(cur.x2, w.x + w.w);
          cur.top = Math.min(cur.top, w.base - w.size * 0.74);
          cur.bottom = Math.max(cur.bottom, w.base + w.size * 0.2);
          cur.size = Math.max(cur.size, w.size);
          cur.bold = cur.bold && !!w.bold;
        }
      }
      this.rows.push({ base: row.base, segs: mine });
      out.push(...mine);
    }
    return out;
  }

  heading(s: Seg) {
    if (/[:?]\s*$/.test(s.text)) return false;
    return s.size > this.body * 1.16 || (s.bold && s.size >= this.body * 0.98) || (s.text.length > 6 && s.text === s.text.toUpperCase() && /\p{Lu}{4}/u.test(s.text));
  }

  add(d: Omit<Detected, 'name' | 'full'> & { label?: string }) {
    const { label = '', ...rest } = d;
    if (rest.w < 4 || rest.h < 4) return null;
    if (this.inp.taken?.some((t) => hit(t, rest) > 0.15)) return null;
    if (this.out.some((t) => hit(t, rest) > 0.15)) return null;
    if (rest.x < 0 || rest.y < 0 || r2(rest) > this.inp.w || b2(rest) > this.inp.h) return null;
    const name = cleanLabel(label);
    const printed = squeeze(label).replace(/[\s:]+$/, '');
    const f: Detected = { ...rest, name };
    if (printed && printed !== name) f.full = printed.slice(0, 200);
    if ((f.kind === 'text' || f.kind === 'multiline') && SIGNATURE.test(label) && !/\bdate\b/i.test(name) && !f.comb) f.kind = 'signature';
    this.out.push(f);
    return f;
  }

  /** A text field over the blank part of `r`; null when something is printed all over it. */
  text(r: Rect, label: string | undefined, opts: { multiline?: boolean; comb?: number } = {}) {
    if (r.w < MIN_W || r.h < MIN_H - 1) return null;
    const free = opts.comb ? r : this.inp.marks.blank(r);
    if (!free || free.w < MIN_W || free.h < MIN_H - 1 || free.w < r.w * 0.3) return null;
    return this.add({ ...free, kind: opts.multiline ? 'multiline' : 'text', label, ...(opts.comb ? { comb: opts.comb } : {}) });
  }

  segsIn(r: Rect, pad = 1) {
    return this.segs.filter((s) => inside(r, (s.x1 + s.x2) / 2, s.base - s.size * 0.3, pad) && s.x1 > r.x - 4 && s.x2 < r2(r) + 4);
  }

  /** The text just left of a point on a line of writing, unless a field is in between. */
  leftOf(x: number, y1: number, y2: number, reach = 260): Seg | null {
    let best: Seg | null = null;
    for (const s of this.segs) {
      const mid = s.base - s.size * 0.3;
      if (s.x2 > x + 4 || s.x2 < x - reach || mid < y1 - 2 || mid > y2 + 2) continue;
      if (!best || s.x2 > best.x2) best = s;
    }
    if (!best) return null;
    const from = best.x2;
    const y = (y1 + y2) / 2;
    if (this.out.some((o) => o.x > from - 6 && r2(o) < x + 4 && overlap(o.y, b2(o), y1, y2) > 2)) return null;
    if (this.inp.marks.v.some((v) => v.at > from && v.at < x - 3 && v.a < y && v.b > y)) return null;
    return best;
  }

  /** The nearest line of text above, starting over the area. */
  above(r: { x: number; w: number }, y: number, reach: number): Seg | null {
    let best: Seg | null = null;
    for (const s of this.segs) {
      if (s.bottom > y + 2 || s.bottom < y - reach) continue;
      if (s.x1 > r.x + Math.max(12, r.w * 0.6) || s.x1 < r.x - 30 || s.x2 < r.x) continue;
      if (!best || s.bottom > best.bottom + 1 || (Math.abs(s.bottom - best.bottom) <= 1 && Math.abs(s.x1 - r.x) < Math.abs(best.x1 - r.x))) best = s;
    }
    return best;
  }

  below(r: { x: number; w: number }, y: number, reach: number): Seg | null {
    let best: Seg | null = null;
    for (const s of this.segs) {
      if (s.top < y - 2.6 || s.base < y + 3 || s.top > y + reach || s.x1 < r.x - 8 || s.x1 > r.x + r.w * 0.8 || s.x2 > r.x + r.w * 1.2 + 14) continue;
      if (!best || s.top < best.top) best = s;
    }
    return best;
  }
}

/** Whether recognition made a letter or two of the box `r`: "[J Male", "OYes". Letters stand closer together. */
function misread(w: Word, r: Rect) {
  if (!w.chars) return false;
  if (/^[[\](){}|LIJl1OoDCcU0]{1,3}$/.test(w.text) && r.w > w.w * 0.6) return true;
  const next = w.chars.filter((x, i) => i % 2 === 0 && x > r2(r) - 1)[0];
  const before = w.chars.filter((x, i) => i % 2 === 1 && x < r.x + 1).pop();
  return (next === undefined || next - r2(r) > w.size * 0.12) && (before === undefined || r.x - before > w.size * 0.12);
}

/** "[  ]" and "(  )" typed as check boxes. */
function brackets(words: Word[]): { r: Rect; round: boolean }[] {
  const out: { r: Rect; round: boolean }[] = [];
  const near = (a: Word, b: Word) => Math.abs(a.base - b.base) < 2;
  for (const w of words) {
    const pair = w.text.match(/^([[(])\s*([\])])$/);
    if (pair) {
      if (w.w >= w.size * 0.5) out.push({ r: boxBetween(w.x, w.x + w.w, w), round: false });
      continue;
    }
    if (!/^[[(]$/.test(w.text)) continue;
    const close = w.text === '[' ? ']' : ')';
    const next = words.filter((o) => near(o, w) && o.x > w.x + w.w - 1).sort((a, b) => a.x - b.x)[0];
    if (!next || !next.text.startsWith(close) || next.x - w.x > w.size * 2.2 || next.x - w.x < w.size * 0.45) continue;
    // A phone number's "(   )" isn't one.
    const after = next.text.slice(1) || words.filter((o) => near(o, w) && o.x > next.x + next.w - 1).sort((a, b) => a.x - b.x)[0]?.text;
    if (!after || !/\p{L}/u.test(after)) continue;
    out.push({ r: boxBetween(w.x + w.w, next.x, w), round: false });
  }
  return out;
}

function boxBetween(x1: number, x2: number, w: Word): Rect {
  const side = Math.min(w.size * 0.95, Math.max(6, x2 - x1));
  return { x: (x1 + x2) / 2 - side / 2, y: w.base - w.size * 0.32 - side / 2, w: side, h: side };
}

/* ------------------------------------------------------------------ */
/* Boxes and cells                                                     */
/* ------------------------------------------------------------------ */

/** The smallest rectangles the ruling lines enclose. */
function gridCells(h: Rule[], v: Rule[]): Cell[] {
  const hs = [...h].sort((a, b) => a.at - b.at);
  const vs = [...v].sort((a, b) => a.at - b.at);
  const cells: Cell[] = [];
  for (const top of hs) {
    // Upright lines that go on below this one.
    const down = vs.filter((l) => l.at > top.a - JOIN && l.at < top.b + JOIN && l.a < top.at + JOIN && l.b > top.at + 5);
    for (let i = 0; i + 1 < down.length; i++) {
      const [l, r] = [down[i], down[i + 1]];
      if (r.at - l.at < 5) continue;
      const bottom = hs.find((q) => q.at > top.at + 5 && q.a < l.at + JOIN && q.b > r.at - JOIN);
      if (!bottom || bottom.at > Math.min(l.b, r.b) + JOIN) continue;
      cells.push({ x: l.at, y: top.at, w: r.at - l.at, h: bottom.at - top.at });
    }
  }
  return cells;
}

/** Boxes with rounded corners: their sides stop short of meeting. */
function roundedBoxes(h: Rule[], v: Rule[], cells: Cell[]): Cell[] {
  const out: Cell[] = [];
  const hs = [...h].sort((a, b) => a.at - b.at);
  for (const top of hs) {
    const bottom = hs.find((q) => q.at > top.at + 9 && Math.abs(q.a - top.a) < 2 && Math.abs(q.b - top.b) < 2);
    if (!bottom) continue;
    const side = (x: number) => v.find((l) => Math.abs(l.at - x) < 9 && l.a > top.at - 1 && l.a < top.at + 9 && l.b < bottom.at + 1 && l.b > bottom.at - 9);
    const l = side(top.a);
    const r = side(top.b);
    if (!l || !r || l.at > top.a + 1 || r.at < top.b - 1) continue;
    const box = { x: l.at, y: top.at, w: r.at - l.at, h: bottom.at - top.at };
    if (!cells.some((c) => hit(c, box) > 0.5)) out.push(box);
  }
  return out;
}

/**
 * Bands between two rules of about the same length whose ends are left open, as on
 * tax forms; upright lines divide them into cells.
 */
function openBands(h: Rule[], v: Rule[], cells: Cell[], pageWidth: number): Cell[] {
  const out: Cell[] = [];
  const hs = h.filter((r) => r.b - r.a > 90).sort((a, b) => a.at - b.at);
  for (const [i, top] of hs.entries()) {
    const bottom = hs.slice(i + 1).find((q) => q.at > top.at + 9 && overlap(q.a, q.b, top.a, top.b) > 0.5 * (top.b - top.a));
    if (!bottom || bottom.at - top.at > 110) continue;
    const a = Math.max(top.a, bottom.a);
    const b = Math.min(top.b, bottom.b);
    const [da, db] = [Math.abs(top.a - bottom.a), Math.abs(top.b - bottom.b)];
    // One of them may go on over a margin with a part's name.
    if (Math.min(da, db) > 4 || Math.max(da, db) > Math.max(4, 0.06 * (b - a))) continue;
    const at = [a, ...v.filter((l) => l.at > a + 6 && l.at < b - 6 && l.a < top.at + JOIN && l.b > bottom.at - JOIN).map((l) => l.at).sort((x, y) => x - y), b];
    // Two short lines above each other are lines to write on, not a box.
    if (at.length === 2 && b - a < 0.6 * pageWidth) continue;
    for (let k = 0; k + 1 < at.length; k++) {
      const c = { x: at[k], y: top.at, w: at[k + 1] - at[k], h: bottom.at - top.at, open: true };
      if (!cells.some((o) => hit(o, c) > 0.3)) out.push(c);
    }
  }
  return out;
}

/** Cells, with their neighbors, as laid out in tables. */
class Grid {
  constructor(
    readonly cells: Cell[],
    readonly textOf: Map<Cell, Seg[]>,
    /** Cells with something in them that isn't readable text. */
    readonly printed: Set<Cell>,
  ) {}
  private side(c: Cell, test: (o: Cell) => boolean) {
    return this.cells.find((o) => o !== c && test(o));
  }
  left(c: Cell) {
    return this.side(c, (o) => Math.abs(r2(o) - c.x) < 3 && overlap(o.y, b2(o), c.y, b2(c)) > 0.6 * c.h);
  }
  right(c: Cell) {
    return this.side(c, (o) => Math.abs(o.x - r2(c)) < 3 && overlap(o.y, b2(o), c.y, b2(c)) > 0.6 * Math.min(o.h, c.h));
  }
  /** A drawn cell's column doesn't go on into a band that has no sides. */
  up(c: Cell) {
    return this.side(c, (o) => (!o.open || !!c.open) && Math.abs(b2(o) - c.y) < 3 && overlap(o.x, r2(o), c.x, r2(c)) > 0.6 * c.w);
  }
  down(c: Cell) {
    return this.side(c, (o) => (!o.open || !!c.open) && Math.abs(o.y - b2(c)) < 3 && overlap(o.x, r2(o), c.x, r2(c)) > 0.6 * Math.min(o.w, c.w));
  }
  text(c: Cell) {
    return (this.textOf.get(c) ?? []).map((s) => s.text).join(' ');
  }
  empty(c: Cell | undefined) {
    return !!c && !this.textOf.get(c)?.length && !this.printed.has(c);
  }
}

/** Runs of equal small boxes side by side: one character each. */
function findCombs(f: Finder, grid: Grid, used: Set<unknown>) {
  const { squares } = f.inp.marks;
  const small = grid.cells.filter((c) => !c.open && c.w >= 7 && c.w <= 25 && c.h >= 9 && c.h <= 32 && grid.empty(c));
  const taken = new Set<Cell>();
  const runs: { cells: Cell[] }[] = [];
  for (const c of [...small].sort((a, b) => a.y - b.y || a.x - b.x)) {
    if (taken.has(c)) continue;
    const run = [c];
    taken.add(c);
    for (let cur = c; ; ) {
      const next = small.find((o) => !taken.has(o) && Math.abs(o.x - r2(cur)) < 3 && Math.abs(o.y - cur.y) < 2 && Math.abs(o.h - cur.h) < 3 && Math.abs(o.w - c.w) < Math.max(2, c.w * 0.18));
      if (!next) break;
      run.push(next);
      taken.add(next);
      cur = next;
    }
    runs.push({ cells: run });
  }
  // Separate little boxes in an even row, with nothing between them.
  const loose = squares.filter((s) => s.w >= 9 && !small.some((c) => hit(c, s) > 0.5)).sort((a, b) => a.y - b.y || a.x - b.x);
  const seen = new Set<Rect>();
  for (const s of loose) {
    if (seen.has(s)) continue;
    const run = [s];
    for (let cur = s; ; ) {
      const next = loose.find((o) => !seen.has(o) && o !== cur && Math.abs(o.y - cur.y) < 2 && o.x - r2(cur) > -1 && o.x - r2(cur) < s.w * 0.5 && Math.abs(o.w - s.w) < 2);
      if (!next || f.segs.some((t) => t.x1 > r2(cur) - 2 && t.x2 < next.x + 2 && inside(cur, cur.x, t.base - t.size * 0.3))) break;
      run.push(next);
      cur = next;
    }
    if (run.length >= 3) {
      run.forEach((q) => seen.add(q));
      runs.push({ cells: run });
    }
  }
  const boxed = (run: Cell[]) => {
    // A timesheet's narrow columns repeat above or below, or have a heading each.
    const above = run.filter((c) => {
      const u = grid.up(c);
      return !!u && Math.abs(u.w - c.w) < 2;
    }).length;
    const below = run.filter((c) => {
      const d = grid.down(c);
      return !!d && Math.abs(d.w - c.w) < 2;
    }).length;
    return above < run.length * 0.5 && below < run.length * 0.5;
  };
  const good = runs.filter((r) => r.cells.length >= 2 && boxed(r.cells));
  const boxOf = (r: { cells: Cell[] }): Rect => {
    const a = r.cells[0];
    const z = r.cells[r.cells.length - 1];
    return { x: a.x, y: a.y, w: r2(z) - a.x, h: a.h };
  };
  const rowOf = (r: { cells: Cell[] }) => good.filter((o) => o !== r && Math.abs(o.cells[0].y - r.cells[0].y) < 3 && Math.min(Math.abs(boxOf(o).x - r2(boxOf(r))), Math.abs(boxOf(r).x - r2(boxOf(o)))) < 34);
  let label = '';
  let rowY = -1;
  for (const r of good.sort((a, b) => a.cells[0].y - b.cells[0].y || a.cells[0].x - b.cells[0].x)) {
    if (r.cells.length < 3 && !rowOf(r).length) continue;
    const box = boxOf(r);
    const same = Math.abs(box.y - rowY) < 3 && rowOf(r).some((o) => boxOf(o).x < box.x);
    if (!same) {
      const s = f.above(box, box.y, 16) ?? f.leftOf(box.x, box.y, b2(box)) ?? f.below(box, b2(box), 10);
      label = s?.text ?? '';
      rowY = box.y;
    }
    for (const c of r.cells) used.add(c);
    f.text(box, label, { comb: r.cells.length });
  }
  for (const s of loose) if (seen.has(s)) used.add(s);
}

function findCells(f: Finder, used: Set<unknown>) {
  const { inp } = f;
  const { marks } = inp;
  const edges: Rule[] = marks.solids.flatMap((s) => [
    { a: s.x, b: r2(s), at: s.y, t: 0.5 },
    { a: s.x, b: r2(s), at: b2(s), t: 0.5 },
  ]);
  const sides: Rule[] = marks.solids.flatMap((s) => [
    { a: s.y, b: b2(s), at: s.x, t: 0.5 },
    { a: s.y, b: b2(s), at: r2(s), t: 0.5 },
  ]);
  // With a side going down from each end, a line close under a label is the top of a box.
  const side = (x: number, y: number) => marks.v.some((l) => Math.abs(l.at - x) < JOIN && Math.abs(l.a - y) < JOIN && l.b > y + 8);
  const h = [...marks.h.filter((r) => !textRule(f, r) || (side(r.a, r.at) && side(r.b, r.at))), ...edges];
  const v = [...marks.v, ...sides];
  const closed = gridCells(h, v);
  closed.push(...roundedBoxes(h, v, closed));
  const isMark = (c: Rect) => f.marksOnPage.some((m) => hit(m.r, c) > 0.6 && c.w < 24);
  let cells = closed.filter((c) => !isMark(c) && !marks.solids.some((s) => within(c, s)));
  cells.push(...openBands(h, v, cells, inp.w));
  // Shaded boxes without an outline.
  for (const t of inp.tints ?? []) {
    if (t.w < 24 || t.h < 10 || t.h > 0.3 * inp.h || t.w > 0.97 * inp.w) continue;
    if (cells.some((c) => hit(c, t) > 0.4) || (inp.tints ?? []).some((o) => o !== t && hit(o, t) > 0.6 && o.w * o.h < t.w * t.h)) continue;
    cells.push({ ...t });
  }
  cells = cells.filter((c) => !c.open || !marks.solids.some((s) => within(c, s)));
  // A cell with others inside it is a frame around them.
  cells = cells.filter((c) => !cells.some((o) => o !== c && o.w * o.h < c.w * c.h * 0.9 && o.x > c.x - 2 && r2(o) < r2(c) + 2 && o.y > c.y - 2 && b2(o) < b2(c) + 2));
  const textOf = new Map(cells.map((c) => [c, f.segsIn(c)]));
  const printed = cells.filter((c) => !textOf.get(c)!.length && marks.inked({ x: c.x + 2, y: c.y + 2, w: c.w - 4, h: c.h - 4 }));
  const grid = new Grid(cells, textOf, new Set(printed));
  findCombs(f, grid, used);

  const holdsMarks = (c: Rect) => f.marksOnPage.some((m) => inside(c, m.r.x + m.r.w / 2, m.r.y + m.r.h / 2));
  // Tables with data in most of their body aren't there to be filled in.
  const filled = new Set<Cell>();
  for (const table of tablesOf(grid)) {
    if (table.length < 6) continue;
    const top = Math.min(...table.map((c) => c.y));
    const left = Math.min(...table.map((c) => c.x));
    const inner = table.filter((c) => c.y > top + 2 && c.x > left + 2);
    if (inner.length >= 3 && inner.filter((c) => (textOf.get(c)!.length ? !labelOnTop(f, c, textOf.get(c)!) : grid.printed.has(c) && !holdsMarks(c))).length > inner.length * 0.6) table.forEach((c) => filled.add(c));
  }

  for (const c of [...cells].sort((a, b) => a.y - b.y || a.x - b.x)) {
    if (used.has(c) || filled.has(c) || c.w < MIN_W || c.h < MIN_H + 1 || c.w * c.h > 0.5 * inp.w * inp.h) continue;
    if (holdsMarks(c)) continue;
    const segs = textOf.get(c)!;
    const inner = { x: c.x + 1.6, y: c.y + 1.4, w: c.w - 3.2, h: c.h - 2.8 };
    if (!segs.length) {
      // Between two rules with open ends, an empty band is a line to write on.
      if (c.open && !grid.left(c) && !grid.right(c)) continue;
      // The corner between a table's column and row headings.
      const heads = [grid.right(c), grid.down(c)];
      if (!c.open && !grid.left(c) && !grid.up(c) && heads.every((o) => o && !grid.empty(o)) && grid.down(heads[0]!)) continue;
      const label = cellLabel(f, grid, c);
      // In a table, a cell without headings isn't asked for, unless recognition couldn't read them.
      if (!label && !grid.printed.has(grid.left(c)!) && (grid.left(c) || grid.right(c) || grid.up(c) || grid.down(c))) continue;
      if (!label && (c.w < 40 || c.h > 160)) continue;
      used.add(c);
      f.text(inner, label, { multiline: c.h >= 34 });
      continue;
    }
    labelledCell(f, grid, c, segs, inner, used);
  }
  return { cells, grid };
}

/** Tables: cells connected side to side. */
function tablesOf(grid: Grid): Cell[][] {
  const seen = new Set<Cell>();
  const out: Cell[][] = [];
  for (const c of grid.cells) {
    if (seen.has(c)) continue;
    const list: Cell[] = [];
    const todo = [c];
    seen.add(c);
    while (todo.length) {
      const cur = todo.pop()!;
      list.push(cur);
      for (const n of [grid.left(cur), grid.right(cur), grid.up(cur), grid.down(cur)]) {
        if (n && !seen.has(n)) {
          seen.add(n);
          todo.push(n);
        }
      }
    }
    out.push(list);
  }
  return out;
}

/** A sentence, or a footnote under its rule, rather than a label. */
const isSentence = (t: string) => /[\p{L}\d)]\.$/u.test(t) && (/^(\d{1,2}[.)]?|\*+)\s/.test(t) || t.split(' ').length > 5);

/** The name of an empty cell or box: its row and column headings, or the text beside it. */
function cellLabel(f: Finder, grid: Grid, c: Cell): string {
  const letters = (s: string) => /\p{L}{2}/u.test(s);
  // Column heading: the first cell with text above.
  let col = '';
  let steps = 0;
  for (let u = grid.up(c); u && steps < 80; u = grid.up(u), steps++) {
    if (!grid.empty(u)) {
      if (u.w < c.w * 1.6) col = grid.text(u);
      break;
    }
  }
  let rowNo = steps;
  let row = '';
  let fieldsInRow = 1;
  for (let l = grid.left(c); l; l = grid.left(l)) {
    if (grid.empty(l)) fieldsInRow++;
    else {
      const t = grid.text(l);
      // "7" in its own cell is the line number; what it means is printed before it.
      if (letters(t) || !row) row = t;
      if (letters(t)) break;
    }
  }
  for (let r = grid.right(c); r; r = grid.right(r)) if (grid.empty(r)) fieldsInRow++;
  if (!letters(row)) {
    let edge: Cell = c;
    for (let l = grid.left(edge); l; l = grid.left(edge)) edge = l;
    const s = f.leftOf(edge.x, c.y, b2(c), 420);
    if (s && letters(s.text) && fieldsInRow === 1) row = s.text;
  }
  if (!col && !grid.up(c)) {
    // Headings printed over the table rather than in it.
    const s = f.above(c, c.y, 18);
    if (s) col = s.text;
  } else if (!col) {
    let top: Cell = c;
    let n = 0;
    for (let u = grid.up(top); u && grid.empty(u) && n < 80; u = grid.up(top), n++) top = u;
    if (n && !grid.up(top)) {
      const s = f.above(top, top.y, 18);
      if (s && s.x2 < r2(top) + 12) {
        col = s.text;
        rowNo = n;
      }
    }
  }
  const isRow = letters(row);
  if (isRow && (!col || fieldsInRow === 1)) return row;
  if (isRow && col) return `${cleanLabel(row)} ${cleanLabel(col)}`;
  if (col) {
    const more = rowNo > 0 || grid.empty(grid.down(c));
    return more && (grid.up(c) || grid.down(c)) ? `${cleanLabel(col)} ${rowNo + 1}` : col;
  }
  const under = f.below(c, b2(c), 9);
  // A line number alone still tells the lines apart.
  return under?.text ?? (/^\d{1,3}[a-z]?$/.test(row) ? `Line ${row}` : '');
}

/** Whether a cell's text is a small label along its top edge, with room to write under it. */
function labelOnTop(f: Finder, c: Cell, segs: Seg[]) {
  const top = Math.min(...segs.map((s) => s.top));
  const under = b2(c) - Math.max(...segs.map((s) => s.bottom));
  if (under < 9 || top - c.y > Math.min(9, under)) return false;
  if (segs.length > 2 && segs.some((s) => s.base > c.y + c.h * 0.5)) return false;
  return segs.every((s) => s.size <= f.body * 1.08) && !(c.open && segs.every((s) => f.heading(s)));
}

/** A cell with its label printed inside: the blank part is the field. */
function labelledCell(f: Finder, grid: Grid, c: Cell, segs: Seg[], inner: Rect, used: Set<unknown>) {
  const right = grid.right(c);
  const down = grid.down(c);
  const bottom = Math.max(...segs.map((s) => s.bottom));
  const text = segs.map((s) => s.text).join(' ');
  // A heading of the empty cells beside or under it.
  if (grid.empty(right) && !right!.open && Math.abs(right!.h - c.h) < 4) return;
  if (grid.empty(down) && b2(c) - bottom < 12) return;
  if (text.length > 160) return;
  if (labelOnTop(f, c, segs)) {
    used.add(c);
    const r = { x: inner.x, y: bottom, w: inner.w, h: b2(c) - 1.2 - bottom };
    f.text(r, text, { multiline: r.h >= 34 });
    return;
  }
  // The label on the left (or several along the row) and room to write after it.
  const sameLine = segs.every((s) => Math.abs(s.base - segs[0].base) < 3);
  if (!sameLine || (c.open && !right && !grid.left(c))) return;
  const line = [...segs].sort((a, b) => a.x1 - b.x1);
  for (const [i, s] of line.entries()) {
    const end = i + 1 < line.length ? line[i + 1].x1 - 4 : c.x + c.w - 1.6;
    const room = end - s.x2 - 3;
    if (room < 36 || !(/:\s*$/.test(s.text) || ASKS.test(s.text)) || s.text.length > 70) continue;
    if (!/:\s*$/.test(s.text) && (room < (0.3 / line.length) * c.w || c.w < 90) && !SIGNATURE.test(s.text)) continue;
    used.add(c);
    const high = Math.min(c.h - 2.6, Math.max(12, s.size * 1.7));
    f.text({ x: s.x2 + 3, y: Math.max(c.y + 1.3, Math.min(b2(c) - 1.3 - high, s.base + s.size * 0.35 - high)), w: room, h: high }, s.text);
  }
}

/* ------------------------------------------------------------------ */
/* Blank lines                                                         */
/* ------------------------------------------------------------------ */

/** A rule that belongs to the text over it: an underline. */
function textRule(f: Finder, r: Rule) {
  let covered = 0;
  for (const s of f.segs) {
    if (r.at < s.base - 1.5 || r.at > s.base + s.size * 0.42) continue;
    covered += Math.max(0, overlap(s.x1, s.x2, r.a, r.b));
  }
  return covered > 0.72 * (r.b - r.a);
}

function findLines(f: Finder, cells: Cell[], used: Set<unknown>) {
  const { inp } = f;
  const { marks } = inp;
  const pageLeft = Math.min(...f.segs.map((s) => s.x1), inp.w * 0.2);
  const pageRight = Math.max(...f.segs.map((s) => s.x2), inp.w * 0.8);
  const borders = (r: Rule) => {
    let on = 0;
    for (const c of cells) {
      if (c.open && !used.has(c)) continue;
      if (Math.abs(c.y - r.at) < 3 || Math.abs(b2(c) - r.at) < 3) on += Math.max(0, overlap(c.x, r2(c), r.a, r.b));
    }
    for (const s of marks.solids) if (r.at > s.y - 3 && r.at < b2(s) + 3) on += Math.max(0, overlap(s.x, r2(s), r.a, r.b));
    return on > 0.5 * (r.b - r.a);
  };
  const inMark = (r: Rule) => f.marksOnPage.some((m) => r.at > m.r.y - 1.5 && r.at < b2(m.r) + 1.5 && r.a > m.r.x - 2 && r.b < r2(m.r) + 2);
  // Even tops of small letters look like a short line on a scan.
  const inLetters = (r: Rule) =>
    f.segs.some((s) => r.at < s.base - s.size * 0.2 && r.at > s.base - s.size && r.a > s.x1 - 2 && r.b < s.x2 + 2) ||
    inp.words.some((w) => /[\p{L}\p{N}]/u.test(w.text) && !/_{3}/.test(w.text) && r.at < w.base - 0.5 && r.at > w.base - w.size && r.a > w.x - 2 && r.b < w.x + w.w + 2);
  const leader = (w: Word) => /^[.…·]{8,}$/.test(w.text);
  // Dots that lead to a page number or a price aren't there to be filled in.
  const leads = (w: Word) => {
    const after = inp.words.filter((o) => Math.abs(o.base - w.base) < 3 && o.x > w.x + 8).sort((a, b) => a.x - b.x);
    return after.length > 0 && !leader(after[after.length - 1]);
  };
  const dots: Rule[] = inp.words
    .filter((w) => leader(w) && w.w > 30 && !leads(w) && !cells.some((c) => c.x > w.x && inside(c, c.x, w.base - 2)))
    .map((w) => ({ a: w.x, b: w.x + w.w, at: w.base, t: w.size * 0.22 }));
  // A line much heavier than the others divides the page.
  const widths = marks.h.filter((r) => r.b - r.a >= 15).map((r) => r.t).sort((a, b) => a - b);
  const heavy = Math.max(1.4, (widths[widths.length >> 2] ?? 0) + 0.5);
  const divides = (r: Rule) => r.t > heavy && r.b - r.a > 0.5 * (pageRight - pageLeft) && !f.segs.some((s) => /:\s*$/.test(s.text) && s.x1 < r.a + 12 && Math.abs(s.base - r.at) < 6);
  // So does the one under a section's title, close below such a line.
  const dividers = marks.h.filter(divides);
  const underTitle = (r: Rule) => dividers.some((d) => r.at > d.at + 6 && r.at < d.at + 26 && Math.abs(d.a - r.a) < 4 && Math.abs(d.b - r.b) < 4) && f.segs.some((s) => s.x1 < r.a + 12 && s.x1 > r.a - 4 && s.base < r.at + 1 && s.base > r.at - 12 && !/:\s*$/.test(s.text));
  // A row of a table of check boxes.
  const ticked = (r: Rule) => f.marksOnPage.some((m) => m.r.x > r.a - 2 && r2(m.r) < r.b + 2 && b2(m.r) < r.at + 1 && b2(m.r) > r.at - 12);
  const lines = [...marks.h.filter((r) => !divides(r) && !underTitle(r) && !ticked(r) && r.b - r.a >= 15 && r.b - r.a < 0.98 * inp.w && !borders(r) && !inMark(r) && !inLetters(r) && !textRule(f, r)), ...dots].sort((a, b) => (Math.abs(a.at - b.at) < 3 ? a.a - b.a : a.at - b.at));

  /** How far up the paper is free above a line, up to `most`. */
  const roomAbove = (a: number, b: number, at: number, most: number) => {
    let top = at - most;
    for (const s of f.segs) if (overlap(s.x1, s.x2, a, b) > 2 && s.bottom < at + 3 && s.base < at - 4) top = Math.max(top, s.bottom);
    for (const r of marks.h) if (r.at < at - 4 && overlap(r.a, r.b, a, b) > 4) top = Math.max(top, r.at + r.t);
    for (const s of marks.solids) if (b2(s) < at - 2 && overlap(s.x, r2(s), a, b) > 4) top = Math.max(top, b2(s));
    return at - top;
  };

  ruledTables(f, lines, used, roomAbove);

  interface Blank {
    r: Rule;
    x1: number;
    x2: number;
    left: Seg | null;
    over: Seg | null;
    under: Seg | null;
    room: number;
  }
  const blanks: Blank[] = [];
  const tall = Math.max(13, Math.min(18, f.body * 1.55));
  for (const r of lines) {
    if (used.has(r)) continue;
    // Text sitting on the line takes up part of it.
    const sitting = f.segs.filter((s) => s.base > r.at - 9 && s.base < r.at + 2.5 && overlap(s.x1, s.x2, r.a, r.b) > 2).sort((a, b) => a.x1 - b.x1);
    if (sitting.some((s) => f.heading(s) && s.x1 < r.a + 0.3 * (r.b - r.a))) continue;
    let [x1, x2] = [r.a, r.b];
    let label: Seg | null = null;
    if (sitting.length) {
      const edges = [r.a, ...sitting.flatMap((s) => [Math.max(r.a, s.x1), Math.min(r.b, s.x2)]), r.b];
      let best = 0;
      for (let k = 0; k + 1 < edges.length; k += 2) {
        if (edges[k + 1] - edges[k] <= best) continue;
        best = edges[k + 1] - edges[k];
        x1 = edges[k] + (k ? 3 : 0);
        x2 = edges[k + 1] - (k + 2 < edges.length ? 3 : 0);
        label = k ? sitting[k / 2 - 1] : null;
      }
      if (best < Math.max(MIN_W, 0.3 * (r.b - r.a)) || (sitting.length > 1 && !label)) continue;
    }
    const room = roomAbove(x1, x2, r.at, tall + 6);
    if (room < MIN_H) continue;
    let left = label ?? f.leftOf(r.a, r.at - Math.min(room, 12), r.at + 3);
    // Lower than that it's the caption of the line before.
    if (left && left.base > r.at + 5) left = null;
    blanks.push({ r, x1, x2, left, over: f.above({ x: r.a, w: r.b - r.a }, r.at - MIN_H, 24), under: f.below({ x: r.a, w: r.b - r.a }, r.at, 13), room });
  }

  // Are labels printed over the lines or under them? The end of a stack tells.
  const open = blanks.filter((b) => !b.left && (b.over || b.under));
  const lacksOver = open.filter((b) => !b.over).length;
  const lacksUnder = open.filter((b) => !b.under).length;
  const isCaption = (b: Blank) => !!b.under && b.under.top - b.r.at < (ASKS.test(b.under.text) ? 13 : Math.max(7, b.under.size)) && !f.heading(b.under) && b.under.text.length < 70 && !isSentence(b.under.text);

  const joined = (x1: number, x2: number, y: number) => inp.words.some((w) => w.x > x1 - 3 && w.x + w.w < x2 + 3 && Math.abs(w.base - y) < 6 && /^[-–—/().]+$/.test(w.text));

  let prev: { b: Blank; name: string; n: number } | null = null;
  for (const b of blanks) {
    const width = b.r.b - b.r.a;
    const wide = width > 0.8 * (pageRight - pageLeft);
    let label: Seg | null = b.left;
    // The left-hand text belongs to this line only if nothing is written between them.
    if (label && b.r.a - label.x2 > 60 && !/:\s*$/.test(label.text)) label = null;
    if (!label) {
      const under = isCaption(b) && (!wide || b.under!.size < f.body * 0.96 || ASKS.test(b.under!.text)) ? b.under : null;
      const over = b.over && !f.heading(b.over) && b.over.x1 < b.r.a + 0.4 * width ? b.over : null;
      label = lacksOver > lacksUnder ? (under ?? over) : lacksUnder > lacksOver ? (over ?? under) : (under ?? over);
      if (label === over && over && (over.text.length > 110 || /[\p{L}\d)]\.$/u.test(over.text))) label = null;
      // "____ I have read the rules.": a place for initials before what they agree to.
      label ??= f.segs.find((s) => s.x1 > b.r.b - 1 && s.x1 < b.r.b + 12 && Math.abs(s.base - b.r.at) < 5) ?? null;
    }
    const stacked: boolean = !!prev && Math.abs(prev.b.r.a - b.r.a) < 6 && Math.abs(prev.b.r.b - b.r.b) < 8 && b.r.at - prev.b.r.at < 46 && b.r.at - prev.b.r.at > 9;
    // The rest of an answer that started further right on the line above.
    const goesOn: boolean = !!prev && !label && b.r.at - prev.b.r.at < 34 && b.r.at - prev.b.r.at > 9 && b.r.a < prev.b.r.a - 10 && Math.abs(prev.b.r.b - b.r.b) < 12;
    // "(___) ___-____": only punctuation since the last blank on this row.
    const beside: boolean = !!prev && !b.left && Math.abs(prev.b.r.at - b.r.at) < 2 && b.x1 - prev.b.x2 > 0 && b.x1 - prev.b.x2 < 14 && !f.segs.some((s) => s.x1 > prev!.b.x2 - 2 && s.x2 < b.x1 + 2 && Math.abs(s.base - b.r.at) < 8 && /[\p{L}\p{N}]/u.test(s.text)) && (!isCaption(b) || b.under === prev.b.under || joined(prev.b.x2, b.x1, b.r.at));
    // With text right over it that is a paragraph's end, a lone long rule only separates.
    if (!label && !((stacked || goesOn || beside) && prev)) continue;
    let name: string;
    if (label && !beside && !(stacked && prev && label === b.over && !b.under && b.over!.bottom < prev.b.r.at)) {
      name = label.text;
      prev = { b, name, n: 1 };
    } else if (prev) {
      const n: number = prev.n + 1;
      name = `${cleanLabel(prev.name)} ${n}`;
      prev = { b, name: prev.name, n };
    } else continue;
    if (wide && !b.left && !stacked && label === b.over && label && !/[:?]\s*$/.test(label.text) && !ASKS.test(label.text) && !continues(blanks, b)) continue;
    const high = Math.min(b.room - 0.4, SIGNATURE.test(name) ? Math.max(tall, 22) : tall);
    f.text({ x: b.x1, y: b.r.at - b.r.t / 2 - high - 0.2, w: b.x2 - b.x1, h: high }, name);
  }
}

const continues = <B extends { r: Rule }>(all: B[], b: B) => all.some((o) => o !== b && Math.abs(o.r.a - b.r.a) < 6 && Math.abs(o.r.b - b.r.b) < 8 && o.r.at > b.r.at + 9 && o.r.at < b.r.at + 46);

/** Tables drawn with level lines only: the headings over the first line say where the columns are. */
function ruledTables(f: Finder, lines: Rule[], used: Set<unknown>, room: (a: number, b: number, at: number, most: number) => number) {
  const seen = new Set<Rule>();
  for (const first of lines) {
    if (seen.has(first) || first.b - first.a < 150) continue;
    const stack = [first];
    for (;;) {
      const cur = stack[stack.length - 1];
      const next = lines.find((r) => Math.abs(r.a - first.a) < 3 && Math.abs(r.b - first.b) < 3 && r.at > cur.at + 11 && r.at < cur.at + 46);
      if (!next) break;
      stack.push(next);
    }
    if (stack.length < 3) continue;
    const step = stack[1].at - stack[0].at;
    const heads = f.segs.filter((s) => s.x1 > first.a - 4 && s.x2 < first.b + 4 && s.base < first.at + 1 && s.base > first.at - 16).sort((a, b) => a.x1 - b.x1);
    if (heads.length < 2 || heads.some((s) => /[:?]\s*$/.test(s.text) || s.text.length > 40)) continue;
    const rows = stack.slice(1).filter((r, i) => r.at - stack[i].at > step * 0.75 && r.at - stack[i].at < step * 1.3 && room(first.a, first.b, r.at, step) > step - 4 && !f.segs.some((s) => s.base > stack[i].at + 2 && s.base < r.at + 2 && overlap(s.x1, s.x2, first.a, first.b) > 0));
    if (rows.length < 2) continue;
    stack.forEach((r) => {
      seen.add(r);
      used.add(r);
    });
    rows.forEach((r, i) =>
      heads.forEach((s, k) => {
        const x1 = k ? s.x1 - 2 : first.a + 1;
        const x2 = k + 1 < heads.length ? heads[k + 1].x1 - 6 : first.b - 1;
        f.text({ x: x1, y: r.at - step + 1.6, w: x2 - x1, h: step - 3 }, `${cleanLabel(s.text)} ${i + 1}`);
      }),
    );
  }
}

/* ------------------------------------------------------------------ */
/* Check boxes and radio buttons                                       */
/* ------------------------------------------------------------------ */

function findChoices(f: Finder, used: Set<unknown>) {
  const marks = f.marksOnPage.filter((m) => !used.has(m.r) && !f.out.some((o) => hit(o, m.r) > 0.3));
  const rowY = (r: Rect) => r.y + r.h / 2;
  /** The text a mark stands for: right of it, or else left. */
  const items = marks.map((m) => {
    const y = rowY(m.r);
    const inRow = f.segs.filter((s) => Math.abs(s.base - s.size * 0.33 - y) < Math.max(4.5, s.size * 0.5));
    const next = marks.filter((o) => o !== m && Math.abs(rowY(o.r) - y) < 4 && o.r.x > m.r.x).sort((a, b) => a.r.x - b.r.x)[0];
    const right = inRow.filter((s) => s.x1 > r2(m.r) - 2 && s.x1 - r2(m.r) < 20 && (!next || s.x1 < next.r.x)).sort((a, b) => a.x1 - b.x1)[0];
    const left = inRow.filter((s) => s.x2 < m.r.x + 2).sort((a, b) => b.x2 - a.x2)[0];
    return { ...m, y, right: right ?? null, left: left ?? null, label: right ?? (left && m.r.x - left.x2 < 20 ? left : null) };
  });
  type Item = (typeof items)[number];
  // In a table, a box without words of its own stands for its column's heading.
  const heads = new Map<Item, string>();
  for (const it of items) {
    if (it.label || heads.has(it)) continue;
    const row = items.filter((o) => !o.label && Math.abs(o.y - it.y) < 4).sort((a, b) => a.r.x - b.r.x);
    if (row.length < 2) continue;
    const apart = Math.min(...row.slice(1).map((o, i) => o.r.x - row[i].r.x));
    const above = f.segs.filter((s) => s.bottom < it.r.y + 2 && s.bottom > it.r.y - 420 && s.x2 - s.x1 < apart * 1.3).sort((a, b) => b.base - a.base);
    for (const base of new Set(above.map((s) => s.base))) {
      const line = above.filter((s) => Math.abs(s.base - base) < 3);
      const over = row.map((o) => line.find((s) => Math.abs((s.x1 + s.x2) / 2 - o.r.x - o.r.w / 2) < apart * 0.3 || Math.abs(s.x1 - o.r.x) < 4));
      if (over.some((s) => !s) || new Set(over).size < row.length) continue;
      row.forEach((o, i) => heads.set(o, over[i]!.text));
      break;
    }
  }
  // Rows of marks, each with the question before it.
  const groups: { items: Item[]; prompt: Seg | null }[] = [];
  for (const it of items) {
    const g = groups[groups.length - 1];
    const last = g?.items[g.items.length - 1];
    const sameRow = !!last && Math.abs(last.y - it.y) < 4 && last.round === it.round;
    // Text between two marks beyond the first one's own label asks the next question.
    const asks = sameRow && it.left && it.left !== last.label && it.left.x1 > r2(last.r) && it.left !== it.label ? it.left : null;
    if (sameRow && !asks) g.items.push(it);
    else groups.push({ items: [it], prompt: asks ?? (it.left && it.left !== it.label ? it.left : null) });
  }
  // A question whose answers stand under each other.
  const merged: typeof groups = [];
  for (const g of groups) {
    const p = merged[merged.length - 1];
    const a = p?.items[p.items.length - 1];
    const b = g.items[0];
    if (p && !g.prompt && a.round === b.round && Math.abs(p.items[0].r.x - b.r.x) < 4 && b.y - a.y > 4 && b.y - a.y < 30) p.items.push(...g.items);
    else merged.push(g);
  }
  for (const g of merged) {
    const first = g.items[0];
    // Otherwise the text over the first one asks, unless it's another mark's label.
    const over = g.prompt ?? f.above({ x: first.r.x - 2, w: 60 }, first.r.y, 20);
    const prompt = over && !items.some((i) => i.label === over && !g.items.includes(i)) ? over : null;
    const question = prompt ? cleanLabel(prompt.text) : '';
    for (const it of g.items) {
      const label = it.label?.text ?? heads.get(it) ?? '';
      if (it.round) {
        f.add({ ...it.r, kind: 'radio', label: question || 'Choice', choice: cleanLabel(label) || `Choice ${g.items.indexOf(it) + 1}` });
        continue;
      }
      const own = cleanLabel(label);
      const vague = !own || GENERIC.test(own) || heads.has(it) || g.items.filter((o) => cleanLabel(o.label?.text ?? '') === own).length > 1;
      f.add({ ...it.r, kind: 'checkbox', label: vague && question ? `${question} ${own}`.trim() : label });
    }
  }
}

/* ------------------------------------------------------------------ */

/** Everything on the page that asks to be filled in, in reading order, with unique names. */
export function detectFields(input: DetectInput, inUse: Iterable<string> = []): Detected[] {
  const f = new Finder(input);
  const used = new Set<unknown>();
  const { cells } = findCells(f, used);
  findLines(f, cells, used);
  findChoices(f, used);

  const out = f.out.sort((a, b) => {
    const row = overlap(a.y, b2(a), b.y, b2(b)) > 0.5 * Math.min(a.h, b.h);
    return row ? a.x - b.x : a.y + a.h - (b.y + b.h);
  });
  // Names: unique, except for the buttons of one radio group.
  const taken = new Set([...inUse].map((n) => n.toLowerCase()));
  const groupName = new Map<string, { name: string; last: Detected; choices: Set<string> }>();
  const unique = (stem: string) => {
    let name = stem;
    for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${stem} ${n}`;
    taken.add(name.toLowerCase());
    return name;
  };
  for (const d of out) {
    if (d.kind === 'radio') {
      const g = groupName.get(d.name);
      // The same question further down the page is another group.
      if (g && d.y - g.last.y < 60 && !g.choices.has(d.choice!)) {
        g.last = d;
        g.choices.add(d.choice!);
        d.name = g.name;
      } else {
        const stem = d.name;
        const name = unique(stem);
        groupName.set(stem, { name, last: d, choices: new Set([d.choice!]) });
        d.name = name;
      }
      continue;
    }
    d.name = unique(d.name || (d.kind === 'checkbox' ? 'Check Box' : d.kind === 'signature' ? 'Signature' : 'Text'));
  }
  return out;
}
