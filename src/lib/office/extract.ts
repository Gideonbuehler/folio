/**
 * Reads a finished PDF (what saving writes, so every Edit-mode change and
 * added object is in it) with pdf.js and collects what the Office converters
 * need from each page: styled text spans, pictures, ruling lines, filled boxes
 * and links. Everything is in page space: points, origin at the top left.
 */
import type { PDFPageProxy } from 'pdfjs-dist';
import type { TextItem } from 'pdfjs-dist/types/src/display/api';
import type { Matrix, PageItem, Rect } from '../../types';
import { applyMatrix } from '../geometry';
import { normalizeSymbols } from '../fonts';
import { findImages, pdfjs, visibleImageCanvas } from '../pdfjs';
import { findDrawings, type Ink } from './drawings';
import { officeFont, type OfficeFont } from './fonts';

export interface Span {
  text: string;
  /** Left end of the baseline. */
  x: number;
  baseline: number;
  /** Advance along the baseline. */
  w: number;
  size: number;
  /** Fractions of the size above and below the baseline. */
  ascent: number;
  descent: number;
  font: string;
  /** The PDF font is an East Asian one. */
  cjk: boolean;
  bold: boolean;
  italic: boolean;
  /** rrggbb */
  color: string;
  /** Not painted: text recognized on a scan, or hidden text. */
  hidden: boolean;
  underline?: boolean;
  strike?: boolean;
  link?: string;
  /** Set by layout: color of the box behind the text. */
  back?: string;
  /** Set by layout: raised or lowered against the line it sits on. */
  script?: 'super' | 'sub';
}

export interface Picture {
  /** Visible extent on the page. */
  rect: Rect;
  bytes: Uint8Array;
  type: 'png' | 'jpg';
  width: number;
  height: number;
  /** Covers (nearly) the whole page: a scan or a background. */
  full: boolean;
}

/** A ruling line or a filled box. */
export interface Box extends Rect {
  color: string;
  /** One side of an outlined rectangle. */
  edge?: boolean;
}

export interface RawPage {
  w: number;
  h: number;
  spans: Span[];
  pictures: Picture[];
  rules: Box[];
  fills: Box[];
  /** Characters of sideways text that were left out. */
  sideways: number;
}

const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];

const mulM = (a: Matrix, b: Matrix): Matrix => [
  a[0] * b[0] + a[1] * b[2],
  a[0] * b[1] + a[1] * b[3],
  a[2] * b[0] + a[3] * b[2],
  a[2] * b[1] + a[3] * b[3],
  a[4] * b[0] + a[5] * b[2] + b[4],
  a[4] * b[1] + a[5] * b[3] + b[5],
];

function mapBox(m: Matrix, x1: number, y1: number, x2: number, y2: number): Rect {
  const pts = [applyMatrix(m, x1, y1), applyMatrix(m, x2, y1), applyMatrix(m, x2, y2), applyMatrix(m, x1, y2)];
  const xs = pts.map((p) => p.x);
  const ys = pts.map((p) => p.y);
  return { x: Math.min(...xs), y: Math.min(...ys), w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys) };
}

const intersect = (a: Rect, b: Rect): Rect => {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  return { x, y, w: Math.max(0, Math.min(a.x + a.w, b.x + b.w) - x), h: Math.max(0, Math.min(a.y + a.h, b.y + b.h) - y) };
};

/** One painted character, in content-stream order, with the state it was painted in. */
interface Glyph {
  ch: string;
  /** Advance in glyph units, to place color changes inside a text item. */
  w: number;
  color: string;
  hidden: boolean;
}

const hex = (v: unknown) => (typeof v === 'string' ? v.replace('#', '').toLowerCase().padStart(6, '0').slice(0, 6) : '000000');
const SPACE = /\s/u;

/**
 * The extent of each subpath of a path made of straight, upright lines: one
 * path often holds every bar or grid line of a chart. Null when it has curves
 * or slanted lines, or can't be read.
 */
function boxesOf(data: unknown): [number, number, number, number][] | null {
  const d = (Array.isArray(data) ? data[0] : null) as ArrayLike<number> | null;
  if (!d || typeof d.length !== 'number') return [];
  const out: [number, number, number, number][] = [];
  let cur: [number, number, number, number] | null = null;
  let x = 0;
  let y = 0;
  for (let i = 0; i < d.length; ) {
    const op = d[i++];
    if (op === 2 || op === 3) return null;
    if (op !== 0 && op !== 1) continue;
    const nx = d[i++];
    const ny = d[i++];
    if (op === 0) {
      cur = [nx, ny, nx, ny];
      out.push(cur);
    } else {
      if (Math.abs(nx - x) > 0.6 && Math.abs(ny - y) > 0.6) return null;
      if (cur) {
        cur[0] = Math.min(cur[0], nx);
        cur[1] = Math.min(cur[1], ny);
        cur[2] = Math.max(cur[2], nx);
        cur[3] = Math.max(cur[3], ny);
      }
    }
    x = nx;
    y = ny;
  }
  return out;
}

/**
 * Walks the page's drawing operators: the color and render mode each
 * character was painted with, and the lines and boxes vector paths draw.
 */
function walkOperators(list: { fnArray: number[]; argsArray: unknown[] }, m: Matrix) {
  const { OPS } = pdfjs;
  const glyphs: Glyph[] = [];
  const rules: Box[] = [];
  const fills: Box[] = [];
  const shapes: Ink[] = [];
  const frames: Rect[] = [];
  type State = { ctm: Matrix; fill: string; stroke: string; lw: number; mode: number };
  let st: State = { ctm: IDENTITY, fill: '000000', stroke: '000000', lw: 1, mode: 0 };
  const stack: State[] = [];
  const FILLS = new Set([OPS.fill, OPS.eoFill, OPS.fillStroke, OPS.eoFillStroke, OPS.closeFillStroke, OPS.closeEOFillStroke]);
  const STROKES = new Set([OPS.stroke, OPS.closeStroke, OPS.fillStroke, OPS.eoFillStroke, OPS.closeFillStroke, OPS.closeEOFillStroke]);
  const TEXT = new Set([OPS.showText, OPS.showSpacedText, OPS.nextLineShowText, OPS.nextLineSetSpacingShowText]);
  const { fnArray, argsArray } = list;
  for (let i = 0; i < fnArray.length; i++) {
    const fn = fnArray[i];
    const args = argsArray[i] as unknown[];
    if (fn === OPS.save || fn === OPS.beginGroup) stack.push({ ...st });
    else if (fn === OPS.restore || fn === OPS.endGroup || fn === OPS.paintFormXObjectEnd) st = stack.pop() ?? st;
    else if (fn === OPS.paintFormXObjectBegin) {
      stack.push({ ...st });
      if (Array.isArray(args[0]) && args[0].length === 6) st.ctm = mulM(args[0] as Matrix, st.ctm);
    } else if (fn === OPS.transform) st.ctm = mulM(args as unknown as Matrix, st.ctm);
    else if (fn === OPS.setFillRGBColor) st.fill = hex(args[0]);
    else if (fn === OPS.setStrokeRGBColor) st.stroke = hex(args[0]);
    else if (fn === OPS.setLineWidth) st.lw = Number(args[0]) || 0;
    else if (fn === OPS.setTextRenderingMode) st.mode = Number(args[0]) || 0;
    else if (fn === OPS.setGState) {
      for (const pair of (args[0] as [string, unknown][]) ?? []) if (pair?.[0] === 'LW') st.lw = Number(pair[1]) || 0;
    } else if (TEXT.has(fn)) {
      const arr = (fn === OPS.nextLineSetSpacingShowText ? args[2] : args[0]) as unknown[];
      if (!Array.isArray(arr)) continue;
      const hidden = st.mode === 3 || st.mode === 7;
      for (const g of arr) {
        const { unicode: u, width = 500 } = (g && typeof g === 'object' ? g : {}) as { unicode?: string; width?: number };
        if (!u) continue;
        const chars = [...u.normalize('NFKC')];
        for (const ch of chars) if (!SPACE.test(ch)) glyphs.push({ ch, w: width / chars.length, color: st.fill, hidden });
      }
    } else if (fn === OPS.constructPath) {
      const paint = args[0] as number;
      const mm = args[2] as ArrayLike<number> | null | undefined;
      if (!mm || mm.length < 4 || !Number.isFinite(mm[0])) continue;
      const pm = mulM(st.ctm, m);
      const whole = mapBox(pm, mm[0], mm[1], mm[2], mm[3]);
      const filled = FILLS.has(paint);
      const stroked = STROKES.has(paint);
      if (!filled && !stroked) continue;
      const parts = boxesOf(args[1]);
      if (!parts) {
        shapes.push({ ...whole, shaped: true });
        // A rounded box is still a box when text sits on it.
        if (filled && whole.w > 2.5 && whole.h > 2.5) fills.push({ ...whole, color: st.fill });
        continue;
      }
      const boxes = parts.length ? parts.map((q) => mapBox(pm, q[0], q[1], q[2], q[3])) : [whole];
      const lw = Math.max(0.25, st.lw * Math.sqrt(Math.abs(pm[0] * pm[3] - pm[1] * pm[2])));
      for (const box of boxes) {
        if (filled && (box.w >= 0.2 || box.h >= 0.2)) {
          if (box.h <= 2.5 || box.w <= 2.5) rules.push({ ...box, color: st.fill });
          else {
            fills.push({ ...box, color: st.fill });
            frames.push(box);
          }
        }
        if (!stroked) continue;
        const color = st.stroke;
        if (box.h <= 2.5 && box.w > 3) rules.push({ x: box.x, y: box.y + box.h / 2 - lw / 2, w: box.w, h: lw, color });
        else if (box.w <= 2.5 && box.h > 3) rules.push({ x: box.x + box.w / 2 - lw / 2, y: box.y, w: lw, h: box.h, color });
        else if (box.w > 3 && box.h > 3) {
          // An outlined rectangle (cell borders, frames): its four edges.
          rules.push({ x: box.x, y: box.y - lw / 2, w: box.w, h: lw, color, edge: true });
          rules.push({ x: box.x, y: box.y + box.h - lw / 2, w: box.w, h: lw, color, edge: true });
          rules.push({ x: box.x - lw / 2, y: box.y, w: lw, h: box.h, color, edge: true });
          rules.push({ x: box.x + box.w - lw / 2, y: box.y, w: lw, h: box.h, color, edge: true });
          frames.push(box);
        }
      }
    }
  }
  return { glyphs, rules, fills, shapes, frames };
}

/**
 * Matches text items to the painted characters, in order, to learn the color
 * of each character. `reversed` when they were painted back to front. pdf.js text content follows the content stream, so a cursor
 * moving forward finds almost every item; reordered (right-to-left) or
 * normalized text is searched for nearby.
 */
function colorMatcher(glyphs: Glyph[]) {
  let cursor = 0;
  const at = (p: number, chars: string[], n: number) => {
    if (p < 0 || p + n > glyphs.length) return false;
    for (let k = 0; k < n; k++) if (glyphs[p + k].ch !== chars[k]) return false;
    return true;
  };
  const find = (chars: string[], from: number, to: number) => {
    const n = Math.min(chars.length, 6);
    for (let p = from; p <= to; p++) if (at(p, chars, n)) return p;
    return -1;
  };
  return (str: string): { glyphs: Glyph[]; reversed: boolean } | null => {
    const chars = [...str.normalize('NFKC')].filter((c) => !SPACE.test(c));
    if (!chars.length) return null;
    const tries = [chars, [...chars].reverse()];
    for (const [k, c] of tries.entries()) {
      let p = find(c, cursor, Math.min(glyphs.length - 1, cursor + 400));
      if (p < 0 && c.length >= 4) p = find(c, 0, glyphs.length - 1);
      if (p >= 0) {
        cursor = p + c.length;
        return { glyphs: glyphs.slice(p, p + c.length), reversed: k === 1 };
      }
    }
    return null;
  };
}

interface Piece {
  text: string;
  /** Start and end along the item, 0 to 1. */
  from: number;
  to: number;
  color: string;
  hidden: boolean;
  underline: boolean;
  strike: boolean;
}

/** Spaces between two amounts ("120 $24,500.50"): pdf.js joins table cells set close together. */
function cellBreaks(str: string): Set<number> {
  const out = new Set<number>();
  const amount = /^[($€£¥+\-−]*\d[\d.,]*%?\)?$/;
  const words = [...str.matchAll(/\S+/g)];
  if (words.length < 2 || !words.every((w) => amount.test(w[0]))) return out;
  words.slice(1).forEach((w, i) => {
    // Plain digit groups may be one number or code ("4417 2290"); money, decimals and percentages aren't.
    if (/[$€£¥%.,]/.test(w[0] + words[i][0])) out.add(w.index);
  });
  return out;
}

/** Where each word starts; a row of underscores or dots typed as a blank is a word of its own. */
function wordBreaks(str: string): Set<number> {
  const out = new Set<number>();
  for (const m of str.matchAll(/_{2,}|[.\u2026\u00b7]{4,}|[^\s_]+?(?=_{2,}|[.\u2026\u00b7]{4,}|\s|$)|\S+/g)) if (m.index) out.add(m.index);
  return out;
}

/** Cuts a text item where its color, underline or strikethrough changes (and between words, if asked). */
function cutItem(str: string, match: ReturnType<ReturnType<typeof colorMatcher>>, last: Glyph | null, marks: (at: number) => { underline: boolean; strike: boolean }, words = false): Piece[] {
  const base = match?.glyphs[0] ?? last;
  const usable = match && !match.reversed ? match.glyphs : null;
  let k = 0;
  const chars = [...str].map((ch) => {
    const n = [...ch.normalize('NFKC')].filter((c) => !SPACE.test(c)).length;
    if (!n) return { ch, w: 260, g: null };
    const gs = usable?.slice(k, k + n) ?? [];
    k += n;
    return { ch, w: gs.reduce((a, g) => a + g.w, 0) || 500, g: gs[0] ?? base };
  });
  const total = chars.reduce((a, c) => a + c.w, 0) || 1;
  const breaks = words ? wordBreaks(str) : cellBreaks(str);
  let index = 0;
  const out: Piece[] = [];
  let at = 0;
  for (const c of chars) {
    const apart = breaks.has(index);
    index += c.ch.length;
    if (!c.g && [...breaks].some((b) => b >= index && !str.slice(index, b).trim())) {
      // The space between two cells belongs to neither.
      at += c.w;
      continue;
    }
    const from = at / total;
    at += c.w;
    const to = at / total;
    const prev = out[out.length - 1];
    const { underline, strike } = marks((from + to) / 2);
    const color = c.g?.color ?? prev?.color ?? base?.color ?? '000000';
    const hidden = c.g?.hidden ?? prev?.hidden ?? base?.hidden ?? false;
    // Spaces go with the text before them, so no piece is only a space.
    if (prev && !apart && (!c.g || (prev.color === color && prev.hidden === hidden && prev.underline === underline && prev.strike === strike))) {
      prev.text += c.ch;
      prev.to = to;
    } else out.push({ text: c.ch, from, to, color, hidden, underline, strike });
  }
  return out;
}

/** How far to turn a page so that most of its text reads left to right. */
function uprightTurn(items: TextItem[], m: Matrix): 0 | 90 | 180 | 270 {
  const n = { 0: 0, 90: 0, 180: 0, 270: 0 };
  for (const it of items) {
    const [a, b] = it.transform as number[];
    const dx = m[0] * a + m[2] * b;
    const dy = m[1] * a + m[3] * b;
    const len = it.str.trim().length;
    if (Math.abs(dy) <= Math.abs(dx) * 0.05) n[dx > 0 ? 0 : 180] += len;
    else if (Math.abs(dx) <= Math.abs(dy) * 0.05) n[dy > 0 ? 270 : 90] += len;
  }
  const [best] = (Object.entries(n) as unknown as [string, number][]).sort((x, y) => y[1] - x[1])[0];
  const turn = Number(best) as 0 | 90 | 180 | 270;
  return n[turn] > n[0] * 1.5 ? turn : 0;
}

interface Link {
  rect: Rect;
  url: string;
}

async function pageLinks(page: PDFPageProxy, m: Matrix): Promise<Link[]> {
  try {
    const annots = (await page.getAnnotations({ intent: 'display' })) as { subtype?: string; url?: string; rect?: number[] }[];
    return annots
      .filter((a) => a.subtype === 'Link' && a.url && a.rect?.length === 4)
      .map((a) => ({ rect: mapBox(m, a.rect![0], a.rect![1], a.rect![2], a.rect![3]), url: a.url! }));
  } catch {
    return [];
  }
}

/** The font each pdf.js font id stands for, read once per page. */
function fontReader(page: PDFPageProxy, styles: Record<string, { fontFamily?: string }>) {
  const cache = new Map<string, OfficeFont & { ocr: boolean }>();
  return (id: string): OfficeFont & { ocr: boolean } => {
    let f = cache.get(id);
    if (f) return f;
    let name = '';
    let bold = false;
    let italic = false;
    try {
      if (page.commonObjs.has(id)) {
        const o = page.commonObjs.get(id) as { name?: string; fallbackName?: string; bold?: boolean; black?: boolean; italic?: boolean };
        name = o?.name ?? o?.fallbackName ?? '';
        bold = !!(o?.bold || o?.black);
        italic = !!o?.italic;
      }
    } catch {
      /* not loaded */
    }
    const guess = officeFont(name, styles[id]?.fontFamily);
    f = { ...guess, bold: bold || guess.bold, italic: italic || guess.italic, ocr: /folioocr/i.test(name) };
    cache.set(id, f);
    return f;
  };
}

/** A canvas as an image file. toBlob would wait for the browser to be idle, which adds up over hundreds of pictures. */
export function canvasBytes(canvas: HTMLCanvasElement, type: 'image/png' | 'image/jpeg', quality?: number): Uint8Array {
  const url = canvas.toDataURL(type, quality);
  const bin = atob(url.slice(url.indexOf(',') + 1));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Encodes a canvas: PNG for transparency and flat artwork, JPEG for photos. */
function encodePicture(canvas: HTMLCanvasElement): { bytes: Uint8Array; type: 'png' | 'jpg' } | null {
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  const { width: w, height: h } = canvas;
  const data = ctx.getImageData(0, 0, w, h).data;
  let alpha = false;
  const colors = new Set<number>();
  const step = Math.max(1, Math.floor((w * h) / 4000));
  for (let p = 0; p < w * h; p += step) {
    const q = p * 4;
    if (data[q + 3] < 250) alpha = true;
    if (colors.size <= 256) colors.add((data[q] << 16) | (data[q + 1] << 8) | data[q + 2]);
  }
  const photo = !alpha && colors.size > 256;
  return { bytes: canvasBytes(canvas, photo ? 'image/jpeg' : 'image/png', 0.88), type: photo ? 'jpg' : 'png' };
}

/** Part of the page as a picture: charts, logos and diagrams drawn with lines and shapes. */
async function drawRegion(page: PDFPageProxy, rotation: number, r: Rect): Promise<HTMLCanvasElement> {
  const scale = Math.min(3, 2400 / Math.max(r.w, r.h));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(r.w * scale));
  canvas.height = Math.max(1, Math.round(r.h * scale));
  const viewport = page.getViewport({ scale, rotation });
  await page.render({ canvas, viewport, transform: [1, 0, 0, 1, -r.x * scale, -r.y * scale], intent: 'print', annotationMode: pdfjs.AnnotationMode.DISABLE }).promise;
  return canvas;
}

export interface ExtractOptions {
  /** Skip decoding pictures (Excel needs only text). */
  pictures?: boolean;
  /**
   * For documents that reflow: turns pages whose text runs sideways, and takes
   * charts and logos out of the text as pictures. Slides keep the page as it is.
   */
  reflow?: boolean;
  /** Every word as a span of its own (form field detection). */
  words?: boolean;
}

/** Everything the converters use from one page. */
export async function extractPage(page: PDFPageProxy, opts: ExtractOptions = {}): Promise<RawPage> {
  const tc = await page.getTextContent();
  const turn = opts.reflow ? uprightTurn(tc.items.filter((it): it is TextItem => 'str' in it), page.getViewport({ scale: 1 }).transform as Matrix) : 0;
  const rotation = (page.rotate + turn) % 360;
  const vp = page.getViewport({ scale: 1, rotation });
  const m = vp.transform as Matrix;
  const item = { m, w: vp.width, h: vp.height } as PageItem;
  const list = await page.getOperatorList({ annotationMode: pdfjs.AnnotationMode.DISABLE });
  const { glyphs, rules: allRules, fills: allFills, shapes, frames } = walkOperators(list as unknown as { fnArray: number[]; argsArray: unknown[] }, m);
  const links = await pageLinks(page, m);
  const font = fontReader(page, tc.styles as Record<string, { fontFamily?: string }>);
  const colorOf = colorMatcher(glyphs);

  let spans: Span[] = [];
  const sideways: Rect[] = [];
  /** Rules that underline or strike out text; they are not table lines. */
  const textRules = new Set<Box>();
  const thin = allRules.filter((r) => r.w > 3 && r.h < 2.5);
  let last: Glyph | null = null;
  const [ma, mb, mc, md] = m;
  for (const it of tc.items) {
    if (!('str' in it)) continue;
    const ti = it as TextItem;
    const match = colorOf(ti.str);
    if (!ti.str.trim()) continue;
    const [a, b, c, d, e, f] = ti.transform as number[];
    const dx = ma * a + mc * b;
    const dy = mb * a + md * b;
    const size = Math.hypot(c, d);
    if (size < 1) continue;
    const o = applyMatrix(m, e, f);
    // Only text that runs left to right across the page; sideways labels are left out.
    if (dx <= 0 || Math.abs(dy) > Math.abs(dx) * 0.05) {
      if (match) last = match.glyphs[match.glyphs.length - 1];
      sideways.push({ x: o.x, y: o.y, w: ti.str.trim().length, h: 0 });
      continue;
    }
    const style = tc.styles[ti.fontName] as { ascent?: number; descent?: number } | undefined;
    const fo = font(ti.fontName);
    const width = Math.max(ti.width, 0.1);
    const near = thin.filter((r) => r.h < 0.14 * size && r.x < o.x + width && r.x + r.w > o.x && r.y > o.y - 0.45 * size && r.y < o.y + 0.22 * size);
    const ruleAt = (at: number, lo: number, hi: number) => {
      const x = o.x + at * width;
      const r = near.find((q) => x >= q.x - 0.5 && x <= q.x + q.w + 0.5 && q.y >= o.y + lo * size && q.y <= o.y + hi * size);
      if (r) textRules.add(r);
      return !!r;
    };
    const marks = (at: number) => ({ underline: near.length > 0 && ruleAt(at, 0.02, 0.22), strike: near.length > 0 && ruleAt(at, -0.42, -0.18) });
    for (const piece of cutItem(ti.str, match, last, marks, opts.words)) {
      const text = normalizeSymbols(piece.text);
      if (!text.trim()) continue;
      const span: Span = {
        text,
        x: o.x + piece.from * width,
        baseline: o.y,
        w: Math.max(0.1, (piece.to - piece.from) * width),
        size,
        ascent: Math.min(1.2, Math.max(0.5, style?.ascent || 0.8)),
        descent: Math.min(0.6, Math.max(0.05, -(style?.descent || -0.2))),
        font: fo.name,
        cjk: fo.cjk,
        bold: fo.bold,
        italic: fo.italic,
        color: piece.color,
        hidden: fo.ocr || piece.hidden,
        ...(piece.underline ? { underline: true } : {}),
        ...(piece.strike ? { strike: true } : {}),
      };
      const cx = span.x + span.w / 2;
      const cy = span.baseline - (span.size * span.ascent) / 2;
      const link = links.find((l) => cx >= l.rect.x - 1 && cx <= l.rect.x + l.rect.w + 1 && cy >= l.rect.y - 1 && cy <= l.rect.y + l.rect.h + 1);
      if (link) span.link = link.url;
      spans.push(span);
    }
    if (match) last = match.glyphs[match.glyphs.length - 1];
  }

  // A cropped page: what lies outside the crop is still in the file, but not on the page.
  const onPage = (x: number, y: number) => x > -1 && x < item.w + 1 && y > -1 && y < item.h + 1;
  spans = spans.filter((s) => onPage(s.x + s.w / 2, s.baseline - s.size * 0.3));
  let rules = allRules.filter((r) => !textRules.has(r));
  let fills = allFills;
  const within = (d: Rect, x: number, y: number) => x >= d.x - 1 && x <= d.x + d.w + 1 && y >= d.y - 1 && y <= d.y + d.h + 1;
  const drawings = opts.reflow ? findDrawings({ w: item.w, h: item.h, shapes, fills, rules, frames, spans }) : [];
  const drawn = (x: number, y: number) => drawings.some((d) => within(d, x, y));
  if (drawings.length) {
    spans = spans.filter((s) => !drawn(s.x + s.w / 2, s.baseline - s.size * 0.3));
    rules = rules.filter((r) => !drawn(r.x + r.w / 2, r.y + r.h / 2));
    fills = fills.filter((r) => !drawn(r.x + r.w / 2, r.y + r.h / 2));
  }

  const pictures: Picture[] = [];
  if (opts.pictures !== false) {
    const images = await findImages(page, item, { all: true });
    for (const img of images) {
      const v = intersect(img.visible, { x: 0, y: 0, w: item.w, h: item.h });
      if (v.w < 1 || v.h < 1) continue;
      img.visible = v;
      const full = v.w * v.h > 0.8 * item.w * item.h;
      if (!full && drawn(v.x + v.w / 2, v.y + v.h / 2)) continue;
      const canvas = await visibleImageCanvas(page, img, full ? 2.5 : 4).catch(() => null);
      if (!canvas) continue;
      const enc = encodePicture(canvas);
      if (enc) pictures.push({ rect: v, ...enc, width: canvas.width, height: canvas.height, full });
      canvas.width = canvas.height = 0;
    }
    for (const d of drawings) {
      const canvas = await drawRegion(page, rotation, d);
      const enc = encodePicture(canvas);
      if (enc) pictures.push({ rect: d, ...enc, width: canvas.width, height: canvas.height, full: false });
      canvas.width = canvas.height = 0;
    }
  }
  const lost = sideways.filter((s) => !drawn(s.x, s.y)).reduce((n, s) => n + s.w, 0);
  return { w: item.w, h: item.h, spans, pictures, rules, fills, sideways: lost };
}
