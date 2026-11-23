/**
 * Bookmarks (the document outline) as Folio edits them: a tree whose entries
 * point at pages of the open document. A document's outline stays the
 * source file's own until the first edit; from then on it lives in the
 * document state, where undo covers it.
 */
import type { Bookmark, LinkTarget, PageItem, SourceDoc } from '../types';
import { applyMatrix } from './geometry';
import { uid } from './util';

interface OutlineNode {
  title: string;
  dest: string | unknown[] | null;
  url: string | null;
  items: OutlineNode[];
  bold?: boolean;
  italic?: boolean;
}

/** A target for a page that isn't in the document any more: no page has this id. */
const missing = (doc: SourceDoc, index: number): LinkTarget => ({ page: `missing:${doc.id}:${index}` });

async function resolveDest(doc: SourceDoc, pages: PageItem[], dest: OutlineNode['dest']): Promise<LinkTarget | null> {
  try {
    const explicit = typeof dest === 'string' ? await doc.pdf.getDestination(dest) : dest;
    if (!Array.isArray(explicit) || !explicit.length) return null;
    const ref = explicit[0];
    const index = typeof ref === 'number' ? ref : await doc.pdf.getPageIndex(ref as { num: number; gen: number });
    const item = pages.find((p) => p.src === doc.id && p.index === index);
    if (!item) return missing(doc, index);
    const kind = (explicit[1] as { name?: string } | null)?.name;
    const top = kind === 'XYZ' && typeof explicit[3] === 'number' ? explicit[3] : kind === 'FitH' && typeof explicit[2] === 'number' ? explicit[2] : null;
    if (top === null) return { page: item.id };
    const left = kind === 'XYZ' && typeof explicit[2] === 'number' ? explicit[2] : 0;
    return { page: item.id, y: Math.max(0, applyMatrix(item.m, left, top).y) };
  } catch {
    return null;
  }
}

/** The source file's own outline as bookmarks pointing at pages of the open document. */
export async function sourceOutline(doc: SourceDoc | undefined, pages: PageItem[]): Promise<Bookmark[]> {
  if (!doc) return [];
  const outline = (await doc.pdf.getOutline().catch(() => null)) as OutlineNode[] | null;
  if (!outline?.length) return [];
  const convert = async (nodes: OutlineNode[]): Promise<Bookmark[]> =>
    Promise.all(
      nodes.map(async (n) => ({
        id: uid(),
        title: n.title || 'Untitled',
        target: n.url ? { url: n.url } : await resolveDest(doc, pages, n.dest),
        items: n.items?.length ? await convert(n.items) : [],
        ...(n.bold ? { bold: true } : {}),
        ...(n.italic ? { italic: true } : {}),
      })),
    );
  return convert(outline);
}

/** The document whose outline a document shows: the file its first page comes from. */
export function outlineSource(pages: PageItem[], docs: Record<string, SourceDoc>) {
  return pages[0] ? docs[pages[0].src] : undefined;
}

/* ------------------------------------------------------------------ */
/* Tree operations (all return a new tree)                              */
/* ------------------------------------------------------------------ */

export function findBookmark(tree: Bookmark[], id: string): Bookmark | null {
  for (const b of tree) {
    if (b.id === id) return b;
    const hit = findBookmark(b.items, id);
    if (hit) return hit;
  }
  return null;
}

/** The bookmark's parent list and its index there. */
function locate(tree: Bookmark[], id: string, parent: Bookmark | null = null): { parent: Bookmark | null; list: Bookmark[]; index: number } | null {
  const i = tree.findIndex((b) => b.id === id);
  if (i >= 0) return { parent, list: tree, index: i };
  for (const b of tree) {
    const hit = locate(b.items, id, b);
    if (hit) return hit;
  }
  return null;
}

export function updateBookmark(tree: Bookmark[], id: string, patch: Partial<Bookmark>): Bookmark[] {
  return tree.map((b) => (b.id === id ? { ...b, ...patch } : b.items.length ? { ...b, items: updateBookmark(b.items, id, patch) } : b));
}

export function removeBookmark(tree: Bookmark[], id: string): Bookmark[] {
  return tree.filter((b) => b.id !== id).map((b) => (b.items.length ? { ...b, items: removeBookmark(b.items, id) } : b));
}

export type Place = { id: string; where: 'before' | 'after' | 'inside' } | { id: null; where: 'end' };

/** Puts `b` before, after or inside (as last child of) another bookmark, or at the end. */
export function insertBookmark(tree: Bookmark[], b: Bookmark, place: Place): Bookmark[] {
  if (place.id === null) return [...tree, b];
  const at = place.id;
  const visit = (list: Bookmark[]): Bookmark[] => {
    const out: Bookmark[] = [];
    for (const x of list) {
      if (x.id === at && place.where === 'before') out.push(b);
      if (x.id === at && place.where === 'inside') out.push({ ...x, items: [...x.items, b] });
      else out.push(x.items.length ? { ...x, items: visit(x.items) } : x);
      if (x.id === at && place.where === 'after') out.push(b);
    }
    return out;
  };
  return visit(tree);
}

/** Moves a bookmark (with its children); moving it into itself is refused. */
export function moveBookmark(tree: Bookmark[], id: string, place: Place): Bookmark[] {
  const b = findBookmark(tree, id);
  if (!b || (place.id !== null && (place.id === id || findBookmark(b.items, place.id)))) return tree;
  return insertBookmark(removeBookmark(tree, id), b, place);
}

/** Makes a bookmark the last child of the one above it. */
export function indentBookmark(tree: Bookmark[], id: string): Bookmark[] {
  const loc = locate(tree, id);
  if (!loc || loc.index === 0) return tree;
  return moveBookmark(tree, id, { id: loc.list[loc.index - 1].id, where: 'inside' });
}

/** Moves a bookmark out of its parent, to just after it. */
export function outdentBookmark(tree: Bookmark[], id: string): Bookmark[] {
  const loc = locate(tree, id);
  if (!loc?.parent) return tree;
  return moveBookmark(tree, id, { id: loc.parent.id, where: 'after' });
}

export function canIndent(tree: Bookmark[], id: string) {
  return (locate(tree, id)?.index ?? 0) > 0;
}

export function canOutdent(tree: Bookmark[], id: string) {
  return !!locate(tree, id)?.parent;
}

export function newBookmark(title: string, target: LinkTarget | null): Bookmark {
  return { id: uid(), title, target, items: [] };
}

/**
 * The tree as saved for a file holding `kept` pages: entries pointing at
 * other pages are dropped unless entries under them stay, in which case they
 * stay without a destination.
 */
export function pruneOutline(tree: Bookmark[], kept: Set<string>): Bookmark[] {
  const out: Bookmark[] = [];
  for (const b of tree) {
    const items = pruneOutline(b.items, kept);
    const pageGone = !!b.target && 'page' in b.target && !kept.has(b.target.page);
    if (pageGone && !items.length) continue;
    out.push({ ...b, target: pageGone ? null : b.target, items });
  }
  return out;
}

/** The top-level bookmarks with the page index each one starts at (for splitting). */
export function topLevelStarts(tree: Bookmark[], pages: PageItem[]) {
  const index = new Map(pages.map((p, i) => [p.id, i]));
  return tree.flatMap((b) => {
    const i = b.target && 'page' in b.target ? index.get(b.target.page) : undefined;
    return i === undefined ? [] : [{ title: b.title, start: i }];
  });
}
