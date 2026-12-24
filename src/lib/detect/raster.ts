/**
 * What a rendered page looks like to someone holding a pen: ruling lines,
 * solid bars, small squares and circles, and which areas are blank. Working on
 * pixels treats every PDF alike (lines, thin fills, underscores, box
 * characters) and scans too.
 *
 * Pure pixel work: no pdf.js, no DOM.
 */
import type { Rect } from '../../types';

/** A straight line, page space; `a` and `b` are its ends, `at` its position across, `t` its thickness. */
export interface Rule {
  a: number;
  b: number;
  at: number;
  t: number;
  /** How far across it has moved from `a` to `b`, when the page is tilted. */
  drift?: number;
}

export interface Marks {
  /** Horizontal rules: a..b along x, `at` = y. */
  h: Rule[];
  /** Vertical rules: a..b along y, `at` = x. */
  v: Rule[];
  /** Filled bars, such as dark headings. */
  solids: Rect[];
  /** Small empty squares (check boxes) and circles (radio buttons). */
  squares: Rect[];
  circles: Rect[];
  /** The largest part of `r` with nothing printed in it, or null. */
  blank(r: Rect): Rect | null;
  /** Whether anything is printed inside `r`. */
  inked(r: Rect): boolean;
}

export interface Bitmap {
  /** RGBA, as canvas image data. */
  data: Uint8ClampedArray | Uint8Array;
  width: number;
  height: number;
  /** Pixels per point. */
  scale: number;
  /** A scan: paper texture, speckles and compression noise. */
  noisy: boolean;
}

/** Shortest line that counts, and the thickest one that is still a line and not a bar. */
const MIN_RULE = 9;
const MAX_THICK = 2.7;
/** Darker than this is ink whatever is around it. */
const DARK = 120;

/** Runs of set pixels in one row or column, joined with those next to them. */
interface Run {
  a: number;
  b: number;
  line0: number;
  line1: number;
  area: number;
  /** The line the run's two ends are on (they differ when it is tilted). */
  lineA: number;
  lineB: number;
}

function joinRuns(map: Uint8Array, lines: number, length: number, minLen: number, gap: number): Run[] {
  const runs: Run[] = [];
  const parent: number[] = [];
  const find = (i: number): number => {
    while (parent[i] !== i) i = parent[i] = parent[parent[i]];
    return i;
  };
  const absorb = (i: number, j: number) => {
    const p = runs[i];
    const q = runs[j];
    if (q.a < p.a) {
      p.a = q.a;
      p.lineA = q.lineA;
    }
    if (q.b > p.b) {
      p.b = q.b;
      p.lineB = q.lineB;
    }
    p.line0 = Math.min(p.line0, q.line0);
    p.line1 = Math.max(p.line1, q.line1);
    p.area += q.area;
    parent[j] = i;
  };
  let before: { a: number; b: number; id: number }[] = [];
  for (let l = 0; l < lines; l++) {
    const row: { a: number; b: number; id: number }[] = [];
    const off = l * length;
    let start = -1;
    let last = -1;
    let n = 0;
    for (let x = 0; x <= length; x++) {
      const on = x < length && map[off + x];
      if (on) {
        if (start < 0) {
          start = x;
          n = 0;
        }
        last = x;
        n++;
      } else if (start >= 0 && (x - last > gap || x === length)) {
        if (last - start + 1 >= minLen) {
          const id = runs.length;
          runs.push({ a: start, b: last, line0: l, line1: l, area: n, lineA: l, lineB: l });
          parent.push(id);
          row.push({ a: start, b: last, id });
        }
        start = -1;
      }
    }
    for (const r of row) {
      for (const p of before) {
        if (p.b < r.a - 1 || p.a > r.b + 1) continue;
        const i = find(p.id);
        const j = find(r.id);
        if (i !== j) absorb(Math.min(i, j), Math.max(i, j));
      }
    }
    before = row;
  }
  return runs.filter((_, i) => parent[i] === i);
}

/** Bounding boxes of connected ink; speckles smaller than `minArea` are wiped from the map. */
function components(map: Uint8Array, w: number, h: number, minArea: number) {
  const x0: number[] = [];
  const x1: number[] = [];
  const y0: number[] = [];
  const y1: number[] = [];
  const area: number[] = [];
  const parent: number[] = [];
  const find = (i: number): number => {
    while (parent[i] !== i) i = parent[i] = parent[parent[i]];
    return i;
  };
  const spans: number[] = [];
  let before: number[] = [];
  for (let y = 0; y < h; y++) {
    const row: number[] = [];
    const off = y * w;
    let k = 0;
    for (let x = 0; x < w; x++) {
      if (!map[off + x]) continue;
      const a = x;
      while (x < w && map[off + x]) x++;
      const id = parent.length;
      parent.push(id);
      x0.push(a);
      x1.push(x - 1);
      y0.push(y);
      y1.push(y);
      area.push(x - a);
      spans.push(y, a, x - 1);
      row.push(id);
      while (k < before.length && x1Of(before[k]) < a - 1) k++;
      for (let j = k; j < before.length && spans[before[j] * 3 + 1] <= x; j++) {
        const p = find(before[j]);
        const q = find(id);
        if (p === q) continue;
        const [keep, drop] = p < q ? [p, q] : [q, p];
        parent[drop] = keep;
        x0[keep] = Math.min(x0[keep], x0[drop]);
        x1[keep] = Math.max(x1[keep], x1[drop]);
        y0[keep] = Math.min(y0[keep], y0[drop]);
        y1[keep] = Math.max(y1[keep], y1[drop]);
        area[keep] += area[drop];
      }
    }
    before = row;
  }
  function x1Of(id: number) {
    return spans[id * 3 + 2];
  }
  if (minArea > 1) {
    for (let id = 0; id < parent.length; id++) {
      if (area[find(id)] >= minArea) continue;
      const off = spans[id * 3] * w;
      map.fill(0, off + spans[id * 3 + 1], off + spans[id * 3 + 2] + 1);
    }
  }
  const out: { x0: number; y0: number; x1: number; y1: number; area: number }[] = [];
  for (let id = 0; id < parent.length; id++) {
    if (parent[id] === id && area[id] >= minArea) out.push({ x0: x0[id], y0: y0[id], x1: x1[id], y1: y1[id], area: area[id] });
  }
  return out;
}

export function readMarks(bmp: Bitmap): Marks {
  const { data, width: w, height: h, scale: S, noisy } = bmp;
  const gray = new Uint8Array(w * h);
  for (let i = 0, p = 0; i < gray.length; i++, p += 4) gray[i] = (data[p] * 77 + data[p + 1] * 150 + data[p + 2] * 29) >> 8;
  const T = noisy ? 45 : 14;

  // A pixel is part of a thin horizontal line when it is darker than the paper
  // a little above and a little below it; likewise for vertical ones. Compared
  // with a fixed threshold this also finds light lines, and lines on tints.
  const d1 = Math.max(2, Math.round(1.1 * S));
  const d2 = Math.max(3, Math.round(1.9 * S));
  const d3 = Math.max(4, Math.round(2.7 * S));
  const flat = new Uint8Array(w * h);
  const tall = new Uint8Array(w * h);
  const ink = new Uint8Array(w * h);
  const max3 = (a: number, b: number, c: number) => (a > b ? (a > c ? a : c) : b > c ? b : c);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      const g = gray[i] + T;
      const dark = gray[i] < DARK;
      if (dark) flat[i] = tall[x * h + y] = ink[i] = 1;
      else {
        const up = y >= d3 ? max3(gray[i - d1 * w], gray[i - d2 * w], gray[i - d3 * w]) : 255;
        if (up > g && (y + d3 < h ? max3(gray[i + d1 * w], gray[i + d2 * w], gray[i + d3 * w]) : 255) > g) flat[i] = ink[i] = 1;
        const left = x >= d3 ? max3(gray[i - d1], gray[i - d2], gray[i - d3]) : 255;
        if (left > g && (x + d3 < w ? max3(gray[i + d1], gray[i + d2], gray[i + d3]) : 255) > g) tall[x * h + y] = ink[i] = 1;
      }
    }
  }

  // Pixels dark for some distance both ways belong to a bar. Taken out, a line
  // that runs into the bar keeps its own shape.
  const thick = Math.round(3.2 * S);
  const wide = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const off = y * w;
    for (let x = 0; x < w; x++) {
      if (gray[off + x] >= DARK) continue;
      const a = x;
      while (x < w && gray[off + x] < DARK) x++;
      if (x - a > thick) wide.fill(1, off + a, off + x);
    }
  }
  const bar = new Uint8Array(w * h);
  for (let x = 0; x < w; x++) {
    for (let y = 0; y < h; y++) {
      if (!wide[y * w + x]) continue;
      const a = y;
      while (y < h && wide[y * w + x]) y++;
      if (y - a <= thick) continue;
      for (let k = a; k < y; k++) {
        const i = k * w + x;
        bar[i] = 1;
        flat[i] = tall[x * h + k] = 0;
      }
    }
  }

  const comps = components(ink, w, h, noisy ? Math.round(S * S * 2.2) : 1);
  const gap = noisy ? Math.round(S) : 1;
  const minLen = Math.round(MIN_RULE * S);
  const solids: Rect[] = [];
  for (const r of joinRuns(bar, h, w, Math.round(6 * S), Math.round(9 * S))) {
    const box = { x: r.a / S, y: r.line0 / S, w: (r.b - r.a + 1) / S, h: (r.line1 - r.line0 + 1) / S };
    if (box.w > 20 && box.h > 3 && r.area > 0.3 * (r.b - r.a) * (r.line1 - r.line0)) solids.push(box);
  }
  // Gaps between the letters of white text on a bar aren't lines.
  const onBar = (x: number, y: number) => solids.some((s) => x > s.x + 0.7 && x < s.x + s.w - 0.7 && y > s.y + 0.7 && y < s.y + s.h - 0.7);
  const toRule = (r: Run): Rule | null => {
    const t = r.area / (r.b - r.a + 1);
    if (t > MAX_THICK * S) return null;
    return { a: r.a / S, b: (r.b + 1) / S, at: ((r.lineA + r.lineB + 1) / 2 / S), t: t / S, drift: (r.lineB - r.lineA) / S };
  };
  const hRules = joinRuns(flat, h, w, minLen, gap).map(toRule).filter((r): r is Rule => !!r && !onBar((r.a + r.b) / 2, r.at));
  const vRules = joinRuns(tall, w, h, minLen, gap).map(toRule).filter((r): r is Rule => !!r && !onBar(r.at, (r.a + r.b) / 2));

  const squares: Rect[] = [];
  const circles: Rect[] = [];
  const on = (x: number, y: number) => x >= 0 && y >= 0 && x < w && y < h && ink[y * w + x] === 1;
  const slack = Math.max(1, Math.round((noisy ? 1.3 : 0.9) * S));
  for (const c of comps) {
    const cw = c.x1 - c.x0 + 1;
    const ch = c.y1 - c.y0 + 1;
    if (cw < 5.5 * S || ch < 5.5 * S || cw > 21 * S || ch > 21 * S || cw / ch > 1.3 || ch / cw > 1.3) continue;
    // Empty inside.
    let inside = 0;
    const [ix0, ix1] = [Math.round(c.x0 + cw * 0.24), Math.round(c.x1 - cw * 0.24)];
    const [iy0, iy1] = [Math.round(c.y0 + ch * 0.24), Math.round(c.y1 - ch * 0.24)];
    for (let y = iy0; y <= iy1; y++) for (let x = ix0; x <= ix1; x++) if (on(x, y)) inside++;
    if (inside > (ix1 - ix0 + 1) * (iy1 - iy0 + 1) * (noisy ? 0.03 : 0.004)) continue;
    const near = (x: number, y: number, dx: number, dy: number) => {
      for (let k = 0; k <= slack; k++) if (on(x + dx * k, y + dy * k)) return true;
      return false;
    };
    // Each side inked from corner to corner: a square.
    let worst = 1;
    for (const [n, hit] of [
      [cw, (k: number) => near(c.x0 + k, c.y0, 0, 1)],
      [cw, (k: number) => near(c.x0 + k, c.y1, 0, -1)],
      [ch, (k: number) => near(c.x0, c.y0 + k, 1, 0)],
      [ch, (k: number) => near(c.x1, c.y0 + k, -1, 0)],
    ] as [number, (k: number) => boolean][]) {
      let hits = 0;
      for (let k = 0; k < n; k++) if (hit(k)) hits++;
      worst = Math.min(worst, hits / n);
    }
    const box = { x: c.x0 / S, y: c.y0 / S, w: cw / S, h: ch / S };
    if (worst > (noisy ? 0.86 : 0.9)) {
      squares.push(box);
      continue;
    }
    // Inked all the way around at the same distance from the middle: a circle.
    if (cw / ch > 1.12 || ch / cw > 1.12) continue;
    let around = 0;
    const steps = 48;
    for (let k = 0; k < steps; k++) {
      const t = (k / steps) * Math.PI * 2;
      for (let f = 1; f > 0.74; f -= 0.04) {
        if (on(Math.round(c.x0 + (cw - 1) / 2 + ((Math.cos(t) * (cw - 1)) / 2) * f), Math.round(c.y0 + (ch - 1) / 2 + ((Math.sin(t) * (ch - 1)) / 2) * f))) {
          around++;
          break;
        }
      }
    }
    if (around >= steps * 0.94) circles.push(box);
  }

  const shade = noisy ? 256 : 40;
  /** Bounds of what is printed inside a pixel box. */
  const inkBounds = (x0: number, y0: number, x1: number, y1: number) => {
    const hist = new Uint32Array(256);
    for (let y = y0; y <= y1; y += 2) for (let x = x0; x <= x1; x += 2) hist[gray[y * w + x]]++;
    let paper = 255;
    for (let k = 0; k < 256; k++) if (hist[k] > hist[paper]) paper = k;
    let [a, b, c, d] = [Infinity, Infinity, -Infinity, -Infinity];
    for (let y = y0; y <= y1; y++) {
      const off = y * w;
      for (let x = x0; x <= x1; x++) {
        if (!ink[off + x] && Math.abs(gray[off + x] - paper) <= shade) continue;
        if (x < a) a = x;
        if (x > c) c = x;
        if (y < b) b = y;
        if (y > d) d = y;
      }
    }
    return a === Infinity ? null : { x0: a, y0: b, x1: c, y1: d };
  };
  const clip = (r: Rect) => ({ x0: Math.max(0, Math.ceil(r.x * S)), y0: Math.max(0, Math.ceil(r.y * S)), x1: Math.min(w - 1, Math.floor((r.x + r.w) * S) - 1), y1: Math.min(h - 1, Math.floor((r.y + r.h) * S) - 1) });

  return {
    h: hRules,
    v: vRules,
    solids,
    squares,
    circles,
    inked(r) {
      const p = clip(r);
      const b = p.x1 >= p.x0 && p.y1 >= p.y0 ? inkBounds(p.x0, p.y0, p.x1, p.y1) : null;
      return !!b && Math.max(b.x1 - b.x0, b.y1 - b.y0) > (noisy ? 2.5 : 1) * S;
    },
    blank(r) {
      let p = clip(r);
      let touched = false;
      // A thick or crooked border still shows along the edges.
      const inkOn = (x0: number, y0: number, x1: number, y1: number) => {
        let n = 0;
        for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) n += ink[y * w + x];
        return n > 0.2 * ((x1 - x0 + 1) * (y1 - y0 + 1));
      };
      for (let k = Math.ceil(1.7 * S); k > 0 && p.x1 - p.x0 > 9 * S && p.y1 - p.y0 > 6 * S; k--) {
        const q = { ...p };
        if (inkOn(p.x0, p.y0, p.x1, p.y0)) q.y0++;
        if (inkOn(p.x0, p.y1, p.x1, p.y1)) q.y1--;
        if (inkOn(p.x0, p.y0, p.x0, p.y1)) q.x0++;
        if (inkOn(p.x1, p.y0, p.x1, p.y1)) q.x1--;
        if (q.x0 === p.x0 && q.x1 === p.x1 && q.y0 === p.y0 && q.y1 === p.y1) break;
        p = q;
        touched = true;
      }
      for (let guard = 0; guard < 12; guard++) {
        if (p.x1 <= p.x0 || p.y1 <= p.y0) return null;
        const b = inkBounds(p.x0, p.y0, p.x1, p.y1);
        if (!b) return touched ? { x: p.x0 / S, y: p.y0 / S, w: (p.x1 - p.x0 + 1) / S, h: (p.y1 - p.y0 + 1) / S } : r;
        touched = true;
        // Keep the largest part beside, above or below it, with a little air.
        const air = Math.round(S * 0.7);
        const parts = [
          { ...p, x0: b.x1 + 1 + air },
          { ...p, x1: b.x0 - 1 - air },
          { ...p, y0: b.y1 + 1 },
          { ...p, y1: b.y0 - 1 },
        ].map((q) => ({ q, area: Math.max(0, q.x1 - q.x0) * Math.max(0, q.y1 - q.y0) }));
        const best = parts.reduce((m, q) => (q.area > m.area ? q : m));
        if (best.area > 0.12 * (p.x1 - p.x0) * (p.y1 - p.y0)) {
          p = best.q;
          continue;
        }
        // Printed at both ends: cut at the widest upright gap instead.
        const gapAt = widestGap(p, (x0, y0, x1, y1) => !!inkBounds(x0, y0, x1, y1), Math.round(4 * S));
        if (!gapAt) return null;
        p = { ...p, x0: gapAt[0], x1: gapAt[1] };
      }
      return null;
    },
  };
}

/** How much a scanned page is turned (radians, clockwise), going by its longest level lines. */
export function tiltOf(marks: Marks): number {
  const long = marks.h.filter((r) => r.b - r.a > 90).map((r) => ({ len: r.b - r.a, slope: (r.drift ?? 0) / (r.b - r.a) }));
  if (!long.length) return 0;
  long.sort((a, b) => a.slope - b.slope);
  const half = long.reduce((t, r) => t + r.len, 0) / 2;
  let sum = 0;
  for (const r of long) if ((sum += r.len) >= half) return Math.atan(r.slope);
  return 0;
}

/** The widest stretch of columns with nothing printed, stepping `step` pixels. */
function widestGap(p: { x0: number; y0: number; x1: number; y1: number }, inked: (x0: number, y0: number, x1: number, y1: number) => boolean, step: number): [number, number] | null {
  let best: [number, number] | null = null;
  let start = -1;
  for (let x = p.x0; x <= p.x1 + step; x += step) {
    const free = x + step - 1 <= p.x1 && !inked(x, p.y0, x + step - 1, p.y1);
    if (free) {
      if (start < 0) start = x;
    } else if (start >= 0) {
      if (!best || x - 1 - start > best[1] - best[0]) best = [start, x - 1];
      start = -1;
    }
  }
  return best && best[1] - best[0] >= step * 2 ? best : null;
}
