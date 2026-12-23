/**
 * Stamps: the built-in ones, dynamic ones that carry the user's name and the
 * date, and custom ones (text or a picture) kept on this device. The layout
 * here is shared by the editor (components/objects.tsx) and the appearance
 * written to the file (lib/export.ts), so a stamp saves as it looks.
 */
import { create } from 'zustand';
import type { Matrix, PageItem, Point, Rotation, StampObj } from '../types';
import { fontStack } from './fontdb';
import { textWidth } from './fonts';
import { idb } from './idb';
import { clamp } from './geometry';

/** A stamp to place: what it says or shows, not where. */
export interface StampDesign {
  id: string;
  /** The annotation's /Name. */
  name: string;
  label: string;
  color: string;
  /** Adds a line with the user's name, the date and the time. */
  dynamic?: boolean;
  image?: { src: string; w: number; h: number };
}

const GREEN = '#2b8a3e';
const RED = '#c92a2a';
const BLUE = '#1c5fb8';
const ORANGE = '#c2570c';
const GREY = '#495057';

const design = (name: string, label: string, color: string): StampDesign => ({ id: name, name, label, color });

/** Names the PDF standard defines are used where there is one (Approved, Draft, NotForPublicRelease...). */
export const STAMPS: StampDesign[] = [
  design('Approved', 'APPROVED', GREEN),
  design('NotApproved', 'NOT APPROVED', RED),
  design('Reviewed', 'REVIEWED', BLUE),
  design('Draft', 'DRAFT', GREY),
  design('Final', 'FINAL', GREEN),
  design('Confidential', 'CONFIDENTIAL', RED),
  design('Revised', 'REVISED', ORANGE),
  design('ForComment', 'FOR COMMENT', BLUE),
  design('Completed', 'COMPLETED', GREEN),
  design('Void', 'VOID', RED),
  design('ForPublicRelease', 'FOR PUBLIC RELEASE', GREEN),
  design('NotForPublicRelease', 'NOT FOR PUBLIC RELEASE', RED),
];

export const DYNAMIC_STAMPS: StampDesign[] = [
  design('Approved', 'APPROVED', GREEN),
  design('Reviewed', 'REVIEWED', BLUE),
  design('Received', 'RECEIVED', BLUE),
  design('Revised', 'REVISED', ORANGE),
  design('Rejected', 'REJECTED', RED),
  design('Confidential', 'CONFIDENTIAL', RED),
].map((d) => ({ ...d, id: `${d.id}-dynamic`, dynamic: true }));

/* ------------------------------------------------------------------ */
/* Custom stamps, and the one being placed                              */
/* ------------------------------------------------------------------ */

const KEY = 'stamps';

export const useStamps = create<{ current: StampDesign; custom: StampDesign[] }>()(() => ({ current: STAMPS[0], custom: [] }));

let loading: Promise<void> | null = null;

/** Reads the custom stamps kept on this device, once. */
export function loadStamps() {
  loading ??= idb
    .get<StampDesign[]>(KEY)
    .then((list) => {
      if (Array.isArray(list)) useStamps.setState({ custom: list });
    })
    .catch((e) => console.warn('Custom stamps could not be read', e));
  return loading;
}

/** Changes the custom stamps; false if they couldn't be kept for next time. */
export async function setCustomStamps(change: (list: StampDesign[]) => StampDesign[]) {
  await loadStamps();
  const custom = change(useStamps.getState().custom);
  useStamps.setState({ custom });
  try {
    await idb.set(KEY, custom);
    return true;
  } catch (e) {
    console.warn('Custom stamps could not be kept', e);
    return false;
  }
}

/* ------------------------------------------------------------------ */
/* Layout                                                               */
/* ------------------------------------------------------------------ */

/** Sizes of a stamp at its natural size, in points. */
const LABEL = 20;
const DETAIL = 7.5;
const PITCH = 1.15;
const PAD_X = 12;
const PAD_Y = 8.5;
const GAP = 6;
const STROKE = 1.8;
const RADIUS = 5;
/** Opacity of the color inside the frame. */
export const STAMP_TINT = 0.08;
/** Height of capitals in the stamp font, as a share of its size. */
const CAPS = 0.73;

const LABEL_FONT = { font: 'sans', bold: true, italic: false } as const;
const DETAIL_FONT = { font: 'sans', bold: false, italic: false } as const;

/** The second line of a dynamic stamp placed now. */
export function stampDetail(user: string, at = new Date()) {
  const date = at.toLocaleDateString(undefined, { dateStyle: 'medium' });
  const time = at.toLocaleTimeString(undefined, { timeStyle: 'short' }).replace(/\u202f/g, ' ');
  // "Me" is what the name is until one is entered.
  const name = user.trim();
  return name && name !== 'Me' ? `By ${name}, ${date} at ${time}` : `${date} at ${time}`;
}

/** Natural size of a stamp's text and frame. */
function naturalSize(label: string, detail?: string) {
  const lines = label.split('\n');
  const w = Math.max(...lines.map((l) => textWidth({ ...LABEL_FONT, size: LABEL }, l)), detail ? textWidth({ ...DETAIL_FONT, size: DETAIL }, detail) : 0);
  const h = CAPS * LABEL + (lines.length - 1) * LABEL * PITCH + (detail ? GAP + CAPS * DETAIL : 0);
  return { w: Math.max(40, w + PAD_X * 2), h: h + PAD_Y * 2 };
}

/** Size a stamp is placed at, no wider than most of the page. */
export function stampSize(d: StampDesign, detail: string | undefined, maxWidth: number) {
  let size: { w: number; h: number };
  if (d.image) {
    const k = Math.min(1, 150 / Math.max(d.image.w, d.image.h));
    size = { w: d.image.w * k, h: d.image.h * k };
  } else size = naturalSize(d.label, detail);
  const k = Math.min(1, maxWidth / size.w);
  return { w: size.w * k, h: size.h * k };
}

/** The stamp's own box: its width and height as read upright. */
export function stampInner(o: StampObj) {
  return (o.turn ?? 0) % 180 ? { w: o.h, h: o.w } : { w: o.w, h: o.h };
}

/** The stamp's upright box (origin top-left, y down) -> page space. */
export function stampMatrix(o: StampObj): Matrix {
  switch (o.turn) {
    case 90:
      return [0, 1, -1, 0, o.x + o.w, o.y];
    case 180:
      return [-1, 0, 0, -1, o.x + o.w, o.y + o.h];
    case 270:
      return [0, -1, 1, 0, o.x, o.y + o.h];
    default:
      return [1, 0, 0, 1, o.x, o.y];
  }
}

export interface StampLine {
  text: string;
  size: number;
  /** Left end of the baseline, in the stamp's upright box. */
  x: number;
  y: number;
  style: typeof LABEL_FONT | typeof DETAIL_FONT;
}

/** Where a text stamp's frame and lines go in its upright box. */
export function layoutStamp(o: StampObj): { stroke: number; radius: number; lines: StampLine[] } {
  const box = stampInner(o);
  const natural = naturalSize(o.label, o.detail);
  const k = Math.min(box.w / natural.w, box.h / natural.h);
  const lines: StampLine[] = [];
  let y = (box.h - natural.h * k) / 2 + (PAD_Y + CAPS * LABEL) * k;
  const add = (text: string, size: number, style: StampLine['style']) => {
    lines.push({ text, size, style, y, x: (box.w - textWidth({ ...style, size }, text)) / 2 });
  };
  for (const [i, text] of o.label.split('\n').entries()) {
    if (i) y += LABEL * PITCH * k;
    add(text, LABEL * k, LABEL_FONT);
  }
  if (o.detail) {
    y += (GAP + CAPS * DETAIL) * k;
    add(o.detail, DETAIL * k, DETAIL_FONT);
  }
  return { stroke: STROKE * k, radius: Math.min(RADIUS * k, box.h / 2), lines };
}

/** CSS font-family list for a stamp's line. */
export const stampFont = (l: StampLine) => fontStack({ ...l.style, text: l.text });

/** Texts whose fonts must be loaded before measuring or saving these stamps. */
export function stampTexts(stamps: Pick<StampObj, 'label' | 'detail' | 'src'>[]) {
  return stamps.flatMap((o) => (o.src ? [] : [{ ...LABEL_FONT, text: o.label }, ...(o.detail ? [{ ...DETAIL_FONT, text: o.detail }] : [])]));
}

/* ------------------------------------------------------------------ */
/* Placing                                                              */
/* ------------------------------------------------------------------ */

/**
 * A stamp centered on a point, or (`to`) dragged out from it to that size,
 * upright as the page is turned, and kept on the page.
 */
export function placeStamp(d: StampDesign, page: PageItem, at: Point, who: { id: string; user: string; now?: Date }, to?: Point): StampObj {
  const now = who.now ?? new Date();
  const detail = d.dynamic ? stampDetail(who.user, now) : undefined;
  const turn = ((360 - page.rotation) % 360) as Rotation;
  const sideways = turn % 180 !== 0;
  let { w, h } = stampSize(d, detail, (sideways ? page.h : page.w) * 0.7);
  if (sideways) [w, h] = [h, w];
  let x = at.x - w / 2;
  let y = at.y - h / 2;
  if (to) {
    const k = Math.max(0.2, Math.abs(to.x - at.x) / w, Math.abs(to.y - at.y) / h);
    w *= k;
    h *= k;
    x = to.x < at.x ? at.x - w : at.x;
    y = to.y < at.y ? at.y - h : at.y;
  }
  return {
    id: who.id,
    page: page.id,
    created: now.getTime(),
    author: who.user,
    opacity: 1,
    type: 'stamp',
    x: clamp(x, 0, Math.max(0, page.w - w)),
    y: clamp(y, 0, Math.max(0, page.h - h)),
    w,
    h,
    name: d.name,
    label: d.label,
    detail,
    color: d.color,
    src: d.image?.src,
    turn: turn || undefined,
  };
}

/** A stamp in words, for the Comments panel and other readers' comment lists. */
export const stampWords = (o: Pick<StampObj, 'label' | 'detail'>) => [o.label.replace(/\s*\n\s*/g, ' '), o.detail].filter(Boolean).join(' · ');
