/** One page of a PDF as the detector sees it: rendered, with its words. */
import { AnnotationMode, type PDFPageProxy } from 'pdfjs-dist';
import type { Matrix, PageItem, Rect } from '../../types';
import { applyMatrix } from '../geometry';
import type { OcrLine, OcrPage } from '../ocrModel';
import { extractPage } from '../office/extract';
import { findImages } from '../pdfjs';
import { detectFields, type Detected, type Word } from './fields';
import { readMarks, tiltOf } from './raster';

/** Pixels per point: a hairline is still a pixel wide, a check box about 30. */
const SCALE = 3;
const MAX_PIXELS = 16_000_000;

export interface DetectOptions {
  /** Words recognized on a scan that aren't in the file yet. */
  ocr?: OcrPage;
  /** Areas to leave alone, page space. */
  taken?: Rect[];
  /** Field names already in use. */
  names?: Iterable<string>;
}

const lum = (hex: string) => {
  const n = parseInt(hex, 16);
  return (((n >> 16) & 255) * 77 + ((n >> 8) & 255) * 150 + (n & 255) * 29) >> 8;
};

/** A recognized line's font size, from its capitals: check boxes and rules next to them stretch the line itself. */
function lineSize(line: OcrLine): number {
  const rise = line.words.filter((q) => q.text.length > 1 && /^[A-Z][a-z]|[bdfhkl]/.test(q.text)).map((q) => (q.base - q.y) / 0.72);
  rise.sort((a, b) => a - b);
  const mid = rise[rise.length >> 1];
  return mid > 3 ? Math.min(mid, line.size) : line.size;
}

/** The page's own form fields (page space). */
async function widgetRects(page: PDFPageProxy, m: Matrix): Promise<Rect[]> {
  const annots = (await page.getAnnotations({ intent: 'display' }).catch(() => [])) as { subtype?: string; rect?: number[] }[];
  return annots
    .filter((a) => a.subtype === 'Widget' && a.rect?.length === 4)
    .map((a) => {
      const p = applyMatrix(m, a.rect![0], a.rect![1]);
      const q = applyMatrix(m, a.rect![2], a.rect![3]);
      return { x: Math.min(p.x, q.x), y: Math.min(p.y, q.y), w: Math.abs(p.x - q.x), h: Math.abs(p.y - q.y) };
    });
}

export async function detectOnPage(page: PDFPageProxy, opts: DetectOptions = {}): Promise<Detected[]> {
  const unit = page.getViewport({ scale: 1 });
  const m = unit.transform as Matrix;
  const { width: w, height: h } = unit;
  const raw = await extractPage(page, { pictures: false, words: true });

  const images = await findImages(page, { m, w, h } as PageItem, { all: true }).catch(() => []);
  const covered = images.reduce((t, im) => t + Math.max(0, Math.min(im.visible.x + im.visible.w, w) - Math.max(im.visible.x, 0)) * Math.max(0, Math.min(im.visible.y + im.visible.h, h) - Math.max(im.visible.y, 0)), 0);
  const noisy = covered > 0.5 * w * h;

  const words: Word[] = raw.spans.map((s) => ({ text: s.text.trim(), x: s.x, w: s.w, base: s.baseline, size: s.size, bold: s.bold }));
  for (const line of opts.ocr?.lines ?? []) {
    const size = lineSize(line);
    for (const q of line.words) words.push({ text: q.text, x: q.x, w: q.w, base: q.base, size, chars: q.chars });
  }
  // On a scan, lines and boxes come back from recognition as stray punctuation.
  const real = noisy ? words.filter((q) => /[\p{L}\p{N}$€£#%&[\]()]/u.test(q.text)) : words;

  const scale = Math.min(SCALE, Math.sqrt(MAX_PIXELS / (w * h)));
  const viewport = page.getViewport({ scale });
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.ceil(viewport.width));
  canvas.height = Math.max(1, Math.ceil(viewport.height));
  /** The page's marks, seen with the paper turned back by `tilt` radians. */
  const look = async (tilt: number) => {
    // The print intent renders even while the window is hidden.
    const [c, n] = [Math.cos(tilt), Math.sin(tilt)];
    const [cx, cy] = [canvas.width / 2, canvas.height / 2];
    const transform = tilt ? [c, -n, n, c, cx - c * cx - n * cy, cy + n * cx - c * cy] : undefined;
    await page.render({ canvas, viewport, transform, intent: 'print', annotationMode: AnnotationMode.ENABLE }).promise;
    const img = canvas.getContext('2d', { willReadFrequently: true })!.getImageData(0, 0, canvas.width, canvas.height);
    return readMarks({ data: img.data, width: img.width, height: img.height, scale, noisy });
  };
  let marks;
  let tilt = 0;
  try {
    marks = await look(0);
    // A crooked scan is straightened first; the fields are turned back afterwards.
    if (noisy) tilt = tiltOf(marks);
    if (Math.abs(tilt) < 0.0012 || Math.abs(tilt) > 0.12) tilt = 0;
    else marks = await look(tilt);
  } finally {
    canvas.width = canvas.height = 0;
  }
  const turn = (x: number, y: number, by: number) => {
    const [dx, dy] = [x - w / 2, y - h / 2];
    return { x: w / 2 + dx * Math.cos(by) - dy * Math.sin(by), y: h / 2 + dx * Math.sin(by) + dy * Math.cos(by) };
  };
  const turnRect = (r: Rect, by: number): Rect => {
    const p = turn(r.x + r.w / 2, r.y + r.h / 2, by);
    return { x: p.x - r.w / 2, y: p.y - r.h / 2, w: r.w, h: r.h };
  };
  const tints = noisy ? [] : raw.fills.filter((f) => lum(f.color) > 170 && lum(f.color) < 253);
  const taken = [...(await widgetRects(page, m)), ...(opts.taken ?? [])];
  if (!tilt) return detectFields({ w, h, words: real, marks, tints, taken }, opts.names);
  const straight = real.map((q) => {
    const p = turn(q.x, q.base, -tilt);
    return { ...q, x: p.x, base: p.y, chars: q.chars?.map((v) => v + p.x - q.x) };
  });
  return detectFields({ w, h, words: straight, marks, taken: taken.map((r) => turnRect(r, -tilt)) }, opts.names).map((d) => {
    // A level field on a sloping line keeps clear of the line at both ends.
    const slope = d.w > 40 ? Math.min(Math.abs(Math.sin(tilt)) * d.w, d.h - 8) : 0;
    const r = turnRect(d, tilt);
    return slope > 0 ? { ...d, ...r, y: r.y + slope / 2, h: r.h - slope } : { ...d, ...r };
  });
}
