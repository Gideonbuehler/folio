/**
 * Create PDF: images, plain text, Markdown and Office documents (and PDFs,
 * when mixed in) become one new document, in the order given.
 *
 * Images and text are laid out here, on the device. Word, Excel and
 * PowerPoint files go to Microsoft Office or LibreOffice through the desktop
 * app (see office_convert in src-tauri); the browser can't do those.
 */
import type { PDFDocument } from '@cantoo/pdf-lib';
import { actions, insertDocuments, openDocuments, toast } from '../store';
import type { Picked } from './files';
import { isDesktop, officeConvert, officeStatus, type OfficeStatus } from './native';
import { recognizeText } from './ocr';
import { extOf, OFFICE_NAME, officeApp, PAPER, sourceKind, type PageSize, type SourceKind } from './sources';

const { set } = actions;

/** A file's name without its extension, for the PDF made from it. */
export const stem = (name: string) => name.replace(/\.[^./\\]+$/, '') || name;

export interface CreateOptions {
  size: PageSize;
  /** Space around images on paper sizes, in points. */
  margin: number;
  /** Recognize text on scanned pages once the document is open. */
  ocr: boolean;
}

export const DEFAULT_OPTIONS: CreateOptions = { size: 'fit', margin: 36, ocr: false };

/* ------------------------------------------------------------------ */
/* What can be converted, and with what                                 */
/* ------------------------------------------------------------------ */

let status: Promise<OfficeStatus | null> | null = null;

/** Installed Office converters; null in the browser. Checked once per session. */
export function officeAvailability(): Promise<OfficeStatus | null> {
  if (!isDesktop) return Promise.resolve(null);
  status ??= officeStatus().catch((e) => {
    console.warn('Could not check for Office', e);
    return { word: false, excel: false, powerpoint: false, libreoffice: false };
  });
  return status;
}

/** The program a document will be converted with, or why it can't be. */
export function converterFor(name: string, st: OfficeStatus | null): { by: string } | { error: string } {
  const app = officeApp(name);
  if (!app) return { error: 'Not an Office document' };
  if (!st) return { error: 'Converting Word, Excel and PowerPoint files needs the Folio desktop app' };
  if (st[app]) return { by: `Microsoft ${OFFICE_NAME[app]}` };
  if (st.libreoffice) return { by: 'LibreOffice' };
  return { error: `Needs Microsoft ${OFFICE_NAME[app]} or LibreOffice, and neither is installed` };
}

/** A CSV file with nothing to open it in is laid out as plain text instead. */
const csvAsText = (name: string, st: OfficeStatus | null) => extOf(name) === 'csv' && 'error' in converterFor(name, st);

export interface Planned {
  file: File;
  kind: SourceKind;
  /** How it will be converted ("Microsoft Word", "as text"), or null for PDFs, images and text. */
  by: string | null;
  /** Why it will be left out. */
  error: string | null;
}

export function plan(files: File[], st: OfficeStatus | null): Planned[] {
  return files.map((file) => {
    const kind = sourceKind(file);
    if (!kind) return { file, kind: 'text', by: null, error: 'Folio can’t make a PDF from this kind of file' };
    if (kind !== 'office') return { file, kind, by: null, error: null };
    if (csvAsText(file.name, st)) return { file, kind: 'text', by: 'as text', error: null };
    const c = converterFor(file.name, st);
    return 'by' in c ? { file, kind, by: c.by, error: null } : { file, kind, by: null, error: c.error };
  });
}

/* ------------------------------------------------------------------ */
/* Starting                                                             */
/* ------------------------------------------------------------------ */

/**
 * Starts Create PDF for these files. Several files, or any image, open the
 * dialog (order, page size); a single document or text file converts at once.
 */
export async function startCreate(files: File[]) {
  const known = files.filter((f) => sourceKind(f));
  const unknown = files.filter((f) => !sourceKind(f));
  if (unknown.length) toast(`Folio can’t make a PDF from ${unknown.map((f) => f.name).join(', ')}`, 'error');
  if (!known.length) return;
  if (known.every((f) => sourceKind(f) === 'pdf')) {
    await openDocuments(known.map((file) => ({ file, handle: null })));
    return;
  }
  if (known.length > 1 || known.some((f) => sourceKind(f) === 'image')) {
    set({ dialog: { kind: 'createPdf', files: known } });
    return;
  }
  const [p] = plan(known, await officeAvailability());
  if (p.error) {
    toast(`${p.file.name}: ${p.error}`, 'error');
    return;
  }
  await createPdf(known, DEFAULT_OPTIONS);
}

/* ------------------------------------------------------------------ */
/* Converting                                                           */
/* ------------------------------------------------------------------ */

/** Paper for text pages: Letter where it's the norm, A4 elsewhere. */
export function defaultPaper(): [number, number] {
  try {
    const region = new Intl.Locale(navigator.language).maximize().region ?? '';
    return ['US', 'CA', 'MX', 'PH', 'CL', 'CO', 'VE', 'GT', 'CR', 'PA', 'DO', 'PR', 'SV', 'NI'].includes(region) ? PAPER.letter : PAPER.a4;
  } catch {
    return PAPER.letter;
  }
}

const errorText = (e: unknown) => String((e as Error)?.message ?? e).replace(/^Error:\s*/, '');

export interface Unconverted {
  name: string;
  error: string;
}

/**
 * Converts the files, in order, into PDF parts: consecutive images and text
 * share one generated PDF; PDFs and Office output are parts of their own.
 */
export async function convertFiles(
  files: File[],
  opts: Omit<CreateOptions, 'ocr'>,
  onProgress: (text: string) => void = (busy) => set({ busy }),
): Promise<{ parts: Picked[]; failed: Unconverted[] }> {
  const st = await officeAvailability();
  const planned = plan(files, st);
  const parts: Picked[] = [];
  const failed: Unconverted[] = [];
  let doc: PDFDocument | null = null;
  let docName = '';
  const paper = opts.size === 'fit' ? defaultPaper() : PAPER[opts.size];

  const flush = async () => {
    if (!doc) return;
    if (doc.getPageCount()) {
      const bytes = await doc.save();
      parts.push({ file: new File([bytes as BlobPart], docName, { type: 'application/pdf' }), handle: null });
    }
    doc = null;
  };
  const generated = async (name: string) => {
    if (!doc) {
      const { PDFDocument } = await import('@cantoo/pdf-lib');
      doc = await PDFDocument.create();
      docName = `${stem(name)}.pdf`;
    }
    return doc;
  };

  for (const [k, p] of planned.entries()) {
    const step = planned.length > 1 ? ` (${k + 1} of ${planned.length})` : '';
    if (p.error) {
      failed.push({ name: p.file.name, error: p.error });
      continue;
    }
    try {
      switch (p.kind) {
        case 'pdf':
          await flush();
          parts.push({ file: p.file, handle: null });
          break;
        case 'image': {
          onProgress(`Adding ${p.file.name}${step}…`);
          const d = await generated(p.file.name);
          const { addImagePages } = await import('./imagepdf');
          await addImagePages(d, p.file, opts);
          break;
        }
        case 'text':
        case 'markdown': {
          onProgress(`Laying out ${p.file.name}${step}…`);
          const d = await generated(p.file.name);
          const { addTextPages, readText } = await import('./textpdf');
          await addTextPages(d, await readText(p.file), { markdown: p.kind === 'markdown', paper });
          break;
        }
        case 'office': {
          await flush();
          onProgress(`Converting ${p.file.name} with ${p.by}${step}…`);
          const bytes = await officeConvert(p.file);
          parts.push({ file: new File([bytes as BlobPart], `${stem(p.file.name)}.pdf`, { type: 'application/pdf' }), handle: null });
          break;
        }
      }
    } catch (e) {
      console.error(e);
      failed.push({ name: p.file.name, error: errorText(e) });
    }
  }
  await flush();
  return { parts, failed };
}

function reportFailures(failed: Unconverted[], made: boolean) {
  if (!failed.length) return;
  const lead = made ? (failed.length === 1 ? 'One file was left out. ' : `${failed.length} files were left out. `) : '';
  toast(lead + failed.map((f) => `${f.name}: ${f.error}`).join(' · '), 'error');
}

/** Creates the new document in its own tab. Returns the tab's id. */
export async function createPdf(files: File[], opts: CreateOptions): Promise<string | null> {
  set({ busy: 'Creating PDF…' });
  let result: Awaited<ReturnType<typeof convertFiles>>;
  try {
    result = await convertFiles(files, opts);
  } finally {
    set({ busy: null });
  }
  const { parts, failed } = result;
  if (!parts.length) {
    reportFailures(failed, false);
    return null;
  }
  const id = await openDocuments(parts);
  if (id) {
    const usable = files.filter((f) => sourceKind(f));
    // A new document isn't saved anywhere yet.
    set({ fileName: usable.length === 1 ? `${stem(usable[0].name)}.pdf` : 'Combined.pdf', dirty: true });
    if (opts.ocr) void recognizeText();
  }
  reportFailures(failed, !!id);
  return id;
}

/** Converts non-PDF files and inserts their pages at `at` in the open document. */
export async function insertConverted(files: File[], at: number) {
  set({ busy: 'Converting…' });
  let result: Awaited<ReturnType<typeof convertFiles>>;
  try {
    result = await convertFiles(files, DEFAULT_OPTIONS);
  } finally {
    set({ busy: null });
  }
  if (result.parts.length) await insertDocuments(result.parts, at);
  reportFailures(result.failed, result.parts.length > 0);
}
