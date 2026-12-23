/**
 * Split document: the open document saved as several files, by every N
 * pages, by page ranges, at each top-level bookmark, or into parts under a
 * file size. Each part is built by the normal save path (buildPdf with the
 * part's pages), so edits, links and the bookmarks pointing into it come along.
 */
import { zipSync } from 'fflate';
import { actions, toast } from '../store';
import { build } from './commands';
import { download } from './files';
import { askConfirm, chooseFolder, isDesktop, pathsExist, writePath } from './native';
import { outlineSource, sourceOutline, topLevelStarts } from './bookmarks';
import { parseParts } from './pageranges';
import { baseName, formatBytes } from './util';

const { get, set } = actions;

export type SplitMethod = { kind: 'every'; n: number } | { kind: 'ranges'; text: string } | { kind: 'bookmarks' } | { kind: 'size'; mb: number };

export interface Part {
  name: string;
  /** Zero-based, inclusive. */
  from: number;
  to: number;
  bytes?: Uint8Array;
}

/** A file name without characters Windows or macOS refuse. */
function safe(name: string) {
  return (
    name
      .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '-')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/[. ]+$/, '')
      .slice(0, 80) || 'Part'
  );
}

/** Names the parts "<document> - Part 01.pdf" and so on, or after their bookmarks. */
function named(parts: { from: number; to: number; title?: string }[]): Part[] {
  const stem = safe(baseName(get().fileName) || 'Document');
  const width = String(parts.length).length;
  const taken = new Set<string>();
  return parts.map((p, i) => {
    const base = p.title ? `${stem} - ${safe(p.title)}` : `${stem} - Part ${String(i + 1).padStart(Math.max(2, width), '0')}`;
    let name = base;
    for (let k = 2; taken.has(name.toLowerCase()); k++) name = `${base} (${k})`;
    taken.add(name.toLowerCase());
    return { name: `${name}.pdf`, from: p.from, to: p.to };
  });
}

/**
 * Where each part starts and ends, for every method but file size (which has
 * to build the parts to know). A string says why it can't be split that way.
 */
export async function planParts(method: Exclude<SplitMethod, { kind: 'size' }>): Promise<Part[] | string> {
  const s = get();
  const n = s.pages.length;
  if (method.kind === 'every') {
    const k = Math.floor(method.n);
    if (!(k >= 1)) return 'Enter how many pages each file gets.';
    if (k >= n) return `The document has ${n} page${n === 1 ? '' : 's'}; that would make just one file.`;
    const parts = [];
    for (let i = 0; i < n; i += k) parts.push({ from: i, to: Math.min(n, i + k) - 1 });
    return named(parts);
  }
  if (method.kind === 'ranges') {
    const ranges = parseParts(method.text, n);
    if (!ranges) return `Enter page ranges between 1 and ${n}, one per file, such as 1-3, 4-6, 7-.`;
    return named(ranges.map(([from, to]) => ({ from, to })));
  }
  const tree = s.outline ?? (await sourceOutline(outlineSource(s.pages, s.docs), s.pages));
  const starts = topLevelStarts(tree, s.pages)
    .sort((a, b) => a.start - b.start)
    .filter((b, i, all) => i === 0 || b.start !== all[i - 1].start);
  if (!starts.length) return 'This document has no top-level bookmarks pointing at its pages.';
  // Pages before the first bookmark belong to the first file.
  return named(starts.map((b, i) => ({ from: i === 0 ? 0 : b.start, to: i + 1 < starts.length ? starts[i + 1].start - 1 : n - 1, title: b.title })));
}

/** The part with these pages, as saving writes it. */
async function buildPart(from: number, to: number, label: string) {
  const ids = get().pages.slice(from, to + 1).map((p) => p.id);
  const res = await build({ pageIds: ids }, `${label} · `);
  return res;
}

/**
 * Parts no larger than `limit` bytes where possible: each takes as many pages
 * as fit, found by building candidates (a page that is too large on its own
 * becomes a part by itself).
 */
async function partsBySize(limit: number, warnings: Set<string>): Promise<Part[] | string> {
  const s = get();
  const n = s.pages.length;
  const whole = await buildPart(0, n - 1, 'Measuring');
  if (whole.bytes.length <= limit) return `The document is ${formatBytes(whole.bytes.length)}, already under ${formatBytes(limit)}.`;
  const avg = whole.bytes.length / n;
  const out: { from: number; to: number; bytes: Uint8Array }[] = [];
  let tooBig = 0;
  for (let i = 0; i < n; ) {
    const left = n - i;
    let good = 0;
    let goodBytes: Uint8Array | null = null;
    let bad = left + 1;
    let k = Math.max(1, Math.min(left, Math.floor(limit / avg)));
    for (let guard = 0; guard < 40; guard++) {
      const res = await buildPart(i, i + k - 1, `Part ${out.length + 1}: trying ${k} page${k === 1 ? '' : 's'}`);
      res.warnings.forEach((w) => warnings.add(w));
      if (res.bytes.length <= limit) {
        good = k;
        goodBytes = res.bytes;
      } else bad = k;
      if (bad - good <= 1) break;
      k = bad === left + 1 ? Math.min(left, good * 2) : Math.floor((good + bad) / 2);
      if (k <= good || k >= bad) break;
    }
    if (!good || !goodBytes) {
      // Even one page is over the limit: it goes alone.
      good = 1;
      goodBytes = (await buildPart(i, i, `Part ${out.length + 1}`)).bytes;
      tooBig++;
    }
    out.push({ from: i, to: i + good - 1, bytes: goodBytes });
    i += good;
  }
  if (tooBig) warnings.add(`${tooBig} page${tooBig === 1 ? ' is' : 's are'} larger than ${formatBytes(limit)} on ${tooBig === 1 ? 'its' : 'their'} own and ${tooBig === 1 ? 'was' : 'were'} saved as a file by ${tooBig === 1 ? 'itself' : 'themselves'}.`);
  const parts = named(out);
  return parts.map((p, i) => ({ ...p, bytes: out[i].bytes }));
}

/** Builds every part (those not built while measuring). */
export async function buildParts(method: SplitMethod, warnings: Set<string>): Promise<Part[] | string> {
  if (method.kind === 'size') {
    if (!(method.mb > 0)) return 'Enter the largest size a file may have.';
    return partsBySize(method.mb * 1024 * 1024, warnings);
  }
  const plan = await planParts(method);
  if (typeof plan === 'string') return plan;
  for (const [i, p] of plan.entries()) {
    const res = await buildPart(p.from, p.to, `File ${i + 1} of ${plan.length}`);
    res.warnings.forEach((w) => warnings.add(w));
    p.bytes = res.bytes;
  }
  return plan;
}

interface DirHandle {
  name: string;
  getFileHandle(name: string, opts: { create: boolean }): Promise<{ createWritable(): Promise<{ write(b: unknown): Promise<void>; close(): Promise<void> }> }>;
}

/**
 * Saves the parts: into a folder the user picks (the app, and browsers that
 * can write folders), otherwise as one ZIP download. Says where they went,
 * or null if the user cancelled.
 */
export async function writeParts(parts: Part[], stem: string): Promise<string | null> {
  const files = parts.filter((p) => p.bytes);
  if (isDesktop) {
    const folder = await chooseFolder();
    if (!folder) return null;
    const sep = folder.includes('\\') ? '\\' : '/';
    const paths = files.map((f) => `${folder.replace(/[\\/]+$/, '')}${sep}${f.name}`);
    const existing = (await pathsExist(paths)).filter(Boolean).length;
    if (existing && !(await askConfirm(`${existing} of these files already exist${existing === 1 ? 's' : ''} in that folder. Replace ${existing === 1 ? 'it' : 'them'}?`, 'Replace'))) return null;
    for (const [i, f] of files.entries()) {
      set({ busy: `Saving file ${i + 1} of ${files.length}…` });
      await writePath(paths[i], f.bytes!);
    }
    return `to ${folder}`;
  }
  const pick = (window as unknown as { showDirectoryPicker?: (o: unknown) => Promise<DirHandle> }).showDirectoryPicker;
  if (pick) {
    try {
      const dir = await pick({ mode: 'readwrite', id: 'folio-split' });
      for (const [i, f] of files.entries()) {
        set({ busy: `Saving file ${i + 1} of ${files.length}…` });
        const w = await (await dir.getFileHandle(f.name, { create: true })).createWritable();
        await w.write(f.bytes!);
        await w.close();
      }
      return `to the folder ${dir.name}`;
    } catch (e) {
      if ((e as Error).name === 'AbortError') return null;
      console.warn('Saving into a folder failed; downloading a ZIP instead', e);
    }
  }
  const zip = zipSync(Object.fromEntries(files.map((f) => [f.name, f.bytes!])), { level: 0 });
  await download(new Blob([zip as BlobPart], { type: 'application/zip' }), `${stem} (split).zip`);
  return 'as a ZIP';
}

/** Splits the open document and saves the parts. */
export async function splitDocument(method: SplitMethod): Promise<boolean> {
  const s = get();
  if (!s.pages.length || s.busy) return false;
  if (s.editing) set({ editing: null });
  const warnings = new Set<string>();
  set({ busy: 'Splitting…' });
  try {
    const parts = await buildParts(method, warnings);
    if (typeof parts === 'string') {
      toast(parts, 'error');
      return false;
    }
    set({ busy: null });
    const where = await writeParts(parts, safe(baseName(s.fileName) || 'Document'));
    if (!where) return false;
    toast(`Saved ${parts.length} files ${where}`, 'success');
    for (const w of warnings) toast(w, 'info');
    return true;
  } catch (e) {
    console.error(e);
    toast(`Split failed: ${(e as Error).message}`, 'error');
    return false;
  } finally {
    set({ busy: null });
  }
}
