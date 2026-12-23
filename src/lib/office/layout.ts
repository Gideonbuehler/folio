/**
 * Turns the spans and pictures of a page into a document structure that
 * reflows: bands of one or more columns, each holding paragraphs, tables and
 * pictures in reading order.
 *
 * 1. Spans on one baseline make rows; a wide gap splits a row into fragments.
 * 2. Fragments and pictures that overlap vertically make slices; consecutive
 *    slices sharing a vertical gutter make a band. A band with gutters is
 *    either text columns or a table (cells line up row by row).
 * 3. Inside a column, lines become paragraphs where spacing, size, indent,
 *    alignment or a list marker changes.
 *
 * Pure geometry: no pdf.js and no DOM, so it can be tested on its own.
 */
import type { Rect } from '../../types';
import type { Box, Picture, RawPage, Span } from './extract';
import { isRtl } from './fonts';

export interface Line {
  /** In logical order: left to right, or right to left for Hebrew and Arabic lines. */
  spans: Span[];
  x: number;
  right: number;
  baseline: number;
  size: number;
  text: string;
  rtl: boolean;
}

export type NumberFormat = 'decimal' | 'lowerLetter' | 'lowerRoman';

export interface ListInfo {
  kind: 'bullet' | 'number';
  marker: string;
  format?: NumberFormat;
  suffix?: '.' | ')';
  value?: number;
  /** Where the marker sits. */
  markerX: number;
}

export interface Para {
  kind: 'para';
  lines: Line[];
  /** Left edge of the first line and of the lines after it. */
  firstX: number;
  textX: number;
  right: number;
  top: number;
  bottom: number;
  size: number;
  bold: boolean;
  align: 'left' | 'center' | 'right' | 'justify';
  /** Baseline to baseline; 0 for a single line. */
  leading: number;
  list?: ListInfo;
  /** 1-4, set by the document pass. */
  heading?: number;
  rtl: boolean;
  /** All of it is unpainted text (recognized on a scan). */
  hidden: boolean;
  /** Color of the filled panel the paragraph sits on. */
  shade?: string;
  /** Separator line right above or below the paragraph. */
  lineAbove?: string;
  lineBelow?: string;
}

export interface Cell {
  paras: Para[];
  fill?: string;
  align: 'left' | 'center' | 'right';
}

export interface TableBlock {
  kind: 'table';
  x: number;
  top: number;
  bottom: number;
  widths: number[];
  rows: { cells: Cell[]; header: boolean }[];
  /** Border color when the table has ruling lines. */
  borders: string | null;
}

export interface PictureBlock {
  kind: 'picture';
  picture: Picture;
  top: number;
  bottom: number;
  align: 'left' | 'center' | 'right';
}

export type Block = Para | TableBlock | PictureBlock;

export interface Column {
  x: number;
  w: number;
  blocks: Block[];
}

export interface Band {
  top: number;
  bottom: number;
  columns: Column[];
}

export interface PageModel {
  w: number;
  h: number;
  bands: Band[];
  /** Extent of the content. */
  bounds: Rect;
  /** Full-page pictures kept behind the text (backgrounds, scans without recognized text). */
  backgrounds: Picture[];
  /** A scan whose recognized text replaces the picture. */
  scan: boolean;
  /** Characters of sideways text that were left out. */
  sideways: number;
}

/* ------------------------------------------------------------------ */
/* Rows and fragments                                                   */
/* ------------------------------------------------------------------ */

interface Frag {
  spans: Span[];
  x: number;
  right: number;
  baseline: number;
  size: number;
  /** Tight table columns: how far the edges are pulled in so the gutter between them counts. */
  trimL?: number;
  trimR?: number;
}

interface El {
  x: number;
  right: number;
  top: number;
  bottom: number;
  frag?: Frag;
  pic?: Picture;
}

const median = (xs: number[]) => {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
};

const spanRight = (s: Span) => s.x + s.w;

/** Spans grouped by baseline, small raised or lowered spans folded into the line they belong to. */
function makeRows(spans: Span[]): Span[][] {
  const sorted = [...spans].sort((a, b) => a.baseline - b.baseline || a.x - b.x);
  const rows: { spans: Span[]; baseline: number; size: number }[] = [];
  for (const s of sorted) {
    const r = rows[rows.length - 1];
    if (r && Math.abs(r.baseline - s.baseline) <= 0.3 * Math.max(r.size, s.size)) {
      r.spans.push(s);
      if (s.size > r.size) {
        r.size = s.size;
        r.baseline = s.baseline;
      }
    } else rows.push({ spans: [s], baseline: s.baseline, size: s.size });
  }
  // Superscripts and subscripts: a row of smaller text touching the end of a span in a neighbouring row.
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (!r.spans.length) continue;
    for (const j of [i - 1, i + 1]) {
      const n = rows[j];
      if (!n?.spans.length || r.size >= n.size * 0.8) continue;
      const dy = r.baseline - n.baseline;
      if (dy < -0.75 * n.size || dy > 0.45 * n.size) continue;
      const touches = r.spans.every((s) =>
        n.spans.some((t) => Math.abs(s.x - spanRight(t)) < 0.6 * n.size || Math.abs(spanRight(s) - t.x) < 0.4 * n.size),
      );
      if (!touches) continue;
      for (const s of r.spans) s.script = dy < 0 ? 'super' : 'sub';
      n.spans.push(...r.spans);
      r.spans = [];
      break;
    }
  }
  return rows.filter((r) => r.spans.length).map((r) => r.spans.sort((a, b) => a.x - b.x));
}

const BULLETS = '•●▪◦‣∙·*–—\\-➢➤►■□✓✔❖○◆◇▸';
const MARKER_ALONE = new RegExp(`^\\s*([${BULLETS}]|\\(?(\\d{1,3}|[a-z]|[ivx]{1,5})[.)])\\s*$`);
/** Word's second-level bullet: an "o" standing well apart from the text. */
const isRing = (s: Span, next: Span | undefined) => !!next && s.text.trim() === 'o' && next.x - spanRight(s) > 0.6 * s.size;
const NUMBER = /^[($€£¥+\-−]*\d[\d.,]*\s?%?\)?$/;

/** Splits a row where the gap between spans is wider than about a character. */
function makeFrags(row: Span[]): Frag[] {
  const out: Frag[] = [];
  let cur: Frag | null = null;
  for (const s of row) {
    // The same text painted twice, slightly offset (fake bold): keep one.
    if (cur) {
      const prev = cur.spans[cur.spans.length - 1];
      if (prev.text === s.text && Math.abs(prev.x - s.x) < 1.5 && Math.abs(prev.baseline - s.baseline) < 1.5) {
        prev.bold = true;
        continue;
      }
    }
    const gap = cur ? s.x - cur.right : 0;
    const em = cur ? Math.max(cur.size, s.size) : 0;
    // A bullet or number stays with the text after it, however far the text is indented.
    const marker = cur?.spans.length === 1 && gap < 5 * em && (MARKER_ALONE.test(cur.spans[0].text) || isRing(cur.spans[0], s));
    // Two numbers painted separately are two cells, even close together.
    const cells = !!cur && gap > 0.12 * em && NUMBER.test(cur.spans[cur.spans.length - 1].text.trim()) && NUMBER.test(s.text.trim());
    if (cur && (gap < 0.9 * em || marker) && !cells) {
      cur.spans.push(s);
      cur.right = Math.max(cur.right, spanRight(s));
      if (s.size > cur.size && !s.script) {
        cur.size = s.size;
        cur.baseline = s.baseline;
      }
    } else {
      cur = { spans: [s], x: s.x, right: spanRight(s), baseline: s.baseline, size: s.size };
      out.push(cur);
    }
  }
  return out;
}

/** A heading row over tight columns can be one span ("Units Revenue"): with a word per column, each goes to its own. */
function partHeading(s: Span, parts: { x0: number; x1: number; y: number; size: number }[]): Span[] {
  const words = s.text.trim().split(/\s+/);
  if (words.length < 2 || words.length > 8) return [s];
  const cuts: { x0: number; x1: number; n: number }[] = [];
  for (const p of parts) {
    if (Math.abs(p.y - s.baseline) > 12 * p.size || p.x0 < s.x + 2 || p.x1 > spanRight(s) - 2) continue;
    const c = cuts.find((q) => p.x0 < q.x1 + 1 && p.x1 > q.x0 - 1);
    if (c) c.n++;
    else cuts.push({ x0: p.x0, x1: p.x1, n: 1 });
  }
  const at = cuts.filter((c) => c.n >= 2).sort((a, b) => a.x0 - b.x0);
  if (at.length !== words.length - 1) return [s];
  return words.map((text, i) => {
    const x = i ? at[i - 1].x1 : s.x;
    return { ...s, text, x, w: (i < at.length ? at[i].x0 : spanRight(s)) - x };
  });
}

/**
 * Columns of numbers set close together, as Excel prints them: where the
 * numbers of several rows part at the same spot, the text above and below
 * parts there too, and the gutter is widened to count as one.
 */
function splitTightColumns(frags: Frag[], gutter: number): Frag[] {
  const parts: { x0: number; x1: number; y: number; size: number }[] = [];
  const rows = baselineRows(frags);
  for (const r of rows)
    for (let i = 1; i < r.length; i++) {
      const gap = r[i].x - r[i - 1].right;
      if (gap > 0 && gap < gutter) parts.push({ x0: r[i - 1].right, x1: r[i].x, y: r[i].baseline, size: r[i].size });
    }
  if (parts.length < 2) return frags;
  const partsAt = (x0: number, x1: number, y: number) => parts.filter((p) => Math.abs(p.y - y) < 12 * p.size && p.x0 < x1 + 0.5 && p.x1 > x0 - 0.5).length;
  const out: Frag[] = [];
  for (const f of frags) {
    let cur: Span[] = [];
    const flush = () => {
      if (!cur.length) return;
      out.push({ spans: cur, x: cur[0].x, right: Math.max(...cur.map(spanRight)), baseline: f.baseline, size: f.size });
      cur = [];
    };
    const spans = f.spans.flatMap((s) => partHeading(s, parts));
    for (const s of spans) {
      const prev = cur[cur.length - 1];
      const gap = prev ? s.x - spanRight(prev) : 0;
      if (prev && gap > 0.12 * f.size && partsAt(spanRight(prev), s.x, f.baseline) >= 2) flush();
      cur.push(s);
    }
    flush();
  }
  // Every cell beside such a boundary keeps clear of the same gutter, headings with more room included.
  for (const r of baselineRows(out))
    for (let i = 1; i < r.length; i++) {
      const [left, next] = [r[i - 1], r[i]];
      const here = parts.filter((p) => Math.abs(p.y - next.baseline) < 12 * p.size && p.x0 < next.x + 0.5 && p.x1 > left.right - 0.5);
      if (next.x <= left.right || here.length < 2) continue;
      const mid = median(here.map((p) => (p.x0 + p.x1) / 2));
      const half = gutter / 2 + 0.5;
      left.trimR = Math.min(Math.max(0, left.right - (mid - half)), (left.right - left.x) * 0.5);
      next.trimL = Math.min(Math.max(0, mid + half - next.x), (next.right - next.x) * 0.5);
    }
  return out;
}

const fragEl = (f: Frag): El => ({ x: f.x + (f.trimL ?? 0), right: f.right - (f.trimR ?? 0), top: f.baseline - 0.75 * f.size, bottom: f.baseline + 0.2 * f.size, frag: f });

/* ------------------------------------------------------------------ */
/* Slices, gutters and bands                                            */
/* ------------------------------------------------------------------ */

/** Clusters of elements that overlap vertically, top to bottom. */
function makeSlices(els: El[]): El[][] {
  const sorted = [...els].sort((a, b) => a.top - b.top);
  const out: El[][] = [];
  let bottom = -Infinity;
  for (const e of sorted) {
    if (out.length && e.top < bottom - 0.5) {
      out[out.length - 1].push(e);
      bottom = Math.max(bottom, e.bottom);
    } else {
      out.push([e]);
      bottom = e.bottom;
    }
  }
  return out;
}

interface Gap {
  x0: number;
  x1: number;
}

/** Vertical strips no element crosses, between the leftmost and rightmost content. */
function gutters(els: El[], min: number): Gap[] {
  const iv = els.map((e) => [e.x, e.right]).sort((a, b) => a[0] - b[0]);
  const out: Gap[] = [];
  let end = -Infinity;
  for (const [x0, x1] of iv) {
    if (end > -Infinity && x0 - end >= min) out.push({ x0: end, x1: x0 });
    end = Math.max(end, x1);
  }
  return out;
}

interface Group {
  els: El[];
  gaps: Gap[];
}

function groupSlices(slices: El[][], min: number): Group[] {
  const out: Group[] = [];
  let cur: Group | null = null;
  for (const s of slices) {
    const own = gutters(s, min);
    if (cur) {
      if (!cur.gaps.length && !own.length) {
        cur.els.push(...s);
        continue;
      }
      if (cur.gaps.length) {
        const merged = gutters([...cur.els, ...s], min);
        // Keep going while a gutter of the band survives (new elements stay inside the columns).
        const keeps = merged.some((g) => cur!.gaps.some((h) => g.x0 < h.x1 && g.x1 > h.x0));
        if (keeps) {
          cur.els.push(...s);
          cur.gaps = merged;
          continue;
        }
      }
    }
    cur = { els: [...s], gaps: own };
    out.push(cur);
  }
  return out;
}

/** Baselines shared by fragments, top to bottom, each with the fragments on it. */
function baselineRows(frags: Frag[]): Frag[][] {
  const sorted = [...frags].sort((a, b) => a.baseline - b.baseline || a.x - b.x);
  const rows: { base: number; size: number; frags: Frag[] }[] = [];
  for (const f of sorted) {
    const r = rows[rows.length - 1];
    if (r && Math.abs(r.base - f.baseline) <= 0.35 * Math.max(r.size, f.size)) r.frags.push(f);
    else rows.push({ base: f.baseline, size: f.size, frags: [f] });
  }
  return rows.map((r) => r.frags.sort((a, b) => a.x - b.x));
}

const textOf = (f: Frag) => f.spans.map((s) => s.text).join('');

/* ------------------------------------------------------------------ */
/* Lines and paragraphs                                                  */
/* ------------------------------------------------------------------ */

const clone = (s: Span): Span => ({ ...s });

/** Joins the fragments of one baseline into a line, with spaces and tabs where the gaps are. */
function joinLine(frags: Frag[]): Line {
  const spans: Span[] = [];
  let right = -Infinity;
  let size = 0;
  let baseline = frags[0].baseline;
  for (const f of frags) {
    if (f.size > size) {
      size = f.size;
      baseline = f.baseline;
    }
    for (const s0 of f.spans) {
      const s = clone(s0);
      const prev = spans[spans.length - 1];
      if (prev) {
        const gap = s.x - right;
        const em = Math.max(prev.size, s.size);
        if (gap > 2 * em) spans.push({ ...prev, text: '\t', x: right, w: gap, link: undefined, script: undefined, underline: undefined, strike: undefined, back: undefined });
        else if (gap > 0.12 * em && !/\s$/.test(prev.text) && !/^\s/.test(s.text)) prev.text += ' ';
      }
      spans.push(s);
      right = Math.max(right, spanRight(s));
    }
  }
  const text = spans.map((s) => s.text).join('');
  const rtl = isRtl(text);
  if (rtl) {
    // Visual order is right to left; each span's own text is already logical.
    spans.reverse();
    for (const s of spans) if (s.text !== '\t' && !/\s$/.test(s.text)) s.text += ' ';
  }
  const x = Math.min(...frags.map((f) => f.x));
  return { spans, x, right, baseline, size, text: spans.map((s) => s.text).join('').replace(/\s+$/, ''), rtl };
}

const BULLET_RE = new RegExp(`^\\s*([${BULLETS}])(?:\\s+|\\t)`);
const NUMBER_RE = /^\s*\(?(\d{1,3}|[a-z]|[ivx]{1,5})([.)])(?:\s+|\t)/;

const ROMAN: Record<string, number> = { i: 1, v: 5, x: 10 };
function romanValue(s: string) {
  let v = 0;
  for (let i = 0; i < s.length; i++) {
    const a = ROMAN[s[i]];
    const b = ROMAN[s[i + 1]] ?? 0;
    v += a < b ? -a : a;
  }
  return v;
}

/** A list marker at the start of the line, removed from its spans. */
function takeMarker(line: Line): ListInfo | undefined {
  const text = line.spans.map((s) => s.text).join('');
  let marker = '';
  let info: Omit<ListInfo, 'markerX'> | null = null;
  const ring = isRing(line.spans[0], line.spans.slice(1).find((s) => s.text.trim())) ? text.match(/^\s*(o)\s+/) : null;
  const b = ring ?? text.match(BULLET_RE);
  if (b) {
    marker = b[0];
    if (ring) info = { kind: 'bullet', marker: '○' };
    else info = { kind: 'bullet', marker: b[1] === '-' || b[1] === '*' ? '•' : b[1] };
  } else {
    const n = text.match(NUMBER_RE);
    if (n) {
      marker = n[0];
      const body = n[1];
      const suffix = n[2] as '.' | ')';
      if (/^\d+$/.test(body)) info = { kind: 'number', marker: n[0].trim(), format: 'decimal', suffix, value: Number(body) };
      else if (/^[ivx]+$/.test(body) && (body.length > 1 || body === 'i')) info = { kind: 'number', marker: n[0].trim(), format: 'lowerRoman', suffix, value: romanValue(body) };
      else if (/^[a-z]$/.test(body)) info = { kind: 'number', marker: n[0].trim(), format: 'lowerLetter', suffix, value: body.charCodeAt(0) - 96 };
    }
  }
  if (!info || text.length - marker.length < 1) return undefined;
  const markerX = line.x;
  // Remove the marker's characters from the front of the spans.
  let left = marker.length;
  while (left > 0 && line.spans.length) {
    const s = line.spans[0];
    if (s.text.length <= left) {
      left -= s.text.length;
      line.spans.shift();
    } else {
      const cut = (left / s.text.length) * s.w;
      s.text = s.text.slice(left);
      s.x += cut;
      s.w -= cut;
      left = 0;
    }
  }
  if (line.spans[0] && !line.rtl) line.x = Math.max(line.x, line.spans[0].x);
  if (line.spans[0]) line.spans[0].text = line.spans[0].text.replace(/^[\s\t]+/, '');
  line.text = line.spans.map((s) => s.text).join('');
  return { ...info, markerX };
}

const ENDS_SENTENCE = /[.!?:;。！？”"')\]]\s*$/;
const isCjk = (ch: string) => /[぀-ヿ㐀-鿿豈-﫿＀-￯]/.test(ch);

/** Joins line `l` onto the paragraph's spans: drops a line-end hyphen, adds a space unless CJK. */
function appendLine(spans: Span[], l: Line) {
  const last = spans[spans.length - 1];
  const first = l.spans[0];
  if (!last || !first) {
    spans.push(...l.spans.map(clone));
    return;
  }
  const tail = last.text.replace(/\s+$/, '');
  const head = first.text;
  if (/[-­‐]$/.test(tail) && /^\p{Ll}/u.test(head) && !/\s-$/.test(tail)) last.text = tail.slice(0, -1);
  else if (/[-‐]$/.test(tail)) last.text = tail;
  else if (isCjk(tail.slice(-1)) && isCjk(head[0] ?? '')) last.text = tail;
  else last.text = tail + ' ';
  spans.push(...l.spans.map(clone));
}

function paraFrom(lines: Line[], col: { x: number; w: number }, frame: { x: number; w: number }): Para {
  const first = lines[0];
  const rest = lines.slice(1);
  const textX = rest.length ? Math.min(...rest.map((l) => l.x)) : first.x;
  const right = Math.max(...lines.map((l) => l.right));
  const sizes = lines.flatMap((l) => l.spans.map((s) => [s.size, s.text.length] as const));
  const size = dominant(sizes);
  const visible = lines.flatMap((l) => l.spans).filter((s) => s.text.trim() && s.text !== '\t');
  const leading = rest.length ? median(rest.map((l, i) => l.baseline - lines[i].baseline)) : 0;
  const rtl = lines.filter((l) => l.rtl).length > lines.length / 2;
  return {
    kind: 'para',
    lines,
    firstX: first.x,
    textX,
    right,
    top: first.baseline - 0.9 * first.size,
    bottom: lines[lines.length - 1].baseline + 0.25 * lines[lines.length - 1].size,
    size,
    bold: visible.length > 0 && visible.every((s) => s.bold),
    align: alignment(lines, col, frame),
    leading,
    rtl,
    hidden: visible.length > 0 && visible.every((s) => s.hidden),
  };
}

/** The value that covers the most characters. */
function dominant(pairs: readonly (readonly [number, number])[]): number {
  const w = new Map<number, number>();
  for (const [v, n] of pairs) {
    const k = Math.round(v * 2) / 2;
    w.set(k, (w.get(k) ?? 0) + n);
  }
  let best = 0;
  let bestN = -1;
  for (const [k, n] of w) if (n > bestN) [best, bestN] = [k, n];
  return best;
}

/** `frame` is what centered content is centered on: the page's content for a page's own flow. */
function alignment(lines: Line[], col: { x: number; w: number }, frame: { x: number; w: number }): Para['align'] {
  const colR = col.x + col.w;
  const colC = frame.x + frame.w / 2;
  const em = lines[0].size;
  const tol = Math.max(1.5, 0.3 * em);
  const centered = lines.every((l) => Math.abs((l.x + l.right) / 2 - colC) < Math.max(3, 0.6 * em));
  const anyIndented = lines.some((l) => l.x - frame.x > 2 * em);
  if (centered && anyIndented) return 'center';
  if (lines.length === 1) {
    const l = lines[0];
    if (Math.abs(l.right - colR) < tol && l.x - col.x > col.w * 0.3) return 'right';
    return 'left';
  }
  const body = lines.slice(0, -1);
  const lefts = lines.slice(1).map((l) => l.x);
  const leftAligned = lefts.every((x) => Math.abs(x - lefts[0]) < tol);
  if (body.length >= 2 && body.every((l) => Math.abs(l.right - colR) < tol)) return leftAligned ? 'justify' : 'right';
  if (lines.every((l) => Math.abs(l.right - colR) < tol) && !leftAligned) return 'right';
  return 'left';
}

/** Lines of one column, top to bottom, cut into paragraphs. */
function paragraphs(lines: Line[], col: { x: number; w: number }, frame = col): Para[] {
  const out: Para[] = [];
  let cur: Line[] = [];
  let list: ListInfo | undefined;
  const flush = () => {
    if (cur.length) {
      const p = paraFrom(cur, col, frame);
      if (list) {
        p.list = list;
        p.firstX = list.markerX;
        if (p.align !== 'justify') p.align = 'left';
      }
      out.push(p);
    }
    cur = [];
    list = undefined;
  };
  for (const l0 of lines) {
    const l: Line = { ...l0, spans: l0.spans.map(clone) };
    const marker = takeMarker(l);
    if (!cur.length) {
      cur = [l];
      list = marker;
      continue;
    }
    const prev = cur[cur.length - 1];
    const em = Math.max(prev.size, l.size);
    const dy = l.baseline - prev.baseline;
    const pitch = cur.length > 1 ? median(cur.slice(1).map((x, i) => x.baseline - cur[i].baseline)) : 0;
    const allBold = (ss: Span[]) => {
      const v = ss.filter((s) => s.text.trim());
      return v.length > 0 && v.every((s) => s.bold);
    };
    const boldPrev = allBold(prev.spans);
    const boldCur = allBold(l.spans);
    // Where the paragraph's lines after the first start.
    const textLeft = cur.length > 1 ? Math.min(...cur.slice(1).map((x) => x.x)) : null;
    const colR = col.x + col.w;
    const shortPrev = prev.right < colR - Math.max(4 * em, col.w * 0.2);
    let brk =
      !!marker ||
      Math.abs(l.size - prev.size) > 0.15 * em ||
      dy < 0.6 * em ||
      (pitch ? Math.abs(dy - pitch) > 0.3 * em : dy > 1.7 * em) ||
      (boldPrev && !boldCur && (shortPrev || cur.length === 1)) ||
      (!boldPrev && boldCur && l.right < colR - col.w * 0.2) ||
      (shortPrev && ENDS_SENTENCE.test(prev.text));
    if (!brk && list) {
      // List items continue with lines under their text, not under the marker or further left.
      brk = l.x < list.markerX + 0.3 * em || (textLeft !== null && Math.abs(l.x - textLeft) > 1.5 * em);
    } else if (!brk) {
      const first = cur[0].x;
      brk =
        (textLeft !== null && l.x > textLeft + 0.8 * em && !shortPrev) ||
        (textLeft !== null && Math.abs(l.x - textLeft) > 2.5 * em) ||
        (textLeft === null && (l.x < first - Math.max(2.5 * em, 40) || l.x > first + 4 * em));
    }
    if (brk) {
      flush();
      cur = [l];
      list = marker;
    } else cur.push(l);
  }
  flush();
  return out;
}

/** Lines from fragments: one per baseline. */
function linesOf(frags: Frag[]): Line[] {
  return baselineRows(frags).map(joinLine);
}

/** A column's content in reading order: paragraphs and pictures, nested columns read one after another. */
function flowBlocks(els: El[], col: { x: number; w: number }, ctx: Ctx, depth: number): Block[] {
  const pics = els.filter((e) => e.pic);
  const frags = els.filter((e) => e.frag).map((e) => e.frag!);
  // Nested structure inside a column (a table, a picture beside text): segment again.
  if (depth < 3 && els.length > 1) return segment(els, ctx, depth + 1).flatMap((b) => b.columns.flatMap((c) => c.blocks));
  const items: Block[] = [
    ...paragraphs(linesOf(frags), col),
    ...pics.map((e) => pictureBlock(e.pic!, col)),
  ];
  return items.sort((a, b) => a.top - b.top);
}

function pictureBlock(p: Picture, col: { x: number; w: number }): PictureBlock {
  const c = p.rect.x + p.rect.w / 2;
  const align = Math.abs(c - (col.x + col.w / 2)) < col.w * 0.08 && p.rect.w < col.w * 0.9 ? 'center' : p.rect.x - col.x > col.w * 0.4 ? 'right' : 'left';
  return { kind: 'picture', picture: p, top: p.rect.y, bottom: p.rect.y + p.rect.h, align };
}

/* ------------------------------------------------------------------ */
/* Tables                                                               */
/* ------------------------------------------------------------------ */

interface Ctx {
  /** Left edge and width of the page's content. */
  frame: { x: number; w: number };
  rules: Box[];
  fills: Box[];
  gutter: number;
  pageArea: number;
}

const inside = (r: Rect, x0: number, y0: number, x1: number, y1: number, pad = 4) =>
  r.x >= x0 - pad && r.x + r.w <= x1 + pad && r.y >= y0 - pad && r.y + r.h <= y1 + pad;

function bbox(els: El[]) {
  const x0 = Math.min(...els.map((e) => e.x));
  const x1 = Math.max(...els.map((e) => e.right));
  const y0 = Math.min(...els.map((e) => e.top));
  const y1 = Math.max(...els.map((e) => e.bottom));
  return { x0, x1, y0, y1 };
}

/** Ruling lines drawn cell by cell, joined into whole lines. */
function joinRules(rules: Box[], across: boolean): { at: number; from: number; to: number }[] {
  const parts = rules
    .filter((r) => (across ? r.h < 3 && r.w > r.h : r.w < 3 && r.h > r.w))
    .map((r) => (across ? { at: r.y + r.h / 2, from: r.x, to: r.x + r.w } : { at: r.x + r.w / 2, from: r.y, to: r.y + r.h }))
    .sort((a, b) => a.at - b.at || a.from - b.from);
  const out: { at: number; from: number; to: number }[] = [];
  for (const p of parts) {
    const o = out.find((q) => Math.abs(q.at - p.at) < 1.5 && p.from <= q.to + 3 && p.to >= q.from - 3);
    if (o) {
      o.from = Math.min(o.from, p.from);
      o.to = Math.max(o.to, p.to);
    } else out.push({ ...p });
  }
  return out;
}

/** Columns of a band split at its gutters. */
function splitColumns(els: El[], gaps: Gap[]): El[][] {
  const cuts = gaps.map((g) => (g.x0 + g.x1) / 2).sort((a, b) => a - b);
  const cols: El[][] = cuts.map(() => []).concat([[]]);
  for (const e of els) {
    const c = (e.x + e.right) / 2;
    let i = 0;
    while (i < cuts.length && c > cuts[i]) i++;
    cols[i].push(e);
  }
  return cols.filter((c) => c.length);
}

/** True when the band's columns read like a grid rather than columns of running text. */
function looksLikeTable(group: Group, cols: El[][], ctx: Ctx): boolean {
  const { x0, x1, y0, y1 } = bbox(group.els);
  const rules = ctx.rules.filter((r) => inside(r, x0, y0, x1, y1, 12));
  const hRules = joinRules(rules, true).filter((r) => r.to - r.from > (x1 - x0) * 0.6).length;
  const vRules = joinRules(rules, false).filter((r) => r.to - r.from > (y1 - y0) * 0.5).length;
  const ruled = hRules >= 2 || vRules >= 2;
  if (cols.some((c) => c.some((e) => e.pic))) return false;
  const textColumn = (c: El[]) => {
    const frags = c.filter((e) => e.frag).map((e) => e.frag!);
    const rows = baselineRows(frags);
    if (rows.length < 3) return false;
    const w = Math.max(...frags.map((f) => f.right)) - Math.min(...frags.map((f) => f.x));
    const widths = rows.map((r) => Math.max(...r.map((f) => f.right)) - Math.min(...r.map((f) => f.x)));
    const chars = rows.map((r) => r.map(textOf).join(' ').length);
    return median(widths) >= 0.55 * w && median(chars) >= 18;
  };
  if (!ruled && cols.every(textColumn)) return false;
  // Rows where several columns have text on the same baseline.
  const frags = group.els.filter((e) => e.frag).map((e) => e.frag!);
  const cuts = group.gaps.map((g) => (g.x0 + g.x1) / 2);
  const colOf = (f: Frag) => cuts.filter((c) => (f.x + f.right) / 2 > c).length;
  const multi = baselineRows(frags).filter((r) => new Set(r.map(colOf)).size >= 2).length;
  return multi >= 2 || (ruled && multi >= 1);
}

function buildTable(group: Group, ctx: Ctx): TableBlock {
  const { x0, x1, y0, y1 } = bbox(group.els);
  const rules = ctx.rules.filter((r) => inside(r, x0, y0, x1, y1, 12));
  const vLines = joinRules(rules, false)
    .filter((r) => r.to - r.from > (y1 - y0) * 0.5)
    .map((r) => r.at);
  // Columns meet at the ruling line in each gutter, or in its middle.
  const cuts = group.gaps
    .map((g) => vLines.filter((x) => x > g.x0 - 2 && x < g.x1 + 2).pop() ?? (g.x0 + g.x1) / 2)
    .sort((a, b) => a - b);
  const edges = [Math.max(-Infinity, ...vLines.filter((x) => x <= x0 + 1)), ...cuts, Math.min(Infinity, ...vLines.filter((x) => x >= x1 - 1))];
  if (!Number.isFinite(edges[0])) edges[0] = x0;
  if (!Number.isFinite(edges[edges.length - 1])) edges[edges.length - 1] = x1;
  const ncol = edges.length - 1;
  const frags = group.els.filter((e) => e.frag).map((e) => e.frag!);
  const colOf = (f: Frag) => cuts.filter((c) => (f.x + f.right) / 2 > c).length;
  const rows = baselineRows(frags);
  const hLines = joinRules(rules, true)
    .filter((r) => r.to - r.from > (x1 - x0) * 0.4)
    .map((r) => r.at);

  // Baseline rows that continue the cells above (wrapped text) join that table row. When
  // ruling lines separate the rows, they decide; otherwise a row that leaves the first
  // column empty and sits close under the previous one continues it.
  const ruledRows = hLines.length >= Math.max(2, rows.length * 0.5);
  const groups: Frag[][][] = [];
  let prevBase = -Infinity;
  let prevCols = new Set<number>();
  for (const r of rows) {
    const base = r[0].baseline;
    const size = Math.max(...r.map((f) => f.size));
    const cols = new Set(r.map(colOf));
    const ruleBetween = hLines.some((y) => y > prevBase && y < base - size * 0.6);
    const continues =
      groups.length > 0 &&
      !ruleBetween &&
      (ruledRows || (!cols.has(0) && [...cols].every((c) => prevCols.has(c)) && base - prevBase < 1.45 * size));
    if (continues) groups[groups.length - 1].push(r);
    else groups.push([r]);
    prevBase = base;
    prevCols = cols;
  }

  const fillAt = (x: number, y: number) =>
    ctx.fills.find((f) => f.color !== 'ffffff' && f.w * f.h < ctx.pageArea * 0.5 && x >= f.x && x <= f.x + f.w && y >= f.y && y <= f.y + f.h)?.color;

  const out: TableBlock['rows'] = groups.map((g) => {
    const cells: Cell[] = [];
    const top = Math.min(...g.flat().map((f) => f.baseline - f.size));
    const bottom = Math.max(...g.flat().map((f) => f.baseline + 0.3 * f.size));
    for (let c = 0; c < ncol; c++) {
      const cf = g.flat().filter((f) => colOf(f) === c);
      const col = { x: edges[c], w: edges[c + 1] - edges[c] };
      const lines = linesOf(cf);
      const paras = lines.length ? paragraphs(lines, col) : [];
      cells.push({ paras, fill: fillAt((edges[c] + edges[c + 1]) / 2, (top + bottom) / 2), align: 'left' });
    }
    return { cells, header: false };
  });

  // Column alignment: right edges that line up while left edges don't (numbers), or centers.
  for (let c = 0; c < ncol; c++) {
    const ps = out.map((r) => r.cells[c].paras[0]).filter(Boolean) as Para[];
    if (ps.length < 2) continue;
    const rights = ps.map((p) => p.right);
    const lefts = ps.map((p) => p.textX);
    const mids = ps.map((p) => (p.textX + p.right) / 2);
    const spread = (xs: number[]) => Math.max(...xs) - Math.min(...xs);
    const align = spread(lefts) < 2 ? 'left' : spread(rights) < 2 ? 'right' : spread(mids) < 2 ? 'center' : 'left';
    for (const r of out) {
      r.cells[c].align = align;
      for (const p of r.cells[c].paras) if (p.align !== 'justify') p.align = align;
    }
  }
  const head = out[0];
  if (head) {
    const ps = head.cells.flatMap((c) => c.paras);
    head.header = out.length > 1 && ps.length > 0 && (ps.every((p) => p.bold) || (!!head.cells[0].fill && head.cells[0].fill !== out[1]?.cells[0].fill));
  }
  const count = new Map<string, number>();
  for (const r of rules) count.set(r.color, (count.get(r.color) ?? 0) + 1);
  const borders = rules.length >= 2 ? [...count].sort((a, b) => b[1] - a[1])[0][0] : null;
  return { kind: 'table', x: edges[0], top: y0 - 2, bottom: y1 + 2, widths: edges.slice(1).map((e, i) => e - edges[i]), rows: out, borders };
}

/* ------------------------------------------------------------------ */
/* Segmentation                                                         */
/* ------------------------------------------------------------------ */

function segment(els: El[], ctx: Ctx, depth = 0): Band[] {
  const groups = groupSlices(makeSlices(els), ctx.gutter);
  const bands: Band[] = [];
  const flow: El[] = [];
  const flushFlow = () => {
    if (!flow.length) return;
    const { x0, x1, y0, y1 } = bbox(flow);
    const col = { x: x0, w: x1 - x0 };
    const pics = flow.filter((e) => e.pic);
    const frags = flow.filter((e) => e.frag).map((e) => e.frag!);
    const frame = depth ? col : ctx.frame;
    const blocks = [...paragraphs(linesOf(frags), col, frame), ...pics.map((e) => pictureBlock(e.pic!, frame))].sort((a, b) => a.top - b.top);
    bands.push({ top: y0, bottom: y1, columns: [{ ...col, blocks }] });
    flow.length = 0;
  };
  for (const g of groups) {
    const frags = g.els.filter((e) => e.frag).map((e) => e.frag!);
    const oneRow = baselineRows(frags).length <= 1 && !g.els.some((e) => e.pic);
    if (!g.gaps.length || oneRow) {
      flow.push(...g.els);
      continue;
    }
    flushFlow();
    const cols = splitColumns(g.els, g.gaps);
    const { y0, y1 } = bbox(g.els);
    if (looksLikeTable(g, cols, ctx)) {
      const t = buildTable(g, ctx);
      bands.push({ top: y0, bottom: y1, columns: [{ x: t.x, w: t.widths.reduce((a, b) => a + b, 0), blocks: [t] }] });
      continue;
    }
    bands.push({
      top: y0,
      bottom: y1,
      columns: cols.map((c) => {
        const { x0, x1 } = bbox(c);
        const col = { x: x0, w: x1 - x0 };
        return { ...col, blocks: flowBlocks(c, col, ctx, depth) };
      }),
    });
  }
  flushFlow();
  // Neighbouring single-column bands become one flow.
  const merged: Band[] = [];
  for (const b of bands) {
    const prev = merged[merged.length - 1];
    if (prev && prev.columns.length === 1 && b.columns.length === 1) {
      const pc = prev.columns[0];
      const bc = b.columns[0];
      const x = Math.min(pc.x, bc.x);
      prev.columns[0] = { x, w: Math.max(pc.x + pc.w, bc.x + bc.w) - x, blocks: [...pc.blocks, ...bc.blocks] };
      prev.bottom = b.bottom;
    } else merged.push(b);
  }
  return merged;
}

/** Text alone on a panel across the page takes the panel's width, so it isn't read as part of a column. */
function onPanel(e: El, raw: RawPage): El {
  const y = (e.top + e.bottom) / 2;
  const f = raw.fills.find(
    (q) => q.color !== 'ffffff' && q.w > raw.w * 0.45 && q.w * q.h < raw.w * raw.h * 0.5 && e.x >= q.x - 1 && e.right <= q.x + q.w + 1 && y >= q.y && y <= q.y + q.h,
  );
  if (!f) return e;
  const alone = !raw.spans.some((s) => s.baseline > e.top && s.baseline - s.size * 0.5 < e.bottom && s.x >= f.x && s.x <= f.x + f.w && (s.x > e.right + 3 || spanRight(s) < e.x - 3));
  return alone ? { ...e, x: f.x, right: f.x + f.w } : e;
}

/** The structure of one page. */
export function layoutPage(raw: RawPage): PageModel {
  const visible = raw.spans.filter((s) => !s.hidden);
  const full = raw.pictures.filter((p) => p.full);
  const scan = full.length > 0 && raw.spans.length > 0 && visible.length === 0;
  const backgrounds = scan ? [] : full;
  for (const s of raw.spans) {
    const x = s.x + s.w / 2;
    const y = s.baseline - 0.3 * s.size;
    const f = raw.fills.filter((q) => q.w * q.h < raw.w * raw.h * 0.5 && x >= q.x && x <= q.x + q.w && y >= q.y && y <= q.y + q.h).pop();
    if (f && f.color !== 'ffffff') s.back = f.color;
  }
  const loose = makeRows(raw.spans).flatMap(makeFrags);
  const size = median(loose.map((f) => f.size)) || 10;
  const gutter = Math.max(7, 0.8 * size);
  const frags = splitTightColumns(loose, gutter);
  const els: El[] = [...frags.map((f) => onPanel(fragEl(f), raw)), ...raw.pictures.filter((p) => !p.full).map((p) => ({ x: p.rect.x, right: p.rect.x + p.rect.w, top: p.rect.y, bottom: p.rect.y + p.rect.h, pic: p }))];
  const b = els.length ? bbox(els) : { x0: 0, x1: raw.w, y0: 0, y1: raw.h };
  const ctx: Ctx = { frame: { x: b.x0, w: b.x1 - b.x0 }, rules: raw.rules, fills: raw.fills, gutter, pageArea: raw.w * raw.h };
  const bands = els.length ? segment(els, ctx) : [];
  decorate(bands, ctx);
  return { w: raw.w, h: raw.h, bands, bounds: { x: b.x0, y: b.y0, w: b.x1 - b.x0, h: b.y1 - b.y0 }, backgrounds, scan, sideways: raw.sideways };
}

/** Notes the filled boxes and separator lines that go with paragraphs outside tables. */
function decorate(bands: Band[], ctx: Ctx) {
  const blocks = bands.flatMap((b) => b.columns.flatMap((c) => c.blocks.map((block) => ({ block, col: c }))));
  const paras = blocks.filter((x): x is { block: Para; col: Column } => x.block.kind === 'para');
  for (const { block: p, col } of paras) {
    const x = (p.firstX + p.right) / 2;
    const y = (p.top + p.bottom) / 2;
    const f = ctx.fills
      .filter((q) => q.w * q.h < ctx.pageArea * 0.5 && x >= q.x && x <= q.x + q.w && y >= q.y && y <= q.y + q.h && q.h >= (p.bottom - p.top) * 0.7)
      .pop();
    if (f && f.color !== 'ffffff' && f.w > col.w * 0.6 && f.w > (p.right - p.firstX) * 1.3) p.shade = f.color;
  }
  const solid = blocks.filter((x) => x.block.kind !== 'para').map((x) => x.block);
  for (const r of joinRules(ctx.rules.filter((q) => !q.edge), true)) {
    if (r.to - r.from < ctx.frame.w * 0.3 || solid.some((b) => r.at > b.top - 8 && r.at < b.bottom + 8)) continue;
    const near = paras.filter(({ block: p }) => p.firstX < r.to && p.right > r.from && !p.shade);
    const above = near.filter(({ block: p }) => r.at >= p.bottom - 0.2 * p.size && r.at - p.bottom < 14).pop()?.block;
    const below = near.find(({ block: p }) => p.top >= r.at - 1 && p.top - r.at < 14)?.block;
    const color = ctx.rules.find((q) => q.h < 3 && Math.abs(q.y + q.h / 2 - r.at) < 1.5)?.color ?? '000000';
    if (above) above.lineBelow = color;
    else if (below) below.lineAbove = color;
  }
}

/* ------------------------------------------------------------------ */
/* Document pass                                                        */
/* ------------------------------------------------------------------ */

export function* allParas(pages: PageModel[]): Generator<Para> {
  for (const p of pages)
    for (const b of p.bands)
      for (const c of b.columns)
        for (const bl of c.blocks) {
          if (bl.kind === 'para') yield bl;
          else if (bl.kind === 'table') for (const r of bl.rows) for (const cell of r.cells) yield* cell.paras;
        }
}

/** Size most of the text is set in. */
export function bodySize(pages: PageModel[]): number {
  const pairs: [number, number][] = [];
  for (const p of allParas(pages)) for (const l of p.lines) for (const s of l.spans) pairs.push([s.size, s.text.length]);
  return dominant(pairs) || 11;
}

/** Marks headings: short paragraphs set larger than the body text, by size; short bold lines below them. */
export function markHeadings(pages: PageModel[]) {
  const body = bodySize(pages);
  const top: Para[] = [];
  for (const p of pages) for (const b of p.bands) for (const c of b.columns) for (const bl of c.blocks) if (bl.kind === 'para') top.push(bl);
  const short = (p: Para) => p.lines.length <= 3 && p.lines.map((l) => l.text).join(' ').length <= 200 && !p.list;
  const big = top.filter((p) => short(p) && p.size >= body * 1.15);
  const sizes = [...new Set(big.map((p) => Math.round(p.size)))].sort((a, b) => b - a).slice(0, 3);
  for (const p of big) {
    const i = sizes.indexOf(Math.round(p.size));
    p.heading = i < 0 ? sizes.length : i + 1;
  }
  const next = Math.min(4, sizes.length + 1);
  top.forEach((p, i) => {
    if (p.heading || !p.bold || p.lines.length > 1 || Math.abs(p.size - body) > body * 0.15) return;
    const text = p.lines[0].text.trim();
    const after = top[i + 1];
    if (text.length < 3 || text.length > 90 || /[.,;]$/.test(text) || !after || after.bold) return;
    p.heading = next;
  });
}

/** The paragraph's text as one run of spans: lines joined, line-end hyphens dropped, neighbours with the same look merged. */
export function paraSpans(p: Para): Span[] {
  const spans: Span[] = [];
  for (const l of p.lines) appendLine(spans, l);
  const out: Span[] = [];
  for (const s of spans) {
    const prev = out[out.length - 1];
    if (
      prev &&
      s.text !== '\t' &&
      prev.text !== '\t' &&
      prev.font === s.font &&
      Math.abs(prev.size - s.size) < 0.25 &&
      prev.bold === s.bold &&
      prev.italic === s.italic &&
      prev.color === s.color &&
      prev.link === s.link &&
      prev.script === s.script &&
      prev.underline === s.underline &&
      prev.strike === s.strike &&
      prev.back === s.back &&
      prev.hidden === s.hidden
    )
      prev.text += s.text;
    else out.push({ ...s });
  }
  if (out.length) out[out.length - 1].text = out[out.length - 1].text.replace(/\s+$/, '');
  return out.filter((s) => s.text.length);
}
