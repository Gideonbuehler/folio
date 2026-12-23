/**
 * Comments when saving. The annotations already in a file come along with its
 * copied pages; `adoptAnnotations` makes them belong to those copies and finds
 * them again by pdf.js's ids, `applyCommentEdits` makes the changes from
 * Folio, and `addThread` writes answers and statuses the way the PDF standard
 * describes them (ISO 32000, 12.5.6.2 and 12.5.6.3), so every reader that
 * shows threads shows Folio's.
 */
import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFNumber, PDFPage, PDFRef, PDFString } from '@cantoo/pdf-lib';
import type { Obj, Reply, StatusMark } from '../types';
import { annotationId } from './linkpdf';
import { COMMENT_SUBTYPES, directId } from './threads';

const N = (name: string) => PDFName.of(name);
/** Hidden, printed, and never zoomed or turned: how Acrobat marks answers and statuses, which show in the thread only. */
const THREAD_FLAGS = 30;

const subtypeOf = (d: PDFDict) => d.lookupMaybe(N('Subtype'), PDFName)?.decodeText() ?? '';
const refIn = (d: PDFDict, key: string) => {
  const v = d.get(N(key));
  return v instanceof PDFRef ? v : undefined;
};

function rectOf(doc: PDFDocument, d: PDFDict): number[] {
  const r = d.lookupMaybe(N('Rect'), PDFArray);
  return r ? r.asArray().map((v) => (doc.context.lookup(v) as PDFNumber | undefined)?.asNumber?.() ?? 0) : [0, 0, 0, 0];
}

const authorOf = (d: PDFDict) => {
  const t = d.lookup(N('T'));
  return t instanceof PDFString || t instanceof PDFHexString ? t.decodeText() : '';
};

/** pdf.js's ids for a source page's annotations, in the order the page lists them. */
function annotationIds(lib: PDFDocument, index: number): (string | null)[] {
  const annots = lib.getPage(index).node.Annots();
  return (annots?.asArray() ?? []).map((v) => {
    if (v instanceof PDFRef) return annotationId(v);
    return v instanceof PDFDict ? directId(subtypeOf(v), rectOf(lib, v)) : null;
  });
}

/** The annotations of an output page that came from the source file, by pdf.js's id. */
export type Adopted = Map<string, PDFRef>;

/**
 * Settles the annotations of a page that was just copied. pdf-lib leaves two
 * things to fix: /P of every annotation points at a second copy of the page
 * (which would keep the page's original content in the file, redacted text
 * included), and a page used twice shares one set of annotations, so a comment
 * added to one copy would show on both. `shared` collects the lists seen so far.
 */
export function adoptAnnotations(out: PDFDocument, lib: PDFDocument, index: number, page: PDFPage, shared = new Set<PDFArray>()): Adopted {
  const ctx = out.context;
  const adopted: Adopted = new Map();
  let annots = page.node.Annots();
  if (!annots) return adopted;
  if (shared.has(annots)) {
    annots = ownAnnotations(out, annots);
    page.node.set(N('Annots'), annots);
  }
  shared.add(annots);
  const ids = annotationIds(lib, index);
  for (let i = 0; i < annots.size(); i++) {
    const v = annots.get(i);
    const dict = ctx.lookup(v);
    if (!(dict instanceof PDFDict)) continue;
    let ref = v;
    if (!(ref instanceof PDFRef)) {
      ref = ctx.register(dict);
      annots.set(i, ref);
    }
    if (dict.has(N('P'))) dict.set(N('P'), page.ref);
    const id = ids.length === annots.size() ? ids[i] : null;
    if (id && !adopted.has(id)) adopted.set(id, ref as PDFRef);
  }
  return adopted;
}

/** A second set of a page's annotations. Form fields stay shared: both spots are the same field. */
function ownAnnotations(out: PDFDocument, annots: PDFArray): PDFArray {
  const ctx = out.context;
  const copies = new Map<string, PDFRef>();
  const list = annots.asArray().map((v) => {
    const dict = ctx.lookup(v);
    if (!(dict instanceof PDFDict) || subtypeOf(dict) === 'Widget') return v;
    const ref = ctx.register(dict.clone(ctx));
    if (v instanceof PDFRef) copies.set(v.tag, ref);
    return ref;
  });
  for (const v of list) {
    const dict = ctx.lookup(v);
    if (!(dict instanceof PDFDict) || subtypeOf(dict) === 'Widget') continue;
    for (const key of ['IRT', 'Popup', 'Parent']) {
      const to = refIn(dict, key);
      const copy = to && copies.get(to.tag);
      if (copy) dict.set(N(key), copy);
    }
  }
  return ctx.obj(list) as PDFArray;
}

/**
 * Takes annotations off a page, along with everything that hangs on them:
 * their popups, answers, statuses and grouped parts. Left behind, those would
 * keep the comment in the file.
 */
export function removeWithThreads(doc: PDFDocument, page: PDFPage, gone: Set<string>) {
  const annots = page.node.Annots();
  if (!annots || !gone.size) return;
  const all = annots.asArray().flatMap((v) => {
    const dict = doc.context.lookup(v);
    return v instanceof PDFRef && dict instanceof PDFDict ? [{ tag: v.tag, dict }] : [];
  });
  for (let grew = true; grew; ) {
    grew = false;
    for (const { tag, dict } of all) {
      if (gone.has(tag)) continue;
      const above = refIn(dict, 'IRT') ?? (subtypeOf(dict) === 'Popup' ? refIn(dict, 'Parent') : undefined);
      if (above && gone.has(above.tag)) {
        gone.add(tag);
        grew = true;
      }
    }
  }
  for (const { tag, dict } of all) {
    const popup = gone.has(tag) ? refIn(dict, 'Popup') : undefined;
    if (popup) gone.add(popup.tag);
  }
  for (let i = annots.size() - 1; i >= 0; i--) {
    const v = annots.get(i);
    if (v instanceof PDFRef && gone.has(v.tag)) annots.remove(i);
  }
}

/** Takes one answer out of its thread; whatever answered it answers what it answered instead. */
function removeAnswer(doc: PDFDocument, page: PDFPage, ref: PDFRef) {
  const dict = doc.context.lookup(ref, PDFDict);
  const above = dict.get(N('IRT'));
  const annots = page.node.Annots();
  if (!annots) return;
  const gone = new Set([ref.tag]);
  for (const v of annots.asArray()) {
    const d = doc.context.lookup(v);
    if (!(d instanceof PDFDict) || refIn(d, 'IRT')?.tag !== ref.tag) continue;
    // Its own statuses go with it.
    if (d.has(N('State'))) continue;
    if (above) d.set(N('IRT'), above);
  }
  removeWithThreads(doc, page, gone);
}

/** Applies what changed about the page's own comments. Returns how many of them couldn't be found. */
export function applyCommentEdits(out: PDFDocument, page: PDFPage, adopted: Adopted, objs: Obj[]): number {
  let missing = 0;
  for (const o of objs) {
    if (o.type !== 'existing') continue;
    const ref = adopted.get(o.orig);
    const dict = ref && out.context.lookup(ref);
    if (!ref || !(dict instanceof PDFDict)) {
      missing++;
      continue;
    }
    if (o.removed) {
      removeWithThreads(out, page, new Set([ref.tag]));
      continue;
    }
    if (o.comment !== undefined) {
      dict.set(N('Contents'), PDFHexString.fromText(o.comment));
      dict.set(N('M'), PDFString.fromDate(new Date()));
      // The formatted version of the old wording, which readers would show instead.
      dict.delete(N('RC'));
    }
    addThread(out, page, ref, o, adopted);
    for (const id of o.removedReplies ?? []) {
      const answer = adopted.get(id);
      if (answer) removeAnswer(out, page, answer);
    }
  }
  return missing;
}

/** Takes the comments deleted in Folio off a copied page, for showing it without them. */
export function dropRemovedComments(out: PDFDocument, page: PDFPage, adopted: Adopted, objs: Obj[]) {
  const gone = objs.flatMap((o) => (o.type === 'existing' && o.removed ? (adopted.get(o.orig)?.tag ?? []) : []));
  removeWithThreads(out, page, new Set(gone));
}

/** The annotation holding a person's newest status for a comment, which their next one answers. */
function lastState(out: PDFDocument, page: PDFPage, comment: PDFRef, author: string): PDFRef | undefined {
  const mine = (page.node.Annots()?.asArray() ?? []).flatMap((v) => {
    const d = out.context.lookup(v);
    return v instanceof PDFRef && d instanceof PDFDict && d.has(N('State')) && authorOf(d) === author ? [{ ref: v, above: refIn(d, 'IRT')?.tag }] : [];
  });
  let at: PDFRef | undefined;
  let tag = comment.tag;
  for (let hops = 0; hops <= mine.length; hops++) {
    const next = mine.find((s) => s.above === tag);
    if (!next) break;
    at = next.ref;
    tag = next.ref.tag;
  }
  return at;
}

/** Writes the answers and statuses given to a comment in Folio. `known` finds answers already in the file. */
export function addThread(out: PDFDocument, page: PDFPage, comment: PDFRef, o: { replies?: Reply[]; statuses?: StatusMark[] }, known: Adopted = new Map()) {
  const ctx = out.context;
  const dict = ctx.lookup(comment, PDFDict);
  const add = (id: string, author: string, created: number, irt: PDFRef, rest: Record<string, unknown>) => {
    const ref = ctx.register(
      ctx.obj({
        Type: 'Annot',
        Subtype: 'Text',
        Name: 'Comment',
        Rect: rectOf(out, dict),
        F: THREAD_FLAGS,
        P: page.ref,
        IRT: irt,
        NM: PDFHexString.fromText(id),
        T: PDFHexString.fromText(author),
        M: PDFString.fromDate(new Date(created)),
        CreationDate: PDFString.fromDate(new Date(created)),
        ...rest,
      } as Parameters<typeof ctx.obj>[0]),
    );
    page.node.addAnnot(ref);
    return ref;
  };
  const written = new Map<string, PDFRef>();
  for (const r of [...(o.replies ?? [])].sort((a, b) => a.created - b.created)) {
    const to = (r.to && (written.get(r.to) ?? known.get(r.to))) || comment;
    written.set(r.id, add(r.id, r.author, r.created, to, { RT: 'R', Subj: 'Note', Contents: PDFHexString.fromText(r.text) }));
  }
  for (const s of o.statuses ?? []) {
    add(s.id, s.author, s.created, lastState(out, page, comment, s.author) ?? comment, {
      Contents: PDFHexString.fromText(`${s.state} set by ${s.author}`),
      // Plain strings: some readers compare them as they're written.
      State: PDFString.of(s.state),
      StateModel: PDFString.of('Review'),
    });
  }
}

/** Whether a page of the file has comments. */
export function hasComments(lib: PDFDocument, index: number) {
  return (lib.getPage(index).node.Annots()?.asArray() ?? []).some((v) => {
    const d = lib.context.lookup(v);
    return d instanceof PDFDict && COMMENT_SUBTYPES.has(subtypeOf(d));
  });
}

