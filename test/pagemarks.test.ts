/** Watermarks, page numbers and Bates numbers (src/lib/pagemarks.ts): where the text ends up on the saved page. */
import { beforeEach, describe, expect, it } from 'vitest';
import { batesObjects, batesRange, BATES, batesText, cleanBates, pageNumberObjects, PAGE_NUMBERS, saveBates, savedBates, watermarkObjects, WATERMARK, type Position } from '../src/lib/pagemarks';
import { measureText } from '../src/lib/fonts';
import type { PageItem, Rotation } from '../src/types';
import { plain, rotated } from './fixtures';
import { open, pageTexts, pdfOf, save } from './helpers';

beforeEach(() => localStorage.clear());

/** Where a piece of text shows on the page as a reader sees it: 0..1 from the top left, and the way it runs. */
async function shown(bytes: Uint8Array, text: string, index = 0) {
  const pdf = await pdfOf(bytes);
  const page = await pdf.getPage(index + 1);
  const vp = page.getViewport({ scale: 1 });
  const item = (await page.getTextContent()).items.find((i) => 'str' in i && i.str === text) as { transform: number[] };
  const [a, b, , , e, f] = item.transform;
  const [x, y] = vp.convertToViewportPoint(e, f) as [number, number];
  const [x2, y2] = vp.convertToViewportPoint(e + a, f + b) as [number, number];
  return { x: x / vp.width, y: y / vp.height, upright: x2 > x && Math.abs(y2 - y) < 0.01 };
}

describe('Bates numbers', () => {
  it('pads to the digits and never cuts a longer number', () => {
    expect(batesText({ prefix: 'ABC-', digits: 6 }, 42)).toBe('ABC-000042');
    expect(batesText({ prefix: '', digits: 3 }, 12345)).toBe('12345');
    expect(batesRange({ prefix: 'A', digits: 2 }, 9, 3)).toBe('A09 to A11');
    expect(batesRange({ prefix: 'A', digits: 2 }, 9, 1)).toBe('A09');
  });

  it('numbers every page from the start number', async () => {
    const o = await open(await plain(3));
    const { bytes } = await save(o, await batesObjects(o.pages, { ...BATES, prefix: 'X' }, 98, 'Tester'));
    expect((await pageTexts(bytes)).map((t) => /X\d+/.exec(t)?.[0])).toEqual(['X000098', 'X000099', 'X000100']);
  });

  it.each<[Position, boolean, boolean]>([
    ['tl', true, true],
    ['tr', true, false],
    ['bl', false, true],
    ['br', false, false],
  ])('puts %s in that corner, upright, on turned and cropped pages', async (pos, top, left) => {
    for (const rotation of [0, 90, 180, 270] as Rotation[]) {
      const o = await open(await plain(1));
      const pages: PageItem[] = o.pages.map((p) => ({ ...p, rotation, crop: { x: 60, y: 80, w: 400, h: 500 } }));
      const { bytes } = await save({ ...o, pages }, await batesObjects(pages, { ...BATES, pos }, 1, 'Tester'));
      const at = await shown(bytes, '000001');
      expect(at.upright, `${pos} at ${rotation}`).toBe(true);
      expect(at.y < 0.2, `${pos} at ${rotation}`).toBe(top);
      expect(at.y > 0.8, `${pos} at ${rotation}`).toBe(!top);
      expect(at.x > 0 && at.x < 0.2, `${pos} at ${rotation}`).toBe(left);
      expect(at.x > 0.7 && at.x < 1, `${pos} at ${rotation}`).toBe(!left);
    }
  });

  it('stays on a page that is smaller than the number', async () => {
    const o = await open(await plain(1));
    const pages = o.pages.map((p) => ({ ...p, crop: { x: 0, y: 0, w: 40, h: 20 } }));
    const [t] = await batesObjects(pages, { ...BATES, prefix: 'EXHIBIT-' }, 1, 'Tester');
    const box = measureText(t);
    expect(t.size).toBeLessThan(BATES.size);
    expect(t.x).toBeGreaterThanOrEqual(0);
    expect(t.x + box.w).toBeLessThanOrEqual(40);
    expect(t.y).toBeGreaterThanOrEqual(0);
    expect(t.y + box.h).toBeLessThanOrEqual(20);
  });

  it('is upright on pages the file itself turns', async () => {
    const o = await open(await rotated());
    const { bytes } = await save(o, await batesObjects(o.pages, BATES, 1, 'Tester'));
    for (let i = 0; i < o.pages.length; i++) {
      const at = await shown(bytes, batesText(BATES, i + 1), i);
      expect(at.upright).toBe(true);
      expect(at.x > 0.7 && at.y > 0.9).toBe(true);
    }
  });

  it('remembers where numbering ended, and puts odd values right', () => {
    expect(savedBates()).toEqual(BATES);
    saveBates({ ...BATES, prefix: 'Q', start: 1 }, 13);
    expect(savedBates()).toMatchObject({ prefix: 'Q', start: 13 });
    expect(cleanBates({ digits: 0, start: -4, size: 500 })).toMatchObject({ digits: 1, start: 0, size: 72 });
    localStorage.setItem('folio.bates', '{');
    expect(savedBates()).toEqual(BATES);
  });
});

describe('Page numbers and watermarks', () => {
  it('counts places in the whole document, whichever pages are chosen', async () => {
    const o = await open(await plain(4));
    const objs = await pageNumberObjects(o.pages, [o.pages[0], o.pages[2]], { ...PAGE_NUMBERS, format: '{n}/{total} {file}', start: 5, skipFirst: true }, 'My file.pdf', 'Tester');
    expect(objs.map((t) => [t.page, t.text])).toEqual([[o.pages[2].id, '7/8 My file']]);
  });

  it('centers the watermark', async () => {
    const o = await open(await plain(2));
    const objs = await watermarkObjects(o.pages, { ...WATERMARK, angle: 0 }, 'Tester');
    const { bytes } = await save(o, objs);
    const at = await shown(bytes, 'CONFIDENTIAL', 1);
    expect(at.y).toBeGreaterThan(0.45);
    expect(at.y).toBeLessThan(0.55);
    expect(await watermarkObjects(o.pages, { ...WATERMARK, text: '  ' }, 'Tester')).toEqual([]);
  });
});
