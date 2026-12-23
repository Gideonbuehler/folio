/**
 * Finds charts, logos and diagrams: artwork made of lines and shapes rather
 * than a photo. A document that reflows can't hold those shapes, so they
 * become one picture each, with the labels that belong to them.
 *
 * Pure geometry, like layout.ts.
 */
import type { Rect } from '../../types';

/** The extent of a painted path. */
export interface Ink extends Rect {
  /** Has curves or slanted lines, so it isn't a rule, a cell or a frame. */
  shaped: boolean;
}

interface Label {
  text: string;
  x: number;
  baseline: number;
  w: number;
  size: number;
}

export interface DrawingInput {
  w: number;
  h: number;
  shapes: Ink[];
  fills: (Rect & { color: string })[];
  rules: Rect[];
  /** Outlined or filled rectangles, white ones included: a chart's own border. */
  frames: Rect[];
  spans: Label[];
}

const CELL = 8;
const CAPTION = /^\s*(figure|fig\.?|chart|table|exhibit|diagram|source|note)\b/i;

const right = (r: Rect) => r.x + r.w;
const bottom = (r: Rect) => r.y + r.h;
const union = (a: Rect, b: Rect): Rect => {
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  return { x, y, w: Math.max(right(a), right(b)) - x, h: Math.max(bottom(a), bottom(b)) - y };
};
const touches = (a: Rect, b: Rect, pad: number) => a.x < right(b) + pad && right(a) > b.x - pad && a.y < bottom(b) + pad && bottom(a) > b.y - pad;
const labelRect = (s: Label): Rect => ({ x: s.x, y: s.baseline - 0.75 * s.size, w: s.w, h: s.size });
const holds = (r: Rect, s: Label) => {
  const x = s.x + s.w / 2;
  const y = s.baseline - 0.3 * s.size;
  return x >= r.x && x <= right(r) && y >= r.y && y <= bottom(r);
};

/** Groups boxes that touch or nearly touch, using a coarse grid so maps with thousands of paths stay quick. */
function clusters(inks: Ink[], w: number, h: number): Ink[][] {
  const cols = Math.ceil(w / CELL) + 2;
  const owner = new Map<number, number>();
  const parent = inks.map((_, i) => i);
  const find = (i: number): number => {
    while (parent[i] !== i) i = parent[i] = parent[parent[i]];
    return i;
  };
  inks.forEach((r, i) => {
    const x0 = Math.max(0, Math.floor(r.x / CELL));
    const x1 = Math.min(cols - 1, Math.floor(right(r) / CELL) + 1);
    const y0 = Math.max(0, Math.floor(r.y / CELL));
    const y1 = Math.min(Math.ceil(h / CELL) + 1, Math.floor(bottom(r) / CELL) + 1);
    for (let y = y0; y <= y1; y++)
      for (let x = x0; x <= x1; x++) {
        const key = y * cols + x;
        const o = owner.get(key);
        if (o === undefined) owner.set(key, i);
        else parent[find(o)] = find(i);
      }
  });
  const out = new Map<number, Ink[]>();
  inks.forEach((r, i) => {
    const k = find(i);
    const g = out.get(k);
    if (g) g.push(r);
    else out.set(k, [r]);
  });
  return [...out.values()];
}

/** Bars of a chart: several empty boxes of different lengths with room between them, unlike the cells of a table. */
function looksLikeBars(boxes: Ink[]): boolean {
  if (boxes.length < 3) return false;
  const vary = (f: (r: Rect) => number) => new Set(boxes.map((r) => Math.round(f(r) / 3))).size;
  const lengths = Math.max(vary((r) => r.w), vary((r) => r.h));
  const apart = boxes.filter((a) => !boxes.some((b) => b !== a && touches(a, b, -0.5))).length;
  return lengths >= 3 && apart >= boxes.length * 0.5;
}

export function findDrawings({ w, h, shapes, fills, rules, frames, spans }: DrawingInput): Rect[] {
  const area = w * h;
  const pageSize = (r: Rect) => r.w > 0.85 * w || r.w * r.h > 0.6 * area;
  const chars = spans.reduce((n, s) => n + s.text.length, 0);
  const shapeKeys = new Set(shapes.map((r) => `${r.x},${r.y},${r.w},${r.h}`));
  const empty = fills.filter(
    (f) => f.color !== 'ffffff' && f.w > 2.5 && f.h > 2.5 && !pageSize(f) && !shapeKeys.has(`${f.x},${f.y},${f.w},${f.h}`) && !spans.some((s) => holds(f, s)),
  );
  const seeds: Ink[] = [...shapes.filter((r) => !pageSize(r) && r.w + r.h > 1), ...empty.map((f) => ({ x: f.x, y: f.y, w: f.w, h: f.h, shaped: false }))];
  if (!seeds.length) return [];

  const found: Rect[] = [];
  // Bars stand apart; the axis and grid lines they touch hold them together.
  const ties: (Ink & { tie: true })[] = rules
    .filter((q) => !pageSize(q) && q.h < 0.6 * h && seeds.some((s) => touches(q, s, 1.5)))
    .map((q) => ({ x: q.x, y: q.y, w: q.w, h: q.h, shaped: false, tie: true }));
  for (const all of clusters([...seeds, ...ties], w, h)) {
    const g = all.filter((x) => !('tie' in x));
    if (!g.length) continue;
    let r: Rect = g.reduce<Rect>((a, b) => union(a, b), g[0]);
    r = { x: r.x, y: r.y, w: r.w, h: r.h };
    const shaped = g.filter((x) => x.shaped).length;
    const texts = spans.filter((s) => holds(r, s));
    // One or two rounded boxes with text on them are a text box, not a drawing.
    if (shaped ? shaped <= 2 && texts.length > 0 : !looksLikeBars(g)) continue;
    // Axes and grid lines about as long as the artwork is wide or tall.
    for (let k = 0; k < 4; k++) {
      const more = rules.filter((q) => touches(q, r, 4) && Math.max(q.w, q.h) <= 1.7 * Math.max(r.w, r.h));
      const grown = more.reduce<Rect>((a, b) => union(a, b), r);
      if (grown.w === r.w && grown.h === r.h) break;
      r = grown;
    }
    // The chart's border, with its title and legend inside.
    for (let k = 0; k < 4; k++) {
      const frame = frames
        .filter((f) => f.x <= r.x + 2 && f.y <= r.y + 2 && right(f) >= right(r) - 2 && bottom(f) >= bottom(r) - 2)
        .filter((f) => f.w * f.h > r.w * r.h * 1.02 && f.w * f.h < Math.min(0.55 * area, 8 * r.w * r.h) && r.w * r.h > 900)
        .sort((a, b) => a.w * a.h - b.w * b.h)[0];
      if (frame) r = { x: frame.x, y: frame.y, w: frame.w, h: frame.h };
    }
    if (r.w * r.h < 260 || Math.min(r.w, r.h) < 7 || Math.max(r.w, r.h) < 18) continue;
    // Axis labels, legends and values: short text right next to the artwork.
    if (Math.max(r.w, r.h) > 60) {
      for (let k = 0; k < 2; k++) {
        const near = spans.filter((s) => s.text.trim().length <= 24 && !CAPTION.test(s.text) && touches(labelRect(s), r, 0.9 * s.size) && (holdsMiddle(r, s) || k > 0));
        r = near.reduce<Rect>((a, s) => union(a, labelRect(s)), r);
      }
    }
    const inside = spans.filter((s) => holds(r, s)).reduce((n, s) => n + s.text.length, 0);
    if (r.w * r.h > 0.7 * area || inside > 900 || (inside > 250 && inside > 0.45 * chars)) continue;
    found.push(r);
  }
  // Pieces of one figure that ended up overlapping.
  for (let i = 0; i < found.length; i++)
    for (let j = found.length - 1; j > i; j--)
      if (touches(found[i], found[j], 2)) {
        found[i] = union(found[i], found[j]);
        found.splice(j, 1);
        j = found.length;
      }
  const PAD = 2;
  return found.map((r) => {
    const x = Math.max(0, r.x - PAD);
    const y = Math.max(0, r.y - PAD);
    return { x, y, w: Math.min(w, right(r) + PAD) - x, h: Math.min(h, bottom(r) + PAD) - y };
  });
}

/** Beside or below the artwork rather than off one of its corners. */
function holdsMiddle(r: Rect, s: Label) {
  const x = s.x + s.w / 2;
  const y = s.baseline - 0.3 * s.size;
  return (x >= r.x && x <= right(r)) || (y >= r.y && y <= bottom(r));
}
