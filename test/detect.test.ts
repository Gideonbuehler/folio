/** Finding the blanks of a flat form, on a digital page and on a scan of it, and what must be left alone. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PDFDocument, PDFName, PDFTextField } from '@cantoo/pdf-lib';
import type { FieldObj, Rect } from '../src/types';
import { actions, undo } from '../src/store';
import { detectFormFields } from '../src/lib/detect';
import { cleanLabel, type Detected } from '../src/lib/detect/fields';
import { detectOnPage } from '../src/lib/detect/page';
import { makeFieldsFillable } from '../src/lib/forms';
import { ocrKey } from '../src/lib/ocrModel';
import { flatForm, notAForm, plain, scanOf, wordReport } from './fixtures';
import { META, open, pdfOf, save, type Opened } from './helpers';

// The store reaches for the window (file pickers); there is none in Node.
vi.hoisted(() => {
  (globalThis as Record<string, unknown>).window ??= globalThis;
});

const over = (a: Rect, b: Rect) => Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) * Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));

/** Pairs each expected blank with the detected field that covers most of it. */
function pair<T extends Rect>(blanks: T[], found: Detected[]) {
  return blanks.map((b) => {
    const best = [...found].sort((p, q) => over(q, b) - over(p, b))[0];
    return { b, d: best && over(best, b) > 0.5 * Math.min(b.w * b.h, best.w * best.h) ? best : null };
  });
}

async function detect(bytes: Uint8Array, opts: Parameters<typeof detectOnPage>[1] = {}) {
  const pdf = await pdfOf(bytes);
  try {
    return await detectOnPage(await pdf.getPage(1), opts);
  } finally {
    await pdf.loadingTask.destroy();
  }
}

/** Puts a document in the store as if it had just been opened. */
function show(o: Opened, more: Record<string, unknown> = {}) {
  actions.set({ docs: { [o.doc.id]: o.doc }, pages: o.pages, objects: [], meta: META, ocr: {}, past: [], future: [], toasts: [], busy: null, selection: [], envelope: null, outline: null, fileName: 'test.pdf', ...more });
}

describe('Blanks of a flat form', () => {
  it('finds every blank with its kind and its label', async () => {
    const { bytes, blanks } = await flatForm();
    const found = await detect(bytes);
    for (const { b, d } of pair(blanks, found)) {
      expect(d, b.name).not.toBeNull();
      expect({ name: d!.name, kind: d!.kind, comb: d!.comb, choice: d!.choice }).toEqual({ name: b.name, kind: b.kind, comb: b.comb, choice: b.choice });
      // The field stays on its blank.
      expect(d!.x, b.name).toBeGreaterThan(b.x - 4);
      expect(d!.x + d!.w, b.name).toBeLessThan(b.x + b.w + 4);
    }
    expect(found).toHaveLength(blanks.length);
  });

  it('finds them on a crooked, grainy scan with recognized text', async () => {
    const flat = await flatForm();
    const { bytes, ocr } = await scanOf(flat.bytes);
    const found = await detect(bytes, { ocr });
    const pairs = pair(flat.blanks, found);
    expect(pairs.filter((p) => !p.d).map((p) => p.b.name)).toEqual([]);
    expect(pairs.filter((p) => p.d!.kind !== p.b.kind).map((p) => p.b.name)).toEqual([]);
    expect(pairs.filter((p) => p.d!.name === p.b.name).length).toBeGreaterThan(flat.blanks.length * 0.9);
    expect(found.filter((d) => !pairs.some((p) => p.d === d))).toEqual([]);
  });

  it('never covers what is printed', async () => {
    const { bytes } = await flatForm();
    const pdf = await pdfOf(bytes);
    const page = await pdf.getPage(1);
    const found = await detectOnPage(page);
    const items = (await page.getTextContent()).items as { str: string; width: number; transform: number[] }[];
    for (const it of items.filter((t) => t.str.trim())) {
      const size = it.transform[3];
      const r = { x: it.transform[4], y: 792 - it.transform[5] - size * 0.7, w: it.width, h: size * 0.7 };
      for (const d of found) expect(over(d, r), `${d.name} over "${it.str}"`).toBeLessThan(0.02 * r.w * r.h);
    }
    await pdf.loadingTask.destroy();
  });

  it('finds nothing on papers that are not forms', async () => {
    expect(await detect(await notAForm())).toEqual([]);
    expect(await detect(await plain(1))).toEqual([]);
    expect(await detect(await wordReport())).toEqual([]);
    const scan = await scanOf(await notAForm());
    expect(await detect(scan.bytes, { ocr: scan.ocr })).toEqual([]);
  });

  it('makes short, distinct names out of labels', () => {
    expect(cleanLabel('  7a. Wages, tips ($):')).toBe('Wages, tips');
    expect(cleanLabel('Address (number and street) ........')).toBe('Address');
    expect(cleanLabel('D.O.B.')).toBe('DOB');
    expect(cleanLabel('The form is void if altered in any way at all. Date of the visit:')).toBe('Date of the visit');
    expect(cleanLabel('x'.repeat(30) + ' ' + 'y'.repeat(50))).toBe('x'.repeat(30));
  });
});

describe('Detect form fields', () => {
  beforeEach(() => actions.set({ objects: [] }));

  it('adds designed fields in one undo step, and only where there are none yet', async () => {
    const { bytes, blanks } = await flatForm();
    show(await open(bytes));
    expect(await detectFormFields()).toBe(blanks.length);
    const fields = actions.get().objects as FieldObj[];
    expect(fields.every((f) => f.type === 'field' && f.bare)).toBe(true);
    expect(fields.find((f) => f.name === 'Member number')).toMatchObject({ comb: true, maxLength: 8 });
    expect(actions.get().past).toHaveLength(1);
    // Everything is taken now; a field that was removed comes back.
    expect(await detectFormFields()).toBe(0);
    actions.set({ objects: fields.filter((f) => f.name !== 'City') });
    expect(await detectFormFields()).toBe(1);
    undo();
    undo();
    expect(actions.get().objects).toEqual([]);
  });

  it('leaves fields that are already in the file alone, and avoids their names', async () => {
    const { bytes, blanks } = await flatForm();
    const doc = await PDFDocument.load(bytes);
    const own = doc.getForm().createTextField('City');
    const name = blanks.find((b) => b.name === 'Full name')!;
    own.addToPage(doc.getPage(0), { x: name.x, y: 792 - name.y - name.h, width: name.w, height: name.h });
    show(await open(await doc.save()));
    expect(await detectFormFields()).toBe(blanks.length - 1);
    const names = (actions.get().objects as FieldObj[]).map((f) => f.name);
    expect(names).not.toContain('Full name');
    expect(names).not.toContain('City');
    expect(names).toContain('City 2');
  });

  it('uses text recognized in Folio, and stays off text typed on the page', async () => {
    const flat = await flatForm();
    const { bytes, ocr } = await scanOf(flat.bytes, 0);
    const o = await open(bytes);
    const typed = { id: 't', page: o.pages[0].id, created: 0, opacity: 1, type: 'rect' as const, x: 100, y: 106, w: 240, h: 15, stroke: '#000000', fill: '#ffffff', width: 1 };
    show(o, { ocr: { [ocrKey(o.pages[0])]: ocr }, objects: [typed] });
    const n = await detectFormFields();
    expect(n).toBeGreaterThanOrEqual(flat.blanks.length - 1);
    expect((actions.get().objects.filter((x) => x.type === 'field') as FieldObj[]).filter((f) => over(f, typed) > 0.3 * f.w * f.h && f.y < 106)).toEqual([]);
  });

  it('writes them as fields without a border of their own', async () => {
    const { bytes, blanks } = await flatForm();
    const o = await open(bytes);
    show(o);
    await detectFormFields();
    const { bytes: out } = await save(o, actions.get().objects);
    const form = (await PDFDocument.load(out)).getForm();
    // The two radio buttons are one field.
    expect(form.getFields()).toHaveLength(blanks.length - 1);
    const number = form.getField('Member number') as PDFTextField;
    expect(number.getMaxLength()).toBe(8);
    expect(number.isCombed()).toBe(true);
    const widget = form.getField('Full name').acroField.getWidgets()[0];
    const mk = widget.getAppearanceCharacteristics();
    expect([mk?.getBorderColor(), mk?.getBackgroundColor()]).toEqual([undefined, undefined]);
    expect(widget.dict.lookup(PDFName.of('Rect'))).toBeDefined();
    const r = widget.getRectangle();
    const f = (actions.get().objects as FieldObj[]).find((x) => x.name === 'Full name')!;
    expect(r.x).toBeCloseTo(f.x, 1);
    expect(r.width).toBeCloseTo(f.w, 1);
    expect(r.y).toBeCloseTo(792 - f.y - f.h, 1);

    await makeFieldsFillable();
    expect(actions.get().objects).toEqual([]);
    const live = actions.get();
    const names = await live.docs[live.pages[0].src].pdf.getFieldObjects();
    expect([...(names as unknown as Map<string, unknown>).keys()]).toContain('Street address');
  });
});
