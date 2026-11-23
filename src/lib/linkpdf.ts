/**
 * Links when saving. Original link annotations come along with copied pages;
 * before copying they are tagged with pdf.js's id for them, and links to a
 * page of the same file have that page resolved to an index (their /Dest is
 * taken off, or copying would drag in a stray copy of the target page). Once
 * the pages are assembled, each tagged link is pointed at the target page's
 * new copy, moved, retargeted or removed as edited in Folio, and links drawn
 * in Folio are added.
 */
import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFNull, PDFNumber, PDFPage, PDFRef, PDFString, type PDFObject } from '@cantoo/pdf-lib';
import type { LinkObj, LinkTarget, Matrix, Obj, PageItem, SourceDoc } from '../types';
import { applyMatrix, invertMatrix } from './geometry';

const ID = PDFName.of('FolioLinkId');
const TO = PDFName.of('FolioLinkTo');
const VIEW = PDFName.of('FolioLinkView');

/** pdf.js's id for an annotation stored as an indirect object. */
export function annotationId(ref: PDFRef) {
  return ref.generationNumber === 0 ? `${ref.objectNumber}R` : `${ref.objectNumber}R${ref.generationNumber}`;
}

const isLink = (d: PDFDict) => d.get(PDFName.of('Subtype'))?.toString() === '/Link';

function textOf(v: PDFObject | undefined): string | null {
  if (v instanceof PDFString || v instanceof PDFHexString) return v.decodeText();
  if (v instanceof PDFName) return v.decodeText();
  return null;
}

/** The explicit destination array of a link to a page in its own file, if it has one. */
async function explicitDest(lib: PDFDocument, src: SourceDoc, dict: PDFDict): Promise<{ dest: PDFArray | unknown[]; from: 'Dest' | 'A' } | null> {
  let raw = dict.get(PDFName.of('Dest'));
  let from: 'Dest' | 'A' = 'Dest';
  if (!raw) {
    const action = lib.context.lookup(dict.get(PDFName.of('A')));
    if (!(action instanceof PDFDict) || action.get(PDFName.of('S'))?.toString() !== '/GoTo') return null;
    raw = action.get(PDFName.of('D'));
    from = 'A';
  }
  const v = raw instanceof PDFRef ? lib.context.lookup(raw) : raw;
  if (v instanceof PDFArray) return { dest: v, from };
  // A destination dictionary (/D [...]) or a named destination, resolved by pdf.js.
  if (v instanceof PDFDict) {
    const d = lib.context.lookup(v.get(PDFName.of('D')));
    return d instanceof PDFArray ? { dest: d, from } : null;
  }
  const name = textOf(v);
  if (name === null) return null;
  const explicit = await src.pdf.getDestination(name).catch(() => null);
  return Array.isArray(explicit) ? { dest: explicit, from } : null;
}

/** The view part of a destination ([/XYZ left top zoom] and so on), as PDF objects. */
function viewOf(dest: PDFArray | unknown[]): PDFObject[] {
  if (dest instanceof PDFArray) return dest.asArray().slice(1);
  return dest.slice(1).map((v) => {
    if (typeof v === 'number') return PDFNumber.of(v);
    const name = (v as { name?: string } | null)?.name;
    return name ? PDFName.of(name) : PDFNull;
  });
}

/**
 * Tags the link annotations on the given pages of a source, before they are
 * copied. Returns how many links were seen.
 */
export async function tagLinks(lib: PDFDocument, src: SourceDoc, indices: Set<number>) {
  const pages = lib.getPages();
  const indexOf = new Map(pages.map((p, i) => [p.ref.tag, i]));
  let n = 0;
  for (const i of indices) {
    const annots = pages[i]?.node.Annots();
    if (!annots) continue;
    for (let k = 0; k < annots.size(); k++) {
      const ref = annots.get(k);
      if (!(ref instanceof PDFRef)) continue;
      const dict = lib.context.lookup(ref);
      if (!(dict instanceof PDFDict) || !isLink(dict)) continue;
      n++;
      dict.set(ID, PDFString.of(annotationId(ref)));
      const found = await explicitDest(lib, src, dict);
      if (!found) continue;
      const first = found.dest instanceof PDFArray ? found.dest.get(0) : found.dest[0];
      let index: number | undefined;
      if (first instanceof PDFRef) index = indexOf.get(first.tag);
      else if (typeof first === 'number') index = first;
      else if (first instanceof PDFNumber) index = first.asNumber();
      else if (first && typeof first === 'object' && 'num' in first) index = await src.pdf.getPageIndex(first as { num: number; gen: number }).catch(() => undefined);
      if (index === undefined) continue;
      dict.set(TO, PDFNumber.of(index));
      dict.set(VIEW, lib.context.obj(viewOf(found.dest)));
      dict.delete(PDFName.of('Dest'));
      if (found.from === 'A') dict.delete(PDFName.of('A'));
    }
  }
  return n;
}

export interface OutPage {
  item: PageItem;
  page: PDFPage;
  m: Matrix;
  raster?: Set<string>;
}

function sameTarget(a: LinkTarget | null, b: LinkTarget | null) {
  if (!a || !b) return a === b;
  if ('url' in a || 'url' in b) return 'url' in a && 'url' in b && a.url === b.url;
  return a.page === b.page && Math.abs((a.y ?? -1) - (b.y ?? -1)) < 0.5;
}

/**
 * A destination at a spot on a page (its top by default), keeping the
 * reader's zoom. On a rotated page the spot needs both coordinates.
 */
export function pageDest(out: PDFDocument, to: OutPage, y = 0) {
  const p = applyMatrix(invertMatrix(to.m), 0, y);
  const round = (v: number) => PDFNumber.of(Math.round(v * 100) / 100);
  const upright = to.m[0] > 0 && to.m[3] < 0 && Math.abs(to.m[1]) < 1e-6;
  return out.context.obj([to.page.ref, PDFName.of('XYZ'), upright ? PDFNull : round(p.x), round(p.y), PDFNull]);
}

/** Whether an edited original link differs from the annotation it came from. */
export function linkChanged(o: LinkObj) {
  const b = o.base;
  if (!b) return true;
  const moved = Math.abs(o.x - b.x) > 0.05 || Math.abs(o.y - b.y) > 0.05 || Math.abs(o.w - b.w) > 0.05 || Math.abs(o.h - b.h) > 0.05;
  return { moved, retargeted: !sameTarget(o.target, b.target) };
}

/** A link's rectangle in PDF user space. */
function userRect(o: LinkObj, m: Matrix) {
  const inv = invertMatrix(m);
  const pts = [applyMatrix(inv, o.x, o.y), applyMatrix(inv, o.x + o.w, o.y + o.h)];
  return [Math.min(pts[0].x, pts[1].x), Math.min(pts[0].y, pts[1].y), Math.max(pts[0].x, pts[1].x), Math.max(pts[0].y, pts[1].y)];
}

/**
 * Finishes the links on the assembled pages: tagged originals point at the
 * output copies of their targets (or go, when the target page isn't in this
 * file), edits from Folio are applied, and new links are added. Returns
 * the number of links dropped because their page isn't in the file.
 */
export function applyLinks(out: PDFDocument, outPages: OutPage[], byPage: Map<string, Obj[]>) {
  const ctx = out.context;
  const byItem = new Map(outPages.map((p) => [p.item.id, p]));
  const firstOf = new Map<string, OutPage>();
  for (const p of outPages) {
    const key = `${p.item.src}:${p.item.index}`;
    if (!firstOf.has(key)) firstOf.set(key, p);
  }
  let dropped = 0;

  /** Sets a link's action for a target; false if the target page isn't in the file. */
  const point = (dict: PDFDict, t: LinkTarget) => {
    dict.delete(PDFName.of('Dest'));
    dict.delete(PDFName.of('A'));
    if ('url' in t) {
      dict.set(PDFName.of('A'), ctx.obj({ S: 'URI', URI: PDFString.of(t.url) }));
      return true;
    }
    const to = byItem.get(t.page);
    if (!to) return false;
    dict.set(PDFName.of('Dest'), pageDest(out, to, t.y));
    return true;
  };

  for (const { item, page, m, raster } of outPages) {
    const links = (byPage.get(item.id) ?? []).filter((o): o is LinkObj => o.type === 'link');
    const byOrig = new Map(links.filter((o) => o.orig).map((o) => [o.orig!, o]));
    const annots = page.node.Annots();
    if (annots && !raster) {
      for (let k = annots.size() - 1; k >= 0; k--) {
        const dict = ctx.lookup(annots.get(k));
        if (!(dict instanceof PDFDict) || !dict.has(ID)) continue;
        const id = textOf(dict.get(ID));
        const to = dict.get(TO);
        const view = dict.get(VIEW);
        dict.delete(ID);
        dict.delete(TO);
        dict.delete(VIEW);
        const edit = id ? byOrig.get(id) : undefined;
        if (edit?.removed) {
          annots.remove(k);
          continue;
        }
        const change = edit ? linkChanged(edit) : null;
        if (edit && change && change !== true && change.moved) dict.set(PDFName.of('Rect'), ctx.obj(userRect(edit, m)));
        if (edit && edit.target && (change === true || (change && change.retargeted))) {
          if (!point(dict, edit.target)) {
            annots.remove(k);
            dropped++;
          }
          continue;
        }
        if (to instanceof PDFNumber) {
          const target = firstOf.get(`${item.src}:${to.asNumber()}`);
          if (!target) {
            annots.remove(k);
            dropped++;
            continue;
          }
          const rest = view instanceof PDFArray ? view.asArray() : [PDFName.of('Fit')];
          dict.set(PDFName.of('Dest'), ctx.obj([target.page.ref, ...rest]));
        }
      }
    }
    // Links drawn in Folio, and on pages rebuilt as images any edited original that has a target.
    for (const o of links) {
      if (o.removed || !o.target || (o.orig && !raster)) continue;
      const dict = ctx.obj({
        Type: 'Annot',
        Subtype: 'Link',
        Rect: userRect(o, m),
        Border: [0, 0, 0],
        F: 4,
        P: page.ref,
        NM: PDFHexString.fromText(o.id),
      });
      if (!point(dict, o.target)) {
        dropped++;
        continue;
      }
      page.node.addAnnot(ctx.register(dict));
    }
  }
  return dropped;
}
