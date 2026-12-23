/**
 * The open document's comments: the ones its files already have (read once per
 * file, in the background), everything merged into threads, and the changes
 * made to them. Every change is one undo step.
 */
import { useMemo } from 'react';
import { create } from 'zustand';
import { AnnotationType } from 'pdfjs-dist';
import type { ExistingObj, Obj, PageItem, ReviewState, SourceDoc } from '../types';
import { commit, deleteObjects, updateObjects, useStore } from '../store';
import {
  buildThreads,
  isCommentAnnotation,
  readComments,
  type FileComment,
  type RawAnnotation,
  type Thread,
  type ThreadFilter,
  type ThreadSort,
} from './threads';
import { uid } from './util';

/** Comments found in each open source document. */
export const useFileComments = create<{ byDoc: Record<string, FileComment[]> }>()(() => ({ byDoc: {} }));

const T = AnnotationType;
const TYPES = new Set([
  T.TEXT, T.FREETEXT, T.LINE, T.SQUARE, T.CIRCLE, T.POLYGON, T.POLYLINE, T.HIGHLIGHT,
  T.UNDERLINE, T.SQUIGGLY, T.STRIKEOUT, T.STAMP, T.CARET, T.INK, T.FILEATTACHMENT,
]);
/** Long documents fill the list as they're read. */
const PUBLISH_EVERY = 20;

const reading = new Map<string, Promise<FileComment[]>>();

async function read(doc: SourceDoc): Promise<FileComment[]> {
  const publish = (list: FileComment[]) => useFileComments.setState((s) => ({ byDoc: { ...s.byDoc, [doc.id]: list } }));
  // One pass finds the pages with comments; only those are read in full (with the text under markups).
  const all = ((await doc.pdf.getAnnotationsByType(TYPES, new Set())) ?? []) as (RawAnnotation & { pageIndex: number })[];
  const pages = [...new Set(all.filter((a) => a && isCommentAnnotation(a)).map((a) => a.pageIndex))].sort((a, b) => a - b);
  const out: FileComment[] = [];
  for (const [i, index] of pages.entries()) {
    try {
      const page = await doc.pdf.getPage(index + 1);
      out.push(...readComments((await page.getAnnotations({ intent: 'any' })) as RawAnnotation[], index));
    } catch (e) {
      console.warn(`Comments on page ${index + 1} could not be read`, e);
    }
    if (i % PUBLISH_EVERY === PUBLISH_EVERY - 1) publish([...out]);
  }
  publish(out);
  return out;
}

/** The comments a source file has, once all of them are read. */
export function fileComments(doc: SourceDoc) {
  let p = reading.get(doc.id);
  if (!p) {
    p = read(doc);
    p.catch((e) => {
      reading.delete(doc.id);
      console.warn('Comments could not be read', e);
    });
    reading.set(doc.id, p);
  }
  return p;
}

useStore.subscribe((s, prev) => {
  if (s.docs === prev.docs) return;
  for (const id of reading.keys()) if (!s.docs[id]) reading.delete(id);
  const known = useFileComments.getState().byDoc;
  if (Object.keys(known).some((id) => !s.docs[id])) {
    useFileComments.setState({ byDoc: Object.fromEntries(Object.entries(known).filter(([id]) => s.docs[id])) });
  }
  for (const doc of Object.values(s.docs)) void fileComments(doc).catch(() => {});
});

/* ------------------------------------------------------------------ */
/* Threads                                                              */
/* ------------------------------------------------------------------ */

let last: { pages: PageItem[]; objects: Obj[]; byDoc: Record<string, FileComment[]>; user: string; threads: Thread[] } | null = null;

/** Every comment in the document, in reading order. The panel, the badge and the pages share one list. */
export function threadsOf(pages: PageItem[], objects: Obj[], byDoc: Record<string, FileComment[]>, user: string) {
  if (last && last.pages === pages && last.objects === objects && last.byDoc === byDoc && last.user === user) return last.threads;
  last = { pages, objects, byDoc, user, threads: buildThreads(pages, objects, byDoc, user) };
  return last.threads;
}

export function useThreads() {
  const pages = useStore((s) => s.pages);
  const objects = useStore((s) => s.objects);
  const user = useStore((s) => s.userName);
  const byDoc = useFileComments((s) => s.byDoc);
  return useMemo(() => threadsOf(pages, objects, byDoc, user), [pages, objects, byDoc, user]);
}

export const NO_FILTER: ThreadFilter = { kind: null, author: null, status: null };

/** How the panel shows the comments. */
export const useCommentView = create<{
  /** The comment picked in the panel, outlined on its page until something else is. */
  focus: string | null;
  /** Page edits (text, shapes, images...) instead of comments. */
  edits: boolean;
  filter: ThreadFilter;
  sort: ThreadSort;
}>()(() => ({ focus: null, edits: false, filter: NO_FILTER, sort: 'page' }));

useStore.subscribe((s, prev) => {
  // Another document has other people and kinds in it.
  if (s.activeTab !== prev.activeTab) useCommentView.setState({ edits: false, filter: NO_FILTER });
  if (!useCommentView.getState().focus) return;
  if (s.selection !== prev.selection || s.openNote !== prev.openNote || s.tool !== prev.tool || s.activeTab !== prev.activeTab) useCommentView.setState({ focus: null });
});

/* ------------------------------------------------------------------ */
/* Changes                                                              */
/* ------------------------------------------------------------------ */

const isUnchanged = (o: ExistingObj) => o.comment === undefined && !o.removed && !o.replies?.length && !o.statuses?.length && !o.removedReplies?.length;

type Patch = Partial<Pick<ExistingObj, 'comment' | 'replies' | 'statuses' | 'removed' | 'removedReplies'>>;

/** Changes the thread's object; a comment from the file gets one to hold the changes, for as long as there are any. */
function change(t: Thread, patch: (o: Obj | ExistingObj) => Patch) {
  const { file } = t;
  const now = useStore.getState();
  const obj = now.objects.find((o) => o.id === t.id);
  // Text still being typed when its comment was deleted, or its document closed, goes with it.
  if (file ? (obj?.type === 'existing' && obj.removed) || !now.pages.some((p) => p.id === t.page) : !obj) return;
  if (!file) {
    updateObjects([t.id], patch as (o: Obj) => Partial<Obj>);
    return;
  }
  commit((s) => {
    const at = s.objects.findIndex((o) => o.id === t.id);
    const cur = (at >= 0 ? s.objects[at] : { id: t.id, page: t.page, created: Date.now(), opacity: 1, type: 'existing', orig: file.id, ...t.box }) as ExistingObj;
    const next = { ...cur, ...patch(cur) };
    const objects = s.objects.slice();
    if (isUnchanged(next)) {
      if (at >= 0) objects.splice(at, 1);
    } else if (at >= 0) objects[at] = next;
    else objects.push(next);
    return { objects };
  });
}

const some = <V>(list: V[]) => (list.length ? list : undefined);

export function setCommentText(t: Thread, text: string) {
  if (text === t.text) return;
  change(t, () => ({ comment: t.file && text === t.file.text ? undefined : text }));
}

/** Answers the comment, or one of its answers. */
export function addReply(t: Thread, text: string, to?: string) {
  const body = text.trim();
  if (!body) return;
  const author = useStore.getState().userName;
  change(t, (o) => ({ replies: [...(o.replies ?? []), { id: uid(), author, created: Date.now(), text: body, ...(to ? { to } : {}) }] }));
}

export function editReply(t: Thread, id: string, text: string) {
  const body = text.trim();
  if (!body || t.replies.find((r) => r.id === id)?.text === body) return;
  change(t, (o) => ({ replies: o.replies?.map((r) => (r.id === id ? { ...r, text: body } : r)) }));
}

/** Deletes an answer; answers to it move up to what it answered. */
export function removeReply(t: Thread, id: string) {
  change(t, (o) => {
    const mine = o.replies?.find((r) => r.id === id);
    if (!mine) return { removedReplies: [...((o as ExistingObj).removedReplies ?? []), id] };
    const rest = o.replies!.filter((r) => r !== mine);
    return { replies: some(rest.map((r) => (r.to === id ? { ...r, to: mine.to } : r))) };
  });
}

/** Sets this user's status for the comment, which then is the one that shows. Everyone else's is kept. */
export function setStatus(t: Thread, state: ReviewState) {
  const author = useStore.getState().userName;
  if ((t.status?.state ?? 'None') === state && (state === 'None' || t.status?.author === author)) return;
  change(t, (o) => {
    const others = (o.statuses ?? []).filter((s) => s.author !== author);
    // Going back to what the comment had before leaves nothing to save.
    const before = [...(t.file?.statuses ?? []), ...others].sort((a, b) => a.created - b.created).at(-1);
    const same = state === (before?.state ?? 'None') && (state === 'None' || before?.author === author);
    return { statuses: some(same ? others : [...others, { id: uid(), author, created: Date.now(), state }]) };
  });
}

export function removeThread(t: Thread) {
  if (t.file) change(t, () => ({ removed: true, comment: undefined, replies: undefined, statuses: undefined, removedReplies: undefined }));
  else deleteObjects([t.id]);
  if (useStore.getState().openNote === t.id) useStore.setState({ openNote: null });
}
