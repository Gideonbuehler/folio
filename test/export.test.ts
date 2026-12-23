/**
 * Saving (src/lib/export.ts buildPdf): Edit-mode text in the document's own
 * and bundled fonts, moved and cropped images, form fields, bookmarks and
 * links, recognized text, file size reduction and encryption.
 */
import { describe, expect, it } from 'vitest';
import { PDFCheckBox, PDFDict, PDFDocument, PDFDropdown, PDFName, PDFRadioGroup, PDFTextField } from '@cantoo/pdf-lib';
import type { BoxObj, FieldObj, TextObj } from '../src/types';
import { acroForm, encrypted, formWrapped, FORMS, nonLatin, NON_LATIN, picture, plain, QUADRANTS, rawPage, rotated, ROTATED, scanned, SECRET, slides, SLIDES, wordReport, WORD } from './fixtures';
import { bytesContain, drawnPages, editParagraph, lineBox, liftImage, moved, near, open, pageImages, pageTexts, pdfOf, render, save, squash, toPage, whiteout, wordBox } from './helpers';

const WHITE = [255, 255, 255];

/** BaseFont of every font in the file. */
async function fontNames(bytes: Uint8Array) {
  const doc = await PDFDocument.load(bytes);
  const out: string[] = [];
  for (const [, o] of doc.context.enumerateIndirectObjects()) {
    if (o instanceof PDFDict && o.get(PDFName.of('Type'))?.toString() === '/Font') out.push(o.get(PDFName.of('BaseFont'))?.toString() ?? '');
  }
  return out;
}

describe('Edit mode text', () => {
  it('keeps the document font when it can draw the new text', async () => {
    const bytes = await wordReport();
    const o = await open(bytes);
    const t = await editParagraph(o, 0, 'Folio sets', 'Rewritten in Carlito, the font the file already had.');
    expect(t.embedded).toBeDefined();
    const res = await save(o, [t]);
    expect(res.warnings).toEqual([]);
    const text = (await pageTexts(res.bytes))[0];
    expect(text).toContain('Rewritten in Carlito, the font the file already had.');
    expect(text).not.toContain('Folio sets rewritten');
    expect(text).toContain(WORD.heading);
    // A new subset of the same font program (the original subset keeps drawing the rest).
    expect((await fontNames(res.bytes)).some((n) => /^\/(?!CDEFGH)[A-Z]{6}\+Carlito-Regular$/.test(n))).toBe(true);
    expect((await drawnPages(res.bytes))[1]).toBe((await drawnPages(bytes))[1]);
  });

  it('uses a bundled font for a standard font without a program', async () => {
    const bytes = await plain(3);
    const o = await open(bytes);
    const res = await save(o, [await editParagraph(o, 1, 'Plain page 2', 'Page two says something else now.')]);
    const texts = await pageTexts(res.bytes);
    // Both lines formed one paragraph, which now reflows in the same column.
    expect(squash(texts[1])).toContain(squash('Page two says something else now.'));
    expect(texts[1]).not.toContain('Plain page 2');
    expect((await fontNames(res.bytes)).some((n) => n.includes('LiberationSans'))).toBe(true);
    const [b, a] = [await drawnPages(bytes), await drawnPages(res.bytes)];
    expect(a[0]).toBe(b[0]);
    expect(a[2]).toBe(b[2]);
  });

  it('rewrites text set in a Type0 subset (PowerPoint)', async () => {
    const o = await open(await slides());
    const res = await save(o, [await editParagraph(o, 0, SLIDES.title, 'Annual results 2026')]);
    const text = (await pageTexts(res.bytes))[0];
    expect(text).toContain('Annual results 2026');
    expect(text).not.toContain(SLIDES.title);
    expect(text).toContain(SLIDES.bullet);
  });

  it('saves non-Latin replacement text as real text', async () => {
    const o = await open(await nonLatin());
    const res = await save(o, [await editParagraph(o, 0, NON_LATIN.greek.slice(0, 8), 'Новый текст и 新しい文章')]);
    expect(res.warnings).toEqual([]);
    const text = (await pageTexts(res.bytes))[0];
    expect(text).toContain('Новый текст и 新しい文章');
    expect(text).not.toContain(NON_LATIN.greek);
    expect(text).toContain(NON_LATIN.cyrillic);
    expect(text).toContain(NON_LATIN.cjk);
  });

  it('erases text on a rotated, cropped page and keeps its rotation', async () => {
    // Edit mode leaves text that runs sideways on screen alone; erasing works on any page.
    const o = await open(await rotated());
    const res = await save(o, [whiteout(o.pages[0], await wordBox(o, 0, ROTATED.secret), 'text')]);
    const texts = await pageTexts(res.bytes);
    expect(texts[0]).not.toContain('55-1029');
    expect(squash(texts[0])).toContain(squash(ROTATED.text));
    expect(texts[1]).toContain('55-1029');
    const pdf = await pdfOf(res.bytes);
    expect((await pdf.getPage(1)).rotate).toBe(90);
    expect((await pdf.getPage(2)).rotate).toBe(270);
  });

  it('edits text inside a form XObject shared with another page', async () => {
    const bytes = await formWrapped();
    const o = await open(bytes);
    const res = await save(o, [await editParagraph(o, 0, 'Everything on this page', 'New words inside the form.')]);
    const texts = await pageTexts(res.bytes);
    expect(texts[0]).toContain('New words inside the form.');
    expect(texts[0]).not.toContain('Everything on this page');
    expect(squash(texts[1])).toContain(squash(FORMS.para[0]));
    expect((await drawnPages(res.bytes))[1]).toBe((await drawnPages(bytes))[1]);
  });

  it('erases text and images under an erasing whiteout', async () => {
    const o = await open(await wordReport());
    const page = o.pages[0];
    const line = await lineBox(o, 0, 'See the appendix');
    const res = await save(o, [whiteout(page, { x: line.x - 1, y: line.y - 1, w: line.w + 2, h: line.h + 2 }, 'text'), whiteout(page, toPage(page, WORD.chart), 'image')]);
    expect((await pageTexts(res.bytes))[0]).not.toContain('See the appendix');
    const imgs = await pageImages(res.bytes, 0);
    expect(imgs.some((i) => Math.abs(i.rect.w - WORD.chart.w) < 1)).toBe(false);
    expect(imgs.some((i) => Math.abs(i.rect.w - WORD.picture.w) < 1)).toBe(true);
    expect((await pageImages(res.bytes, 1)).length).toBe(1);
  });
});

describe('moved images', () => {
  /** Checks the picture's four quadrants show at these page points, and that `gone` shows `bg`. */
  async function expectPicture(bytes: Uint8Array, index: number, at: Record<keyof typeof QUADRANTS, [number, number]>, gone: [number, number][], bg: readonly number[] = WHITE) {
    const r = await render(bytes, index);
    for (const [q, [x, y]] of Object.entries(at)) expect(near(r.at(x, y), QUADRANTS[q as keyof typeof QUADRANTS]), `${q} at ${x},${y}: ${r.at(x, y)}`).toBe(true);
    for (const [x, y] of gone) expect(near(r.at(x, y), bg, 30), `background at ${x},${y}: ${r.at(x, y)}`).toBe(true);
  }

  it('moves a Word picture together with the clip that crops it', async () => {
    const o = await open(await wordReport());
    const img = await liftImage(o, 0, (i) => Math.abs(i.rect.w - WORD.picture.w) < 1);
    expect(img.crop).toBeDefined();
    const [dx, dy] = [200, 250];
    const res = await save(o, [moved(img, dx, dy)]);
    const shifted = (x: number, y: number): [number, number] => [x + dx, y + dy];
    // Inside the moved clip all four quadrants show; outside it (but inside the picture) nothing does.
    await expectPicture(res.bytes, 0, { tl: shifted(100, 290), tr: shifted(260, 290), bl: shifted(100, 400), br: shifted(260, 400) }, [[100, 290], [260, 400], shifted(50, 300)]);
    const pic = (await pageImages(res.bytes, 0)).find((i) => Math.abs(i.rect.w - WORD.picture.w) < 1)!;
    const clip = toPage(o.pages[0], WORD.pictureClip);
    expect(pic.visible.x).toBeCloseTo(clip.x + dx, 0);
    expect(pic.visible.y).toBeCloseTo(clip.y + dy, 0);
    expect(pic.visible.w).toBeCloseTo(clip.w, 0);
    expect(pic.visible.h).toBeCloseTo(clip.h, 0);
  });

  it('scales a cropped picture with its crop', async () => {
    const o = await open(await wordReport());
    const img = await liftImage(o, 0, (i) => Math.abs(i.rect.w - WORD.picture.w) < 1);
    const res = await save(o, [{ ...img, w: img.w / 2, h: img.h / 2 }]);
    const pic = (await pageImages(res.bytes, 0)).find((i) => Math.abs(i.rect.w - WORD.picture.w / 2) < 1)!;
    expect(pic).toBeDefined();
    const clip = toPage(o.pages[0], WORD.pictureClip);
    expect(pic.visible.w).toBeCloseTo(clip.w / 2, 0);
    expect(pic.visible.h).toBeCloseTo(clip.h / 2, 0);
  });

  it('moves a PowerPoint picture with its frame and leaves the outline', async () => {
    const o = await open(await slides());
    const img = await liftImage(o, 0, (i) => Math.abs(i.rect.w - SLIDES.picture.w) < 1);
    const res = await save(o, [moved(img, 80, 100)]);
    const r = await render(res.bytes, 0);
    for (const [q, [x, y]] of Object.entries({ tl: [640, 340], tr: [900, 340], bl: [640, 500], br: [900, 500] }))
      expect(near(r.at(x, y), QUADRANTS[q as keyof typeof QUADRANTS]), `${q}: ${r.at(x, y)}`).toBe(true);
    expect(near(r.at(560, 240), QUADRANTS.tl)).toBe(false);
  });

  it('moves a picture placed through a flipped, scaled group upright', async () => {
    const o = await open(await slides());
    const img = await liftImage(o, 0, (i) => Math.abs(i.rect.w - SLIDES.grouped.w) < 1);
    const res = await save(o, [moved(img, 300, 0)]);
    const r = await render(res.bytes, 0);
    expect(near(r.at(400, 390), QUADRANTS.tl), String(r.at(400, 390))).toBe(true);
    expect(near(r.at(480, 450), QUADRANTS.br), String(r.at(480, 450))).toBe(true);
  });

  it('moves a picture out of the box of the form it is drawn in without cutting it off', async () => {
    const bytes = await formWrapped();
    const o = await open(bytes);
    const img = await liftImage(o, 2, (i) => Math.abs(i.rect.w - FORMS.badge.w) < 1);
    const res = await save(o, [moved(img, 300, 0)]);
    await expectPicture(res.bytes, 2, { tl: [397, 432], tr: [447, 432], bl: [397, 472], br: [447, 472] }, [[97, 432]]);
    // Other drawings of shared forms are untouched.
    expect((await drawnPages(res.bytes))[0]).toBe((await drawnPages(bytes))[0]);
  });
});

describe('duplicated pages', () => {
  /** One page whose /Contents is an array of streams, written into the page or as an object of its own. */
  async function arrayContents(kind: 'direct' | 'indirect') {
    const doc = await PDFDocument.load(await plain(1), { updateMetadata: false });
    const { node } = doc.getPage(0);
    const streams = doc.context.obj([node.get(PDFName.of('Contents'))!]);
    node.set(PDFName.of('Contents'), kind === 'direct' ? streams : doc.context.register(streams));
    return doc.save({ useObjectStreams: false });
  }
  const base = { created: 0, opacity: 1 };
  const text = (page: string, words: string): TextObj => ({ ...base, id: words, page, type: 'text', x: 72, y: 300, text: words, font: 'sans', size: 14, bold: false, italic: false, color: '#000000' });
  const box = (page: string, x: number): BoxObj => ({ ...base, id: `box${x}`, page, type: 'rect', x, y: 400, w: 80, h: 80, stroke: null, fill: '#ff0000', width: 0 });

  it.each(['direct', 'indirect'] as const)('keeps what is added to one copy off the other (%s content array)', async (kind) => {
    const o = await open(await arrayContents(kind));
    o.pages.push({ ...o.pages[0], id: 'copy' });

    const one = await pageTexts((await save(o, [text('copy', 'Only on the copy')])).bytes);
    expect(one[0]).not.toContain('Only on the copy');
    expect(one[1]).toContain('Only on the copy');

    const res = await save(o, [text(o.pages[0].id, 'First page'), box(o.pages[0].id, 100), text('copy', 'Second page'), box('copy', 400)]);
    const both = await pageTexts(res.bytes);
    for (const t of both) expect(t).toContain('Plain page 1 with ordinary text.');
    expect(both.map((t) => [t.includes('First page'), t.includes('Second page')])).toEqual([
      [true, false],
      [false, true],
    ]);
    const [first, second] = [await render(res.bytes, 0), await render(res.bytes, 1)];
    expect([first.at(140, 440), first.at(440, 440)]).toEqual([[255, 0, 0], WHITE]);
    expect([second.at(140, 440), second.at(440, 440)]).toEqual([WHITE, [255, 0, 0]]);
  });
});

describe('form fields, bookmarks and links', () => {
  async function outline(bytes: Uint8Array) {
    const pdf = await pdfOf(bytes);
    const walk = async (items: { title: string; dest: unknown; items: unknown[] }[]): Promise<unknown[]> =>
      Promise.all(
        items.map(async (it) => {
          const dest = (typeof it.dest === 'string' ? await pdf.getDestination(it.dest) : it.dest) as [{ num: number; gen: number }];
          return { title: it.title, page: await pdf.getPageIndex(dest[0]), kids: await walk(it.items as never) };
        }),
      );
    return walk((await pdf.getOutline()) as never);
  }

  it('keeps fields, their values, bookmarks and internal links', async () => {
    const bytes = await acroForm();
    const o = await open(bytes);
    const res = await save(o);
    const form = (await PDFDocument.load(res.bytes)).getForm();
    expect((form.getField('applicant.name') as PDFTextField).getText()).toBe('Ada Lovelace');
    expect((form.getField('applicant.email') as PDFTextField).getText()).toBe('ada@example.com');
    expect((form.getField('applicant.dept') as PDFDropdown).getSelected()).toEqual(['Finance']);
    expect((form.getField('applicant.agree') as PDFCheckBox).isChecked()).toBe(true);
    expect((form.getField('applicant.plan') as PDFRadioGroup).getSelected()).toBe('pro');
    expect((form.getField('notes') as PDFTextField).getText()).toBe('Line one\nLine two');
    expect(await outline(res.bytes)).toEqual([
      { title: 'Application', page: 0, kids: [{ title: 'Plan choice', page: 0, kids: [] }] },
      { title: 'Notes', page: 1, kids: [] },
    ]);
    const pdf = await pdfOf(res.bytes);
    const links = (await (await pdf.getPage(1)).getAnnotations()).filter((a: { subtype: string }) => a.subtype === 'Link');
    expect(links).toHaveLength(1);
    const dest = (typeof links[0].dest === 'string' ? await pdf.getDestination(links[0].dest) : links[0].dest) as [{ num: number; gen: number }];
    expect(await pdf.getPageIndex(dest[0])).toBe(1);
    expect(pdf.numPages).toBe(2);
  });

  it('saves values typed into fields', async () => {
    const o = await open(await acroForm());
    const fields = (await o.doc.pdf.getFieldObjects()) as never as Map<string, { id: string; page: number }[]> | Record<string, { id: string; page: number }[]>;
    const entry = fields instanceof Map ? fields.get('applicant.name') : fields['applicant.name'];
    // Values are stored per widget, the way the form layer stores what the user types.
    const widget = entry!.find((e) => e.page >= 0)!;
    o.doc.pdf.annotationStorage.setValue(widget.id, { value: 'Grace Hopper' });
    const res = await save(o);
    expect((await PDFDocument.load(res.bytes)).getForm().getTextField('applicant.name').getText()).toBe('Grace Hopper');
  });

  it('flattens fields into the page on request', async () => {
    const o = await open(await acroForm());
    const res = await save(o, [], { flattenForms: true });
    expect((await PDFDocument.load(res.bytes)).getForm().getFields()).toHaveLength(0);
    expect((await pageTexts(res.bytes))[0]).toContain('Ada Lovelace');
  });

  it('adds fields designed in Folio next to the existing ones', async () => {
    const o = await open(await acroForm());
    const field: FieldObj = { id: 'f1', page: o.pages[1].id, created: 0, opacity: 1, type: 'field', kind: 'text', x: 72, y: 100, w: 200, h: 22, name: 'comment', value: 'hello', fontSize: 0 };
    const res = await save(o, [field]);
    const form = (await PDFDocument.load(res.bytes)).getForm();
    expect(form.getTextField('comment').getText()).toBe('hello');
    expect(form.getTextField('applicant.name').getText()).toBe('Ada Lovelace');
  });

  it('keeps the fields of the pages it saves when saving some pages', async () => {
    const o = await open(await acroForm());
    const res = await save(o, [], { pageIds: [o.pages[1].id] });
    const form = (await PDFDocument.load(res.bytes)).getForm();
    expect(form.getFields().map((f) => f.getName())).toEqual(['notes']);
  });
});

describe('recognized text', () => {
  it('saves OCR words as invisible, selectable text', async () => {
    const { bytes, ocr } = await scanned();
    const o = await open(bytes);
    const res = await save(o, [], {}, { ocr: { [`${o.doc.id}:0`]: ocr } });
    const text = (await pageTexts(res.bytes))[0];
    for (const w of ocr.lines.flatMap((l) => l.words)) expect(text).toContain(w.text);
    expect(await bytesContain(res.bytes, '3 Tr')).toBe(true);
  });
});

describe('reduce file size', () => {
  it('downsamples an oversized picture and keeps the text', async () => {
    const doc = await PDFDocument.create();
    let seed = 7;
    const noise = () => ((seed = (seed * 16807) % 2147483647) % 256) / 255;
    const big = await doc.embedPng(picture(1200, 900, 'png', (u, v) => [255 * u, 255 * v, 255 * noise()].map(Math.round)));
    const ctx = doc.context;
    const helv = ctx.register(ctx.obj({ Type: 'Font', Subtype: 'Type1', BaseFont: 'Helvetica' } as never));
    rawPage(doc, [612, 792], 'q 240 0 0 180 72 500 cm /Im1 Do Q BT /F1 12 Tf 72 450 Td (Caption stays.) Tj ET', { XObject: { Im1: big.ref }, Font: { F1: helv } });
    const bytes = await doc.save();
    const o = await open(bytes);
    const res = await save(o, [], { reduce: { dpi: 150, quality: 0.7 } });
    expect(res.reduced?.images).toBe(1);
    expect(res.bytes.length).toBeLessThan(bytes.length / 2);
    const [img] = await pageImages(res.bytes, 0);
    expect(img.width).toBeLessThanOrEqual(Math.ceil((240 / 72) * 150) + 1);
    expect((await pageTexts(res.bytes))[0]).toContain('Caption stays.');
  });
});

describe('encryption', () => {
  it('protects the saved file with a password', async () => {
    const o = await open(await plain(1));
    const res = await save(o, [], { userPassword: 'pw-1234' });
    await expect(pdfOf(res.bytes)).rejects.toMatchObject({ name: 'PasswordException' });
    expect((await pageTexts(res.bytes, 'pw-1234'))[0]).toContain('Plain page 1');
  });

  it('opens a password-protected file, edits it and saves it unprotected', async () => {
    const o = await open(await encrypted('user'), SECRET.user);
    const res = await save(o, [await editParagraph(o, 0, 'Confidential', 'Public summary for 2026.')]);
    const text = (await pageTexts(res.bytes))[0];
    expect(text).toContain('Public summary for 2026.');
    expect(text).not.toContain('Confidential');
    expect(text).toContain('Second line to keep.');
  });

  it('saves a file that has only an owner password', async () => {
    const o = await open(await encrypted('owner'));
    const res = await save(o);
    expect((await pageTexts(res.bytes))[0]).toContain(SECRET.text);
  });
});

