/**
 * The link tool: the links a page already has, picking one up to edit it,
 * and following a link drawn in Folio.
 */
import type { PDFPageProxy } from 'pdfjs-dist';
import type { LinkObj, LinkTarget, PageItem, Rect, SourceDoc } from '../types';
import { actions, scrollToPage } from '../store';
import { applyMatrix } from './geometry';
import { openExternal } from './native';
import { uid } from './util';

const { get } = actions;

/** A link annotation the PDF has, as the link tool shows it. */
export interface OriginalLink {
  id: string;
  rect: Rect;
  target: LinkTarget | null;
}

interface LinkAnnotation {
  subtype: string;
  id: string;
  rect: number[];
  url?: string;
  unsafeUrl?: string;
  dest?: string | unknown[] | null;
}

/** The page's link annotations in page space, with targets resolved to pages of the open document. */
export async function originalLinks(doc: SourceDoc, pdfPage: PDFPageProxy, page: PageItem): Promise<OriginalLink[]> {
  const annots = (await pdfPage.getAnnotations({ intent: 'display' })) as LinkAnnotation[];
  const out: OriginalLink[] = [];
  for (const a of annots) {
    if (a.subtype !== 'Link' || !Array.isArray(a.rect)) continue;
    const [x1, y1, x2, y2] = a.rect;
    const p = applyMatrix(page.m, x1, y1);
    const q = applyMatrix(page.m, x2, y2);
    const rect = { x: Math.min(p.x, q.x), y: Math.min(p.y, q.y), w: Math.abs(q.x - p.x), h: Math.abs(q.y - p.y) };
    let target: LinkTarget | null = null;
    if (a.url) target = { url: a.url };
    else if (a.dest) target = await pageTarget(doc, a.dest);
    out.push({ id: a.id, rect, target });
  }
  return out;
}

/** A destination in a source as a page of the open document (and the spot on it). */
async function pageTarget(doc: SourceDoc, dest: string | unknown[]): Promise<LinkTarget | null> {
  try {
    const explicit = typeof dest === 'string' ? await doc.pdf.getDestination(dest) : dest;
    if (!Array.isArray(explicit) || !explicit.length) return null;
    const ref = explicit[0];
    const index = typeof ref === 'number' ? ref : await doc.pdf.getPageIndex(ref as { num: number; gen: number });
    const item = get().pages.find((p) => p.src === doc.id && p.index === index);
    if (!item) return null;
    const top = (explicit[1] as { name?: string } | null)?.name === 'XYZ' && typeof explicit[3] === 'number' ? explicit[3] : null;
    return top === null ? { page: item.id } : { page: item.id, y: Math.max(0, applyMatrix(item.m, typeof explicit[2] === 'number' ? explicit[2] : 0, top).y) };
  } catch {
    return null;
  }
}

/** A link object standing in for an original link, so it can be moved, retargeted or deleted. */
export function adoptLink(page: PageItem, link: OriginalLink): LinkObj {
  return {
    id: uid(),
    page: page.id,
    created: Date.now(),
    author: get().userName,
    opacity: 1,
    type: 'link',
    ...link.rect,
    target: link.target,
    orig: link.id,
    base: { ...link.rect, target: link.target },
  };
}

/** Goes where a link points: a web address in the browser, a page in the viewer. */
export function followLink(t: LinkTarget | null) {
  if (!t) return;
  if ('url' in t) {
    void openExternal(t.url);
    return;
  }
  const pages = get().pages;
  const i = pages.findIndex((p) => p.id === t.page);
  if (i < 0) return;
  // The spot on the page is used while the page is upright.
  scrollToPage(i, t.y === undefined || pages[i].rotation ? undefined : Math.max(0, t.y - 12));
}

/** A short description of where a link goes. */
export function describeTarget(t: LinkTarget | null, pages: PageItem[]) {
  if (!t) return 'Keeps its original action';
  if ('url' in t) return t.url;
  const i = pages.findIndex((p) => p.id === t.page);
  return i >= 0 ? `Page ${i + 1}` : 'A page that was removed';
}

/** Web addresses typed without a scheme get https://; mail addresses get mailto:. */
export function normalizeUrl(raw: string) {
  const v = raw.trim();
  if (!v) return '';
  if (/^[a-z][a-z0-9+.-]*:/i.test(v)) return v;
  if (/^[^\s@/]+@[^\s@/]+\.[^\s@/]+$/.test(v)) return `mailto:${v}`;
  return `https://${v}`;
}
