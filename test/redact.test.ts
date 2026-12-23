/**
 * Redaction on save (src/lib/redact.ts through buildPdf): what is under a mark
 * leaves the file, everything else stays as it was, and pages that can't be
 * redacted precisely are flattened instead.
 */
import { describe, expect, it } from 'vitest';
import { PDFDict, PDFDocument, PDFName } from '@cantoo/pdf-lib';
import { formWrapped, FORMS, opaqueForm, plain, QUADRANTS, rotated, ROTATED, scanned, SCAN, wordReport, WORD } from './fixtures';
import { bytesContain, drawnPages, lineBox, near, open, pageImages, pageTexts, redaction, save, squash, textPositions, toPage, wordBox } from './helpers';
import type { Rect } from '../src/types';
import { analyzePage } from '../src/lib/content';

const utf16 = (s: string) => Buffer.from([0xfe, 0xff, ...[...s].flatMap((c) => [c.charCodeAt(0) >> 8, c.charCodeAt(0) & 255])]);

describe('precise redaction of text', () => {
  it('leaves no copy of the page behind through a comment or field elsewhere on it', async () => {
    // Acrobat notes each annotation's page (/P); copying a page followed that to a second, unredacted copy.
    const doc = await PDFDocument.load(await plain(2), { updateMetadata: false });
    const page = doc.getPage(0);
    const annot = (dict: Record<string, unknown>) => doc.context.register(doc.context.obj({ Type: 'Annot', P: page.ref, ...dict } as never));
    const note = annot({ Subtype: 'Text', Rect: [500, 700, 520, 720] });
    // This popup isn't in the page's own list, only its note's.
    doc.context.lookup(note, PDFDict).set(PDFName.of('Popup'), annot({ Subtype: 'Popup', Rect: [500, 600, 600, 700], Parent: note }));
    page.node.addAnnot(note);
    const field = doc.getForm().createTextField('name');
    field.addToPage(page, { x: 72, y: 500, width: 100, height: 20 });
    const o = await open(await doc.save());
    const res = await save(o, [redaction(o.pages[0], await lineBox(o, 0, 'Plain page 1'))]);
    expect(await bytesContain(res.bytes, 'Plain page 1')).toBe(false);
    expect(await bytesContain(res.bytes, 'Plain page 2')).toBe(true);
    const out = await PDFDocument.load(res.bytes, { updateMetadata: false });
    const pages = out.context.enumerateIndirectObjects().filter(([, v]) => v instanceof PDFDict && v.get(PDFName.of('Type'))?.toString() === '/Page');
    expect(pages).toHaveLength(2);
    expect(out.getForm().getTextField('name')).toBeTruthy();
  });

  it('removes the glyphs under the mark from the file and keeps the rest of the line in place', async () => {
    const bytes = await wordReport();
    const o = await open(bytes);
    const mark = await wordBox(o, 0, WORD.accountDigits);
    const before = await textPositions(bytes);
    const res = await save(o, [redaction(o.pages[0], mark)]);
    expect(res.warnings).toEqual([]);
    const text = (await pageTexts(res.bytes))[0];
    expect(text).not.toMatch(/4417|1234|5678|9113/);
    expect(text).toContain('Account');
    expect(text).toContain('belongs to J. Smith.');
    expect(text).toContain(WORD.heading);
    expect(await bytesContain(res.bytes, '4417-1234')).toBe(false);
    // The words after the gap keep their exact position.
    const after = await textPositions(res.bytes);
    const tail = after.find((i) => i.str.includes('belongs'))!;
    const orig = before.find((i) => i.str.includes('belongs'))!;
    expect(tail.y).toBeCloseTo(orig.y, 2);
    expect(tail.x + tail.w).toBeCloseTo(orig.x + orig.w, 0);
  });

  it('drops alternate text (ActualText) that would repeat what was removed', async () => {
    const o = await open(await wordReport());
    const res = await save(o, [redaction(o.pages[0], await wordBox(o, 0, 'jsmith@example.com'))]);
    expect((await pageTexts(res.bytes))[0]).not.toContain('jsmith');
    expect(await bytesContain(res.bytes, utf16('jsmith'))).toBe(false);
    expect(await bytesContain(res.bytes, 'jsmith')).toBe(false);
  });

  it('removes two-byte glyphs of a Type0 font', async () => {
    const o = await open(await wordReport());
    const res = await save(o, [redaction(o.pages[0], await wordBox(o, 0, 'naïve'))]);
    const text = (await pageTexts(res.bytes))[0];
    expect(text).not.toContain('naïve');
    expect(text).toContain('café');
  });

  it('works on a rotated page with a crop box', async () => {
    const o = await open(await rotated());
    const mark = await wordBox(o, 0, '55-1029');
    const res = await save(o, [redaction(o.pages[0], mark)]);
    const texts = await pageTexts(res.bytes);
    expect(texts[0]).not.toContain('55-1029');
    expect(squash(texts[0])).toContain(squash(ROTATED.text));
    // The other page with the same content is untouched.
    expect(texts[1]).toContain('55-1029');
    expect(res.warnings).toEqual([]);
  });

  it('redacts inside a form shared by two pages without touching the other page', async () => {
    const bytes = await formWrapped();
    const o = await open(bytes);
    const res = await save(o, [redaction(o.pages[0], await wordBox(o, 0, '4417-1234-5678-9113'))]);
    const texts = await pageTexts(res.bytes);
    expect(texts[0]).not.toContain('4417');
    expect(squash(texts[0])).toContain(squash(FORMS.nested));
    expect(squash(texts[1])).toContain(squash(FORMS.account));
    const [b, a] = [await drawnPages(bytes), await drawnPages(res.bytes)];
    expect(a[1]).toBe(b[1]);
    expect(a[2]).toBe(b[2]);
  });

  it('redacts one drawing of a form drawn twice', async () => {
    const o = await open(await formWrapped());
    const res = await save(o, [redaction(o.pages[2], await lineBox(o, 2, 'ACME'))]);
    expect((await pageTexts(res.bytes))[2].match(/ACME Corp/g)).toHaveLength(1);
  });

  it('keeps no unredacted copy of a page that a link points to', async () => {
    const o = await open(await wordReport());
    const res = await save(o, [redaction(o.pages[1], await lineBox(o, 1, 'Terms and conditions'))]);
    expect((await pageTexts(res.bytes))[1]).not.toContain('Terms');
    // Word writes each word as its own string (TJ), so look for one word.
    expect(await bytesContain(res.bytes, '(conditions')).toBe(false);
  });

  it('leaves out Folio objects that sit under a mark', async () => {
    const o = await open(await wordReport());
    const area = { x: 300, y: 600, w: 200, h: 40 };
    const note: never = {
      id: 'note-text',
      page: o.pages[0].id,
      created: 0,
      opacity: 1,
      type: 'text',
      x: 310,
      y: 605,
      text: 'Hidden remark',
      font: 'sans',
      size: 12,
      bold: false,
      italic: false,
      color: '#000000',
    } as never;
    const res = await save(o, [note, redaction(o.pages[0], area)]);
    expect((await pageTexts(res.bytes))[0]).not.toContain('Hidden remark');
  });
});

describe('precise redaction of images and shapes', () => {
  it('paints over the covered pixels in a new copy and keeps the rest of the picture', async () => {
    const bytes = await wordReport();
    const o = await open(bytes);
    const page = o.pages[0];
    const clip = toPage(page, WORD.pictureClip);
    // Left half of the visible picture: covers parts of the red and blue quadrants.
    const mark: Rect = { x: clip.x, y: clip.y, w: 60, h: clip.h };
    const res = await save(o, [redaction(page, mark)]);
    expect(res.warnings).toEqual([]);
    const imgs = await pageImages(res.bytes, 0);
    const pic = imgs.find((i) => Math.abs(i.rect.w - WORD.picture.w) < 1)!;
    expect(pic).toBeDefined();
    for (const [x, y] of [
      [mark.x + 5, mark.y + 10],
      [mark.x + 55, mark.y + mark.h - 10],
    ]) expect(near(pic.pixel(x, y), [0, 0, 0], 10), `${x},${y}`).toBe(true);
    // Outside the mark the picture is as it was.
    expect(near(pic.pixel(mark.x + 100, mark.y + 10), QUADRANTS.tl)).toBe(true);
    expect(near(pic.pixel(clip.x + clip.w - 10, clip.y + clip.h - 10), QUADRANTS.br)).toBe(true);
    // The original pixels are gone from the file: no image still has red under the mark.
    for (const img of await pageImages(res.bytes, 0)) {
      if (img.rect.w < 250) continue;
      expect(near(img.pixel(mark.x + 5, mark.y + 10), QUADRANTS.tl)).toBe(false);
    }
    // The chart beside it is untouched.
    expect(imgs.some((i) => Math.abs(i.rect.w - WORD.chart.w) < 1)).toBe(true);
  });

  it('removes a vector signature under a mark and links touching it', async () => {
    const o = await open(await wordReport());
    const page = o.pages[0];
    const s = toPage(page, WORD.scribble);
    const link = await lineBox(o, 0, 'See the appendix');
    const res = await save(o, [redaction(page, { x: s.x - 5, y: s.y - 10, w: s.w + 10, h: s.h + 20 }), redaction(page, { x: link.x, y: link.y, w: 30, h: link.h })]);
    const doc = await PDFDocument.load(res.bytes);
    const { x, y, w, h } = WORD.scribble;
    const strokes = analyzePage(doc.getPage(0))!.paths.filter((p) => !p.clips && p.points.every((q) => q.x >= x - 1 && q.x <= x + w + 1 && q.y >= y - 1 && q.y <= y + h + 1));
    expect(strokes).toEqual([]);
    expect(doc.getPage(0).node.Annots()?.size() ?? 0).toBe(0);
    expect((await pageTexts(res.bytes))[0]).toContain(WORD.heading);
  });

  it('blacks out a word on a scanned page and drops it from the recognized text', async () => {
    const { bytes, ocr } = await scanned();
    const o = await open(bytes);
    const word = ocr.lines[1].words.find((w) => w.text === '4417')!;
    const mark = { x: word.x - 2, y: word.y - 2, w: word.w + 4, h: word.h + 4 };
    const res = await save(o, [redaction(o.pages[0], mark)], {}, { ocr: { [`${o.doc.id}:0`]: ocr } });
    const text = (await pageTexts(res.bytes))[0];
    expect(text).not.toContain('4417');
    expect(text).toContain('Northwind');
    expect(text).toContain('charged');
    const [scan] = await pageImages(res.bytes, 0);
    expect(near(scan.pixel(word.x + word.w / 2, word.base - 4), [0, 0, 0], 10)).toBe(true);
    expect(near(scan.pixel(word.x - 20, word.y - 20), [244, 243, 239], 12)).toBe(true);
    expect(SCAN.lines[1]).toContain('4417');
  });
});

describe('flatten fallback', () => {
  it('flattens a page whose marked content cannot be read, and keeps the other pages and their fields', async () => {
    const bytes = await opaqueForm();
    const o = await open(bytes);
    const res = await save(o, [redaction(o.pages[0], { x: 60, y: 380, w: 240, h: 140 })]);
    expect(res.warnings.join(' ')).toMatch(/Page 1 was flattened/);
    const texts = await pageTexts(res.bytes);
    expect(texts[0].trim()).toBe('');
    expect(await bytesContain(res.bytes, 'Secret code 7781')).toBe(false);
    expect(texts[1]).toContain('Second page stays');
    expect((await drawnPages(res.bytes))[1]).toBe((await drawnPages(bytes))[1]);
    const form = (await PDFDocument.load(res.bytes)).getForm();
    expect(form.getTextField('second.name').getText()).toBe('Kept');
  });

  it('does not flatten when the unreadable form is away from the marks', async () => {
    const o = await open(await opaqueForm());
    const res = await save(o, [redaction(o.pages[0], await wordBox(o, 0, '7781'))]);
    expect(res.warnings).toEqual([]);
    const text = (await pageTexts(res.bytes))[0];
    expect(text).not.toContain('7781');
    expect(text).toContain('Secret code');
  });
});
