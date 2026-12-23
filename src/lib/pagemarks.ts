/**
 * Text put on many pages at once: watermarks, page numbers (headers and
 * footers) and Bates numbers. Each makes ordinary text objects, so they stay
 * editable until saved. Used by the dialogs in the Tools menu and by the
 * batch steps of the same name.
 */
import type { FontFamily, PageItem, TextObj } from '../types';
import { loadFontsFor } from './fontdb';
import { measureText } from './fonts';
import { displayToPage, pageFrame } from './geometry';
import { baseName, uid } from './util';

export const POSITIONS = ['tl', 'tc', 'tr', 'bl', 'bc', 'br'] as const;
/** Top or bottom, then left, center or right. */
export type Position = (typeof POSITIONS)[number];

export const POSITION_LABEL: Record<Position, string> = {
  tl: 'Top left',
  tc: 'Top center',
  tr: 'Top right',
  bl: 'Bottom left',
  bc: 'Bottom center',
  br: 'Bottom right',
};

function textObj(page: PageItem, author: string, patch: Partial<TextObj>): TextObj {
  return {
    id: uid(),
    page: page.id,
    created: Date.now(),
    author,
    opacity: 1,
    type: 'text',
    x: 0,
    y: 0,
    text: '',
    font: 'sans',
    size: 12,
    bold: false,
    italic: false,
    color: '#1a1a1a',
    ...patch,
  };
}

/** Where a box of text goes to sit upright at a position of the page as shown (turned and cropped). */
function place(p: PageItem, pos: Position, margin: { x: number; y: number }, box: { w: number; h: number }): Pick<TextObj, 'x' | 'y' | 'rotate'> {
  const f = pageFrame(p, 1);
  const cx = f.dx + (pos[1] === 'l' ? margin.x + box.w / 2 : pos[1] === 'r' ? f.w - margin.x - box.w / 2 : f.w / 2);
  const cy = f.dy + (pos[0] === 't' ? margin.y : f.h - margin.y);
  const at = displayToPage(p, 1, { x: cx, y: cy });
  return { x: at.x - box.w / 2, y: at.y - box.h / 2, ...(p.rotation ? { rotate: (360 - p.rotation) % 360 } : {}) };
}

/* ------------------------------------------------------------------ */
/* Watermark                                                           */
/* ------------------------------------------------------------------ */

export interface WatermarkOptions {
  text: string;
  font: FontFamily;
  size: number;
  bold: boolean;
  color: string;
  opacity: number;
  /** Clockwise degrees. */
  angle: number;
}

export const WATERMARK: WatermarkOptions = { text: 'CONFIDENTIAL', font: 'sans', size: 64, bold: true, color: '#868e96', opacity: 0.3, angle: -45 };

/** The watermark across the middle of each page. */
export async function watermarkObjects(pages: PageItem[], o: WatermarkOptions, author: string): Promise<TextObj[]> {
  const { text, font, size, bold, color, opacity } = o;
  if (!text.trim() || !pages.length) return [];
  await loadFontsFor([{ text, font, bold, italic: false }]);
  const box = measureText({ text, font, size, bold, italic: false });
  return pages.map((p) => textObj(p, author, { text, font, size, bold, color, opacity, rotate: o.angle, x: (p.w - box.w) / 2, y: (p.h - box.h) / 2 }));
}

/* ------------------------------------------------------------------ */
/* Page numbers, headers and footers                                    */
/* ------------------------------------------------------------------ */

export interface PageNumberOptions {
  /** Text with {n}, {total}, {date} and {file} filled in on each page. */
  format: string;
  pos: Position;
  start: number;
  size: number;
  margin: number;
  color: string;
  skipFirst: boolean;
}

export const PAGE_NUMBERS: PageNumberOptions = { format: 'Page {n} of {total}', pos: 'bc', start: 1, size: 10, margin: 30, color: '#495057', skipFirst: false };

export const PAGE_NUMBER_FORMATS = ['{n}', 'Page {n}', 'Page {n} of {total}', '{n} / {total}', '- {n} -'];

export function pageNumberText(format: string, n: number, total: number, fileName: string) {
  return format
    .replace(/\{n\}/g, String(n))
    .replace(/\{total\}/g, String(total))
    .replace(/\{date\}/g, new Date().toLocaleDateString())
    .replace(/\{file\}/g, baseName(fileName));
}

/** Numbers `pages`, counting by their place in the whole document (`all`). */
export async function pageNumberObjects(all: PageItem[], pages: PageItem[], o: PageNumberOptions, fileName: string, author: string): Promise<TextObj[]> {
  if (!o.format.trim()) return [];
  const index = new Map(all.map((p, i) => [p.id, i]));
  const total = all.length + o.start - 1;
  const texts = pages
    .filter((p) => !(o.skipFirst && index.get(p.id) === 0))
    .map((p) => ({ p, text: pageNumberText(o.format, index.get(p.id)! + o.start, total, fileName) }));
  return marginText(texts, o, author);
}

async function marginText(texts: { p: PageItem; text: string }[], o: { pos: Position; size: number; margin: number; color: string }, author: string) {
  const style = { font: 'sans' as const, bold: false, italic: false };
  await loadFontsFor(texts.map(({ text }) => ({ text, ...style })));
  return texts.map(({ p, text }) => {
    // On a page too small for it (a little picture, say), text gives up margin first, then size, but stays on the page.
    const f = pageFrame(p, 1);
    let size = o.size;
    let box = measureText({ text, size, ...style });
    const room = Math.max(1, f.w - 4);
    if (box.w > room) {
      size *= room / box.w;
      box = measureText({ text, size, ...style });
    }
    const margin = { x: Math.max(0, Math.min(o.margin, (f.w - box.w) / 2)), y: Math.min(o.margin, f.h / 2) };
    return textObj(p, author, { text, size, color: o.color, ...place(p, o.pos, margin, box) });
  });
}

/* ------------------------------------------------------------------ */
/* Bates numbers                                                        */
/* ------------------------------------------------------------------ */

export interface BatesOptions {
  prefix: string;
  /** Numbers are padded with zeros to this many digits. */
  digits: number;
  start: number;
  pos: Position;
  size: number;
  margin: number;
}

export const BATES: BatesOptions = { prefix: '', digits: 6, start: 1, pos: 'br', size: 10, margin: 24 };

export const batesText = (o: Pick<BatesOptions, 'prefix' | 'digits'>, n: number) => o.prefix + String(n).padStart(o.digits, '0');

/** The first and last number `count` pages get, as shown to the user. */
export function batesRange(o: Pick<BatesOptions, 'prefix' | 'digits'>, first: number, count: number) {
  return count > 1 ? `${batesText(o, first)} to ${batesText(o, first + count - 1)}` : batesText(o, first);
}

/** Numbers the pages one after another, starting at `first`. */
export function batesObjects(pages: PageItem[], o: BatesOptions, first: number, author: string): Promise<TextObj[]> {
  return marginText(
    pages.map((p, i) => ({ p, text: batesText(o, first + i) })),
    { ...o, color: '#000000' },
    author,
  );
}

/* The Bates dialog and batch runs both continue where the last numbering ended. */

const LAST = 'folio.bates';

/** The last settings used, starting at the number after the last one given out. */
export function savedBates(): BatesOptions {
  try {
    return cleanBates(JSON.parse(localStorage.getItem(LAST) ?? '{}'));
  } catch {
    return BATES;
  }
}

export function saveBates(o: BatesOptions, next: number) {
  try {
    localStorage.setItem(LAST, JSON.stringify({ ...o, start: next }));
  } catch {
    /* private mode */
  }
}

const within = (v: unknown, lo: number, hi: number, fallback: number) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : fallback);

/** Stored or typed settings, with anything out of range put right. */
export function cleanBates(v: Partial<BatesOptions>): BatesOptions {
  return {
    prefix: typeof v.prefix === 'string' ? v.prefix.slice(0, 40) : BATES.prefix,
    digits: Math.round(within(v.digits, 1, 15, BATES.digits)),
    start: Math.round(within(v.start, 0, 999_999_999_999, BATES.start)),
    pos: POSITIONS.includes(v.pos as Position) ? v.pos! : BATES.pos,
    size: within(v.size, 5, 72, BATES.size),
    margin: within(v.margin, 5, 144, BATES.margin),
  };
}
