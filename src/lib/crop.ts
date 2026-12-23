/**
 * Cropping pages. A crop is a box in page space (the page as it appears with
 * its own /Rotate); the viewer shows only that box and saving writes it as
 * the page's CropBox. Applied to several pages, a crop keeps the same
 * margins from each page's edges, as in Acrobat.
 */
import type { CropBox, FillObj, Obj, PageItem, Rect, SourceDoc } from '../types';
import { objBounds } from './geometry';
import { measureText } from './fonts';

export interface Margins {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/** Smallest side a crop box may have, in points. */
const MIN_SIDE = 18;

export function marginsOf(page: PageItem, r: Rect): Margins {
  return { left: r.x, top: r.y, right: page.w - (r.x + r.w), bottom: page.h - (r.y + r.h) };
}

/** The crop box with these margins on a page; undefined when that's the whole page. */
export function cropFromMargins(page: PageItem, m: Margins, remove?: boolean): CropBox | undefined {
  const clamp = (v: number, max: number) => Math.max(0, Math.min(max, v));
  let left = clamp(m.left, page.w - MIN_SIDE);
  let top = clamp(m.top, page.h - MIN_SIDE);
  const right = clamp(m.right, page.w - left - MIN_SIDE);
  const bottom = clamp(m.bottom, page.h - top - MIN_SIDE);
  left = Math.round(left * 100) / 100;
  top = Math.round(top * 100) / 100;
  const box = { x: left, y: top, w: Math.round((page.w - left - right) * 100) / 100, h: Math.round((page.h - top - bottom) * 100) / 100 };
  if (box.x < 0.5 && box.y < 0.5 && box.w > page.w - 1 && box.h > page.h - 1) return undefined;
  return remove ? { ...box, remove: true } : box;
}

/**
 * The box around everything visible on a page: what its render shows that
 * isn't white, plus the objects drawn on it, with a little room around.
 * Null for a blank page.
 */
export async function contentBox(doc: SourceDoc, page: PageItem, objects: Obj[], pad = 2): Promise<Rect | null> {
  const pdfPage = await doc.pdf.getPage(page.index + 1);
  // Rendered without the user's rotation, so canvas pixels are page space.
  const unit = pdfPage.getViewport({ scale: 1, rotation: page.baseRotate });
  const scale = Math.min(3, 900 / Math.max(unit.width, unit.height));
  const vp = pdfPage.getViewport({ scale, rotation: page.baseRotate });
  const canvas = document.createElement('canvas');
  canvas.width = Math.ceil(vp.width);
  canvas.height = Math.ceil(vp.height);
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await pdfPage.render({ canvas, viewport: vp }).promise;
  const { data, width, height } = ctx.getImageData(0, 0, canvas.width, canvas.height);
  let x1 = width;
  let y1 = height;
  let x2 = -1;
  let y2 = -1;
  for (let y = 0; y < height; y++) {
    const row = y * width * 4;
    for (let x = 0; x < width; x++) {
      const i = row + x * 4;
      // Anything noticeably darker than white counts (faint scanner noise doesn't).
      if (data[i] > 238 && data[i + 1] > 238 && data[i + 2] > 238) continue;
      if (x < x1) x1 = x;
      if (x > x2) x2 = x;
      if (y < y1) y1 = y;
      if (y > y2) y2 = y;
    }
  }
  canvas.width = canvas.height = 0;
  let box: Rect | null = x2 >= 0 ? { x: x1 / scale, y: y1 / scale, w: (x2 + 1 - x1) / scale, h: (y2 + 1 - y1) / scale } : null;
  for (const o of objects) {
    if (o.type === 'link' || o.type === 'note' || o.type === 'existing') continue;
    const b = objBounds(o, measureText);
    box = box ? union(box, b) : b;
  }
  if (!box) return null;
  const x = Math.max(0, box.x - pad);
  const y = Math.max(0, box.y - pad);
  return { x, y, w: Math.min(page.w, box.x + box.w + pad) - x, h: Math.min(page.h, box.y + box.h + pad) - y };
}

function union(a: Rect, b: Rect): Rect {
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  return { x, y, w: Math.max(a.x + a.w, b.x + b.w) - x, h: Math.max(a.y + a.h, b.y + b.h) - y };
}

/**
 * Redaction marks covering everything outside a page's crop box, reaching well
 * past the page's edges. Saving with "remove" runs them through the redaction
 * engine, so the content outside is deleted rather than hidden.
 */
export function cropStrips(page: PageItem): FillObj[] {
  const c = page.crop;
  if (!c) return [];
  const far = Math.max(page.w, page.h) * 2;
  const mark = (id: string, r: Rect): FillObj => ({ id: `crop-${page.id}-${id}`, page: page.id, created: 0, opacity: 1, type: 'redact', ...r, color: '#ffffff' });
  const strips = [
    mark('t', { x: -far, y: -far, w: page.w + far * 2, h: far + c.y }),
    mark('b', { x: -far, y: c.y + c.h, w: page.w + far * 2, h: far + page.h - (c.y + c.h) }),
    mark('l', { x: -far, y: c.y, w: far + c.x, h: c.h }),
    mark('r', { x: c.x + c.w, y: c.y, w: far + page.w - (c.x + c.w), h: c.h }),
  ];
  return strips.filter((s) => s.w > 0.01 && s.h > 0.01);
}
