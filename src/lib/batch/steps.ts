/**
 * The steps of a batch run: what each one is set to, the order they may go
 * in, and sets of steps saved under a name (never with a password in them).
 */
import type { OfficeFormat } from '../office';
import { BATES, batesText, cleanBates, PAGE_NUMBERS, POSITION_LABEL, POSITIONS, savedBates, WATERMARK, type BatesOptions, type PageNumberOptions, type WatermarkOptions } from '../pagemarks';
import { REDUCE_PRESETS, type ReducePreset } from '../reduce';
import type { PageSize } from '../sources';
import { uid } from '../util';

export type Step = { id: string } & (
  | { kind: 'convert'; size: PageSize; margin: number }
  | { kind: 'ocr' }
  | { kind: 'watermark'; options: WatermarkOptions }
  | { kind: 'pageNumbers'; options: PageNumberOptions }
  | { kind: 'bates'; options: BatesOptions }
  | { kind: 'reduce'; preset: ReducePreset }
  | { kind: 'combine'; name: string }
  /** Writes an Office file of the document as it is by then; the PDF is saved too if `keepPdf`, or if more steps follow. */
  | { kind: 'export'; format: OfficeFormat; keepPdf: boolean }
  | { kind: 'password'; password: string }
);

export type StepKind = Step['kind'];
export type StepOf<K extends StepKind> = Extract<Step, { kind: K }>;

export const STEP_LABEL: Record<StepKind, string> = {
  convert: 'Convert to PDF',
  ocr: 'Recognize text',
  watermark: 'Add a watermark',
  pageNumbers: 'Add page numbers',
  bates: 'Add Bates numbers',
  reduce: 'Reduce file size',
  combine: 'Combine into one PDF',
  export: 'Export to Office',
  password: 'Set a password',
};

/** In the order the menu offers them. */
export const STEP_KINDS = Object.keys(STEP_LABEL) as StepKind[];

/** Steps that make no sense twice. */
const ONCE: StepKind[] = ['convert', 'ocr', 'reduce', 'combine', 'password'];

export const FORMAT_LABEL: Record<OfficeFormat, string> = { docx: 'Word', xlsx: 'Excel', pptx: 'PowerPoint' };

export const MIN_PASSWORD = 4;

export function newStep(kind: StepKind): Step {
  const id = uid();
  switch (kind) {
    case 'convert':
      return { id, kind, size: 'fit', margin: 36 };
    case 'ocr':
      return { id, kind };
    case 'watermark':
      return { id, kind, options: WATERMARK };
    case 'pageNumbers':
      return { id, kind, options: PAGE_NUMBERS };
    case 'bates':
      return { id, kind, options: savedBates() };
    case 'reduce':
      return { id, kind, preset: 'balanced' };
    case 'combine':
      return { id, kind, name: 'Combined' };
    case 'export':
      return { id, kind, format: 'docx', keepPdf: false };
    case 'password':
      return { id, kind, password: '' };
  }
}

export const canAdd = (steps: Step[], kind: StepKind) => !ONCE.includes(kind) || !steps.some((s) => s.kind === kind);

/** Files become PDFs before anything else can happen to them, and a password goes on last. */
const rank = (s: Step) => (s.kind === 'convert' ? 0 : s.kind === 'password' ? 2 : 1);

export const arrange = (steps: Step[]) => [...steps].sort((a, b) => rank(a) - rank(b));

export const addStep = (steps: Step[], step: Step) => arrange([...steps, step]);

export function canMove(steps: Step[], i: number, d: -1 | 1) {
  const other = steps[i + d];
  return !!other && rank(steps[i]) === 1 && rank(other) === 1;
}

export function moveStep(steps: Step[], i: number, d: -1 | 1) {
  if (!canMove(steps, i, d)) return steps;
  const next = [...steps];
  [next[i], next[i + d]] = [next[i + d], next[i]];
  return next;
}

/** Whether the PDF itself is saved, and not only the Office files made from it. */
export function savesPdf(steps: Step[]) {
  const last = steps.findLastIndex((s) => s.kind === 'export');
  return last < steps.length - 1 || steps.some((s) => s.kind === 'export' && s.keepPdf);
}

/** What a step is set to, in a few words. */
export function describeStep(s: Step): string {
  switch (s.kind) {
    case 'convert':
      return s.size === 'fit' ? 'Images on pages of their own size' : `Images on ${s.size === 'a4' ? 'A4' : 'Letter'} pages`;
    case 'ocr':
      return 'On scanned pages';
    case 'watermark':
      return `“${s.options.text}”`;
    case 'pageNumbers':
      return `${s.options.format} · ${POSITION_LABEL[s.options.pos].toLowerCase()}`;
    case 'bates':
      return `From ${batesText(s.options, s.options.start)} · ${POSITION_LABEL[s.options.pos].toLowerCase()}`;
    case 'reduce':
      return REDUCE_PRESETS.find((p) => p.id === s.preset)!.hint;
    case 'combine':
      return `${s.name}.pdf`;
    case 'export':
      return FORMAT_LABEL[s.format] + (s.keepPdf ? ', and save the PDF' : '');
    case 'password':
      return s.password ? 'Needed to open the PDF' : 'No password typed yet';
  }
}

/** What still has to be filled in before a step can run. */
export function missing(s: Step): string | null {
  if (s.kind === 'watermark' && !s.options.text.trim()) return 'Type the watermark’s text';
  if (s.kind === 'pageNumbers' && !s.options.format.trim()) return 'Type the page number text';
  if (s.kind === 'combine' && !s.name.trim()) return 'Name the combined file';
  if (s.kind === 'password' && s.password.length < MIN_PASSWORD) return `Type a password of at least ${MIN_PASSWORD} characters, twice`;
  return null;
}

/* ------------------------------------------------------------------ */
/* Saved sets of steps                                                 */
/* ------------------------------------------------------------------ */

export interface StepSet {
  name: string;
  steps: Step[];
}

const KEY = 'folio.batchSets';

/** A step as it's stored: without its id, and a password step without the password. */
function stored(s: Step): Record<string, unknown> {
  const { id: _id, ...rest } = s;
  if (rest.kind === 'password') return { kind: 'password' };
  return rest;
}

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {});

/** Known fields of the right type over the defaults. */
function fill<T extends object>(defaults: T, v: unknown): T {
  const from = obj(v);
  return Object.fromEntries(Object.entries(defaults).map(([k, d]) => [k, typeof from[k] === typeof d ? from[k] : d])) as T;
}

/** Reads a stored step; null if this version of Folio doesn't know it. */
function revive(raw: unknown): Step | null {
  const r = obj(raw);
  if (!STEP_KINDS.includes(r.kind as StepKind)) return null;
  const base = newStep(r.kind as StepKind);
  switch (base.kind) {
    case 'watermark':
      return { ...base, options: fill(WATERMARK, r.options) };
    case 'pageNumbers': {
      const options = fill(PAGE_NUMBERS, r.options);
      return { ...base, options: POSITIONS.includes(options.pos) ? options : { ...options, pos: PAGE_NUMBERS.pos } };
    }
    case 'bates':
      return { ...base, options: cleanBates(fill(BATES, r.options)) };
    case 'convert':
      return { ...base, ...(['fit', 'letter', 'a4'].includes(r.size as string) ? { size: r.size as PageSize } : {}), ...(typeof r.margin === 'number' ? { margin: r.margin } : {}) };
    case 'reduce':
      return REDUCE_PRESETS.some((p) => p.id === r.preset) ? { ...base, preset: r.preset as ReducePreset } : base;
    case 'combine':
      return typeof r.name === 'string' ? { ...base, name: r.name } : base;
    case 'export':
      return { ...base, ...(Object.keys(FORMAT_LABEL).includes(r.format as string) ? { format: r.format as OfficeFormat } : {}), keepPdf: r.keepPdf === true };
    default:
      return base;
  }
}

/** For the next run: Bates numbers go on after the last one given out with the same prefix, so none is used twice. */
export function continueNumbers(steps: Step[]): Step[] {
  const last = savedBates();
  return steps.map((s) => (s.kind === 'bates' && s.options.prefix === last.prefix ? { ...s, options: { ...s.options, start: Math.max(s.options.start, last.start) } } : s));
}

export function loadSets(): StepSet[] {
  try {
    const list = JSON.parse(localStorage.getItem(KEY) ?? '[]') as unknown;
    if (!Array.isArray(list)) return [];
    return list.flatMap((raw) => {
      const { name, steps } = obj(raw);
      if (typeof name !== 'string' || !Array.isArray(steps)) return [];
      return [{ name, steps: arrange(steps.map(revive).filter((s) => s !== null)) }];
    });
  } catch {
    return [];
  }
}

const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

function writeSets(sets: StepSet[]) {
  localStorage.setItem(KEY, JSON.stringify(sets.map((s) => ({ name: s.name, steps: s.steps.map(stored) }))));
}

/** Saves the steps under a name, replacing the set that has it. */
export function saveSet(name: string, steps: Step[]): StepSet[] {
  const sets = [...loadSets().filter((s) => !sameName(s.name, name)), { name: name.trim(), steps }].sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
  writeSets(sets);
  return loadSets();
}

export function deleteSet(name: string): StepSet[] {
  writeSets(loadSets().filter((s) => !sameName(s.name, name)));
  return loadSets();
}
