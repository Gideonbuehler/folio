/**
 * Desktop (Tauri) integration. Everything here is a no-op in the browser; the
 * Tauri modules are imported lazily so the web build doesn't depend on them.
 */

import { SOURCE_EXT } from './sources';

export const isDesktop = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;

/** A file on disk, as opposed to a browser FileSystemFileHandle. */
export interface PathRef {
  path: string;
  name: string;
}

export function baseNameOf(path: string) {
  return path.split(/[\\/]/).pop() || path;
}

const core = () => import('@tauri-apps/api/core');
const dialog = () => import('@tauri-apps/plugin-dialog');

export async function readPath(path: string): Promise<File> {
  const { invoke } = await core();
  const buf = await invoke<ArrayBuffer>('read_file', { path });
  const name = baseNameOf(path);
  return new File([buf], name, { type: /\.pdf$/i.test(name) ? 'application/pdf' : guessType(name) });
}

export async function writePath(path: string, bytes: Uint8Array) {
  const { invoke } = await core();
  const hex = [...new TextEncoder().encode(path)].map((b) => b.toString(16).padStart(2, '0')).join('');
  await invoke('write_file', bytes, { headers: { 'x-path': hex } });
}

/** Writes a new file, making its folder if needed. False if the name is taken; nothing is ever written over. */
export async function writeNewPath(path: string, bytes: Uint8Array): Promise<boolean> {
  const { invoke } = await core();
  return invoke<boolean>('write_new_file', bytes, { headers: { 'x-path': hexName(path) } });
}

export interface ListedFile {
  path: string;
  /** Folder below the one that was listed, with forward slashes. */
  dir: string;
  size: number;
}

/** The files among `paths`, and the files in the folders among them (with `subfolders`, in theirs too). */
export async function listFiles(paths: string[], subfolders: boolean): Promise<ListedFile[]> {
  const { invoke } = await core();
  const found = await invoke<[string, string, number][]>('list_files', { paths, subfolders });
  return found.map(([path, dir, size]) => ({ path, dir, size }));
}

/** Shows a file in its folder in Explorer. */
export async function revealPath(path: string) {
  const { revealItemInDir } = await import('@tauri-apps/plugin-opener');
  await revealItemInDir(path);
}

function guessType(name: string) {
  const ext = name.split('.').pop()?.toLowerCase();
  return ext === 'png' ? 'image/png' : ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : ext === 'webp' ? 'image/webp' : ext === 'gif' ? 'image/gif' : '';
}

const FILTERS = {
  pdf: [{ name: 'PDF document', extensions: ['pdf'] }],
  image: [{ name: 'Image', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif'] }],
  data: [{ name: 'CSV or JSON', extensions: ['csv', 'tsv', 'txt', 'json'] }],
  any: [
    { name: 'All supported files', extensions: Object.values(SOURCE_EXT).flat() },
    { name: 'PDF document', extensions: SOURCE_EXT.pdf },
    { name: 'Image', extensions: SOURCE_EXT.image },
    { name: 'Word, Excel or PowerPoint', extensions: SOURCE_EXT.office },
    { name: 'Text or Markdown', extensions: SOURCE_EXT.text },
  ],
};

/** Asks for files without reading them, for long lists. */
export async function choosePaths(kind: 'pdf' | 'image' | 'any'): Promise<string[]> {
  const { open } = await dialog();
  const picked = await open({ multiple: true, directory: false, filters: FILTERS[kind] });
  return picked === null ? [] : Array.isArray(picked) ? picked : [picked];
}

export async function chooseFiles(kind: 'pdf' | 'image' | 'any' | 'data', multiple: boolean): Promise<{ file: File; ref: PathRef }[]> {
  const { open } = await dialog();
  const picked = await open({ multiple, directory: false, filters: FILTERS[kind] });
  const paths = picked === null ? [] : Array.isArray(picked) ? picked : [picked];
  return Promise.all(paths.map(async (path) => ({ file: await readPath(path), ref: { path, name: baseNameOf(path) } })));
}

export async function chooseSavePath(suggested: string): Promise<string | null> {
  const { save } = await dialog();
  const ext = suggested.split('.').pop()?.toLowerCase() ?? 'pdf';
  const filters = ext === 'pdf' ? FILTERS.pdf : [{ name: ext.toUpperCase(), extensions: [ext === 'jpg' ? 'jpg' : ext] }];
  return save({ defaultPath: suggested, filters });
}

/** Asks for a folder (to save several files into). */
export async function chooseFolder(): Promise<string | null> {
  const { open } = await dialog();
  const picked = await open({ directory: true, multiple: false });
  return typeof picked === 'string' ? picked : null;
}

/** A yes/no question with a custom confirm button. */
export async function askConfirm(message: string, okLabel: string): Promise<boolean> {
  if (!isDesktop) return window.confirm(message);
  const { ask } = await dialog();
  return ask(message, { title: 'Folio', kind: 'warning', okLabel, cancelLabel: 'Cancel' });
}

export async function askDiscard(message = 'You have unsaved changes. Discard them?'): Promise<boolean> {
  const { ask } = await dialog();
  return ask(message, { title: 'Folio', kind: 'warning', okLabel: 'Discard', cancelLabel: 'Cancel' });
}

export async function pathsExist(paths: string[]): Promise<boolean[]> {
  const { invoke } = await core();
  return invoke<boolean[]>('paths_exist', { paths });
}

/* Folio's own files in the app data folder (autosaves, recent files). */

export async function dataRead(name: string): Promise<Uint8Array | null> {
  const { invoke } = await core();
  try {
    return new Uint8Array(await invoke<ArrayBuffer>('data_read', { name }));
  } catch {
    return null;
  }
}

export async function dataWrite(name: string, bytes: Uint8Array) {
  const { invoke } = await core();
  await invoke('data_write', bytes, { headers: { 'x-name': name } });
}

export async function dataRemove(name: string) {
  const { invoke } = await core();
  await invoke('data_remove', { name });
}

export async function dataList(dir: string): Promise<string[]> {
  const { invoke } = await core();
  return invoke<string[]>('data_list', { dir });
}

export async function openExternal(url: string) {
  if (!isDesktop) {
    window.open(url, '_blank', 'noopener');
    return;
  }
  const { openUrl } = await import('@tauri-apps/plugin-opener');
  await openUrl(url);
}

/** What Explorer's right-click entries for Folio do (see src-tauri/windows/explorer.nsh). */
export type ExplorerAction = 'convert' | 'combine' | 'reduce';

/**
 * Tells `handler` what Folio was started with (files to open, or an Explorer
 * right-click entry), and what each later start hands to this window. Starts
 * that come in before the window is ready wait for it.
 */
export async function onLaunch(handler: (action: 'open' | ExplorerAction, paths: string[]) => void) {
  const { invoke } = await core();
  const { listen } = await import('@tauri-apps/api/event');
  const take = async () => {
    for (const [action, paths] of await invoke<['open' | ExplorerAction, string[]][]>('take_launches')) handler(action, paths);
  };
  const stop = await listen('launch', () => void take());
  await take();
  return stop;
}

/* Converting other files to PDF. */

/** Which converters are installed. */
export interface OfficeStatus {
  word: boolean;
  excel: boolean;
  powerpoint: boolean;
  libreoffice: boolean;
}

export async function officeStatus(): Promise<OfficeStatus> {
  const { invoke } = await core();
  return invoke<OfficeStatus>('office_status');
}

const hexName = (s: string) => [...new TextEncoder().encode(s)].map((b) => b.toString(16).padStart(2, '0')).join('');

/**
 * Turns a Word, Excel or PowerPoint file into PDF bytes with Microsoft Office,
 * or LibreOffice when Office (or that Office program) isn't installed.
 */
export async function officeConvert(file: File): Promise<Uint8Array> {
  const { invoke } = await core();
  const bytes = new Uint8Array(await file.arrayBuffer());
  return new Uint8Array(await invoke<ArrayBuffer>('office_convert', bytes, { headers: { 'x-name': hexName(file.name) } }));
}

/** Decodes an image with Windows (WIC), for formats the web view can't read (HEIC). */
export async function decodeImageNative(bytes: Uint8Array, ext: string): Promise<{ width: number; height: number; orientation: number; rgba: Uint8Array }> {
  const { invoke } = await core();
  const out = new Uint8Array(await invoke<ArrayBuffer>('decode_image', bytes, { headers: { 'x-ext': ext } }));
  const dv = new DataView(out.buffer, out.byteOffset, out.byteLength);
  return { width: dv.getUint32(0, true), height: dv.getUint32(4, true), orientation: dv.getUint32(8, true), rgba: out.subarray(12) };
}

export async function setWindowTitle(title: string) {
  const { getCurrentWindow } = await import('@tauri-apps/api/window');
  await getCurrentWindow().setTitle(title);
}

/**
 * Asks before closing the window with unsaved changes. `unsaved` returns the
 * question to ask, or null when there's nothing to lose; `beforeClose` runs
 * once the window is really closing.
 */
export async function guardClose(unsaved: () => string | null, beforeClose?: () => Promise<void>) {
  const { getCurrentWindow } = await import('@tauri-apps/api/window');
  return getCurrentWindow().onCloseRequested(async (event) => {
    const question = unsaved();
    if (question && !(await askDiscard(question))) {
      event.preventDefault();
      return;
    }
    await beforeClose?.().catch((e) => console.warn(e));
  });
}
