/**
 * The batch dialog's state: the files, steps and destination being set up,
 * and the run in progress. Explorer's right-click entries end up here too.
 */
import { create } from 'zustand';
import { actions, toast, useStore } from '../../store';
import { openPaths } from '../commands';
import type { ExplorerAction } from '../native';
import { sourceKind, type SourceKind } from '../sources';
import { folderOf, inputsFromPaths, outputTo, pickDestination, sortInputs, type BatchInput, type Destination } from './files';
import { runBatch, startingRows, StopSignal, type Row } from './run';
import { addStep, arrange, continueNumbers, missing, newStep, type Step } from './steps';

export interface BatchState {
  phase: 'setup' | 'running' | 'done';
  title: string;
  /** The Explorer entry that opened the dialog; more files from it join the list. */
  from: ExplorerAction | null;
  files: BatchInput[];
  steps: Step[];
  dest: Destination | null;
  rows: Row[];
  stopping: boolean;
}

const EMPTY: BatchState = { phase: 'setup', title: 'Batch actions', from: null, files: [], steps: [], dest: null, rows: [], stopping: false };

export const useBatch = create<BatchState>(() => EMPTY);
const { getState: get, setState: set } = useBatch;

export const batchRunning = () => get().phase === 'running';

/** Opens the dialog; without anything given, with the steps (and files not run yet) from last time still there. */
export function openBatch(patch?: Partial<BatchState>) {
  if (batchRunning()) return;
  if (patch) set({ ...EMPTY, ...patch });
  else set({ phase: 'setup', title: EMPTY.title, from: null, rows: [], stopping: false });
  actions.set({ dialog: { kind: 'batch' } });
}

/** Closes the dialog. Not while it's running: Cancel comes first. After a run the files are dealt with; the steps stay for the next ones. */
export function closeBatch() {
  if (batchRunning()) return;
  if (get().phase === 'done') set((s) => ({ files: [], steps: continueNumbers(s.steps) }));
  // Passwords stay in memory no longer than the dialog.
  set((s) => ({ steps: s.steps.map((x) => (x.kind === 'password' ? { ...x, password: '' } : x)) }));
  actions.set({ dialog: null });
}

const kindOf = (f: { name: string }): SourceKind | null => sourceKind({ name: f.name, type: '' });

export function addFiles(files: BatchInput[]) {
  set((s) => {
    // The same file twice is a mistake, not a request to do it twice.
    const known = new Set(s.files.map((f) => f.path?.toLowerCase()).filter(Boolean));
    return { files: [...s.files, ...files.filter((f) => !f.path || !known.has(f.path.toLowerCase()))] };
  });
}

/** Files that will be left out because no step turns them into PDFs. */
export const needConverting = (s: Pick<BatchState, 'files' | 'steps'>) =>
  s.steps.some((x) => x.kind === 'convert') ? 0 : s.files.filter((f) => (kindOf(f) ?? 'pdf') !== 'pdf').length;

/** Why the run can't start yet; null when it can. */
export function notReady(s: Pick<BatchState, 'files' | 'steps'>): string | null {
  if (!s.files.length) return 'Add files to start';
  if (!s.steps.length) return 'Add at least one step';
  for (const step of s.steps) {
    const m = missing(step);
    if (m) return m;
  }
  return null;
}

let signal: StopSignal | null = null;

export async function startBatch() {
  const s = get();
  if (s.phase !== 'setup' || notReady(s)) return;
  let dest = s.dest;
  if (!dest) {
    try {
      dest = await pickDestination();
    } catch (e) {
      toast(`Couldn’t use that folder: ${(e as Error).message}`, 'error');
    }
    if (!dest) return;
  }
  const stop = new StopSignal();
  signal = stop;
  set({ phase: 'running', dest, rows: startingRows(s.files, s.steps), stopping: false });
  try {
    await runBatch(s.files, s.steps, outputTo(dest), {
      stop,
      author: actions.get().userName,
      update: (id, patch) => set((st) => ({ rows: st.rows.map((r) => (r.id === id ? { ...r, ...patch } : r)) })),
    });
  } catch (e) {
    console.error(e);
    toast(`The results couldn’t be saved: ${(e as Error).message}`, 'error');
  } finally {
    signal = null;
    set({ phase: 'done', stopping: false });
  }
}

export function stopBatch() {
  if (!signal) return;
  set({ stopping: true });
  signal.stop();
}

/** Back from the results to the files and steps, to change something and run again. */
export const backToSetup = () => set({ phase: 'setup', rows: [] });

/* ------------------------------------------------------------------ */
/* Explorer                                                            */
/* ------------------------------------------------------------------ */

const TITLE: Record<ExplorerAction, string> = { convert: 'Convert to PDF', combine: 'Combine files', reduce: 'Reduce file size' };

/** Explorer starts Folio once per selected file; the files of one click arrive within this time of each other. */
const GATHER_MS = 600;

const gathered = new Map<ExplorerAction, string[]>();
let timer: ReturnType<typeof setTimeout> | undefined;
let waiting = false;

/** What Folio was started with: PDFs to open, or files for one of the right-click entries. */
export function launched(action: 'open' | ExplorerAction, paths: string[]) {
  if (action === 'open') {
    void openPaths(paths);
    return;
  }
  gathered.set(action, [...(gathered.get(action) ?? []), ...paths]);
  clearTimeout(timer);
  timer = setTimeout(() => void showGathered(), GATHER_MS);
}

async function showGathered() {
  const [action] = gathered.keys();
  if (!action) return;
  const s = get();
  const dialog = useStore.getState().dialog;
  if (dialog?.kind === 'batch' && s.phase === 'setup' && s.from === action) {
    const paths = gathered.get(action)!;
    gathered.delete(action);
    addFiles(await inputsFromPaths(paths));
  } else if (dialog) {
    // Something else is being answered or a batch is running: these come up next.
    if (waiting) return;
    waiting = true;
    if (batchRunning()) toast('Folio will show the new files when this batch is finished');
    const off = useStore.subscribe((st) => {
      if (st.dialog) return;
      off();
      waiting = false;
      void showGathered();
    });
    return;
  } else {
    const paths = gathered.get(action)!;
    gathered.delete(action);
    const files = sortInputs(await inputsFromPaths(paths));
    if (files.length) openBatch({ title: TITLE[action], from: action, files, steps: arrange([newStep(action)]), dest: { kind: 'path', path: folderOf(files[0].path!) } });
  }
  if (gathered.size) void showGathered();
}

/** Puts the conversion step in front, for files that aren't PDFs yet. */
export const convertFirst = () => set((s) => ({ steps: addStep(s.steps, newStep('convert')) }));
