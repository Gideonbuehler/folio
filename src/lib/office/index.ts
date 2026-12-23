/**
 * Export to Word, Excel and PowerPoint, entirely on this device. It reads the
 * document as saving would write it (buildPdf output), so Edit-mode changes,
 * added objects, filled forms and recognized text are all included. Loaded
 * only when an export starts; each format loads its own library.
 */
import type { PDFDocumentProxy } from 'pdfjs-dist';
import type { DocMeta } from '../../types';
import { docParams, pdfjs } from '../pdfjs';
import { canvasBytes, extractPage } from './extract';
import { bodySize, layoutPage, markHeadings, type PageModel } from './layout';
import type { SlideImage } from './pptx';
import type { TextRun } from '../content';

export type OfficeFormat = 'docx' | 'xlsx' | 'pptx';

export interface ConvertOptions {
  format: OfficeFormat;
  meta: DocMeta;
  onProgress?: (text: string) => void;
  /** Checked between pages; true stops the conversion. */
  cancelled?: () => boolean;
}

export interface ConvertResult {
  blob: Blob;
  /** Things the user should know about the result. */
  notes: string[];
  pages: PageModel[];
}

export class ConversionCancelled extends Error {
  constructor() {
    super('Export cancelled');
  }
}

/** Lets the page update between pages. Unlike a timer, a message isn't slowed to one a second while the window is minimized. */
const nextFrame = () =>
  new Promise<void>((r) => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => {
      port1.close();
      r();
    };
    port2.postMessage(null);
  });
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

async function readPages(pdf: PDFDocumentProxy, opts: ConvertOptions): Promise<PageModel[]> {
  const pages: PageModel[] = [];
  for (let i = 1; i <= pdf.numPages; i++) {
    if (opts.cancelled?.()) throw new ConversionCancelled();
    opts.onProgress?.(pdf.numPages > 1 ? `Reading page ${i} of ${pdf.numPages}…` : 'Reading the page…');
    const page = await pdf.getPage(i);
    const raw = await extractPage(page, { pictures: opts.format === 'docx', reflow: opts.format !== 'pptx' });
    pages.push(layoutPage(raw));
    page.cleanup();
    await nextFrame();
  }
  markHeadings(pages);
  return pages;
}

function encodeCanvas(canvas: HTMLCanvasElement): SlideImage | null {
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  const { width: w, height: h } = canvas;
  const data = ctx.getImageData(0, 0, w, h).data;
  let blank = true;
  for (let q = 0; q < data.length; q += 4 * 7) {
    if (data[q] < 248 || data[q + 1] < 248 || data[q + 2] < 248) {
      blank = false;
      break;
    }
  }
  if (blank) return null;
  const png = canvasBytes(canvas, 'image/png');
  if (png.length < 400_000) return { bytes: png, type: 'png' };
  const jpg = canvasBytes(canvas, 'image/jpeg', 0.85);
  return jpg.length < png.length ? { bytes: jpg, type: 'jpg' } : { bytes: png, type: 'png' };
}

/** Text that reads left to right on the page as shown; the rest stays in the slide's background. */
function readsAcross(run: TextRun, rotate: number): boolean {
  const dx = run.quad[1].x - run.quad[0].x;
  const dy = run.quad[1].y - run.quad[0].y;
  const [along, off] = rotate === 90 ? [dy, dx] : rotate === 180 ? [-dx, dy] : rotate === 270 ? [-dy, dx] : [dx, dy];
  return along > 0 && Math.abs(off) <= along * 0.05;
}

/** Every page drawn without its text, for slide backgrounds. */
async function textlessPages(bytes: Uint8Array, opts: ConvertOptions): Promise<(SlideImage | null)[]> {
  const [{ PDFDocument }, { analyzePage, ContentEdits, silenceRun }] = await Promise.all([import('@cantoo/pdf-lib'), import('../content')]);
  const doc = await PDFDocument.load(bytes, { updateMetadata: false });
  for (const page of doc.getPages()) {
    const a = analyzePage(page);
    if (!a?.runs.length) continue;
    const edits = new ContentEdits(page);
    const rotate = ((page.getRotation().angle % 360) + 360) % 360;
    for (const run of a.runs) if (readsAcross(run, rotate)) edits.set(run.node, run.index, silenceRun(run.node.ops[run.index], run));
    edits.commit();
  }
  const pdf = await pdfjs.getDocument(docParams(await doc.save())).promise;
  const out: (SlideImage | null)[] = [];
  try {
    for (let i = 1; i <= pdf.numPages; i++) {
      if (opts.cancelled?.()) throw new ConversionCancelled();
      opts.onProgress?.(`Drawing slide ${i} of ${pdf.numPages}…`);
      const page = await pdf.getPage(i);
      const vp = page.getViewport({ scale: 2 });
      const canvas = document.createElement('canvas');
      canvas.width = Math.floor(vp.width);
      canvas.height = Math.floor(vp.height);
      await page.render({ canvas, viewport: vp, intent: 'print' }).promise;
      out.push(encodeCanvas(canvas));
      canvas.width = canvas.height = 0;
      page.cleanup();
      await nextFrame();
    }
  } finally {
    void pdf.loadingTask.destroy();
  }
  return out;
}

/** Converts PDF bytes to an Office document. */
export async function convertPdf(bytes: Uint8Array, opts: ConvertOptions): Promise<ConvertResult> {
  const notes: string[] = [];
  // pdf.js takes the buffer it's given; PowerPoint export needs the bytes again.
  const pdf = await pdfjs.getDocument(docParams(bytes.slice())).promise;
  let pages: PageModel[];
  try {
    pages = await readPages(pdf, opts);
  } finally {
    void pdf.loadingTask.destroy();
  }
  const pictureOnly = pages.filter((p) => !p.bands.length && p.backgrounds.length).length;
  let blob: Blob;
  if (opts.format === 'docx') {
    opts.onProgress?.('Writing the Word document…');
    const { writeDocx } = await import('./docx');
    blob = await writeDocx(pages, opts.meta);
    const sideways = pages.flatMap((p, i) => (p.sideways ? [i + 1] : []));
    if (sideways.length) notes.push(`Sideways text on page ${sideways.join(', ')} was left out.`);
    if (pictureOnly) notes.push(`${plural(pictureOnly, 'page')} had no text and became pictures. Recognize text on scans first to get editable text.`);
  } else if (opts.format === 'xlsx') {
    opts.onProgress?.('Writing the workbook…');
    const { writeXlsx } = await import('./xlsx');
    const font = mostCommonFont(pages);
    const res = await writeXlsx(pages, { family: font, size: bodySize(pages) });
    blob = res.blob;
    if (!res.tables) notes.push('No tables were found, so each page’s text is on a sheet of its own.');
  } else {
    const backgrounds = await textlessPages(bytes, opts);
    opts.onProgress?.('Writing the presentation…');
    const { writePptx } = await import('./pptx');
    blob = await writePptx(pages, backgrounds, opts.meta);
    if (pages.some((p) => Math.abs(p.w - pages[0].w) > 1 || Math.abs(p.h - pages[0].h) > 1))
      notes.push('Pages of a different size were scaled to fit the slides.');
  }
  return { blob, notes, pages };
}

function mostCommonFont(pages: PageModel[]): string {
  const n = new Map<string, number>();
  for (const p of pages)
    for (const b of p.bands) for (const c of b.columns) for (const bl of c.blocks) if (bl.kind === 'para') for (const l of bl.lines) for (const s of l.spans) n.set(s.font, (n.get(s.font) ?? 0) + s.text.length);
  return [...n].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 'Calibri';
}

export const MIME: Record<OfficeFormat, string> = {
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};
