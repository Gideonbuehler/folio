/**
 * Stamps (src/lib/stamps.ts): how they're laid out and placed, and the
 * standard Stamp annotations they're saved as.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFNumber, PDFStream } from '@cantoo/pdf-lib';
import type { PageItem, StampObj } from '../src/types';
import { loadFontsFor } from '../src/lib/fontdb';
import { displayToPage, objBounds, resizeObj } from '../src/lib/geometry';
import { DYNAMIC_STAMPS, layoutStamp, placeStamp, STAMPS, stampDetail, stampInner, stampTexts, type StampDesign } from '../src/lib/stamps';
import { picture, plain, QUADRANTS, rotated } from './fixtures';
import { near, open, pageTexts, pdfOf, render, save } from './helpers';

const NOW = new Date(2026, 11, 23, 15, 12);
const who = { id: 'stamp-1', user: 'Dana Ortiz', now: NOW };
const APPROVED = STAMPS[0];
const pictureDesign = (): StampDesign => ({
  id: 'pic',
  name: 'Custom',
  label: '',
  color: '#1c5fb8',
  image: { src: `data:image/png;base64,${Buffer.from(picture(80, 40)).toString('base64')}`, w: 80, h: 40 },
});

const name = (d: PDFDict, key: string) => d.get(PDFName.of(key))?.toString();
const text = (d: PDFDict, key: string) => (d.lookup(PDFName.of(key)) as PDFHexString | undefined)?.decodeText();
const numbers = (d: PDFDict, key: string) => (d.lookup(PDFName.of(key)) as PDFArray).asArray().map((v) => (v as PDFNumber).asNumber());

/** The Stamp annotations on a page of a saved file. */
async function stampsIn(bytes: Uint8Array, page = 0): Promise<PDFDict[]> {
  const doc = await PDFDocument.load(bytes, { updateMetadata: false });
  const annots = doc.getPage(page).node.Annots();
  return (annots?.asArray() ?? []).map((r) => doc.context.lookup(r) as PDFDict).filter((d) => name(d, 'Subtype') === '/Stamp');
}

beforeAll(async () => {
  await loadFontsFor(stampTexts([{ label: 'A', detail: 'B' }]));
});

describe('layout', () => {
  const page = { id: 'p', rotation: 0, w: 612, h: 792 } as PageItem;

  it('has the usual stamps, under the names the PDF standard gives them', () => {
    const labels = STAMPS.map((s) => s.label);
    for (const l of ['APPROVED', 'DRAFT', 'CONFIDENTIAL', 'REVIEWED', 'FINAL']) expect(labels).toContain(l);
    expect(STAMPS.find((s) => s.label === 'NOT FOR PUBLIC RELEASE')?.name).toBe('NotForPublicRelease');
  });

  it('keeps the text inside the frame, at any size', () => {
    for (const d of [...STAMPS, ...DYNAMIC_STAMPS, { ...APPROVED, label: 'PAID IN FULL\nThank you' }]) {
      const o = placeStamp(d, page, { x: 300, y: 300 }, who);
      for (const at of [o, { ...o, ...resizeObj(o, objBounds(o), { x: 10, y: 10, w: o.w * 2, h: o.h * 2 }) } as StampObj, { ...o, w: o.w * 3 }]) {
        const box = stampInner(at);
        for (const l of layoutStamp(at).lines) {
          expect(l.x).toBeGreaterThan(0);
          expect(l.x * 2).toBeLessThan(box.w);
          expect(l.y).toBeLessThan(box.h);
          expect(l.y - l.size * 0.73).toBeGreaterThan(0);
        }
      }
    }
  });

  it('puts the name, date and time on dynamic stamps', () => {
    const o = placeStamp(DYNAMIC_STAMPS[0], page, { x: 300, y: 300 }, who);
    expect(o.detail).toMatch(/^By Dana Ortiz, .*2026 at .*12/);
    expect(o.detail).not.toMatch(/\u202f/);
    expect(placeStamp(APPROVED, page, { x: 300, y: 300 }, who).detail).toBeUndefined();
    // No name entered yet.
    expect(stampDetail('Me', NOW)).not.toContain('By');
  });

  it('stays on the page, and can be dragged to a size', () => {
    const corner = placeStamp(APPROVED, page, { x: 610, y: 2 }, who);
    expect(corner.x + corner.w).toBeLessThanOrEqual(612);
    expect(corner.y).toBe(0);
    const usual = placeStamp(APPROVED, page, { x: 100, y: 100 }, who);
    const big = placeStamp(APPROVED, page, { x: 100, y: 100 }, who, { x: 100 + usual.w * 2, y: 110 });
    expect([big.x, big.y]).toEqual([100, 100]);
    expect(big.w / usual.w).toBeCloseTo(2);
    expect(big.w / big.h).toBeCloseTo(usual.w / usual.h);
  });
});

describe('saving', () => {
  it('writes a standard Stamp annotation with an appearance', async () => {
    const o = await open(await plain(1));
    const stamp = placeStamp(DYNAMIC_STAMPS[0], o.pages[0], { x: 300, y: 300 }, who);
    const res = await save(o, [stamp]);
    expect(res.warnings).toEqual([]);
    const [a, ...more] = await stampsIn(res.bytes);
    expect(more).toEqual([]);
    expect(name(a, 'Name')).toBe('/Approved');
    expect(text(a, 'T')).toBe('Dana Ortiz');
    expect(text(a, 'Contents')).toBe(`APPROVED · ${stamp.detail}`);
    const rect = numbers(a, 'Rect');
    const { h } = o.pages[0];
    [stamp.x, h - stamp.y - stamp.h, stamp.x + stamp.w, h - stamp.y].forEach((v, i) => expect(rect[i]).toBeCloseTo(v, 1));
    const ap = a.lookup(PDFName.of('AP'), PDFDict).lookup(PDFName.of('N'), PDFStream);
    expect(ap.dict.get(PDFName.of('Subtype'))?.toString()).toBe('/Form');
    // The page's own text is untouched; the stamp's frame is drawn where it was placed.
    expect((await pageTexts(res.bytes))[0]).toContain('Plain page 1');
    const shot = await render(res.bytes);
    expect(near(shot.at(stamp.x + 0.9, stamp.y + stamp.h / 2), [43, 138, 62])).toBe(true);
    expect(near(shot.at(stamp.x - 4, stamp.y + stamp.h / 2), [255, 255, 255], 5)).toBe(true);
    // pdf.js, as another reader, lists it as a stamp.
    const pdf = await pdfOf(res.bytes);
    const annots = await (await pdf.getPage(1)).getAnnotations();
    expect(annots.map((x) => [x.subtype, x.hasAppearance])).toEqual([['Stamp', true]]);
    await pdf.loadingTask.destroy();
  });

  it('keeps a comment on a stamp as its text', async () => {
    const o = await open(await plain(1));
    const res = await save(o, [{ ...placeStamp(APPROVED, o.pages[0], { x: 300, y: 300 }, who), comment: 'Signed off in the meeting.' }]);
    expect(text((await stampsIn(res.bytes))[0], 'Contents')).toBe('Signed off in the meeting.');
  });

  it('draws a picture stamp the right way up, also on a rotated page', async () => {
    for (const bytes of [await plain(1), await rotated()]) {
      const o = await open(bytes);
      const stamp = placeStamp(pictureDesign(), o.pages[0], { x: 200, y: 260 }, who);
      const res = await save(o, [stamp]);
      const shot = await render(res.bytes);
      const at = (u: number, v: number) => shot.at(stamp.x + stamp.w * u, stamp.y + stamp.h * v);
      expect(near(at(0.25, 0.25), QUADRANTS.tl)).toBe(true);
      expect(near(at(0.75, 0.25), QUADRANTS.tr)).toBe(true);
      expect(near(at(0.25, 0.75), QUADRANTS.bl)).toBe(true);
      expect(near(at(0.75, 0.75), QUADRANTS.br)).toBe(true);
    }
  });

  it('stands upright on a page turned in Folio', async () => {
    const o = await open(await plain(1));
    for (const rotation of [90, 180, 270] as const) {
      const page = { ...o.pages[0], rotation };
      const stamp = placeStamp(pictureDesign(), page, { x: 300, y: 300 }, who);
      const res = await save({ doc: o.doc, pages: [page] }, [stamp]);
      // The rendered file is the turned page; its top-left quarter of the stamp is the picture's.
      const shot = await render(res.bytes);
      const seen = (x: number, y: number) => {
        const p = displayToPage(page, 1, { x, y });
        return p.x > stamp.x && p.x < stamp.x + stamp.w && p.y > stamp.y && p.y < stamp.y + stamp.h;
      };
      // Find the stamp on the turned page.
      const inside: [number, number][] = [];
      for (let y = 0; y < shot.canvas.height / 2; y += 2) for (let x = 0; x < shot.canvas.width / 2; x += 2) if (seen(x, y)) inside.push([x, y]);
      const xs = inside.map((p) => p[0]);
      const ys = inside.map((p) => p[1]);
      const [x1, x2, y1, y2] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
      expect(x2 - x1).toBeGreaterThan(y2 - y1);
      expect(near(shot.at(x1 + (x2 - x1) / 4, y1 + (y2 - y1) / 4), QUADRANTS.tl)).toBe(true);
      expect(near(shot.at(x1 + ((x2 - x1) * 3) / 4, y1 + ((y2 - y1) * 3) / 4), QUADRANTS.br)).toBe(true);
    }
  });

  it('draws stamps into the page when comments are flattened', async () => {
    const o = await open(await plain(1));
    const text = placeStamp(APPROVED, o.pages[0], { x: 300, y: 300 }, who);
    const pic = { ...placeStamp(pictureDesign(), o.pages[0], { x: 300, y: 450 }, who), id: 'stamp-2' };
    const res = await save(o, [text, pic], { flattenComments: true });
    expect(await stampsIn(res.bytes)).toEqual([]);
    expect((await pageTexts(res.bytes))[0]).toContain('APPROVED');
    const shot = await render(res.bytes);
    expect(near(shot.at(text.x + 0.9, text.y + text.h / 2), [43, 138, 62])).toBe(true);
    expect(near(shot.at(pic.x + pic.w / 4, pic.y + pic.h / 4), QUADRANTS.tl)).toBe(true);
    expect(near(shot.at(pic.x + (pic.w * 3) / 4, pic.y + (pic.h * 3) / 4), QUADRANTS.br)).toBe(true);
  });
});
