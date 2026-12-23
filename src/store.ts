import { create } from 'zustand';
import { PDFDocument } from '@cantoo/pdf-lib';
import type { Bookmark, Dialog, DocMeta, Obj, PageItem, Rotation, SourceDoc, Tool, ToolStyle } from './types';
import type { TextContent } from 'pdfjs-dist/types/src/display/api';
import { loadSource, measureGuessed, PasswordCancelled, textItems, type PageGeometry } from './lib/pdfjs';
import { pageText } from './lib/pagetext';
import { readFileBytes, uid } from './lib/util';
import { forgetLiveSources } from './lib/live';
import { isPathRef, type FileRef, type Picked } from './lib/files';
import { ocrKey, type OcrPage } from './lib/ocrModel';
import { envelopeFromInfo, type Envelope } from './lib/envelope';
import { existingId } from './lib/geometry';

interface Snapshot {
  pages: PageItem[];
  objects: Obj[];
  meta: DocMeta;
  /** Text recognized on scanned pages, by source page (see ocrKey). */
  ocr: Record<string, OcrPage>;
  /** The document's signature request, if it has one (see lib/envelope). */
  envelope: Envelope | null;
  /** Bookmarks once edited in Folio; null keeps the source file's own (see lib/bookmarks). */
  outline: Bookmark[] | null;
}

export interface SearchPart {
  item: number;
  start: number;
  end: number;
}

export interface SearchHit {
  page: string;
  parts: SearchPart[];
  before: string;
  match: string;
  after: string;
}

export interface Toast {
  id: string;
  text: string;
  kind: 'info' | 'error' | 'success';
}

export interface SearchState {
  query: string;
  matchCase: boolean;
  /** Only matches that are whole words. */
  wholeWord: boolean;
  hits: SearchHit[];
  active: number;
  running: boolean;
}

export type SidebarTab = 'pages' | 'bookmarks' | 'comments' | 'search';
export type Theme = 'light' | 'dark' | 'system';

/** An open document. The active tab's state is the store's own fields (see Tabs below). */
export interface Tab {
  id: string;
  /** The tab's state while another tab is active; null for the active tab. */
  saved: DocState | null;
}

interface State extends Snapshot {
  tabs: Tab[];
  activeTab: string | null;
  docs: Record<string, SourceDoc>;
  fileName: string;
  fileHandle: FileRef | null;
  dirty: boolean;
  busy: string | null;
  past: Snapshot[];
  future: Snapshot[];
  gestureBase: Snapshot | null;

  zoom: number;
  fit: 'width' | 'page' | null;
  currentPage: number;
  /** `left` restores a tab's horizontal scroll; `y` (page points) may then be negative. */
  scrollReq: { page: number; y?: number; x?: number; left?: number; ts: number } | null;
  tool: Tool;
  selection: string[];
  editing: string | null;
  openNote: string | null;
  /** Lifted images being dragged right now; live renders cut them out. */
  liveHoles: string[];
  pageSelection: string[];
  sidebar: SidebarTab | null;
  organize: boolean;
  dialog: Dialog | null;
  theme: Theme;
  userName: string;
  /** Where signers send documents back to. */
  userEmail: string;
  style: ToolStyle;
  toasts: Toast[];
  search: SearchState;
}

const DEFAULT_STYLE: ToolStyle = {
  stroke: '#e03131',
  fill: null,
  width: 2,
  opacity: 1,
  highlight: '#ffd43b',
  underline: '#1971c2',
  strike: '#e03131',
  inkColor: '#1c7ed6',
  inkWidth: 2.5,
  textColor: '#1a1a1a',
  font: 'sans',
  size: 14,
  bold: false,
  italic: false,
  noteColor: '#fcc419',
  redactColor: '#000000',
  redactMatch: false,
};

function loadPref<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(`folio.${key}`);
    return raw ? { ...fallback, ...JSON.parse(raw) } : fallback;
  } catch {
    return fallback;
  }
}

function loadString(key: string, fallback: string) {
  try {
    return localStorage.getItem(`folio.${key}`) || fallback;
  } catch {
    return fallback;
  }
}

function loadTheme(): Theme {
  return loadString('theme', 'system') as Theme;
}

export function savePref(key: string, value: unknown) {
  try {
    localStorage.setItem(`folio.${key}`, typeof value === 'string' ? value : JSON.stringify(value));
  } catch {
    /* storage unavailable */
  }
}

const EMPTY_META: DocMeta = { title: '', author: '', subject: '', keywords: '' };

/** How documents open: the zoom mode (or zoom) last used. */
const VIEW_PREF = loadPref<{ fit: State['fit']; zoom: number }>('view', { fit: 'width', zoom: 1 });

function loadSidebar(): SidebarTab | null {
  const v = loadString('sidebar', 'pages');
  return v === 'none' ? null : (v as SidebarTab);
}

export const useStore = create<State>()(() => ({
  tabs: [],
  activeTab: null,
  docs: {},
  pages: [],
  objects: [],
  meta: EMPTY_META,
  ocr: {},
  envelope: null,
  outline: null,
  fileName: '',
  fileHandle: null,
  dirty: false,
  busy: null,
  past: [],
  future: [],
  gestureBase: null,

  zoom: VIEW_PREF.zoom,
  fit: VIEW_PREF.fit,
  currentPage: 0,
  scrollReq: null,
  tool: 'select',
  selection: [],
  editing: null,
  openNote: null,
  liveHoles: [],
  pageSelection: [],
  sidebar: loadSidebar(),
  organize: false,
  dialog: null,
  theme: loadTheme(),
  userName: loadString('userName', 'Me'),
  userEmail: loadString('userEmail', ''),
  style: loadPref('style', DEFAULT_STYLE),
  toasts: [],
  search: { query: '', matchCase: false, wholeWord: false, hits: [], active: -1, running: false },
}));

const get = useStore.getState;
const set = useStore.setState;

const snap = (s: Snapshot): Snapshot => ({ pages: s.pages, objects: s.objects, meta: s.meta, ocr: s.ocr, envelope: s.envelope ?? null, outline: s.outline ?? null });

/* ------------------------------------------------------------------ */
/* History                                                             */
/* ------------------------------------------------------------------ */

/** Applies a document change as one undoable step. */
export function commit(fn: (s: State) => Partial<Snapshot>) {
  const s = get();
  const patch = fn(s);
  set({ ...patch, past: [...s.past, snap(s)].slice(-300), future: [], dirty: true });
}

/** Start of a drag or typing session: changes until endGesture are one step. */
export function beginGesture() {
  set({ gestureBase: snap(get()) });
}

export function transient(fn: (s: State) => Partial<Snapshot>) {
  set(fn(get()));
}

export function endGesture() {
  const s = get();
  const base = s.gestureBase;
  if (!base) return;
  const changed = base.pages !== s.pages || base.objects !== s.objects || base.meta !== s.meta || base.ocr !== s.ocr || base.outline !== s.outline;
  set(changed ? { gestureBase: null, past: [...s.past, base].slice(-300), future: [], dirty: true } : { gestureBase: null });
}

function restore(target: Snapshot, s: State) {
  const ids = new Set(target.objects.map((o) => o.id));
  return {
    ...target,
    selection: s.selection.filter((id) => ids.has(id)),
    editing: null,
    pageSelection: s.pageSelection.filter((id) => target.pages.some((p) => p.id === id)),
    dirty: true,
  };
}

export function undo() {
  const s = get();
  if (s.gestureBase) endGesture();
  const t = get();
  const prev = t.past[t.past.length - 1];
  if (!prev) return;
  set({ ...restore(prev, t), past: t.past.slice(0, -1), future: [snap(t), ...t.future] });
}

export function redo() {
  const s = get();
  const next = s.future[0];
  if (!next) return;
  set({ ...restore(next, s), past: [...s.past, snap(s)], future: s.future.slice(1) });
}

/* ------------------------------------------------------------------ */
/* Objects                                                             */
/* ------------------------------------------------------------------ */

export function addObject(o: Obj, opts: { select?: boolean; edit?: boolean } = {}) {
  commit((s) => ({ objects: [...s.objects, o] }));
  if (opts.select !== false) set({ selection: [o.id], editing: opts.edit ? o.id : null });
}

export function addObjects(list: Obj[]) {
  if (!list.length) return;
  commit((s) => ({ objects: [...s.objects, ...list] }));
  set({ selection: list.map((o) => o.id) });
}

type Patch = Partial<Obj> | ((o: Obj) => Partial<Obj>);

function patchObjects(objects: Obj[], ids: string[], patch: Patch) {
  const want = new Set(ids);
  return objects.map((o) => (want.has(o.id) ? ({ ...o, ...(typeof patch === 'function' ? patch(o) : patch) } as Obj) : o));
}

export function updateObjects(ids: string[], patch: Patch) {
  if (!ids.length) return;
  commit((s) => ({ objects: patchObjects(s.objects, ids, patch) }));
}

export function updateObjectsTransient(ids: string[], patch: Patch) {
  transient((s) => ({ objects: patchObjects(s.objects, ids, patch) }));
}

/** What deleting an object leaves behind: edits of original content become erasures. */
function tombstone(o: Obj): Obj | null {
  // An original link stays as a record that it was deleted.
  if ((o.type === 'link' && o.orig) || o.type === 'existing') return { ...o, removed: true };
  if ((o.type === 'text' || o.type === 'image') && o.cover) {
    const c = o.cover;
    return {
      id: o.id,
      page: o.page,
      created: Date.now(),
      author: o.author,
      opacity: 1,
      type: 'whiteout',
      x: c.x,
      y: c.y,
      w: c.w,
      h: c.h,
      color: c.color,
      erase: o.type === 'text' ? 'text' : 'image',
    };
  }
  return null;
}

export function deleteObjects(ids: string[]) {
  if (!ids.length) return;
  const want = new Set(ids);
  commit((s) => ({
    objects: s.objects.flatMap((o) => {
      if (!want.has(o.id)) return [o];
      const t = tombstone(o);
      return t ? [t] : [];
    }),
  }));
  set((s) => ({ selection: s.selection.filter((id) => !want.has(id)), editing: null, openNote: null }));
}

export function duplicateObjects(ids: string[], offset = 12) {
  const s = get();
  const want = new Set(ids);
  const copies = s.objects
    .filter((o) => want.has(o.id))
    .map((o) => {
      return shift(detach({ ...structuredClone(o), id: uid(), created: Date.now() } as Obj), offset);
    });
  addObjects(copies);
}

export function reorderObjects(ids: string[], where: 'front' | 'back') {
  const want = new Set(ids);
  commit((s) => {
    const moving = s.objects.filter((o) => want.has(o.id));
    const rest = s.objects.filter((o) => !want.has(o.id));
    return { objects: where === 'front' ? [...rest, ...moving] : [...moving, ...rest] };
  });
}

let clipboard: Obj[] = [];

export function copyObjects(ids: string[]) {
  const want = new Set(ids);
  clipboard = get().objects.filter((o) => want.has(o.id)).map((o) => structuredClone(o));
  return clipboard.length;
}

export function pasteObjects() {
  const s = get();
  const page = s.pages[s.currentPage];
  if (!clipboard.length || !page) return false;
  const sameSpot = clipboard.every((o) => o.page === page.id);
  const copies = clipboard.map((o) => {
    const c = detach({ ...structuredClone(o), id: uid(), page: page.id, created: Date.now() } as Obj);
    return sameSpot ? shift(c, 12) : c;
  });
  clipboard = copies.map((o) => structuredClone(o));
  addObjects(copies);
  return true;
}

/** Copies of edited page content are plain objects; only the original replaces anything. */
function detach(o: Obj): Obj {
  // Answers and a status belong to the comment they were given to.
  delete o.replies;
  delete o.statuses;
  if (o.type === 'text') delete o.cover;
  if (o.type === 'image') {
    delete o.cover;
    delete o.orig;
  }
  if (o.type === 'whiteout') delete o.erase;
  if (o.type === 'link') {
    delete o.orig;
    delete o.base;
    delete o.removed;
  }
  return o;
}

function shift(o: Obj, d: number): Obj {
  switch (o.type) {
    case 'line':
    case 'arrow':
      return { ...o, x1: o.x1 + d, y1: o.y1 + d, x2: o.x2 + d, y2: o.y2 + d };
    case 'ink':
      return { ...o, strokes: o.strokes.map((st) => st.map((v) => v + d)) };
    case 'highlight':
    case 'underline':
    case 'strike':
      return { ...o, rects: o.rects.map((r) => ({ ...r, x: r.x + d, y: r.y + d })) };
    default:
      return { ...o, x: o.x + d, y: o.y + d };
  }
}

/* ------------------------------------------------------------------ */
/* UI state                                                            */
/* ------------------------------------------------------------------ */

const STICKY_TOOLS: Tool[] = ['select', 'hand', 'editText', 'highlight', 'underline', 'strike', 'ink', 'redact', 'whiteout'];

export function setHole(id: string, on: boolean) {
  const cur = get().liveHoles;
  if (on === cur.includes(id)) return;
  set({ liveHoles: on ? [...cur, id] : cur.filter((x) => x !== id) });
}

export function setTool(tool: Tool) {
  // Links are only selected while the link tool is on.
  const keep = tool === 'select' ? get().selection.filter((id) => get().objects.find((o) => o.id === id)?.type !== 'link') : [];
  set({ tool, editing: null, selection: keep, openNote: null });
}

/** After creating an object, one-shot tools fall back to Select. */
export function toolDone() {
  if (!STICKY_TOOLS.includes(get().tool)) set({ tool: 'select' });
}

export function setStyle(patch: Partial<ToolStyle>) {
  const style = { ...get().style, ...patch };
  set({ style });
  savePref('style', style);
}

export function setUserName(userName: string) {
  set({ userName });
  savePref('userName', userName);
}

export function setUserEmail(userEmail: string) {
  set({ userEmail });
  savePref('userEmail', userEmail);
}

export function setTheme(theme: Theme) {
  set({ theme });
  savePref('theme', theme);
}

export function toast(text: string, kind: Toast['kind'] = 'info') {
  const t = { id: uid(), text, kind };
  set((s) => ({ toasts: [...s.toasts, t] }));
  setTimeout(() => set((s) => ({ toasts: s.toasts.filter((x) => x.id !== t.id) })), kind === 'error' ? 6000 : 3200);
}

/** Scrolls to a page, `y` down it; with `x`, sideways too if that point is out of view. */
export function scrollToPage(page: number, y?: number, x?: number) {
  const s = get();
  const p = Math.max(0, Math.min(s.pages.length - 1, page));
  set({ scrollReq: { page: p, y, x, ts: Date.now() }, currentPage: p });
}

export const ZOOM_MIN = 0.1;
export const ZOOM_MAX = 8;
export const ZOOM_STEPS = [0.25, 0.33, 0.5, 0.67, 0.75, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4, 5, 6, 8];

export function setZoom(zoom: number) {
  set({ zoom: Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, zoom)), fit: null });
}

export function zoomStep(dir: 1 | -1) {
  const z = get().zoom;
  const next = dir > 0 ? ZOOM_STEPS.find((s) => s > z + 0.001) : [...ZOOM_STEPS].reverse().find((s) => s < z - 0.001);
  setZoom(next ?? z);
}

/* ------------------------------------------------------------------ */
/* Opening documents                                                   */
/* ------------------------------------------------------------------ */

function askPassword(name: string) {
  return (retry: boolean) =>
    new Promise<string | null>((resolve) => {
      set({
        dialog: {
          kind: 'password',
          name,
          retry,
          resolve: (pw) => {
            set({ dialog: null });
            resolve(pw);
          },
        },
      });
    });
}

async function loadFile(file: File) {
  const bytes = await readFileBytes(file);
  return loadSource(bytes, file.name, askPassword(file.name));
}

/** Opens PDF bytes, asking for the password if the file is encrypted. */
export function openSource(bytes: Uint8Array, name: string) {
  return loadSource(bytes, name, askPassword(name));
}

/** Told when a document with a signature request is opened (the sender's Folio tracks returned copies). */
export const envelopeOpened = new Set<(tab: string, env: Envelope, doc: SourceDoc) => void>();

/** Opens the files as one document (several are combined) in a new tab. Returns the tab's id. */
export async function openDocuments(picked: Picked[]): Promise<string | null> {
  const pdfs = picked.filter((p) => /pdf$/i.test(p.file.type) || /\.pdf$/i.test(p.file.name));
  if (!pdfs.length) {
    if (picked.length) toast('That file is not a PDF', 'error');
    return null;
  }
  set({ busy: pdfs.length > 1 ? 'Combining documents…' : 'Opening…' });
  try {
    const loaded = [];
    for (const p of pdfs) loaded.push(await loadFile(p.file));
    const docs: Record<string, SourceDoc> = {};
    for (const l of loaded) docs[l.doc.id] = l.doc;
    const first = loaded[0].doc;
    const info = (await first.pdf.getMetadata().catch(() => null))?.info as Record<string, unknown> | undefined;
    const str = (v: unknown) => (typeof v === 'string' ? v : '');
    const id = openTab({
      docs,
      pages: loaded.flatMap((l) => l.pages),
      meta: {
        title: str(info?.Title),
        author: str(info?.Author),
        subject: str(info?.Subject),
        keywords: str(info?.Keywords),
      },
      // A signature request belongs to its one file; combining files starts over.
      envelope: pdfs.length === 1 ? envelopeFromInfo(info) : null,
      fileName: pdfs.length > 1 ? 'Combined.pdf' : first.name,
      fileHandle: pdfs.length === 1 ? pdfs[0].handle : null,
      dirty: pdfs.length > 1,
    });
    for (const l of loaded) void measureGuessed(l.doc, (changed) => applyGeometry(l.doc.id, changed));
    set({ tool: 'select' });
    const env = get().envelope;
    if (env) for (const fn of envelopeOpened) fn(id, env, first);
    return id;
  } catch (e) {
    if (!(e instanceof PasswordCancelled)) {
      console.error(e);
      toast(`Couldn't open the file: ${(e as Error).message}`, 'error');
    }
    return null;
  } finally {
    set({ busy: null });
  }
}

/** Closes the active tab without asking. */
export function closeDocument() {
  const id = get().activeTab;
  if (id) closeTab(id);
}

/* ------------------------------------------------------------------ */
/* Page operations                                                     */
/* ------------------------------------------------------------------ */

export function rotatePages(ids: string[], delta: 90 | -90 | 180) {
  const want = new Set(ids);
  commit((s) => ({
    pages: s.pages.map((p) => (want.has(p.id) ? { ...p, rotation: (((p.rotation + delta) % 360) + 360) % 360 as Rotation } : p)),
  }));
}

export function deletePages(ids: string[]) {
  const s = get();
  const want = new Set(ids);
  if (s.pages.every((p) => want.has(p.id))) {
    toast('A document needs at least one page', 'error');
    return;
  }
  commit((st) => ({
    pages: st.pages.filter((p) => !want.has(p.id)),
    objects: st.objects.filter((o) => !want.has(o.page)),
  }));
  set((st) => ({
    pageSelection: [],
    currentPage: Math.min(st.currentPage, st.pages.length - 1),
  }));
}

/** Moves the given pages so they sit before `before` (an index in the current order). */
export function movePages(ids: string[], before: number) {
  const s = get();
  const want = new Set(ids);
  const moving = s.pages.filter((p) => want.has(p.id));
  const head = s.pages.slice(0, before).filter((p) => !want.has(p.id));
  const tail = s.pages.slice(before).filter((p) => !want.has(p.id));
  const next = [...head, ...moving, ...tail];
  if (next.every((p, i) => p === s.pages[i])) return;
  commit(() => ({ pages: next }));
}

export function duplicatePages(ids: string[]) {
  const want = new Set(ids);
  commit((s) => {
    const pages: PageItem[] = [];
    const objects = [...s.objects];
    for (const p of s.pages) {
      pages.push(p);
      if (!want.has(p.id)) continue;
      const copy = { ...p, id: uid() };
      pages.push(copy);
      for (const o of s.objects) if (o.page === p.id) {
        const id = o.type === 'existing' ? existingId(copy.id, o.orig) : uid();
        objects.push({ ...structuredClone(o), id, page: copy.id });
      }
    }
    return { pages, objects };
  });
}

const blankDocs = new Map<string, string>();

async function blankSource(w: number, h: number): Promise<{ doc: SourceDoc; page: PageItem } | string> {
  const key = `${Math.round(w)}x${Math.round(h)}`;
  const existing = blankDocs.get(key);
  if (existing && get().docs[existing]) return existing;
  const d = await PDFDocument.create();
  d.addPage([w, h]);
  const bytes = await d.save();
  const { doc, pages } = await loadSource(bytes, 'Blank page', async () => null);
  blankDocs.set(key, doc.id);
  return { doc, page: pages[0] };
}

export async function insertBlankPage(at: number, size?: { w: number; h: number }) {
  const s = get();
  const ref = s.pages[Math.min(at, s.pages.length - 1)] ?? s.pages[s.pages.length - 1];
  const w = size?.w ?? (ref ? (ref.rotation % 180 ? ref.h : ref.w) : 612);
  const h = size?.h ?? (ref ? (ref.rotation % 180 ? ref.w : ref.h) : 792);
  const res = await blankSource(w, h);
  let page: PageItem;
  if (typeof res === 'string') {
    const doc = get().docs[res];
    const pg = await doc.pdf.getPage(1);
    const vp = pg.getViewport({ scale: 1 });
    page = { id: uid(), src: res, index: 0, rotation: 0, w: vp.width, h: vp.height, baseRotate: 0, m: vp.transform as PageItem['m'] };
  } else {
    set((st) => ({ docs: { ...st.docs, [res.doc.id]: res.doc } }));
    page = res.page;
  }
  commit((st) => {
    const pages = [...st.pages];
    pages.splice(at, 0, page);
    return { pages };
  });
  scrollToPage(at);
}

export async function insertDocuments(picked: Picked[], at: number) {
  const pdfs = picked.filter((p) => /\.pdf$/i.test(p.file.name) || p.file.type === 'application/pdf');
  if (!pdfs.length) return;
  set({ busy: 'Inserting pages…' });
  try {
    const added: PageItem[] = [];
    const docs: Record<string, SourceDoc> = {};
    for (const p of pdfs) {
      const l = await loadFile(p.file);
      docs[l.doc.id] = l.doc;
      added.push(...l.pages);
    }
    set((st) => ({ docs: { ...st.docs, ...docs } }));
    commit((st) => {
      const pages = [...st.pages];
      pages.splice(at, 0, ...added);
      return { pages };
    });
    for (const d of Object.values(docs)) void measureGuessed(d, (changed) => applyGeometry(d.id, changed));
    toast(`Inserted ${added.length} page${added.length === 1 ? '' : 's'}`, 'success');
    scrollToPage(at);
  } catch (e) {
    if (!(e instanceof PasswordCancelled)) toast(`Couldn't insert: ${(e as Error).message}`, 'error');
  } finally {
    set({ busy: null });
  }
}

/**
 * Puts measured page sizes in place of the guesses a large document opened
 * with (see loadSource), everywhere the pages appear, history included.
 * Not an edit: nothing becomes undoable or dirty.
 */
function applyGeometry(src: string, changed: Map<number, PageGeometry>) {
  const fixed = new Map<PageItem[], PageItem[]>();
  const fix = (list: PageItem[]) => {
    let out = fixed.get(list);
    if (!out) {
      const hit = (p: PageItem) => p.src === src && changed.has(p.index);
      out = list.some(hit) ? list.map((p) => (hit(p) ? { ...p, ...changed.get(p.index)! } : p)) : list;
      fixed.set(list, out);
    }
    return out;
  };
  const fixSnap = (sn: Snapshot) => {
    const pages = fix(sn.pages);
    return pages === sn.pages ? sn : { ...sn, pages };
  };
  const fixAll = (list: Snapshot[]) => {
    const out = list.map(fixSnap);
    return out.some((sn, i) => sn !== list[i]) ? out : list;
  };
  set((s) => ({
    pages: fix(s.pages),
    past: fixAll(s.past),
    future: fixAll(s.future),
    gestureBase: s.gestureBase && fixSnap(s.gestureBase),
    // A document in a background tab gets its measured sizes too.
    tabs: s.tabs.map((t) =>
      t.saved?.docs[src]
        ? {
            ...t,
            saved: {
              ...t.saved,
              pages: fix(t.saved.pages),
              past: fixAll(t.saved.past),
              future: fixAll(t.saved.future),
              gestureBase: t.saved.gestureBase && fixSnap(t.saved.gestureBase),
            },
          }
        : t,
    ),
  }));
}

export function setMeta(meta: DocMeta) {
  commit(() => ({ meta }));
}

/** Replaces the bookmarks as one undoable step. */
export function setOutline(outline: Bookmark[]) {
  commit(() => ({ outline }));
}

/** Where the viewer is scrolled to: the page, and how far down it (page points). */
export function currentView() {
  return viewportProbe?.() ?? null;
}

/* ------------------------------------------------------------------ */
/* Search                                                              */
/* ------------------------------------------------------------------ */

let searchRun = 0;
/** For each page, which text (see pageTextKey) the current hits were found in. */
const searchedText = new Map<string, string>();

export interface MatchOptions {
  matchCase: boolean;
  wholeWord: boolean;
}

/** A global regular expression finding `query` the way search and replace do. */
export function matcher(query: string, { matchCase, wholeWord }: MatchOptions) {
  const body = query.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // A word boundary that knows letters outside ASCII.
  const src = wholeWord ? `(?<![\\p{L}\\p{N}_])${body}(?![\\p{L}\\p{N}_])` : body;
  return new RegExp(src, `gu${matchCase ? '' : 'i'}`);
}

/** Matches of `re` in a page's text; `parts` index the text layer's items. */
function pageHits(page: PageItem, tc: TextContent, re: RegExp, limit: number): SearchHit[] {
  const hits: SearchHit[] = [];
  const items = textItems(tc);
  // Concatenate items, remembering where each character came from.
  let text = '';
  const owner: number[] = [];
  const offset: number[] = [];
  items.forEach((it, i) => {
    for (let k = 0; k < it.str.length; k++) {
      owner.push(i);
      offset.push(k);
    }
    text += it.str;
    if (it.hasEOL) {
      text += ' ';
      owner.push(-1);
      offset.push(0);
    }
  });
  re.lastIndex = 0;
  while (hits.length < limit) {
    const found = re.exec(text);
    if (!found) break;
    const at = found.index;
    const len = found[0].length;
    if (!len) break;
    const parts: SearchPart[] = [];
    for (let c = at; c < at + len; c++) {
      const item = owner[c];
      if (item < 0) continue;
      const last = parts[parts.length - 1];
      if (last && last.item === item && last.end === offset[c]) last.end++;
      else parts.push({ item, start: offset[c], end: offset[c] + 1 });
    }
    hits.push({
      page: page.id,
      parts,
      before: text.slice(Math.max(0, at - 40), at).replace(/\s+/g, ' '),
      match: text.slice(at, at + len),
      after: text.slice(at + len, at + len + 60).replace(/\s+/g, ' '),
    });
  }
  return hits;
}

const objectsOn = (objects: Obj[], pageId: string) => objects.filter((o) => o.page === pageId);

/** The latest search in each tab; an older one stops when a newer one starts. */
const searchRuns = new Map<string | null, number>();

/** Searches the document; `quiet` doesn't jump to the first hit while results come in. */
export async function runSearch(query: string, opts: Partial<MatchOptions> & { quiet?: boolean } = {}) {
  const run = ++searchRun;
  // Results belong to the tab the search started in, even if another is active by the time they arrive.
  const tab = get().activeTab;
  searchRuns.set(tab, run);
  const stale = () => searchRuns.get(tab) !== run || !tabState(tab);
  const q = query.trim();
  const matchCase = opts.matchCase ?? get().search.matchCase;
  const wholeWord = opts.wholeWord ?? get().search.wholeWord;
  patchTab(tab, { search: { query, matchCase, wholeWord, hits: [], active: -1, running: !!q } });
  if (!q) return;
  const re = matcher(q, { matchCase, wholeWord });
  const hits: SearchHit[] = [];
  const { pages, docs, objects, ocr } = tabState(tab)!;
  for (const page of pages) {
    const doc = docs[page.src];
    if (!doc) continue;
    // The text as the page shows it now, Edit-mode changes included (same as its text layer).
    const { key, content } = await pageText(doc, page, objectsOn(objects, page.id), ocr[ocrKey(page)]);
    if (stale()) return;
    searchedText.set(page.id, key);
    hits.push(...pageHits(page, content, re, Math.max(0, 5000 - hits.length)));
    if (hits.length && tabState(tab)!.search.hits.length === 0) {
      patchTab(tab, (s) => ({ search: { ...s.search, hits: [...hits], active: 0 } }));
      if (get().activeTab === tab && !opts.quiet) gotoHit(0);
    }
  }
  if (stale()) return;
  patchTab(tab, (s) => ({ search: { ...s.search, hits, running: false, active: hits.length ? Math.max(0, s.search.active) : -1 } }));
}

/** True when a finished search looked at different text than the page's text layer now shows. */
export function searchIsStale(pageId: string, key: string) {
  const { query, running } = get().search;
  return !!query.trim() && !running && searchedText.has(pageId) && searchedText.get(pageId) !== key;
}

/** Searches one page again after its text changed, keeping the other pages' hits. */
export async function refreshSearchPage(pageId: string) {
  const s = get();
  const q = s.search.query.trim();
  const page = s.pages.find((p) => p.id === pageId);
  const doc = page && s.docs[page.src];
  if (!q || s.search.running || !page || !doc) return;
  const run = searchRun;
  const { key, content } = await pageText(doc, page, objectsOn(s.objects, pageId), s.ocr[ocrKey(page)]);
  if (run !== searchRun) return;
  const fresh = pageHits(page, content, matcher(q, get().search), 5000);
  searchedText.set(pageId, key);
  set((st) => {
    const order = new Map(st.pages.map((p, i) => [p.id, i]));
    const at = order.get(pageId) ?? -1;
    const pos = (h: SearchHit) => order.get(h.page) ?? -1;
    const before = st.search.hits.filter((h) => pos(h) < at);
    const after = st.search.hits.filter((h) => pos(h) > at);
    const old = st.search.hits.length - before.length - after.length;
    const hits = [...before, ...fresh, ...after];
    let active = st.search.active;
    if (active >= before.length + old) active += fresh.length - old;
    else if (active >= before.length) active = before.length + Math.min(active - before.length, Math.max(0, fresh.length - 1));
    return { search: { ...st.search, hits, active: hits.length ? Math.min(Math.max(0, active), hits.length - 1) : -1 } };
  });
}

export function gotoHit(i: number) {
  const s = get();
  const n = s.search.hits.length;
  if (!n) return;
  const idx = ((i % n) + n) % n;
  const hit = s.search.hits[idx];
  set({ search: { ...s.search, active: idx } });
  const pageIndex = s.pages.findIndex((p) => p.id === hit.page);
  if (pageIndex >= 0) set({ scrollReq: { page: pageIndex, y: -1, ts: Date.now() } });
}

export function clearSearch() {
  searchRun++;
  searchRuns.delete(get().activeTab);
  for (const p of get().pages) searchedText.delete(p.id);
  const { matchCase, wholeWord } = get().search;
  set({ search: { query: '', matchCase, wholeWord, hits: [], active: -1, running: false } });
}

/* ------------------------------------------------------------------ */
/* Tabs                                                                */
/* ------------------------------------------------------------------ */

/*
 * Each open document is a tab. The active tab's state lives in the store's
 * top-level fields, so the rest of the app reads and changes "the document"
 * without knowing about tabs; background tabs keep theirs in `Tab.saved` and
 * swap back in when activated. A document is its Snapshot (whatever undo
 * covers, so new content fields come along automatically) plus the fields
 * listed here; everything else (tool, sidebar, dialogs, style, ...) is shared
 * by all tabs.
 */
const DOC_KEYS = [
  'docs',
  'fileName',
  'fileHandle',
  'dirty',
  'past',
  'future',
  'gestureBase',
  'zoom',
  'fit',
  'currentPage',
  'scrollReq',
  'selection',
  'editing',
  'openNote',
  'pageSelection',
  'organize',
  'search',
] as const satisfies readonly (keyof State)[];

/** One document's state: its content (everything undo covers) plus how it's being viewed. */
export type DocState = Snapshot & Pick<State, (typeof DOC_KEYS)[number]>;

export type { Snapshot };
export { snap };

function freshDoc(): DocState {
  return {
    docs: {},
    pages: [],
    objects: [],
    meta: EMPTY_META,
    ocr: {},
    envelope: null,
    outline: null,
    fileName: '',
    fileHandle: null,
    dirty: false,
    past: [],
    future: [],
    gestureBase: null,
    zoom: VIEW_PREF.zoom,
    fit: VIEW_PREF.fit,
    currentPage: 0,
    scrollReq: { page: 0, ts: Date.now() },
    selection: [],
    editing: null,
    openNote: null,
    pageSelection: [],
    organize: false,
    search: { query: '', matchCase: false, wholeWord: false, hits: [], active: -1, running: false },
  };
}

function liveDoc(s: State): DocState {
  const d: Partial<Record<keyof DocState, unknown>> = snap(s);
  for (const k of DOC_KEYS) d[k] = s[k];
  return d as DocState;
}

/** A tab's document state, wherever it currently lives; null if there's no such tab. `null` means the active one. */
export function tabState(id: string | null): DocState | null {
  const s = get();
  if (id === null || id === s.activeTab) return liveDoc(s);
  return s.tabs.find((t) => t.id === id)?.saved ?? null;
}

/** Changes one tab's state, active or not. */
export function patchTab(id: string | null, patch: Partial<DocState> | ((d: DocState) => Partial<DocState>)) {
  const s = get();
  if (id === null || id === s.activeTab) {
    set(typeof patch === 'function' ? patch(liveDoc(s)) : patch);
    return;
  }
  set({
    tabs: s.tabs.map((t) => (t.id === id && t.saved ? { id, saved: { ...t.saved, ...(typeof patch === 'function' ? patch(t.saved) : patch) } } : t)),
  });
}

export const anyDirty = () => get().tabs.some((t) => tabState(t.id)?.dirty);

/** Where the viewer is scrolled to, reported by the mounted viewer so a tab can come back to the same spot. */
type ViewportProbe = () => { page: number; y: number; left: number } | null;
let viewportProbe: ViewportProbe | null = null;

export function setViewportProbe(probe: ViewportProbe) {
  viewportProbe = probe;
  return () => {
    if (viewportProbe === probe) viewportProbe = null;
  };
}

/** The active tab's state as it should be kept while in the background. */
function stash(s: State): DocState {
  if (s.gestureBase) endGesture();
  const d = liveDoc(get());
  const at = s.organize ? null : viewportProbe?.();
  return { ...d, editing: null, gestureBase: null, scrollReq: at ? { ...at, ts: 0 } : d.scrollReq };
}

/** The store fields that make `saved` the active tab. */
function unstash(saved: DocState): Partial<State> {
  return { ...saved, liveHoles: [], scrollReq: saved.scrollReq ? { ...saved.scrollReq, ts: Date.now() } : null };
}

/** Adds a tab after the others and makes it active. Returns its id. */
export function openTab(doc: Partial<DocState>, id = uid()): string {
  const s = get();
  const tabs = s.tabs.map((t) => (t.id === s.activeTab ? { id: t.id, saved: stash(s) } : t));
  set({ ...unstash({ ...freshDoc(), ...doc }), tabs: [...tabs, { id, saved: null }], activeTab: id });
  return id;
}

export function switchTab(id: string) {
  const s = get();
  const target = s.tabs.find((t) => t.id === id);
  if (id === s.activeTab || !target?.saved) return;
  const current = stash(s);
  set({
    ...unstash(target.saved),
    tabs: get().tabs.map((t) => (t.id === id ? { id, saved: null } : t.id === s.activeTab ? { id: t.id, saved: current } : t)),
    activeTab: id,
  });
}

/** Ctrl+Tab and Ctrl+Shift+Tab. */
export function cycleTab(dir: 1 | -1) {
  const { tabs, activeTab } = get();
  if (tabs.length < 2) return;
  const i = tabs.findIndex((t) => t.id === activeTab);
  switchTab(tabs[(i + dir + tabs.length) % tabs.length].id);
}

/** Moves a tab to position `to` in the tab bar. */
export function moveTab(id: string, to: number) {
  const tabs = get().tabs;
  const from = tabs.findIndex((t) => t.id === id);
  if (from < 0 || from === to) return;
  const next = tabs.filter((t) => t.id !== id);
  next.splice(Math.max(0, Math.min(next.length, to)), 0, tabs[from]);
  set({ tabs: next });
}

/** Closes a tab without asking; the next one to the right (or left) becomes active. */
export function closeTab(id: string) {
  const s = get();
  const i = s.tabs.findIndex((t) => t.id === id);
  if (i < 0) return;
  const doc = tabState(id)!;
  for (const d of Object.values(doc.docs)) void d.pdf.loadingTask.destroy();
  forgetLiveSources(Object.keys(doc.docs));
  searchRuns.delete(id);
  const tabs = s.tabs.filter((t) => t.id !== id);
  if (id !== s.activeTab) {
    set({ tabs });
    return;
  }
  const next = tabs[Math.min(i, tabs.length - 1)];
  if (!next?.saved) {
    set({ ...freshDoc(), scrollReq: null, liveHoles: [], tabs: [], activeTab: null });
    return;
  }
  set({ ...unstash(next.saved), tabs: tabs.map((t) => (t.id === next.id ? { id: t.id, saved: null } : t)), activeTab: next.id });
}

/** The tab showing this file, if it's already open. */
export async function findTab(ref: FileRef): Promise<string | null> {
  for (const t of get().tabs) {
    const h = tabState(t.id)?.fileHandle;
    if (!h) continue;
    if (isPathRef(ref) || isPathRef(h)) {
      if (isPathRef(ref) && isPathRef(h) && ref.path.toLowerCase() === h.path.toLowerCase()) return t.id;
    } else if (await ref.isSameEntry(h).catch(() => false)) return t.id;
  }
  return null;
}

/* Remember the sidebar panel and how documents are zoomed for next time. */
let viewPrefTimer = 0;
useStore.subscribe((s, prev) => {
  if (s.sidebar !== prev.sidebar) savePref('sidebar', s.sidebar ?? 'none');
  if (s.activeTab !== prev.activeTab || !s.pages.length) return;
  if (s.fit !== prev.fit || (!s.fit && s.zoom !== prev.zoom)) {
    clearTimeout(viewPrefTimer);
    viewPrefTimer = window.setTimeout(() => {
      const { fit, zoom } = get();
      VIEW_PREF.fit = fit;
      VIEW_PREF.zoom = fit ? VIEW_PREF.zoom : zoom;
      savePref('view', VIEW_PREF);
    }, 400);
  }
});

export const actions = { get, set };
