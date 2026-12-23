/**
 * Runs a list of steps over many files, one file at a time, with the code the
 * single-document commands use: loadSource opens, convertFiles converts,
 * recognizeScans reads scans, pagemarks makes the text objects, buildPdf
 * writes and convertPdf exports.
 *
 * A file's steps collect what is to change, and the PDF is written once at
 * the end, so nothing is rewritten twice. A file that fails is reported with
 * the reason and the run goes on. "Combine" ends the per-file part: files
 * that got that far become one document, and later steps apply to that.
 */
import type { DocMeta, Obj, PageItem, SourceDoc } from '../../types';
import { assemble } from '../assemble';
import { convertFiles, stem } from '../create';
import type { Envelope } from '../envelope';
import { buildPdf, type ExportOptions } from '../export';
import { ocrKey, ocrWordCount, type OcrPage } from '../ocrModel';
import { batesObjects, batesRange, pageNumberObjects, saveBates, watermarkObjects } from '../pagemarks';
import { loadSource, PasswordCancelled, releaseSource, settleGeometry } from '../pdfjs';
import { REDUCE_PRESETS } from '../reduce';
import { sourceKind } from '../sources';
import { formatBytes, nextTask, readFileBytes, safeFileName } from '../util';
import type { BatchInput, BatchOutput, Saved } from './files';
import { savesPdf, type Step, type StepKind, type StepOf } from './steps';

export type RowStatus = 'waiting' | 'working' | 'done' | 'skipped' | 'failed' | 'cancelled';

/** A line of the progress list: one per file, and one for the combined document. */
export interface Row {
  id: string;
  name: string;
  dir: string;
  status: RowStatus;
  /** What is happening, how it went, or why it failed. */
  detail: string;
  /** How far along, 0 to 1. */
  progress: number;
  saved: Saved[];
  notes: string[];
}

export const COMBINED = 'combined';

const row = (id: string, name: string, dir = ''): Row => ({ id, name, dir, status: 'waiting', detail: '', progress: 0, saved: [], notes: [] });

export function startingRows(inputs: BatchInput[], steps: Step[]): Row[] {
  const combine = steps.find((s) => s.kind === 'combine');
  return [...inputs.map((f) => row(f.id, f.name, f.dir)), ...(combine ? [row(COMBINED, `${safeFileName(combine.name, 'Combined')}.pdf`)] : [])];
}

class Cancelled extends Error {}

/** Cancels a run: at once while waiting for something slow, otherwise at the next progress report. */
export class StopSignal {
  cancelled = false;
  private reject!: (e: Error) => void;
  /** Rejects when the run is cancelled. */
  readonly stopped = new Promise<never>((_, reject) => (this.reject = reject));

  constructor() {
    this.stopped.catch(() => {});
  }

  stop() {
    this.cancelled = true;
    this.reject(new Cancelled());
  }

  check() {
    if (this.cancelled) throw new Cancelled();
  }
}

/** A failure whose message is already written for the user. */
class FileProblem extends Error {}
/** A file there is nothing to do for, and why. */
class NothingToDo extends Error {}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** Why a file failed, in the user's terms. */
export function explain(e: unknown): string {
  const text = String((e as Error)?.message ?? e).replace(/^Error:\s*/, '');
  if (e instanceof FileProblem) return text;
  if (e instanceof PasswordCancelled) return 'Protected with a password. Open it in Folio and save a copy without one, then try that.';
  return text || 'Something went wrong';
}

/* ------------------------------------------------------------------ */
/* One document on its way through the steps                           */
/* ------------------------------------------------------------------ */

interface Work {
  /** File name without extension, for the results. */
  stem: string;
  dir: string;
  docs: Record<string, SourceDoc>;
  pages: PageItem[];
  meta: DocMeta;
  envelope: Envelope | null;
  objects: Obj[];
  ocr: Record<string, OcrPage>;
  /** The PDF as it came in, saved as it is when no step changes it; null once files are combined. */
  original: Uint8Array | null;
  /** The file had a password or restrictions, which a rewritten copy doesn't. */
  protected: boolean;
}

interface Context {
  stop: StopSignal;
  author: string;
  notes: string[];
  /** Results to save once every step has worked. */
  results: { ext: string; bytes: Uint8Array }[];
  /** The next number of each Bates step. */
  bates: Map<string, number>;
  /** Reports progress, and ends the file's run if the user cancelled. */
  say: (detail: string, within?: number) => void;
}

const changed = (w: Work) => !w.original || w.objects.length > 0 || Object.keys(w.ocr).length > 0;

function build(w: Work, opts: ExportOptions, ctx: Context) {
  return buildPdf({ docs: w.docs, pages: w.pages, objects: w.objects, meta: w.meta, ocr: w.ocr, envelope: w.envelope, outline: null }, { ...opts, onProgress: (t) => ctx.say(t) });
}

/** A file whose end is missing was cut off; pdf.js then shows whatever pages it can find. */
function cutOff(bytes: Uint8Array) {
  const tail = new TextDecoder('latin1').decode(bytes.subarray(Math.max(0, bytes.length - 2048)));
  return !/startxref\s+\d+/.test(tail);
}

async function openFile(input: BatchInput, steps: Step[], ctx: Context): Promise<Work> {
  const convert = steps.find((s) => s.kind === 'convert');
  const kind = sourceKind({ name: input.name, type: '' });
  if (!kind) throw new NothingToDo('Folio can’t work with this kind of file');
  if (kind !== 'pdf' && !convert) throw new NothingToDo('Not a PDF. Add the Convert to PDF step to include it.');
  if (kind === 'pdf' && steps.every((s) => s.kind === 'convert')) throw new NothingToDo('Already a PDF');

  let file: File;
  try {
    file = await input.read();
  } catch (e) {
    throw new FileProblem(`Couldn’t be read: ${explain(e)}`);
  }
  if (!file.size) throw new FileProblem('The file is empty');
  if (kind !== 'pdf') {
    const { parts, failed } = await Promise.race([convertFiles([file], convert!, (t) => ctx.say(t)), ctx.stop.stopped]);
    ctx.stop.check();
    if (failed.length || !parts.length) throw new FileProblem(failed[0]?.error ?? 'It has nothing to put on a page');
    file = parts[0].file;
  }
  const original = await readFileBytes(file);
  // A password prompt would stop the run until someone answers it.
  const loaded = await loadSource(original, file.name, async () => null).catch((e) => {
    if (e instanceof PasswordCancelled) throw e;
    console.warn('Batch:', e);
    throw new FileProblem('Damaged, or not really a PDF');
  });
  if (kind === 'pdf' && cutOff(original)) ctx.notes.push('The file looks damaged (its end is missing). Check that all its pages are there.');
  const info = (await loaded.doc.pdf.getMetadata().catch(() => null))?.info as { EncryptFilterName?: string | null } | undefined;
  return { ...(await assemble([loaded])), stem: stem(input.name), dir: input.dir, objects: [], ocr: {}, original, protected: !!info?.EncryptFilterName };
}

async function apply(step: Step, w: Work, ctx: Context) {
  switch (step.kind) {
    case 'ocr': {
      ctx.say('Looking for scanned pages…');
      const { recognizeScans } = await import('../ocr');
      const found = await recognizeScans(w.docs, w.pages.filter((p) => !w.ocr[ocrKey(p)]), ctx.stop.stopped, (done, total, p) =>
        ctx.say(`Recognizing text: page ${done + 1} of ${total}…`, (done + p) / total),
      );
      const pages = Object.values(found);
      if (!pages.length) ctx.notes.push('No scanned pages');
      else ctx.notes.push(`Recognized ${plural(pages.reduce((n, p) => n + ocrWordCount(p), 0), 'word')} on ${plural(pages.length, 'page')}`);
      w.ocr = { ...w.ocr, ...found };
      return;
    }
    case 'watermark':
      ctx.say('Adding the watermark…');
      w.objects = [...w.objects, ...(await watermarkObjects(w.pages, step.options, ctx.author))];
      return;
    case 'pageNumbers':
      ctx.say('Numbering pages…');
      w.objects = [...w.objects, ...(await pageNumberObjects(w.pages, w.pages, step.options, w.stem, ctx.author))];
      return;
    case 'bates': {
      ctx.say('Adding Bates numbers…');
      const first = ctx.bates.get(step.id) ?? step.options.start;
      w.objects = [...w.objects, ...(await batesObjects(w.pages, step.options, first, ctx.author))];
      ctx.bates.set(step.id, first + w.pages.length);
      ctx.notes.push(batesRange(step.options, first, w.pages.length));
      return;
    }
    case 'export': {
      ctx.say('Preparing the document…');
      const res = await build(w, { flattenForms: true }, ctx);
      const { convertPdf } = await import('../office');
      const out = await convertPdf(res.bytes, { format: step.format, meta: w.meta, onProgress: (t) => ctx.say(t), cancelled: () => ctx.stop.cancelled });
      ctx.notes.push(...out.notes);
      ctx.results.push({ ext: step.format, bytes: await readFileBytes(out.blob) });
      return;
    }
    // Conversion happens on opening; the rest when the PDF is written.
    case 'convert':
    case 'combine':
    case 'reduce':
    case 'password':
  }
}

async function writePdf(w: Work, steps: Step[], ctx: Context) {
  const reduce = steps.find((s): s is StepOf<'reduce'> => s.kind === 'reduce');
  const password = steps.find((s): s is StepOf<'password'> => s.kind === 'password');
  const before = Object.values(w.docs).reduce((n, d) => n + d.bytes.length, 0);
  if (!changed(w) && !reduce && !password) {
    ctx.results.push({ ext: 'pdf', bytes: w.original! });
    return;
  }
  const preset = reduce && REDUCE_PRESETS.find((p) => p.id === reduce.preset)!;
  ctx.say('Writing the PDF…');
  const res = await build(w, { reduce: preset && { dpi: preset.dpi, quality: preset.quality }, userPassword: password?.password }, ctx);
  if (!changed(w) && !password && res.bytes.length >= before) {
    ctx.notes.push(`Already compact at ${formatBytes(before)}, so it was copied as it is`);
    ctx.results.push({ ext: 'pdf', bytes: w.original! });
    return;
  }
  const saved = Math.round((1 - res.bytes.length / before) * 100);
  if (reduce) ctx.notes.push(`${formatBytes(before)} → ${formatBytes(res.bytes.length)}${saved >= 1 ? ` (−${saved}%)` : ''}`);
  if (w.protected && !password) ctx.notes.push('The original’s password protection isn’t in the copy');
  ctx.notes.push(...res.warnings);
  ctx.results.push({ ext: 'pdf', bytes: res.bytes });
}

/** Combines documents as File > Combine does: pages in order, the first file's properties. */
async function merge(list: Work[], name: string): Promise<Work> {
  const sources = list.map((w) => ({ doc: Object.values(w.docs)[0], pages: w.pages }));
  return {
    ...(await assemble(sources)),
    stem: safeFileName(name, 'Combined'),
    dir: '',
    objects: list.flatMap((w) => w.objects),
    ocr: Object.assign({}, ...list.map((w) => w.ocr)),
    original: null,
    protected: list.some((w) => w.protected),
  };
}

const release = (w: Work) => Object.values(w.docs).forEach(releaseSource);

/** Goes into a result's name when the original's folder already has a file of that name. */
const DONE_LABEL: Partial<Record<StepKind, string>> = {
  ocr: 'searchable',
  watermark: 'watermarked',
  pageNumbers: 'numbered',
  bates: 'Bates',
  reduce: 'reduced',
  password: 'protected',
};

/* ------------------------------------------------------------------ */
/* The run                                                             */
/* ------------------------------------------------------------------ */

export interface RunHooks {
  stop: StopSignal;
  /** Author noted on the objects steps add. */
  author: string;
  update: (id: string, patch: Partial<Row>) => void;
}

/** Runs the steps over the files. Every outcome is on the files' rows; it throws only if the finished results couldn't be handed over (the ZIP). */
export async function runBatch(inputs: BatchInput[], steps: Step[], out: BatchOutput, hooks: RunHooks): Promise<void> {
  const { stop, update } = hooks;
  const cut = steps.findIndex((s) => s.kind === 'combine');
  const combine = cut >= 0 ? (steps[cut] as StepOf<'combine'>) : null;
  const before = combine ? steps.slice(0, cut) : steps;
  const after = combine ? steps.slice(cut + 1) : [];
  const does = steps.filter((s) => s.kind !== 'convert');
  const label = does.length === 1 ? DONE_LABEL[does[0].kind] : undefined;
  const numbers = new Map(steps.filter((s) => s.kind === 'bates').map((s) => [s.id, s.options.start]));
  const waiting: { input: BatchInput; work: Work }[] = [];

  /** Takes one document through `list`, saving what comes out. The Bates numbers it used count only if it worked. */
  const process = async (id: string, list: Step[], open: (ctx: Context) => Promise<Work>, last: boolean): Promise<Work | null> => {
    await nextTask();
    const slots = list.length + 2;
    let at = 0;
    const ctx: Context = {
      stop,
      author: hooks.author,
      notes: [],
      results: [],
      bates: new Map(numbers),
      say: (detail, within = 0) => {
        stop.check();
        update(id, { detail, progress: Math.min(1, (at + within) / slots) });
      },
    };
    const saved: Saved[] = [];
    let work: Work | null = null;
    const keepNumbers = () => ctx.bates.forEach((n, k) => numbers.set(k, n));
    try {
      stop.check();
      update(id, { status: 'working', detail: 'Opening…' });
      work = await open(ctx);
      if (list.some((s) => s.kind === 'watermark' || s.kind === 'pageNumbers' || s.kind === 'bates')) work.pages = await settleGeometry(work.pages, work.docs);
      for (const step of list) {
        at++;
        stop.check();
        await apply(step, work, ctx);
      }
      at++;
      if (last && savesPdf(steps)) await writePdf(work, steps, ctx);
      for (const r of ctx.results) {
        ctx.say('Saving…');
        try {
          saved.push(await out.save(work.dir, work.stem, r.ext, r.bytes, label));
        } catch (e) {
          throw new FileProblem(`Couldn’t be saved: ${explain(e)}`);
        }
      }
      keepNumbers();
      if (last) {
        update(id, { status: 'done', detail: saved.length ? `Saved ${saved.map((s) => s.name).join(' and ')}` : 'Done', progress: 1, saved, notes: ctx.notes });
        release(work);
      } else update(id, { detail: 'Waiting for the other files', progress: 1, saved, notes: ctx.notes });
      return work;
    } catch (e) {
      if (work) release(work);
      // Numbers already in a saved file aren't given out again.
      if (saved.length) keepNumbers();
      if (stop.cancelled) update(id, { status: 'cancelled', detail: 'Cancelled', saved, notes: [] });
      else if (e instanceof NothingToDo) update(id, { status: 'skipped', detail: e.message });
      else {
        console.warn('Batch:', e);
        update(id, { status: 'failed', detail: explain(e), saved, notes: ctx.notes });
      }
      return null;
    }
  };

  try {
    for (const input of inputs) {
      const work = await process(input.id, before, (ctx) => openFile(input, steps, ctx), !combine);
      if (work && combine) waiting.push({ input, work });
    }
    if (combine) {
      if (!waiting.length) {
        update(COMBINED, stop.cancelled ? { status: 'cancelled', detail: 'Cancelled' } : { status: 'failed', detail: 'None of the files could be used' });
      } else {
        const made = await process(COMBINED, after, () => merge(waiting.map((w) => w.work), combine.name), true);
        let page = 1;
        for (const { input, work } of waiting) {
          const end = page + work.pages.length - 1;
          if (made) update(input.id, { status: 'done', detail: `In the combined PDF, ${page === end ? `page ${page}` : `pages ${page} to ${end}`}` });
          else update(input.id, stop.cancelled ? { status: 'cancelled', detail: 'Cancelled' } : { status: 'failed', detail: 'Not combined' });
          page = end + 1;
        }
      }
    }
  } finally {
    for (const s of steps) if (s.kind === 'bates' && numbers.get(s.id)! > s.options.start) saveBates(s.options, numbers.get(s.id)!);
  }
  await out.finish();
}

/** One line on how a run went. */
export function summary(rows: Row[]): string {
  const files = rows.filter((r) => r.id !== COMBINED);
  const n = (s: RowStatus) => files.filter((r) => r.status === s).length;
  const parts = [`${n('done')} of ${plural(files.length, 'file')} done`];
  if (n('failed')) parts.push(`${n('failed')} failed`);
  if (n('skipped')) parts.push(`${n('skipped')} skipped`);
  if (n('cancelled')) parts.push(`${n('cancelled')} not processed`);
  return parts.join(' · ');
}
