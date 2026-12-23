/**
 * Opening, editing and saving documents through the app's own code, and
 * reading the results back with pdf.js and pdf-lib.
 */
import { createCanvas } from '@napi-rs/canvas';
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFRawStream, PDFRef, PDFStream, decodePDFRawStream, type PDFPage } from '@cantoo/pdf-lib';
import type { PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist';
import type { TextItem } from 'pdfjs-dist/types/src/display/api';
import type { DocMeta, ImageObj, Matrix, Obj, PageItem, Rect, SourceDoc, TextObj } from '../src/types';
import { buildLines, buildParagraphs, docParams, findImages, getText, imagePixels, lineFont, loadSource, pdfjs, textItems, type PageImage, type Paragraph } from '../src/lib/pdfjs';
import { buildPdf, type ExportInput, type ExportOptions } from '../src/lib/export';
import { firstBaseline, LINE_HEIGHT, normalizeSymbols, TEXT_PAD, textWidth, wrapWidth } from '../src/lib/fonts';
import { activeDocFont, loadFontsFor } from '../src/lib/fontdb';
import { docFontFor, prepareDocFonts } from '../src/lib/docfonts';
import { applyMatrix, invertMatrix } from '../src/lib/geometry';
import { streamBytes } from '../src/lib/content';
import { uid } from '../src/lib/util';

export const META: DocMeta = { title: '', author: '', subject: '', keywords: '' };

export interface Opened {
  doc: SourceDoc;
  pages: PageItem[];
}

/** Opens bytes the way the app does (pdf.js, password asked once). */
export async function open(bytes: Uint8Array, password?: string): Promise<Opened> {
  return loadSource(bytes, 'test.pdf', async (retry) => (retry ? null : (password ?? null)));
}

/** Saves the document with these objects on its pages, as File > Save does. */
export function save(o: Opened, objects: Obj[] = [], opts: ExportOptions = {}, extra: Partial<ExportInput> = {}) {
  return buildPdf({ docs: { [o.doc.id]: o.doc }, pages: o.pages, objects, meta: META, ...extra }, opts);
}

const base = (page: string) => ({ id: uid(), page, created: Date.now(), opacity: 1, author: 'Tester' });

/* ------------------------------------------------------------------ */
/* Reading back                                                         */
/* ------------------------------------------------------------------ */

export async function pdfOf(bytes: Uint8Array, password?: string): Promise<PDFDocumentProxy> {
  return pdfjs.getDocument({ ...docParams(bytes.slice()), ...(password !== undefined ? { password } : {}) }).promise;
}

/** Each page's text as pdf.js extracts it. */
export async function pageTexts(bytes: Uint8Array, password?: string): Promise<string[]> {
  const pdf = await pdfOf(bytes, password);
  const out: string[] = [];
  for (let i = 1; i <= pdf.numPages; i++) {
    const tc = await (await pdf.getPage(i)).getTextContent({ disableNormalization: true });
    out.push(textItems(tc).map((t) => t.str + (t.hasEOL ? '\n' : '')).join(''));
  }
  await pdf.loadingTask.destroy();
  return out;
}

/** Text items with their positions (PDF user space). */
export async function textPositions(bytes: Uint8Array, page = 0): Promise<{ str: string; x: number; y: number; w: number }[]> {
  const pdf = await pdfOf(bytes);
  const tc = await (await pdf.getPage(page + 1)).getTextContent({ disableNormalization: true });
  const items = textItems(tc).map((t: TextItem) => ({ str: t.str, x: t.transform[4], y: t.transform[5], w: t.width }));
  await pdf.loadingTask.destroy();
  return items;
}

/** Whitespace-insensitive "does the text contain this". */
export const squash = (s: string) => s.replace(/\s+/g, '');

/** Every stream in the file, decoded where pdf-lib can. */
export async function decodedStreams(bytes: Uint8Array, password?: string): Promise<Uint8Array[]> {
  const doc = await PDFDocument.load(bytes, { updateMetadata: false, ...(password !== undefined ? { password } : {}) });
  const out: Uint8Array[] = [];
  for (const [, obj] of doc.context.enumerateIndirectObjects()) {
    if (!(obj instanceof PDFStream)) continue;
    try {
      out.push(obj instanceof PDFRawStream ? decodePDFRawStream(obj).decode() : (streamBytes(obj) ?? new Uint8Array()));
    } catch {
      if (obj instanceof PDFRawStream) out.push(obj.contents);
    }
  }
  return out;
}

const latin1 = (b: Uint8Array) => Buffer.from(b).toString('latin1');

/** Whether any stream (content, form, font, ToUnicode...) holds these bytes. */
export async function bytesContain(bytes: Uint8Array, needle: string | Uint8Array): Promise<boolean> {
  const n = typeof needle === 'string' ? needle : latin1(needle);
  return (await decodedStreams(bytes)).some((s) => latin1(s).includes(n)) || latin1(bytes).includes(n);
}

/**
 * A fingerprint of everything a page draws: its content and, recursively,
 * the forms, images and fonts it uses. Two pages with equal fingerprints
 * look the same.
 */
export function drawnBytes(page: PDFPage): string {
  const ctx = page.doc.context;
  const seen = new Set<unknown>();
  const parts: string[] = [];
  const contents = page.node.Contents();
  const streams = contents instanceof PDFArray ? contents.asArray().map((r) => ctx.lookup(r)) : [contents];
  for (const s of streams) if (s instanceof PDFStream) parts.push(latin1(streamBytes(s) ?? new Uint8Array()).trim());
  const walk = (res: PDFDict | undefined, depth: number) => {
    if (!res || depth > 8) return;
    for (const key of ['XObject', 'Font']) {
      const d = res.lookupMaybe(PDFName.of(key), PDFDict);
      for (const [name, v] of d?.entries() ?? []) {
        const obj = v instanceof PDFRef ? ctx.lookup(v) : v;
        if (seen.has(obj)) continue;
        seen.add(obj);
        if (obj instanceof PDFStream) {
          let body = '';
          try {
            body = latin1(streamBytes(obj) ?? new Uint8Array());
          } catch {
            body = latin1((obj as PDFRawStream).contents ?? new Uint8Array());
          }
          parts.push(`${key}${name}:${body.length}:${body}`);
          if (obj.dict.get(PDFName.of('Subtype'))?.toString() === '/Form') walk(obj.dict.lookupMaybe(PDFName.of('Resources'), PDFDict), depth + 1);
        } else if (obj instanceof PDFDict) parts.push(`${key}${name}:${obj.get(PDFName.of('BaseFont'))?.toString()}`);
      }
    }
  };
  walk(page.node.Resources(), 0);
  return parts.join('\n');
}

export async function drawnPages(bytes: Uint8Array, password?: string) {
  const doc = await PDFDocument.load(bytes, { updateMetadata: false, ...(password !== undefined ? { password } : {}) });
  return doc.getPages().map(drawnBytes);
}

/** Renders a page with pdf.js; returns a sampler of page-space points. */
export async function render(bytes: Uint8Array, index = 0, scale = 2) {
  const pdf = await pdfOf(bytes);
  const page = await pdf.getPage(index + 1);
  const vp = page.getViewport({ scale });
  const canvas = createCanvas(Math.ceil(vp.width), Math.ceil(vp.height));
  await page.render({ canvas: canvas as unknown as HTMLCanvasElement, viewport: vp }).promise;
  const data = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
  await pdf.loadingTask.destroy();
  return {
    canvas,
    /** RGB at a point in page space (top-left origin, as the page is shown). */
    at(x: number, y: number): [number, number, number] {
      const px = Math.min(canvas.width - 1, Math.max(0, Math.round(x * scale)));
      const py = Math.min(canvas.height - 1, Math.max(0, Math.round(y * scale)));
      const q = (py * canvas.width + px) * 4;
      return [data[q], data[q + 1], data[q + 2]];
    },
  };
}

export const near = (a: readonly number[], b: readonly number[], tol = 40) => a.every((v, i) => Math.abs(v - b[i]) <= tol);

/** Decoded pixels of the images a page draws, with where they are. */
export async function pageImages(bytes: Uint8Array, index = 0) {
  const pdf = await pdfOf(bytes);
  const page = await pdf.getPage(index + 1);
  const vp = page.getViewport({ scale: 1 });
  const item = { w: vp.width, h: vp.height, m: vp.transform as Matrix } as PageItem;
  const found = await findImages(page, item, { all: true });
  const out = [];
  for (const img of found) {
    const data = await decoded(page, img);
    if (!data) continue;
    out.push({ ...img, ...data, pixel: (x: number, y: number) => pixelAt(img, data, x, y) });
  }
  await pdf.loadingTask.destroy();
  return out;
}

interface Decoded {
  width: number;
  height: number;
  data: Uint8Array | Uint8ClampedArray;
  kind: number;
}

async function decoded(page: PDFPageProxy, img: PageImage): Promise<Decoded | null> {
  if (!img.objId) return (img.inline as Decoded) ?? null;
  const store = img.objId.startsWith('g_') ? page.commonObjs : page.objs;
  return new Promise((resolve) => (store as unknown as { get(id: string, cb: (d: unknown) => void): void }).get(img.objId!, (d) => resolve(d as Decoded)));
}

/** RGB of the image pixel shown at a page-space point. */
function pixelAt(img: PageImage, d: Decoded, x: number, y: number): [number, number, number] {
  const u = applyMatrix(invertMatrix(img.unit), x, y);
  const px = Math.min(d.width - 1, Math.max(0, Math.floor(u.x * d.width)));
  const py = Math.min(d.height - 1, Math.max(0, Math.floor((1 - u.y) * d.height)));
  const n = d.kind === 3 ? 4 : d.kind === 2 ? 3 : 1;
  if (n === 1) {
    const bit = (d.data[py * ((d.width + 7) >> 3) + (px >> 3)] >> (7 - (px & 7))) & 1;
    return bit ? [255, 255, 255] : [0, 0, 0];
  }
  const q = (py * d.width + px) * n;
  return [d.data[q], d.data[q + 1], d.data[q + 2]];
}

/* ------------------------------------------------------------------ */
/* Edit mode, as the editor builds its objects (components/Overlay.tsx) */
/* ------------------------------------------------------------------ */

export async function paragraphs(o: Opened, index = 0): Promise<{ pdfPage: PDFPageProxy; paras: Paragraph[] }> {
  const pdfPage = await o.doc.pdf.getPage(index + 1);
  // The editor has rendered the page by now, which loads its fonts (lineFont reads them).
  await pdfPage.getOperatorList();
  const lines = buildLines(await getText(o.doc, index), o.pages[index]);
  return { pdfPage, paras: buildParagraphs(lines) };
}

/**
 * Opens the paragraph containing `match` for editing and replaces its text,
 * like clicking it in Edit mode and typing. Uses the document's own font
 * when Edit mode would (prepareDocFonts), or a bundled match.
 */
export async function editParagraph(o: Opened, index: number, match: string, text: string): Promise<TextObj> {
  const { pdfPage, paras } = await paragraphs(o, index);
  const para = paras.find((p) => p.text.includes(match));
  if (!para) throw new Error(`No paragraph with "${match}" on page ${index + 1}: ${paras.map((p) => JSON.stringify(p.text)).join(', ')}`);
  await prepareDocFonts(o.doc, pdfPage, index, para.lines);
  const first = para.lines[0];
  const f = lineFont(pdfPage, first);
  const whole = normalizeSymbols(para.lines.length > 1 ? para.text : first.text);
  const style = { font: f.font, bold: f.bold, italic: f.italic, embedded: docFontFor(o.doc.id, first.fontName)?.id, text: whole };
  const doc = activeDocFont(style);
  if (!doc) style.embedded = undefined;
  const metric = f.metric || !!doc;
  await loadFontsFor([{ ...style, text }]);
  const size = Math.round(para.size * 10) / 10;
  const pad = Math.max(0.6, size * 0.08);
  const cover = { x: para.x - pad, y: para.y - pad, w: para.w + pad * 2, h: para.h + pad * 2 };
  const multi = para.lines.length > 1;
  const lineHeight = multi ? Math.round(Math.min(2.2, Math.max(0.9, para.lineHeight)) * 1000) / 1000 : LINE_HEIGHT;
  const sized = { ...style, size };
  const lines = para.lines.map((l) => normalizeSymbols(l.text.trim()));
  let hscale = 1;
  if (!metric) {
    const natural = lines.reduce((t, l) => t + textWidth(sized, l), 0);
    const actual = para.lines.reduce((t, l) => t + l.w, 0);
    hscale = natural > 0 ? actual / natural : 1;
    hscale = Math.abs(hscale - 1) < 0.03 ? 1 : Math.round(Math.min(1.25, Math.max(0.75, hscale)) * 1000) / 1000;
  }
  const scaled = { ...sized, hscale: hscale === 1 ? undefined : hscale };
  return {
    ...base(o.pages[index].id),
    type: 'text',
    x: para.x - TEXT_PAD,
    y: para.baseline - firstBaseline(sized, lineHeight),
    ...scaled,
    text,
    color: '#000000',
    lineHeight,
    width: multi ? wrapWidth(scaled, lines, para.w + size * 0.6) : undefined,
    cover: { ...cover, color: '#ffffff' },
  };
}

/** Lifts a page image into a movable object, like clicking it in Edit mode. `pick` chooses among the page's images. */
export async function liftImage(o: Opened, index: number, pick: (img: PageImage) => boolean = () => true): Promise<ImageObj> {
  const pdfPage = await o.doc.pdf.getPage(index + 1);
  const item = o.pages[index];
  const img = (await findImages(pdfPage, item)).find(pick);
  if (!img) throw new Error(`No matching image on page ${index + 1}`);
  if (img.objId) await decoded(pdfPage, img);
  const src = imagePixels(pdfPage, img);
  if (!src) throw new Error('Image pixels unavailable');
  const r = img.rect;
  const v = img.visible;
  const cropped = v.w < r.w - 0.5 || v.h < r.h - 0.5;
  const crop = cropped ? { l: (v.x - r.x) / r.w, t: (v.y - r.y) / r.h, r: (v.x + v.w - r.x) / r.w, b: (v.y + v.h - r.y) / r.h } : undefined;
  return { ...base(item.id), type: 'image', ...r, src, orig: { ...r }, crop, cover: { ...v, color: '#ffffff' } };
}

export function moved<T extends ImageObj>(o: T, dx: number, dy: number, scale = 1): T {
  return { ...o, x: o.x + dx, y: o.y + dy, w: o.w * scale, h: o.h * scale };
}

export function redaction(page: PageItem, r: Rect, color = '#000000'): Obj {
  return { ...base(page.id), type: 'redact', ...r, color };
}

export function whiteout(page: PageItem, r: Rect, erase?: 'text' | 'image'): Obj {
  return { ...base(page.id), type: 'whiteout', ...r, color: '#ffffff', erase };
}

/** A page-space rectangle around a PDF user-space one. */
export function toPage(page: PageItem, r: Rect): Rect {
  const pts = [applyMatrix(page.m, r.x, r.y), applyMatrix(page.m, r.x + r.w, r.y + r.h)];
  const x = Math.min(pts[0].x, pts[1].x);
  const y = Math.min(pts[0].y, pts[1].y);
  return { x, y, w: Math.abs(pts[1].x - pts[0].x), h: Math.abs(pts[1].y - pts[0].y) };
}

/** Page-space box of the text line containing `match`. */
export async function lineBox(o: Opened, index: number, match: string): Promise<Rect & { text: string }> {
  const lines = buildLines(await getText(o.doc, index), o.pages[index]);
  const l = lines.find((x) => x.text.includes(match));
  if (!l) throw new Error(`No line with "${match}": ${lines.map((x) => JSON.stringify(x.text)).join(', ')}`);
  return l;
}

/** Page-space box of `part` within the line containing it (by character share; fine for tests). */
export async function wordBox(o: Opened, index: number, part: string): Promise<Rect> {
  const tc = await getText(o.doc, index);
  const item = o.pages[index];
  for (const it of textItems(tc)) {
    const at = it.str.indexOf(part);
    if (at < 0 || !it.str.length) continue;
    const [a, b, c, d, e, f] = it.transform as number[];
    const size = Math.hypot(c, d);
    // Along the baseline, and up from it, in user space.
    const [dx, dy] = [a / Math.hypot(a, b), b / Math.hypot(a, b)];
    const [ux, uy] = [-dy, dx];
    // Start and end along the baseline, by the share of characters before/through the part.
    const x0 = (it.width * at) / it.str.length;
    const x1 = (it.width * (at + part.length)) / it.str.length;
    const pts = [x0, x1].flatMap((t) => {
      const [x, y] = [e + dx * t, f + dy * t];
      return [applyMatrix(item.m, x + ux * size * 0.85, y + uy * size * 0.85), applyMatrix(item.m, x - ux * size * 0.25, y - uy * size * 0.25)];
    });
    const xs = pts.map((p) => p.x);
    const ys = pts.map((p) => p.y);
    return { x: Math.min(...xs), y: Math.min(...ys), w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys) };
  }
  throw new Error(`"${part}" not found on page ${index + 1}`);
}
