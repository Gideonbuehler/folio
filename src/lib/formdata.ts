/**
 * Form data: exporting the values of the open form, filling it from a CSV or
 * JSON file, and making one filled PDF per row of such a file.
 */
import { zipSync } from 'fflate';
import { actions, toast } from '../store';
import { build, useBusyCancel } from './commands';
import { download, pickFiles } from './files';
import { askConfirm, chooseFolder, isDesktop, pathsExist, writePath } from './native';
import { makeFieldsFillable } from './forms';
import { DataError, fillRow, formTable, readTable, writeCsv, writeJson, type Table } from './formlogic/data';
import { formModel, type FormModel } from './formlogic/model';
import { useSigning } from './signing';
import { baseName } from './util';

const { get, set } = actions;

const stem = () => baseName(get().fileName) || 'Form';
const count = (n: number, what: string) => `${n} ${what}${n === 1 ? '' : 's'}`;

/** The forms of the files whose pages are in the open document. */
export async function openForms(): Promise<FormModel[]> {
  const { docs, pages } = get();
  const used = new Set(pages.map((p) => p.src));
  const models = await Promise.all(Object.values(docs).filter((d) => used.has(d.id)).map((d) => formModel(d.pdf)));
  return models.filter((m): m is FormModel => !!m);
}

/** The open forms, with fields still being designed turned into real ones first. */
async function readyForms(): Promise<FormModel[] | null> {
  if (get().busy) return null;
  if (get().objects.some((o) => o.type === 'field')) await makeFieldsFillable();
  const models = await openForms();
  if (models.some((m) => m.fields.size)) return models;
  toast('This document has no form fields. Tools > Detect form fields can add them.', 'info');
  return null;
}

/** Saves the form's values as a CSV or JSON file. */
export async function exportFormData(kind: 'csv' | 'json') {
  const models = await readyForms();
  if (!models) return;
  const table = formTable(models, kind);
  if (!table.columns.length) return toast('The form has no fields with values to export.', 'info');
  const text = kind === 'csv' ? writeCsv(table) : writeJson(table);
  try {
    if (await download(new Blob([text], { type: kind === 'csv' ? 'text/csv;charset=utf-8' : 'application/json' }), `${stem()}.${kind}`)) toast(`Exported ${count(table.columns.length, 'field')}`, 'success');
  } catch (e) {
    console.error(e);
    toast(`Couldn't export the form data: ${(e as Error).message}`, 'error');
  }
}

/** Asks for a CSV or JSON file and opens the dialog that says where its values go. */
export async function openFormData() {
  // The file first: browsers only open the picker right after a click.
  const [picked] = await pickFiles({ accept: 'data' });
  if (picked) await useFormData(picked.file);
}

export async function useFormData(file: File) {
  try {
    const table = readTable(new Uint8Array(await file.arrayBuffer()), file.name);
    if (await readyForms()) set({ dialog: { kind: 'formData', name: file.name, table } });
  } catch (e) {
    if (!(e instanceof DataError)) console.error(e);
    toast(`${file.name}: ${(e as Error).message}`, 'error');
  }
}

/** Fills the open form with one row. */
export async function fillFromRow(table: Table, row: number, fields: (string | null)[]) {
  const models = await openForms();
  fillRow(models, table.rows[row], fields);
  // The pages show the new values once their form layers are drawn again.
  useSigning.setState((s) => ({ formsVersion: s.formsVersion + 1 }));
  set({ dirty: true });
  const n = fields.filter((f) => f !== null).length;
  toast(`Filled in ${count(n, 'field')}`, 'success');
}

/* ------------------------------------------------------------------ */
/* One PDF per row                                                     */
/* ------------------------------------------------------------------ */

interface Target {
  write(name: string, bytes: Uint8Array): Promise<void>;
  /** Says where the files went; null if they were not kept. */
  finish(): Promise<string | null>;
}

interface Folder {
  name: string;
  getFileHandle(name: string, opts?: { create: boolean }): Promise<{ createWritable(): Promise<{ write(b: unknown): Promise<void>; close(): Promise<void> }> }>;
}

const replaceQuestion = (n: number) => `${n === 1 ? '1 of these files already exists' : `${n} of these files already exist`} in that folder. Replace ${n === 1 ? 'it' : 'them'}?`;

/**
 * Asks where the files go before any is made, so each can be written as soon
 * as it is ready: a folder where that is possible, one ZIP otherwise. Null if
 * the user cancelled.
 */
async function chooseTarget(names: string[]): Promise<Target | null> {
  if (isDesktop) {
    const folder = await chooseFolder();
    if (!folder) return null;
    const sep = folder.includes('\\') ? '\\' : '/';
    const path = (name: string) => `${folder.replace(/[\\/]+$/, '')}${sep}${name}`;
    const there = (await pathsExist(names.map(path))).filter(Boolean).length;
    if (there && !(await askConfirm(replaceQuestion(there), 'Replace'))) return null;
    return { write: (name, bytes) => writePath(path(name), bytes), finish: async () => `to ${folder}` };
  }
  const pick = (window as unknown as { showDirectoryPicker?: (o: unknown) => Promise<Folder> }).showDirectoryPicker;
  if (pick) {
    try {
      const dir = await pick({ mode: 'readwrite', id: 'folio-forms' });
      let there = 0;
      for (const name of names) there += await dir.getFileHandle(name).then(() => 1, () => 0);
      if (there && !(await askConfirm(replaceQuestion(there), 'Replace'))) return null;
      return {
        async write(name, bytes) {
          const w = await (await dir.getFileHandle(name, { create: true })).createWritable();
          await w.write(bytes);
          await w.close();
        },
        finish: async () => `to the folder ${dir.name}`,
      };
    } catch (e) {
      if ((e as Error).name === 'AbortError') return null;
      console.warn('No folder to save into; downloading a ZIP instead', e);
    }
  }
  const files: Record<string, Uint8Array> = {};
  return {
    write: async (name, bytes) => void (files[name] = bytes),
    finish: async () => ((await download(new Blob([zipSync(files, { level: 0 }) as BlobPart], { type: 'application/zip' }), `${stem()} (filled).zip`)) ? 'as a ZIP' : null),
  };
}

/** Makes one PDF per row, named `names`, from the open document. */
export async function fillEachRow(table: Table, fields: (string | null)[], names: string[], flatten: boolean) {
  if (get().busy) return;
  let cancelled = false;
  let done = 0;
  try {
    const target = await chooseTarget(names);
    if (!target) return;
    useBusyCancel.setState({
      cancel: () => {
        cancelled = true;
        set({ busy: 'Stopping…' });
      },
    });
    set({ busy: 'Preparing the form…' });
    const template = await build();
    const { fillForms } = await import('./formlogic/batch');
    for await (const bytes of fillForms(template.bytes, table, fields, flatten)) {
      if (cancelled) break;
      await target.write(names[done], bytes);
      done++;
      if (cancelled) break;
      set({ busy: `Filling form ${Math.min(done + 1, names.length)} of ${names.length}…` });
    }
    // A ZIP that isn't finished is still worth keeping, like the files already in a folder.
    const where = done ? await target.finish() : null;
    if (where) toast(cancelled ? `Stopped. ${count(done, 'PDF')} saved ${where}` : `Saved ${count(done, 'PDF')} ${where}`, cancelled ? 'info' : 'success');
    else if (cancelled) toast('Stopped', 'info');
    for (const w of template.warnings) toast(w, 'info');
  } catch (e) {
    console.error(e);
    toast(`Filling the forms failed${done ? ` after ${count(done, 'PDF')}` : ''}: ${(e as Error).message}`, 'error');
  } finally {
    useBusyCancel.setState({ cancel: null });
    set({ busy: null });
  }
}
