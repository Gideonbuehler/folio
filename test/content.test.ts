/**
 * The content-stream engine behind Edit mode and redaction (src/lib/content.ts):
 * tokenizing, following graphics and text state into form XObjects, and
 * rewriting operators without disturbing anything else.
 */
import { describe, expect, it } from 'vitest';
import { PDFDocument, PDFName, PDFRef } from '@cantoo/pdf-lib';
import { analyzePage, ContentEdits, isolateImage, parseContent, quadRect, redactRun, rewrite, silenceRun, type TextRun } from '../src/lib/content';
import { formWrapped, FORMS, rawPage, slides, SLIDES, wordReport, WORD } from './fixtures';
import { drawnPages, pageTexts, squash, textPositions } from './helpers';

const enc = new TextEncoder();
const dec = new TextDecoder('latin1');
const text = (run: TextRun) => run.items.map((it) => (it.glyph ? dec.decode(it.glyph) : '')).join('');

async function edited(bytes: Uint8Array, fn: (doc: PDFDocument) => void) {
  const doc = await PDFDocument.load(bytes, { updateMetadata: false });
  fn(doc);
  return doc.save({ useObjectStreams: false });
}

/** A one-page document in a standard font (no widths table), with the given content. */
async function helvetica(content: string) {
  const doc = await PDFDocument.create({ updateMetadata: false });
  const ctx = doc.context;
  const helv = ctx.register(ctx.obj({ Type: 'Font', Subtype: 'Type1', BaseFont: 'Helvetica', Encoding: 'WinAnsiEncoding' } as never));
  rawPage(doc, [612, 792], content, { Font: { F1: helv } });
  return doc.save({ useObjectStreams: false });
}

describe('parseContent', () => {
  it('reads strings, names, arrays and dictionaries the way the spec defines them', () => {
    const src = '% a comment\n/P <</MCID 3 /ActualText (x)>> BDC [(a\\(b\\)c\\\\) -120 <48656C6C6F> <4142 4>] TJ /Name#20With#23Hash Do (\\101\\n\\\r\nZ) Tj EMC';
    const ops = parseContent(enc.encode(src));
    expect(ops.map((o) => o.op)).toEqual(['BDC', 'TJ', 'Do', 'Tj', 'EMC']);
    const props = ops[0].args[1] as Map<string, unknown>;
    expect(props.get('MCID')).toBe(3);
    const arr = ops[1].args[0] as { bytes: Uint8Array }[];
    expect(dec.decode(arr[0].bytes)).toBe('a(b)c\\');
    expect(arr[1]).toBe(-120);
    expect(dec.decode(arr[2].bytes)).toBe('Hello');
    // An odd number of hex digits: the last one is padded with 0.
    expect([...arr[3].bytes]).toEqual([0x41, 0x42, 0x40]);
    expect((ops[2].args[0] as { name: string }).name).toBe('Name With#Hash');
    // Octal escape, \n, and a backslash-newline continuation.
    expect(dec.decode((ops[3].args[0] as { bytes: Uint8Array }).bytes)).toBe('A\nZ');
  });

  it('skips inline image data, even when it contains "EI"', () => {
    const head = enc.encode('q BI /W 4 /H 1 /CS /G /BPC 8 ID ');
    const data = Uint8Array.of(0x45, 0x49, 0x45, 0x49); // "EIEI" inside the pixels
    const tail = enc.encode(' EI Q (after) Tj');
    const src = new Uint8Array([...head, ...data, ...tail]);
    const ops = parseContent(src);
    expect(ops.map((o) => o.op)).toEqual(['q', 'BI', 'Q', 'Tj']);
    expect(dec.decode((ops[3].args[0] as { bytes: Uint8Array }).bytes)).toBe('after');
  });

  it('records byte ranges that rewrite() can splice exactly', () => {
    const src = enc.encode('BT /F1 12 Tf 72 700 Td (Hello) Tj ET');
    const ops = parseContent(src);
    const tj = ops.findIndex((o) => o.op === 'Tj');
    expect(dec.decode(src.subarray(ops[tj].start, ops[tj].end))).toBe('(Hello) Tj');
    const out = dec.decode(rewrite(src, ops, new Map([[tj, '(World) Tj']])));
    expect(out.replace(/\s+/g, ' ')).toBe('BT /F1 12 Tf 72 700 Td (World) Tj ET');
  });
});

describe('analyzePage', () => {
  it('places Word text runs where pdf.js shows them, simple and Type0 fonts alike', async () => {
    const bytes = await wordReport();
    const doc = await PDFDocument.load(bytes);
    const a = analyzePage(doc.getPage(0))!;
    const items = await textPositions(bytes);
    for (const line of [WORD.account, WORD.unicodeLine]) {
      const item = items.find((i) => i.str.startsWith(line.slice(0, 7)))!;
      const run = a.runs.find((r) => Math.abs(r.m[5] - item.y) < 0.01 && Math.abs(r.m[4] - item.x) < 0.01);
      expect(run, line).toBeDefined();
      // Same advance as pdf.js computes from the font's widths (W array for Type0).
      expect(run!.advance).toBeCloseTo(item.w, 1);
    }
  });

  it('knows which tags enclose a run and keeps inline ActualText', async () => {
    const doc = await PDFDocument.load(await wordReport());
    const a = analyzePage(doc.getPage(0))!;
    const contact = a.runs.find((r) => text(r).includes('jsmith'))!;
    expect(contact.marked).toHaveLength(1);
    expect(a.inlineProps.get(contact.marked[0].index)).toBe('Span');
  });

  it('finds a Word picture with the clip that crops it', async () => {
    const doc = await PDFDocument.load(await wordReport());
    const a = analyzePage(doc.getPage(0))!;
    const { picture: p } = WORD;
    const hit = a.images.find((im) => Math.abs(im.ctm[0] - p.w) < 0.01)!;
    expect(hit.ctm).toEqual([p.w, 0, 0, p.h, p.x, p.y]);
    // The block that moves with the picture is the outer one, which sets the clip.
    const range = isolateImage(hit);
    const ops = a.ops.slice(range.start, range.end + 1).map((o) => o.op);
    expect(ops).toContain('W*');
    expect(ops.filter((o) => o === 'Do')).toHaveLength(1);
    expect(range.ctm).toEqual([1, 0, 0, 1, 0, 0]);
  });

  it('moves a PowerPoint picture with its frame clip, but not the outline drawn after it', async () => {
    const doc = await PDFDocument.load(await slides());
    const a = analyzePage(doc.getPage(0))!;
    const hit = a.images.find((im) => Math.abs(im.ctm[0] - SLIDES.picture.w) < 0.01)!;
    const range = isolateImage(hit);
    const ops = a.ops.slice(range.start, range.end + 1).map((o) => o.op);
    expect(ops).toContain('W');
    expect(ops).not.toContain('S');
  });

  it('follows forms: nested, shared between pages, and drawn twice on one page', async () => {
    const doc = await PDFDocument.load(await formWrapped());
    const a = analyzePage(doc.getPage(0))!;
    expect(a.forms).toHaveLength(0);
    const nested = a.runs.find((r) => text(r).includes('Nested'))!;
    expect(nested.node.depth).toBe(2);
    // Nested form at (72, 300) inside the page form; its text at (0, 40) in its own space.
    expect(nested.m[4]).toBeCloseTo(72);
    expect(nested.m[5]).toBeCloseTo(340);
    const twice = analyzePage(doc.getPage(2))!;
    const logos = twice.runs.filter((r) => text(r).includes('ACME'));
    expect(logos).toHaveLength(2);
    expect(logos[0].node).not.toBe(logos[1].node);
    expect(logos.map((r) => r.m[4])).toEqual([84, 332]);
  });

  it('reports forms it cannot read', async () => {
    const doc = await PDFDocument.create();
    const ctx = doc.context;
    const self = ctx.nextRef();
    // A form that draws itself.
    ctx.assign(self, ctx.flateStream('/Me Do', { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 50, 50], Resources: { XObject: { Me: self } } } as never));
    rawPage(doc, [612, 792], 'q 1 0 0 1 100 100 cm /Me Do Q', { XObject: { Me: self } });
    const a = analyzePage(doc.getPage(0))!;
    expect(a.forms.length).toBeGreaterThan(0);
    expect(quadRect(a.forms[0].quad, [1, 0, 0, 1, 0, 0])).toMatchObject({ x: 100, y: 100, w: 50, h: 50 });
  });
});

describe('silenceRun', () => {
  it('removes a run and keeps the text after it in place', async () => {
    const bytes = await helvetica("BT /F1 12 Tf 14 TL 72 700 Td (Remove me) Tj ( and keep me) Tj T* (Next line) Tj (Moved) ' ET");
    const before = await textPositions(bytes);
    const out = await edited(bytes, (doc) => {
      const page = doc.getPage(0);
      const a = analyzePage(page)!;
      const edits = new ContentEdits(page);
      for (const r of a.runs.filter((x) => ['Remove me', 'Moved'].includes(text(x)))) edits.set(r.node, r.index, silenceRun(r.node.ops[r.index], r));
      edits.commit();
    });
    const after = await textPositions(out);
    expect(after.map((i) => i.str).join('|')).not.toMatch(/Remove|Moved/);
    // pdf.js joined the first two runs into one item; the second now starts after "Remove me " (Helvetica widths).
    const kept = after.find((i) => i.str.includes('and keep me'))!;
    expect(kept.x).toBeCloseTo(72 + (12 * (5390 + 278)) / 1000, 1);
    const b = before.find((i) => i.str.includes('Next line'))!;
    const c = after.find((i) => i.str.includes('Next line'))!;
    expect([c.x, c.y]).toEqual([expect.closeTo(b.x, 2), expect.closeTo(b.y, 2)]);
  });
});

describe('redactRun', () => {
  it('drops only the chosen glyphs; every other glyph stays where it was', async () => {
    let tailX = 0;
    let baseline = 0;
    const out = await edited(await wordReport(), (d) => {
      const page = d.getPage(0);
      const a = analyzePage(page)!;
      const run = a.runs.find((r) => text(r).includes('4417'))!;
      const glyphs = run.items.filter((it) => it.glyph);
      const start = text(run).indexOf('1234');
      // Where the glyph after the gap starts, in user space (Tm is a plain translation).
      tailX = run.m[4] + glyphs[start + 4].x0;
      baseline = run.m[5];
      const rep = redactRun(run.node.ops[run.index], run, (it) => glyphs.indexOf(it) >= start && glyphs.indexOf(it) < start + 4)!;
      expect(rep).toMatch(/TJ$/);
      const e = new ContentEdits(page);
      e.set(run.node, run.index, rep);
      e.commit();
    });
    const items = await textPositions(out);
    const joined = items.map((i) => i.str).join('');
    expect(joined).toContain('Account 4417-');
    expect(joined).toContain('-5678-9113 belongs to J. Smith.');
    expect(joined).not.toContain('1234');
    const tail = items.find((i) => i.str.startsWith('-5678'))!;
    expect(tail.x).toBeCloseTo(tailX, 1);
    expect(tail.y).toBeCloseTo(baseline, 2);
  });

  it('drops two-byte glyphs of a Type0 font', async () => {
    const bytes = await wordReport();
    const out = await edited(bytes, (d) => {
      const page = d.getPage(0);
      const a = analyzePage(page)!;
      const run = a.runs.find((r) => r.items.filter((it) => it.glyph).every((it) => it.glyph!.length === 2) && r.items.length > 10)!;
      const glyphs = run.items.filter((it) => it.glyph);
      // "Growth Δ ± 18% — naïve café": drop "naïve" (characters 17-21).
      const e = new ContentEdits(page);
      e.set(run.node, run.index, redactRun(run.node.ops[run.index], run, (it) => glyphs.indexOf(it) >= 17 && glyphs.indexOf(it) < 22)!);
      e.commit();
    });
    const page = (await pageTexts(out))[0];
    expect(page).toContain('Growth Δ ± 18% —');
    expect(page).toContain('café');
    expect(page).not.toContain('naïve');
  });
});

describe('ContentEdits', () => {
  it('edits a form shared by two pages on one page only', async () => {
    const bytes = await formWrapped();
    const before = await drawnPages(bytes);
    const out = await edited(bytes, (doc) => {
      const page = doc.getPage(0);
      const a = analyzePage(page)!;
      const run = a.runs.find((r) => text(r).includes('Account'))!;
      expect(run.node.form).toBeDefined();
      const e = new ContentEdits(page);
      e.set(run.node, run.index, silenceRun(run.node.ops[run.index], run));
      e.commit();
      // The page now draws a copy; the original form is untouched for page 2.
      const xo = page.node.Resources()!.lookup(PDFName.of('XObject')) as never as { get(n: PDFName): unknown };
      expect(xo.get(PDFName.of('FmPage'))).toBeInstanceOf(PDFRef);
    });
    const texts = await pageTexts(out);
    expect(squash(texts[0])).not.toContain(squash(FORMS.account));
    expect(squash(texts[0])).toContain(squash(FORMS.nested));
    expect(squash(texts[1])).toContain(squash(FORMS.account));
    const after = await drawnPages(out);
    expect(after[1]).toBe(before[1]);
    expect(after[2]).toBe(before[2]);
  });

  it('edits one drawing of a form drawn twice on the same page', async () => {
    const out = await edited(await formWrapped(), (doc) => {
      const page = doc.getPage(2);
      const a = analyzePage(page)!;
      const first = a.runs.find((r) => text(r).includes('ACME'))!;
      const e = new ContentEdits(page);
      e.set(first.node, first.index, silenceRun(first.node.ops[first.index], first));
      e.commit();
    });
    expect((await pageTexts(out))[2].match(/ACME Corp/g)).toHaveLength(1);
  });

  it('gives new XObjects a name the form does not use yet', async () => {
    const doc = await PDFDocument.load(await formWrapped());
    const page = doc.getPage(0);
    const a = analyzePage(page)!;
    const img = a.images.find((im) => im.node.form)!;
    const e = new ContentEdits(page);
    const ref = doc.context.register(doc.context.obj({}));
    const n1 = e.xobject(img.node, 'Im', ref);
    const n2 = e.xobject(img.node, 'Im', ref);
    // Im1 and Im2 are taken by the form's own images.
    expect([n1, n2]).toEqual(['/Im3', '/Im4']);
  });
});
