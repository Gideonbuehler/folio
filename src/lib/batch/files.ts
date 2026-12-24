/**
 * Where a batch run's files come from and where its results go. Files are
 * read one at a time, when their turn comes. Results never replace a file:
 * a name that's taken gets " (reduced)", " (2)" and so on.
 */
import { zipSync } from 'fflate';
import { download, pickFiles, type FileRef } from '../files';
import { baseNameOf, chooseFolder, choosePaths, isDesktop, listFiles, pathsExist, readPath, writeNewPath, type ListedFile } from '../native';
import { sourceKind } from '../sources';
import { uid } from '../util';

export interface BatchInput {
  id: string;
  name: string;
  /** Folder inside the chosen one ("2024/March"), kept in the results; empty at the top. */
  dir: string;
  size: number | null;
  /** Desktop. */
  path?: string;
  read: () => Promise<File>;
}

export interface Saved {
  name: string;
  /** Where it went, to open or show it; null inside a ZIP. */
  ref: FileRef | null;
}

/* ------------------------------------------------------------------ */
/* Choosing files                                                      */
/* ------------------------------------------------------------------ */

const byName = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

export const sortInputs = (list: BatchInput[]) => [...list].sort((a, b) => byName.compare(a.dir, b.dir) || byName.compare(a.name, b.name));

const fromPath = (f: ListedFile): BatchInput => ({ id: uid(), name: baseNameOf(f.path), dir: f.dir, size: f.size, path: f.path, read: () => readPath(f.path) });

const fromFile = (file: File, dir = ''): BatchInput => ({ id: uid(), name: file.name, dir, size: file.size, read: async () => file });

/** Files in a folder Folio has a use for. Office's lock files (~$name.docx) and hidden files aren't. */
const usable = (name: string) => !/^(~\$|\.)/.test(name) && !!sourceKind({ name, type: '' });

/** Files by path (desktop): from the file dialog or Explorer. */
export async function inputsFromPaths(paths: string[]) {
  return (await listFiles(paths, false)).map(fromPath);
}

export async function pickInputs(): Promise<BatchInput[]> {
  if (isDesktop) return inputsFromPaths(await choosePaths('any'));
  return (await pickFiles({ multiple: true, accept: 'any' })).map((p) => fromFile(p.file));
}

interface FolderHandle {
  kind: 'directory';
  name: string;
  values(): AsyncIterable<FolderHandle | FileSystemFileHandle>;
  getFileHandle(name: string, opts?: { create: boolean }): Promise<FileSystemFileHandle>;
  getDirectoryHandle(name: string, opts?: { create: boolean }): Promise<FolderHandle>;
  removeEntry(name: string): Promise<void>;
}

type FolderPicker = (opts: { mode: 'read' | 'readwrite'; id: string }) => Promise<FolderHandle>;
const folderPicker = () => (window as unknown as { showDirectoryPicker?: FolderPicker }).showDirectoryPicker?.bind(window);

async function walk(folder: FolderHandle, subfolders: boolean, dir = ''): Promise<BatchInput[]> {
  const out: BatchInput[] = [];
  for await (const h of folder.values()) {
    if (h.kind === 'file') {
      if (usable(h.name)) out.push({ id: uid(), name: h.name, dir, size: null, read: () => h.getFile() });
    } else if (subfolders) out.push(...(await walk(h, true, dir ? `${dir}/${h.name}` : h.name)));
  }
  return out;
}

/** Every file Folio can use in a folder the user picks; null if they cancelled. */
export async function pickFolderInputs(subfolders: boolean): Promise<BatchInput[] | null> {
  if (isDesktop) {
    const folder = await chooseFolder();
    if (!folder) return null;
    return sortInputs((await listFiles([folder], subfolders)).map(fromPath).filter((f) => usable(f.name)));
  }
  const pick = folderPicker();
  if (pick) {
    try {
      return sortInputs(await walk(await pick({ mode: 'read', id: 'folio-batch-in' }), subfolders));
    } catch (e) {
      if ((e as Error).name === 'AbortError') return null;
      throw e;
    }
  }
  const files = await new Promise<File[] | null>((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.webkitdirectory = true;
    input.onchange = () => resolve(Array.from(input.files ?? []));
    input.oncancel = () => resolve(null);
    input.click();
  });
  if (!files) return null;
  // Paths start with the chosen folder's own name.
  const inputs = files.map((f) => fromFile(f, f.webkitRelativePath.split('/').slice(1, -1).join('/')));
  return sortInputs(inputs.filter((f) => usable(f.name) && (subfolders || !f.dir)));
}

/* ------------------------------------------------------------------ */
/* Saving results                                                      */
/* ------------------------------------------------------------------ */

export type Destination = { kind: 'path'; path: string } | { kind: 'folder'; handle: FolderHandle } | { kind: 'zip' };

/** Asks where results go. Browsers that can't write to a folder download one ZIP instead. */
export async function pickDestination(): Promise<Destination | null> {
  if (isDesktop) {
    const path = await chooseFolder();
    return path ? { kind: 'path', path } : null;
  }
  const pick = folderPicker();
  if (!pick) return { kind: 'zip' };
  try {
    return { kind: 'folder', handle: await pick({ mode: 'readwrite', id: 'folio-batch-out' }) };
  } catch (e) {
    if ((e as Error).name === 'AbortError') return null;
    throw e;
  }
}

export const destinationName = (d: Destination) => (d.kind === 'path' ? d.path : d.kind === 'folder' ? d.handle.name : 'One ZIP download');

export const folderOf = (path: string) => path.replace(/[\\/][^\\/]*$/, '');

/** The names to try for a result, in turn: as is, with what was done to it, then numbered. */
export function* freeNames(stem: string, ext: string, label?: string) {
  yield `${stem}.${ext}`;
  if (label) yield `${stem} (${label}).${ext}`;
  for (let n = 2; n < 10_000; n++) yield `${stem} (${label ? `${label} ${n}` : n}).${ext}`;
}

export interface BatchOutput {
  /** Saves a new file; `label` goes into its name if the plain name is taken. */
  save(dir: string, stem: string, ext: string, bytes: Uint8Array, label?: string): Promise<Saved>;
  /** Called once at the end, whether or not the run was cancelled. */
  finish(): Promise<void>;
}

const NO_NAME = 'No free file name was found';

function toPath(root: string): BatchOutput {
  const sep = root.includes('\\') ? '\\' : '/';
  const base = root.replace(/[\\/]+$/, '');
  return {
    async save(dir, stem, ext, bytes, label) {
      const folder = [base, ...dir.split('/').filter(Boolean)].join(sep);
      for (const name of freeNames(stem, ext, label)) {
        const path = folder + sep + name;
        if ((await pathsExist([path]))[0]) continue;
        // False if something took the name in the meantime: it's never written over.
        if (await writeNewPath(path, bytes)) return { name, ref: { path, name } };
      }
      throw new Error(NO_NAME);
    },
    finish: async () => {},
  };
}

function toFolder(root: FolderHandle): BatchOutput {
  const taken = async (folder: FolderHandle, name: string) => {
    try {
      await folder.getFileHandle(name);
      return true;
    } catch (e) {
      if ((e as Error).name === 'NotFoundError') return false;
      if ((e as Error).name === 'TypeMismatchError') return true; // a folder has the name
      throw e;
    }
  };
  return {
    async save(dir, stem, ext, bytes, label) {
      let folder = root;
      for (const part of dir.split('/').filter(Boolean)) folder = await folder.getDirectoryHandle(part, { create: true });
      for (const name of freeNames(stem, ext, label)) {
        if (await taken(folder, name)) continue;
        const handle = await folder.getFileHandle(name, { create: true });
        try {
          const w = await handle.createWritable();
          await w.write(bytes as unknown as ArrayBuffer);
          await w.close();
        } catch (e) {
          await folder.removeEntry(name).catch(() => {});
          throw e;
        }
        return { name, ref: handle };
      }
      throw new Error(NO_NAME);
    },
    finish: async () => {},
  };
}

function toZip(): BatchOutput {
  const files: Record<string, Uint8Array> = {};
  const taken = new Set<string>();
  return {
    async save(dir, stem, ext, bytes, label) {
      for (const name of freeNames(stem, ext, label)) {
        const path = dir ? `${dir}/${name}` : name;
        if (taken.has(path.toLowerCase())) continue;
        taken.add(path.toLowerCase());
        files[path] = bytes;
        return { name, ref: null };
      }
      throw new Error(NO_NAME);
    },
    async finish() {
      if (!taken.size) return;
      await download(new Blob([zipSync(files, { level: 0 }) as BlobPart], { type: 'application/zip' }), 'Folio batch.zip');
    },
  };
}

export const outputTo = (d: Destination) => (d.kind === 'path' ? toPath(d.path) : d.kind === 'folder' ? toFolder(d.handle) : toZip());
