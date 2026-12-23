/**
 * Comments as threads. A thread is a comment made in Folio, or one the PDF
 * already has, with the answers to it and its status. This module reads the
 * file's comments out of pdf.js's annotation data and merges both kinds; it
 * knows nothing about the open document (see lib/comments.ts for that).
 */
import { PDFDateString } from 'pdfjs-dist';
import type { ExistingObj, Matrix, Obj, ObjType, PageItem, Rect, Reply, ReviewState, StatusMark } from '../types';
import { applyMatrix, existingId, objBounds, unionRects } from './geometry';
import { measureText } from './fonts';
import { stampWords } from './stamps';

/** What a comment is; the file can hold kinds Folio doesn't make itself. */
export type ThreadKind = Exclude<ObjType, 'link' | 'existing'> | 'shape' | 'insertion' | 'replacement' | 'attachment';

/** Annotation types that are comments, and what Folio calls them. */
const KINDS: Record<string, ThreadKind> = {
  Text: 'note',
  FreeText: 'text',
  Line: 'line',
  Square: 'rect',
  Circle: 'ellipse',
  Polygon: 'shape',
  PolyLine: 'shape',
  Highlight: 'highlight',
  Underline: 'underline',
  Squiggly: 'underline',
  StrikeOut: 'strike',
  Stamp: 'stamp',
  Caret: 'insertion',
  Ink: 'ink',
  FileAttachment: 'attachment',
};
export const COMMENT_SUBTYPES = new Set(Object.keys(KINDS));

const STATES: ReviewState[] = ['None', 'Accepted', 'Rejected', 'Cancelled', 'Completed'];

/** Annotation flags. */
const HIDDEN = 2;
const NO_VIEW = 32;
const REQUEST_STAMP = 64 | 128 | 512;

/** The parts of pdf.js's annotation data used here. */
export interface RawAnnotation {
  id: string;
  subtype: string;
  annotationFlags?: number;
  rect: number[];
  quadPoints?: ArrayLike<number> | null;
  color?: ArrayLike<number> | null;
  titleObj?: { str: string };
  contentsObj?: { str: string };
  creationDate?: string | null;
  modificationDate?: string | null;
  inReplyTo?: string | null;
  replyType?: string | null;
  state?: string | null;
  stateModel?: string | null;
  hasAppearance?: boolean;
  /** The page text under a text markup. */
  overlaidText?: string;
  /** What a text box says, one entry per line. */
  textContent?: string[];
}

export interface FileReply {
  id: string;
  author: string;
  created: number;
  text: string;
  /** The answer this one answers; the comment itself when absent. */
  to?: string;
}

/** A comment the PDF already has. Geometry is in PDF user space. */
export interface FileComment {
  id: string;
  /** Page index in its source file. */
  index: number;
  subtype: string;
  kind: ThreadKind;
  author: string;
  created: number;
  text: string;
  quote?: string;
  color?: string;
  /** Where it is on the page: a box, or a markup's lines. */
  rects: [number, number, number, number][];
  /** Nothing in the file draws it: the reader shows an icon. */
  icon: boolean;
  replies: FileReply[];
  /** Each person's current status, oldest first. */
  statuses: StatusMark[];
}

/** An id for an annotation that isn't an object of its own in the file (pdf.js numbers those as it goes). */
export function directId(subtype: string, rect: ArrayLike<number>) {
  return `direct:${subtype}:${Math.min(rect[0], rect[2]).toFixed(1)}:${Math.max(rect[1], rect[3]).toFixed(1)}`;
}

/** The locked stamps holding signatures of a signature request (see lib/envelope). */
const isRequestStamp = (a: RawAnnotation) => a.subtype === 'Stamp' && ((a.annotationFlags ?? 0) & REQUEST_STAMP) === REQUEST_STAMP && !!a.contentsObj?.str.startsWith('Signed by ');

/** Whether pdf.js's annotation is a comment (or part of a comment's thread). */
export const isCommentAnnotation = (a: RawAnnotation) => COMMENT_SUBTYPES.has(a.subtype) && !isRequestStamp(a);

const lines = (s: string | undefined) => (s ?? '').replace(/\r\n?/g, '\n');

/** pdf.js hands over states and dates as they are in the file, which may be UTF-16. */
const plain = (s: string | null | undefined) => (s?.startsWith('\xfe\xff') ? s.slice(2).replace(/\0/g, '') : (s ?? ''));

function dateOf(a: RawAnnotation) {
  const d = PDFDateString.toDateObject(plain(a.creationDate)) ?? PDFDateString.toDateObject(plain(a.modificationDate));
  return d ? d.getTime() : 0;
}

const hex = (c: ArrayLike<number> | null | undefined) => (c && c.length === 3 ? `#${Array.from(c, (v) => Math.round(v).toString(16).padStart(2, '0')).join('')}` : undefined);

function rectsOf(a: RawAnnotation): FileComment['rects'] {
  const q = a.quadPoints;
  if (q && q.length >= 8) {
    const out: FileComment['rects'] = [];
    for (let i = 0; i + 7 < q.length; i += 8) {
      const xs = [q[i], q[i + 2], q[i + 4], q[i + 6]];
      const ys = [q[i + 1], q[i + 3], q[i + 5], q[i + 7]];
      out.push([Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]);
    }
    return out;
  }
  const [x1, y1, x2, y2] = a.rect;
  return [[Math.min(x1, x2), Math.min(y1, y2), Math.max(x1, x2), Math.max(y1, y2)]];
}

/** Each person's newest mark; `marks` in the order they were made. */
function newestPerPerson(marks: StatusMark[]) {
  const by = new Map<string, StatusMark>();
  for (const m of marks) {
    by.delete(m.author);
    by.set(m.author, m);
  }
  return [...by.values()];
}

/** The comments on a page, from all of its annotations as pdf.js reports them (intent "any"). */
export function readComments(all: RawAnnotation[], index: number): FileComment[] {
  const found = all.filter(isCommentAnnotation).map((a) => (a.id.startsWith('annot_') ? { ...a, id: directId(a.subtype, a.rect) } : a));
  const byId = new Map(found.map((a) => [a.id, a]));
  const parentOf = (a: RawAnnotation) => (a.inReplyTo ? byId.get(a.inReplyTo) : undefined);
  const isState = (a: RawAnnotation) => !!a.state && !!a.inReplyTo;
  /** The comment a thread hangs on; a broken loop ends where it started. */
  const rootOf = (a: RawAnnotation) => {
    const seen = new Set([a]);
    let at = a;
    for (let p = parentOf(at); p && !seen.has(p); p = parentOf(at)) {
      seen.add(p);
      at = p;
    }
    return at;
  };
  /** What an answer or a status is about: the nearest comment or answer above it. */
  const subjectOf = (a: RawAnnotation) => {
    const seen = new Set([a]);
    let p = parentOf(a);
    while (p && !seen.has(p) && (isState(p) || p.replyType === 'Group')) {
      seen.add(p);
      p = parentOf(p) ?? p;
    }
    return p;
  };

  const out = new Map<string, FileComment>();
  const roots = found.filter((a) => rootOf(a) === a && !isState(a));
  for (const a of roots) {
    // Comments someone hid stay out of the list; answers whose comment is gone are always flagged hidden.
    if ((a.annotationFlags ?? 0) & (HIDDEN | NO_VIEW) && !a.inReplyTo) continue;
    const group = found.filter((b) => b !== a && b.replyType === 'Group' && rootOf(b) === a);
    const struck = group.find((b) => b.subtype === 'StrikeOut');
    out.set(a.id, {
      id: a.id,
      index,
      subtype: a.subtype,
      kind: a.subtype === 'Caret' && struck ? 'replacement' : KINDS[a.subtype],
      author: a.titleObj?.str || '',
      created: dateOf(a),
      text: lines(a.contentsObj?.str) || (a.subtype === 'FreeText' ? (a.textContent ?? []).join('\n').trim() : ''),
      quote: (a.overlaidText || struck?.overlaidText || '').replace(/\s+/g, ' ').trim() || undefined,
      color: hex(a.color),
      rects: [a, ...group].flatMap(rectsOf),
      icon: a.subtype === 'Text' && !a.hasAppearance,
      replies: [],
      statuses: [],
    });
  }

  const marks = new Map<string, StatusMark[]>();
  for (const a of found) {
    if (!a.inReplyTo || a.replyType === 'Group') continue;
    const root = rootOf(a);
    const comment = out.get(root.id);
    const subject = subjectOf(a);
    if (!comment || !subject || root === a) continue;
    if (isState(a)) {
      // Check marks ("Marked") are a reader's private to-do list, and answers' own states aren't shown; both are kept.
      const state = STATES.find((s) => s === plain(a.state));
      if (!state || (a.stateModel && plain(a.stateModel) !== 'Review') || subject !== root) continue;
      const list = marks.get(root.id) ?? [];
      marks.set(root.id, list);
      list.push({ id: a.id, author: a.titleObj?.str || '', created: dateOf(a), state });
    } else {
      comment.replies.push({ id: a.id, author: a.titleObj?.str || '', created: dateOf(a), text: lines(a.contentsObj?.str), ...(subject === root ? {} : { to: subject.id }) });
    }
  }
  for (const [id, list] of marks) out.get(id)!.statuses = newestPerPerson(list.sort((a, b) => a.created - b.created));
  return [...out.values()];
}

/* ------------------------------------------------------------------ */
/* Threads                                                              */
/* ------------------------------------------------------------------ */

export interface ThreadReply {
  id: string;
  author: string;
  created: number;
  text: string;
  /** How far it's nested under the comment, from 0. */
  depth: number;
  /** Written in Folio since the file was opened, so its wording can change. */
  own: boolean;
}

export interface Thread {
  /** The Folio object's id, or `existingId` for a comment that was already in the file. */
  id: string;
  page: string;
  /** Position of its page in the document. */
  index: number;
  kind: ThreadKind;
  author: string;
  /** 0 when the file doesn't say. */
  created: number;
  text: string;
  quote?: string;
  color?: string;
  /** Page space. */
  box: Rect;
  replies: ThreadReply[];
  /** Each person's current status, oldest first. */
  statuses: StatusMark[];
  /** The newest status anyone set; absent when that was "None". */
  status?: StatusMark;
  /** Whether this user may change the wording. */
  editable: boolean;
  /** The comment as the file has it; absent for one made in Folio. */
  file?: FileComment;
}

const ALWAYS_COMMENTS = new Set<ObjType>(['note', 'highlight', 'underline', 'strike', 'stamp']);

/** Whether something was said about an object: a comment, an answer or a status. */
export const hasThread = (o: Obj) => !!(o.comment?.trim() || o.replies?.length || o.statuses?.length);

/** Whether an object is a comment, rather than an edit of the page. */
export const isComment = (o: Obj) => o.type !== 'link' && o.type !== 'existing' && (ALWAYS_COMMENTS.has(o.type) || hasThread(o));

/** A user-space rectangle in page space. */
export function pageRect(m: Matrix, [x1, y1, x2, y2]: readonly number[]): Rect {
  const a = applyMatrix(m, x1, y1);
  const b = applyMatrix(m, x2, y2);
  return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(a.x - b.x), h: Math.abs(a.y - b.y) };
}

/** Puts answers under what they answer, oldest first. */
function nest(file: FileReply[], own: Reply[], removed: ReadonlySet<string>): ThreadReply[] {
  const all = new Map<string, FileReply & { own: boolean }>();
  for (const r of file) all.set(r.id, { ...r, own: false });
  for (const r of own) all.set(r.id, { ...r, own: true });
  const children = new Map<string, (FileReply & { own: boolean })[]>();
  for (const r of all.values()) {
    if (removed.has(r.id)) continue;
    // Answers to a deleted answer move up to what that one answered.
    let to = r.to;
    for (let hops = 0; to && removed.has(to) && hops < 100; hops++) to = all.get(to)?.to;
    const key = to && all.has(to) ? to : '';
    const list = children.get(key);
    if (list) list.push(r);
    else children.set(key, [r]);
  }
  const out: ThreadReply[] = [];
  const walk = (key: string, depth: number) => {
    for (const r of (children.get(key) ?? []).sort((a, b) => a.created - b.created)) {
      out.push({ id: r.id, author: r.author, created: r.created, text: r.text, depth, own: r.own });
      walk(r.id, depth + 1);
    }
  };
  walk('', 0);
  return out;
}

/** The newest status, whoever set it. */
function currentStatus(statuses: StatusMark[]) {
  const newest = statuses.at(-1);
  return newest?.state === 'None' ? undefined : newest;
}

const quoteOf = (o: Obj) => (o.type === 'stamp' ? stampWords(o) : 'text' in o ? o.text : undefined) || undefined;
const colorOf = (o: Obj) => ('color' in o ? o.color : 'stroke' in o && typeof o.stroke === 'string' ? o.stroke : undefined);

/** An object of Folio's as a thread (any object can be listed, comment or not). */
export function objectThread(o: Exclude<Obj, { type: 'link' | 'existing' }>, index: number): Thread {
  const statuses = newestPerPerson(o.statuses ?? []);
  return {
    id: o.id,
    page: o.page,
    index,
    kind: o.type,
    author: o.author || 'Me',
    created: o.created,
    text: o.comment ?? '',
    quote: quoteOf(o),
    color: colorOf(o),
    box: objBounds(o, measureText),
    replies: nest([], o.replies ?? [], new Set()),
    statuses,
    status: currentStatus(statuses),
    editable: true,
  };
}

/** A comment the file has as a thread, with what changed about it since. */
export function fileThread(c: FileComment, page: PageItem, index: number, edit: ExistingObj | undefined, user: string): Thread {
  const statuses = newestPerPerson([...c.statuses, ...(edit?.statuses ?? [])].sort((a, b) => a.created - b.created));
  return {
    id: existingId(page.id, c.id),
    page: page.id,
    index,
    kind: c.kind,
    author: c.author || 'Unknown',
    created: c.created,
    text: edit?.comment ?? c.text,
    quote: c.quote,
    color: c.color,
    box: unionRects(c.rects.map((r) => pageRect(page.m, r))),
    replies: nest(c.replies, edit?.replies ?? [], new Set(edit?.removedReplies)),
    statuses,
    status: currentStatus(statuses),
    // A text box's words are part of the page picture its author drew.
    editable: c.author === user && c.subtype !== 'FreeText',
    file: c,
  };
}

/** Reading order: by page, then down the page. */
export const byPlace = (a: Thread, b: Thread) => a.index - b.index || a.box.y - b.box.y || a.box.x - b.box.x;

/** Every comment on these pages, in reading order. */
export function buildThreads(pages: PageItem[], objects: Obj[], byDoc: Record<string, FileComment[]>, user: string): Thread[] {
  const at = new Map(pages.map((p, i) => [p.id, i]));
  const edits = new Map<string, ExistingObj>();
  const out: Thread[] = [];
  for (const o of objects) {
    const index = at.get(o.page);
    if (index === undefined) continue;
    if (o.type === 'existing') edits.set(o.id, o);
    else if (o.type !== 'link' && isComment(o)) out.push(objectThread(o, index));
  }
  const onPage = new Map<string, FileComment[]>();
  for (const id of new Set(pages.map((p) => p.src)))
    for (const c of byDoc[id] ?? []) {
      const key = `${id}:${c.index}`;
      const list = onPage.get(key);
      if (list) list.push(c);
      else onPage.set(key, [c]);
    }
  if (onPage.size)
    pages.forEach((p, i) => {
      for (const c of onPage.get(`${p.src}:${p.index}`) ?? []) {
        const edit = edits.get(existingId(p.id, c.id));
        if (!edit?.removed) out.push(fileThread(c, p, i, edit, user));
      }
    });
  return out.sort(byPlace);
}

/* ------------------------------------------------------------------ */
/* Filtering and sorting                                                */
/* ------------------------------------------------------------------ */

/** What the panel shows; null means any. */
export interface ThreadFilter {
  kind: ThreadKind | null;
  /** Someone who commented or answered. */
  author: string | null;
  /** "None" finds comments nobody has decided on. */
  status: ReviewState | null;
}

export type ThreadSort = 'page' | 'date';

const statusOf = (t: Thread): ReviewState => t.status?.state ?? 'None';
const peopleIn = (t: Thread) => [t.author, ...t.replies.map((r) => r.author)];

export function filterThreads(threads: Thread[], f: ThreadFilter) {
  return threads.filter((t) => (!f.kind || t.kind === f.kind) && (f.author === null || peopleIn(t).includes(f.author)) && (!f.status || statusOf(t) === f.status));
}

/** In reading order, or newest first. */
export function sortThreads(threads: Thread[], by: ThreadSort) {
  return [...threads].sort(by === 'page' ? byPlace : (a, b) => b.created - a.created || byPlace(a, b));
}

/** The kinds, people and statuses there are to filter by, most common kinds first. */
export function filterChoices(threads: Thread[]) {
  const kinds = new Map<ThreadKind, number>();
  const statuses = new Map<ReviewState, number>();
  const authors = new Set<string>();
  for (const t of threads) {
    kinds.set(t.kind, (kinds.get(t.kind) ?? 0) + 1);
    statuses.set(statusOf(t), (statuses.get(statusOf(t)) ?? 0) + 1);
    for (const a of peopleIn(t)) if (a) authors.add(a);
  }
  return {
    kinds: [...kinds].sort((a, b) => b[1] - a[1]),
    authors: [...authors].sort((a, b) => a.localeCompare(b)),
    statuses: STATES.flatMap((s) => (statuses.has(s) ? [[s, statuses.get(s)!] as [ReviewState, number]] : [])),
  };
}
