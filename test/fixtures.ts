/**
 * Test PDFs built the way real exporters write them, generated in memory for
 * each run (nothing to keep in git). Content streams are written by hand so
 * the operators are the ones Word, PowerPoint, scanners and "print to PDF"
 * drivers produce: tagged content, TJ arrays with kerning, pictures clipped to
 * their frames, pages wrapped in form XObjects, simple TrueType fonts with
 * WinAnsi encoding next to Type0/Identity-H subsets, rotated and cropped
 * pages, AcroForms, encryption, non-Latin text and scanned pages.
 *
 * Fonts come from public/fonts (Liberation, Carlito, Noto: OFL/Apache).
 */
import { readFileSync } from 'node:fs';
import { createCanvas, GlobalFonts } from '@napi-rs/canvas';
import fontkit from '@cantoo/fontkit';
import { PDFDict, PDFDocument, PDFHexString, PDFName, PDFNumber, PDFRef, PDFString, rgb, StandardFonts, type PDFFont, type PDFPage } from '@cantoo/pdf-lib';
import type { OcrPage } from '../src/lib/ocrModel';

const FONT_DIR = new URL('../public/fonts/', import.meta.url);
export const fontFile = (name: string) => new Uint8Array(readFileSync(new URL(name, FONT_DIR)));

const PLAIN = { liga: false, clig: false, dlig: false, hlig: false, calt: false, kern: false };

/* ------------------------------------------------------------------ */
/* Building blocks                                                      */
/* ------------------------------------------------------------------ */

/** Adds a page with hand-written content and resources. */
export function rawPage(doc: PDFDocument, size: [number, number], content: string, resources: Record<string, unknown>, extra: Record<string, unknown> = {}): PDFPage {
  const ctx = doc.context;
  const page = doc.addPage(size);
  page.node.set(PDFName.of('Contents'), ctx.register(ctx.flateStream(content)));
  page.node.set(PDFName.of('Resources'), ctx.obj(resources as never));
  for (const [k, v] of Object.entries(extra)) page.node.set(PDFName.of(k), ctx.obj(v as never));
  return page;
}

export function formXObject(doc: PDFDocument, content: string, bbox: number[], extra: Record<string, unknown> = {}): PDFRef {
  const ctx = doc.context;
  return ctx.register(ctx.flateStream(content, { Type: 'XObject', Subtype: 'Form', BBox: bbox, ...extra } as never));
}

const cp1252 = new TextDecoder('windows-1252');
const toWinAnsi = (() => {
  const map = new Map<string, number>();
  for (let b = 32; b < 256; b++) map.set(cp1252.decode(Uint8Array.of(b)), b);
  return (s: string) => [...s].map((ch) => map.get(ch) ?? 63);
})();

/** A literal string the way most exporters write one: escapes for ( ) \ and octal for the upper half. */
export function literal(codes: number[]) {
  let s = '(';
  for (const c of codes) {
    if (c === 0x28 || c === 0x29 || c === 0x5c) s += `\\${String.fromCharCode(c)}`;
    else if (c < 32 || c > 126) s += `\\${c.toString(8).padStart(3, '0')}`;
    else s += String.fromCharCode(c);
  }
  return `${s})`;
}

export interface SimpleFont {
  ref: PDFRef;
  name: string;
  /** Literal string for the text (WinAnsi). */
  show(text: string): string;
  /** TJ array with a kerning adjustment between words, like Word's justified lines. */
  tj(text: string, kern?: number): string;
  width(text: string, size: number): number;
}

/**
 * A simple TrueType font with WinAnsi encoding and the whole font program
 * embedded under a subset-style name, the way Word embeds Latin text.
 */
export function trueTypeFont(doc: PDFDocument, file: string, tag = 'AAAAAB'): SimpleFont {
  const bytes = fontFile(file);
  const font = fontkit.create(bytes) as unknown as {
    unitsPerEm: number;
    bbox: { minX: number; minY: number; maxX: number; maxY: number };
    ascent: number;
    descent: number;
    capHeight: number;
    italicAngle: number;
    postscriptName: string;
    glyphForCodePoint(cp: number): { advanceWidth: number };
  };
  const k = 1000 / font.unitsPerEm;
  const widths: number[] = [];
  for (let c = 32; c < 256; c++) widths.push(Math.round(font.glyphForCodePoint(cp1252.decode(Uint8Array.of(c)).codePointAt(0)!).advanceWidth * k));
  const ctx = doc.context;
  const name = `${tag}+${font.postscriptName}`;
  const file2 = ctx.register(ctx.flateStream(bytes, { Length1: bytes.length } as never));
  const desc = ctx.register(
    ctx.obj({
      Type: 'FontDescriptor',
      FontName: name,
      Flags: 32,
      FontBBox: [font.bbox.minX * k, font.bbox.minY * k, font.bbox.maxX * k, font.bbox.maxY * k].map(Math.round),
      ItalicAngle: font.italicAngle,
      Ascent: Math.round(font.ascent * k),
      Descent: Math.round(font.descent * k),
      CapHeight: Math.round(font.capHeight * k),
      StemV: 80,
      FontFile2: file2,
    } as never),
  );
  const ref = ctx.register(
    ctx.obj({ Type: 'Font', Subtype: 'TrueType', BaseFont: name, FirstChar: 32, LastChar: 255, Widths: widths, Encoding: 'WinAnsiEncoding', FontDescriptor: desc } as never),
  );
  const width = (text: string, size: number) => toWinAnsi(text).reduce((t, c) => t + widths[c - 32], 0) * (size / 1000);
  return {
    ref,
    name,
    width,
    show: (text) => literal(toWinAnsi(text)),
    tj: (text, kern = -12) =>
      `[${text
        .split(/(?<= )/)
        .map((w) => literal(toWinAnsi(w)))
        .join(` ${kern} `)}]`,
  };
}

/** A Type0 / Identity-H subset font (pdf-lib + fontkit), as exporters write non-Latin text. */
export async function type0Font(doc: PDFDocument, file: string, tag = 'AAAAAC'): Promise<PDFFont & { hex(text: string): string }> {
  doc.registerFontkit(fontkit as never);
  const f = await doc.embedFont(fontFile(file), { subset: true, features: PLAIN, customName: `${tag}+${file.replace(/\.ttf$/, '')}` });
  return Object.assign(f, { hex: (text: string) => f.encodeText(text).toString() });
}

/** RGB pixels of a test picture: four solid quadrants, so position and crop are easy to check. */
export const QUADRANTS = { tl: [220, 40, 40], tr: [40, 170, 60], bl: [40, 80, 220], br: [240, 200, 30] } as const;

export function quadrantPixel(u: number, v: number): readonly number[] {
  // u, v in [0, 1) from the image's top-left corner.
  if (v < 0.5) return u < 0.5 ? QUADRANTS.tl : QUADRANTS.tr;
  return u < 0.5 ? QUADRANTS.bl : QUADRANTS.br;
}

/** A picture as PNG or JPEG bytes. */
export function picture(w: number, h: number, kind: 'png' | 'jpeg' = 'png', pixel: (u: number, v: number) => readonly number[] = quadrantPixel) {
  const c = createCanvas(w, h);
  const g = c.getContext('2d');
  const img = g.createImageData(w, h);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const [r, gg, b] = pixel(x / w, y / h);
      const q = (y * w + x) * 4;
      img.data[q] = r;
      img.data[q + 1] = gg;
      img.data[q + 2] = b;
      img.data[q + 3] = 255;
    }
  g.putImageData(img, 0, 0);
  return new Uint8Array(kind === 'png' ? c.encodeSync('png') : c.encodeSync('jpeg', 92));
}

function outline(doc: PDFDocument, items: { title: string; page: PDFPage; kids?: { title: string; page: PDFPage }[] }[]) {
  const ctx = doc.context;
  const root = ctx.nextRef();
  const build = (list: { title: string; page: PDFPage; kids?: { title: string; page: PDFPage }[] }[], parent: PDFRef) => {
    const refs = list.map(() => ctx.nextRef());
    list.forEach((it, i) => {
      const d = ctx.obj({ Title: PDFHexString.fromText(it.title), Parent: parent, Dest: [it.page.ref, 'XYZ', null, null, null] } as never) as unknown as PDFDict;
      if (i > 0) d.set(PDFName.of('Prev'), refs[i - 1]);
      if (i < list.length - 1) d.set(PDFName.of('Next'), refs[i + 1]);
      if (it.kids?.length) {
        const kids = build(it.kids, refs[i]);
        d.set(PDFName.of('First'), kids[0]);
        d.set(PDFName.of('Last'), kids[kids.length - 1]);
        d.set(PDFName.of('Count'), PDFNumber.of(kids.length));
      }
      ctx.assign(refs[i], d);
    });
    return refs;
  };
  const top = build(items, root);
  ctx.assign(root, ctx.obj({ Type: 'Outlines', First: top[0], Last: top[top.length - 1], Count: PDFNumber.of(items.length) } as never));
  doc.catalog.set(PDFName.of('Outlines'), root);
}

function linkTo(doc: PDFDocument, from: PDFPage, rect: number[], to: PDFPage) {
  const ctx = doc.context;
  from.node.addAnnot(ctx.register(ctx.obj({ Type: 'Annot', Subtype: 'Link', Rect: rect, Border: [0, 0, 0], Dest: [to.ref, 'XYZ', 0, 792, null] } as never)));
}

const utf16 = (s: string) => {
  let h = '<FEFF';
  for (const ch of s) h += ch.charCodeAt(0).toString(16).padStart(4, '0').toUpperCase();
  return `${h}>`;
};

/* ------------------------------------------------------------------ */
/* Word                                                                 */
/* ------------------------------------------------------------------ */

/** Where things are on the Word-style page (PDF user space, y up). */
export const WORD = {
  heading: 'Project update',
  para1: ['Folio sets rewritten text in a font with the same', 'character widths as the original, so lines keep their breaks.'],
  account: 'Account 4417-1234-5678-9113 belongs to J. Smith.',
  accountDigits: '4417-1234-5678-9113',
  contact: 'Contact: jsmith@example.com',
  unicodeLine: 'Growth Δ ± 18% — naïve café',
  /** Picture drawn at 288x192 from (36, 356), clipped to 216x144 at (72, 380). */
  picture: { x: 36, y: 356, w: 288, h: 192 },
  pictureClip: { x: 72, y: 380, w: 216, h: 144 },
  /** Unclipped chart picture. */
  chart: { x: 340, y: 380, w: 200, h: 133 },
  /** Hand-drawn signature path. */
  scribble: { x: 380, y: 285, w: 120, h: 50 },
  appendix: ['Appendix', 'Terms and conditions continue on this page.'],
};

/**
 * A two-page report like Word's "Save as PDF": tagged content, simple
 * TrueType fonts (Carlito, a Calibri clone) with WinAnsi encoding, a Type0
 * line for characters outside WinAnsi, an ActualText span, a picture
 * cropped by a clip path, a chart, a vector signature, a link, bookmarks and
 * an untouched second page.
 */
export async function wordReport() {
  const doc = await PDFDocument.create({ updateMetadata: false });
  doc.setTitle('Project update');
  doc.setAuthor('J. Smith');
  const bold = trueTypeFont(doc, 'Carlito-Bold.ttf', 'BCDEFG');
  const body = trueTypeFont(doc, 'Carlito-Regular.ttf', 'CDEFGH');
  const uni = await type0Font(doc, 'NotoSans-Regular.ttf', 'DEFGHI');
  const photo = await doc.embedPng(picture(288, 192));
  const chart = await doc.embedJpg(picture(200, 133, 'jpeg', (u, v) => (u > 0.1 + 0.2 * Math.floor(u * 4) && v > 0.3 ? [60, 90, 200] : [250, 250, 250])));
  const { picture: p, pictureClip: c, chart: ch, scribble: s } = WORD;
  const line = (font: string, size: number, x: number, y: number, tj: string) => `BT\n/${font} ${size} Tf\n1 0 0 1 ${x} ${y} Tm\n${tj} TJ\nET`;
  const content = [
    '/P <</MCID 0>> BDC',
    '0.129 0.247 0.447 rg',
    line('F1', 20, 72, 700, bold.tj(WORD.heading)),
    'EMC',
    '/P <</MCID 1>> BDC',
    '0 g',
    line('F2', 11, 72, 664, body.tj(WORD.para1[0])),
    line('F2', 11, 72, 650.6, body.tj(WORD.para1[1])),
    'EMC',
    '/P <</MCID 2>> BDC',
    line('F2', 11, 72, 620, body.tj(WORD.account, -8)),
    'EMC',
    `/Span <</ActualText ${utf16(WORD.contact)}>> BDC`,
    `BT\n/F2 11 Tf\n1 0 0 1 72 600 Tm\n${body.show(WORD.contact)} Tj\nET`,
    'EMC',
    '/P <</MCID 3>> BDC',
    `BT\n/F3 11 Tf\n1 0 0 1 72 580 Tm\n${uni.hex(WORD.unicodeLine)} Tj\nET`,
    'EMC',
    '/Figure <</MCID 4>> BDC',
    `q\n${c.x} ${c.y} ${c.w} ${c.h} re\nW* n\nq\n${p.w} 0 0 ${p.h} ${p.x} ${p.y} cm\n/Image5 Do\nQ\nQ`,
    'EMC',
    '/Figure <</MCID 5>> BDC',
    `q\n${ch.w} 0 0 ${ch.h} ${ch.x} ${ch.y} cm\n/Image6 Do\nQ`,
    'EMC',
    `q\n0 0 0 RG\n1.5 w\n${s.x} ${s.y + 15} m\n${s.x + 20} ${s.y + 50} ${s.x + 40} ${s.y} ${s.x + 60} ${s.y + 30} c\n${s.x + 80} ${s.y + 45} ${s.x + 100} ${s.y + 5} ${s.x + s.w} ${s.y + 25} c\nS\nQ`,
    '/P <</MCID 6>> BDC',
    line('F2', 11, 72, 250, body.tj('See the appendix on page 2.')),
    'EMC',
  ].join('\n');
  const res = { Font: { F1: bold.ref, F2: body.ref, F3: uni.ref }, XObject: { Image5: photo.ref, Image6: chart.ref } };
  const p1 = rawPage(doc, [612, 792], content, res);
  const p2 = rawPage(
    doc,
    [612, 792],
    ['/P <</MCID 0>> BDC', line('F1', 20, 72, 700, bold.tj(WORD.appendix[0])), 'EMC', '/P <</MCID 1>> BDC', line('F2', 11, 72, 664, body.tj(WORD.appendix[1])), 'EMC', `q\n${ch.w} 0 0 ${ch.h} 72 400 cm\n/Image6 Do\nQ`].join('\n'),
    res,
  );
  linkTo(doc, p1, [72, 245, 260, 262], p2);
  outline(doc, [
    { title: 'Project update', page: p1, kids: [{ title: 'Account', page: p1 }] },
    { title: 'Appendix', page: p2 },
  ]);
  return doc.save({ useObjectStreams: false });
}

/* ------------------------------------------------------------------ */
/* PowerPoint                                                           */
/* ------------------------------------------------------------------ */

export const SLIDES = {
  title: 'Quarterly results',
  bullet: 'Revenue grew 18 percent year over year',
  /** Picture drawn 400x300 from (490, 100), cropped to the frame 340x220 at (520, 120). */
  picture: { x: 490, y: 100, w: 400, h: 300 },
  frame: { x: 520, y: 120, w: 340, h: 220 },
  /** Picture placed through a scaled, flipped frame transform (PowerPoint group). */
  grouped: { x: 60, y: 60, w: 160, h: 120 },
};

/**
 * A 16:9 slide like PowerPoint exports: full-slide background picture as an
 * artifact, Type0 text, a picture cropped to its frame inside nested q
 * blocks with an outline drawn around it, and a picture in a transformed
 * group.
 */
export async function slides() {
  const doc = await PDFDocument.create({ updateMetadata: false });
  const font = await type0Font(doc, 'LiberationSans-Regular.ttf', 'EFGHIJ');
  const bg = await doc.embedJpg(picture(192, 108, 'jpeg', (_u, v) => [30 + 40 * v, 40 + 40 * v, 70 + 60 * v].map(Math.round)));
  const photo = await doc.embedPng(picture(200, 150));
  const small = await doc.embedPng(picture(80, 60));
  const { picture: p, frame: f, grouped: g } = SLIDES;
  const content = [
    '/Artifact BMC',
    'q\n960 0 0 540 0 0 cm\n/Image3 Do\nQ',
    'EMC',
    '/P <</MCID 0>> BDC',
    `q\n1 0 0 1 0 0 cm\nBT\n/F1 40 Tf\n0.95 0.95 0.95 rg\n1 0 0 1 60 450 Tm\n${font.hex(SLIDES.title)} Tj\nET\nQ`,
    'EMC',
    '/P <</MCID 1>> BDC',
    `BT\n/F1 20 Tf\n0.9 0.9 0.9 rg\n1 0 0 1 60 390 Tm\n${font.hex(SLIDES.bullet)} Tj\nET`,
    'EMC',
    '/Figure <</MCID 2>> BDC',
    `q\n${f.x} ${f.y} ${f.w} ${f.h} re\nW n\nq\n${p.w} 0 0 ${p.h} ${p.x} ${p.y} cm\n/Image7 Do\nQ\nQ`,
    `q\n1 1 1 RG\n2 w\n${f.x} ${f.y} ${f.w} ${f.h} re\nS\nQ`,
    'EMC',
    '/Figure <</MCID 3>> BDC',
    // A group scaled by two and flipped vertically; the picture inside is placed in group space.
    `q\n2 0 0 -2 0 540 cm\nq\n${g.w / 2} 0 0 ${-g.h / 2} ${g.x / 2} ${(540 - g.y) / 2} cm\n/Image8 Do\nQ\nQ`,
    'EMC',
  ].join('\n');
  rawPage(doc, [960, 540], content, { Font: { F1: font.ref }, XObject: { Image3: bg.ref, Image7: photo.ref, Image8: small.ref } });
  return doc.save({ useObjectStreams: false });
}

/* ------------------------------------------------------------------ */
/* Form XObjects                                                        */
/* ------------------------------------------------------------------ */

export const FORMS = {
  heading: 'Form-wrapped report',
  para: ['Everything on this page is drawn by a form XObject, the way', 'some exporters wrap whole pages.'],
  account: 'Account number 4417-1234-5678-9113 belongs to J. Smith.',
  nested: 'Nested form paragraph inside a form inside a form.',
  /** Image inside the page form at (72, 400), 200x125. */
  image: { x: 72, y: 400, w: 200, h: 125 },
  /** Image cropped by a clip inside the page form. */
  cropped: { x: 320, y: 395, w: 200, h: 150 },
  croppedClip: { x: 340, y: 415, w: 160, h: 110 },
  /** Page 3: a 100x80 picture in a form with exactly that box. */
  badge: { x: 72, y: 300, w: 100, h: 80 },
};

/**
 * Pages drawn through form XObjects, as "print to PDF" drivers and some
 * exporters write them: the whole page in one form (shared by two pages), a
 * nested form, and a small form without resources of its own drawn twice.
 */
export async function formWrapped() {
  const doc = await PDFDocument.create({ updateMetadata: false });
  const f1 = trueTypeFont(doc, 'LiberationSans-Regular.ttf', 'FGHIJK');
  const f2 = trueTypeFont(doc, 'LiberationSans-Bold.ttf', 'GHIJKL');
  const im1 = await doc.embedPng(picture(200, 125));
  const im2 = await doc.embedPng(picture(200, 150));
  const para = (x: number, y: number, lines: string[]) => `BT\n/F1 12 Tf\n17 TL\n${x} ${y} Td\n${lines.map((l, i) => `${i ? 'T* ' : ''}${f1.show(l)} Tj`).join('\n')}\nET`;
  const nested = formXObject(doc, [para(0, 40, [FORMS.nested])].join('\n'), [0, 0, 468, 60], { Resources: { Font: { F1: f1.ref } } });
  const { image: i, cropped: c, croppedClip: cc } = FORMS;
  const pageForm = formXObject(
    doc,
    [
      `BT\n/F2 24 Tf\n72 700 Td\n${f2.show(FORMS.heading)} Tj\nET`,
      para(72, 664, FORMS.para),
      para(72, 600, [FORMS.account]),
      `q\n${i.w} 0 0 ${i.h} ${i.x} ${i.y} cm\n/Im1 Do\nQ`,
      `q\n${cc.x} ${cc.y} ${cc.w} ${cc.h} re\nW n\n${c.w} 0 0 ${c.h} ${c.x} ${c.y} cm\n/Im2 Do\nQ`,
      'q\n1 0 0 1 72 300 cm\n/FmNested Do\nQ',
    ].join('\n'),
    [0, 0, 612, 792],
    { Resources: { Font: { F1: f1.ref, F2: f2.ref }, XObject: { Im1: im1.ref, Im2: im2.ref, FmNested: nested } } },
  );
  const logo = formXObject(doc, ['0.15 0.3 0.7 rg\n0 0 120 40 re\nf', `BT\n/F2 18 Tf\n1 1 1 rg\n12 13 Td\n${f2.show('ACME Corp')} Tj\nET`].join('\n'), [0, 0, 120, 40]);
  // A picture in a form whose box is exactly the picture: moving it out of the box must not clip it.
  const im3 = await doc.embedPng(picture(100, 80));
  const badge = formXObject(doc, 'q\n100 0 0 80 0 0 cm\n/ImB Do\nQ', [0, 0, 100, 80], { Resources: { XObject: { ImB: im3.ref } } });
  rawPage(doc, [612, 792], 'q 1 0 0 1 0 0 cm /FmPage Do Q', { XObject: { FmPage: pageForm } });
  rawPage(doc, [612, 792], 'q /FmPage Do Q', { XObject: { FmPage: pageForm } });
  rawPage(
    doc,
    [612, 792],
    [
      `BT\n/F1 14 Tf\n72 700 Td\n${f1.show('The same logo form, drawn twice:')} Tj\nET`,
      'q 1 0 0 1 72 600 cm /Logo Do Q',
      'q 1 0 0 1 320 600 cm /Logo Do Q',
      `q 1 0 0 1 ${FORMS.badge.x} ${FORMS.badge.y} cm /Badge Do Q`,
    ].join('\n'),
    { Font: { F1: f1.ref, F2: f2.ref }, XObject: { Logo: logo, Badge: badge } },
  );
  return doc.save({ useObjectStreams: false });
}

/** A page whose only content is a form that can't be decoded (an unsupported filter). */
export async function opaqueForm() {
  const doc = await PDFDocument.create({ updateMetadata: false });
  const f1 = trueTypeFont(doc, 'LiberationSans-Regular.ttf', 'HIJKLM');
  const ctx = doc.context;
  // JBIG2Decode on a form: pdf-lib can't decode it, and neither can our analysis.
  const opaque = ctx.register(ctx.stream(new Uint8Array([1, 2, 3, 4]), { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 200, 100], Filter: 'JBIG2Decode' } as never));
  rawPage(doc, [612, 792], [`BT\n/F1 12 Tf\n72 700 Td\n${f1.show('Secret code 7781 is on this page.')} Tj\nET`, 'q 1 0 0 1 72 400 cm /FmX Do Q'].join('\n'), {
    Font: { F1: f1.ref },
    XObject: { FmX: opaque },
  });
  rawPage(doc, [612, 792], `BT\n/F1 12 Tf\n72 700 Td\n${f1.show('Second page stays as it is.')} Tj\nET`, { Font: { F1: f1.ref } });
  const form = doc.getForm();
  const field = form.createTextField('second.name');
  field.setText('Kept');
  field.addToPage(doc.getPage(1), { x: 72, y: 600, width: 200, height: 22 });
  return doc.save({ useObjectStreams: false });
}

/* ------------------------------------------------------------------ */
/* Rotated and cropped pages                                            */
/* ------------------------------------------------------------------ */

export const ROTATED = {
  text: 'This page carries /Rotate 90 and a crop box.',
  secret: 'Badge number 55-1029 is printed here.',
  image: { x: 300, y: 500, w: 160, h: 120 },
};

/** Pages with /Rotate 90 and 270 and a crop box that doesn't start at the origin, like scanned or imposed pages. */
export async function rotated() {
  const doc = await PDFDocument.create({ updateMetadata: false });
  const f = trueTypeFont(doc, 'LiberationSerif-Regular.ttf', 'IJKLMN');
  const img = await doc.embedPng(picture(160, 120));
  const { image: i } = ROTATED;
  const content = [
    `BT\n/F1 14 Tf\n72 700 Td\n${f.show(ROTATED.text)} Tj\nET`,
    `BT\n/F1 12 Tf\n72 660 Td\n${f.show(ROTATED.secret)} Tj\nET`,
    `q\n${i.w} 0 0 ${i.h} ${i.x} ${i.y} cm\n/Im1 Do\nQ`,
  ].join('\n');
  rawPage(doc, [612, 792], content, { Font: { F1: f.ref }, XObject: { Im1: img.ref } }, { Rotate: 90, CropBox: [36, 36, 576, 756] });
  rawPage(doc, [612, 792], content, { Font: { F1: f.ref }, XObject: { Im1: img.ref } }, { Rotate: 270 });
  return doc.save({ useObjectStreams: false });
}

/* ------------------------------------------------------------------ */
/* Encryption                                                           */
/* ------------------------------------------------------------------ */

export const SECRET = { text: 'Confidential salary review for 2026.', user: 'open sesame', owner: 'owner-pass' };

/** A password-protected file (AES-256, as current Acrobat and Word write them), or one with an owner password only. */
export async function encrypted(kind: 'user' | 'owner' = 'user') {
  const doc = await PDFDocument.create({ updateMetadata: false });
  const f = trueTypeFont(doc, 'LiberationSans-Regular.ttf', 'JKLMNO');
  rawPage(doc, [612, 792], `BT\n/F1 14 Tf\n72 700 Td\n${f.show(SECRET.text)} Tj\nET\nBT\n/F1 12 Tf\n72 660 Td\n${f.show('Second line to keep.')} Tj\nET`, { Font: { F1: f.ref } });
  doc.encrypt({ userPassword: kind === 'user' ? SECRET.user : '', ownerPassword: SECRET.owner, permissions: { printing: 'highResolution', modifying: false, copying: true } });
  return doc.save({ useObjectStreams: false });
}

/* ------------------------------------------------------------------ */
/* AcroForm                                                             */
/* ------------------------------------------------------------------ */

/** A fillable form with values filled in, nested bookmarks and an internal link. */
export async function acroForm() {
  const doc = await PDFDocument.create({ updateMetadata: false });
  const f = trueTypeFont(doc, 'LiberationSans-Regular.ttf', 'KLMNOP');
  const p1 = rawPage(
    doc,
    [612, 792],
    ['Full name', 'Email', 'Department', 'I agree to the terms', 'Plan']
      .map((t, i) => `BT\n/F1 11 Tf\n72 ${700 - i * 60} Td\n${f.show(t)} Tj\nET`)
      .concat([`BT\n/F1 11 Tf\n72 300 Td\n${f.show('Go to the notes on page 2')} Tj\nET`])
      .join('\n'),
    { Font: { F1: f.ref } },
  );
  const p2 = rawPage(doc, [612, 792], `BT\n/F1 18 Tf\n72 700 Td\n${f.show('Notes')} Tj\nET`, { Font: { F1: f.ref } });
  const form = doc.getForm();
  const name = form.createTextField('applicant.name');
  name.setText('Ada Lovelace');
  name.addToPage(p1, { x: 200, y: 694, width: 300, height: 22 });
  const email = form.createTextField('applicant.email');
  email.setText('ada@example.com');
  email.addToPage(p1, { x: 200, y: 634, width: 300, height: 22 });
  const dept = form.createDropdown('applicant.dept');
  dept.addOptions(['Engineering', 'Finance', 'Operations']);
  dept.select('Finance');
  dept.addToPage(p1, { x: 200, y: 574, width: 200, height: 22 });
  const agree = form.createCheckBox('applicant.agree');
  agree.addToPage(p1, { x: 200, y: 514, width: 16, height: 16 });
  agree.check();
  const plan = form.createRadioGroup('applicant.plan');
  plan.addOptionToPage('basic', p1, { x: 200, y: 454, width: 16, height: 16 });
  plan.addOptionToPage('pro', p1, { x: 260, y: 454, width: 16, height: 16 });
  plan.select('pro');
  const notes = form.createTextField('notes');
  notes.enableMultiline();
  notes.setText('Line one\nLine two');
  notes.addToPage(p2, { x: 72, y: 500, width: 400, height: 150 });
  linkTo(doc, p1, [72, 295, 260, 312], p2);
  outline(doc, [
    { title: 'Application', page: p1, kids: [{ title: 'Plan choice', page: p1 }] },
    { title: 'Notes', page: p2 },
  ]);
  return doc.save({ useObjectStreams: false });
}

/* ------------------------------------------------------------------ */
/* Non-Latin text                                                       */
/* ------------------------------------------------------------------ */

export const NON_LATIN = {
  greek: 'Η αναφορά είναι έτοιμη για υπογραφή.',
  cyrillic: 'Отчёт готов к подписи сегодня.',
  cjk: '报告已经准备好签字了。',
};

/** Greek, Cyrillic and Chinese text in Type0 subset fonts. */
export async function nonLatin() {
  const doc = await PDFDocument.create({ updateMetadata: false });
  const noto = await type0Font(doc, 'NotoSans-Regular.ttf', 'LMNOPQ');
  const cjk = await type0Font(doc, 'DroidSansFallback.ttf', 'MNOPQR');
  const content = [
    `BT\n/F1 14 Tf\n72 700 Td\n${noto.hex(NON_LATIN.greek)} Tj\nET`,
    `BT\n/F1 14 Tf\n72 670 Td\n${noto.hex(NON_LATIN.cyrillic)} Tj\nET`,
    `BT\n/F2 14 Tf\n72 640 Td\n${cjk.hex(NON_LATIN.cjk)} Tj\nET`,
  ].join('\n');
  rawPage(doc, [612, 792], content, { Font: { F1: noto.ref, F2: cjk.ref } });
  return doc.save({ useObjectStreams: false });
}

/* ------------------------------------------------------------------ */
/* Scanned page                                                         */
/* ------------------------------------------------------------------ */

export const SCAN = {
  lines: ['Invoice 2291 for Northwind Traders', 'Card ending 4417 was charged today'],
  /** Page-space size and resolution of the scan. */
  dpi: 100,
};

/**
 * A scanned page: one full-page JPEG with no text, as a scanner or phone app
 * writes it, plus the words OCR would find on it (page space).
 */
export async function scanned(): Promise<{ bytes: Uint8Array; ocr: OcrPage }> {
  if (!GlobalFonts.has('fixture-sans')) GlobalFonts.register(Buffer.from(fontFile('LiberationSans-Regular.ttf')), 'fixture-sans');
  const k = SCAN.dpi / 72;
  const W = Math.round(612 * k);
  const H = Math.round(792 * k);
  const c = createCanvas(W, H);
  const g = c.getContext('2d');
  g.fillStyle = '#f4f3ef';
  g.fillRect(0, 0, W, H);
  g.fillStyle = '#1a1a1a';
  const size = 18;
  g.font = `${size * k}px fixture-sans`;
  const ocr: OcrPage = { lang: 'eng', m: [1, 0, 0, -1, 0, 792], lines: [] };
  SCAN.lines.forEach((text, li) => {
    const base = 120 + li * 40;
    let x = 72;
    const words = [];
    for (const word of text.split(' ')) {
      const w = g.measureText(word).width / k;
      g.fillText(word, x * k, base * k);
      words.push({ text: word, x, y: base - size * 0.72, w, h: size * 0.9, base });
      x += w + g.measureText(' ').width / k;
    }
    ocr.lines.push({ size, words });
  });
  const doc = await PDFDocument.create({ updateMetadata: false });
  const jpg = await doc.embedJpg(new Uint8Array(c.encodeSync('jpeg', 90)));
  rawPage(doc, [612, 792], 'q\n612 0 0 792 0 0 cm\n/Im0 Do\nQ', { XObject: { Im0: jpg.ref } });
  return { bytes: await doc.save({ useObjectStreams: false }), ocr };
}

/* ------------------------------------------------------------------ */
/* Plain                                                                */
/* ------------------------------------------------------------------ */

/** A few pages of plain text in a standard font (no font program), like simple generators write. */
export async function plain(pages = 3) {
  const doc = await PDFDocument.create({ updateMetadata: false });
  const ctx = doc.context;
  const helv = ctx.register(ctx.obj({ Type: 'Font', Subtype: 'Type1', BaseFont: 'Helvetica', Encoding: 'WinAnsiEncoding' } as never));
  for (let n = 1; n <= pages; n++) {
    rawPage(doc, [612, 792], `BT\n/F1 12 Tf\n72 700 Td\n(Plain page ${n} with ordinary text.) Tj\n0 -20 Td\n(A second line on page ${n}.) Tj\nET`, { Font: { F1: helv } });
  }
  return doc.save({ useObjectStreams: false });
}

/* ------------------------------------------------------------------ */
/* Reviewed in Acrobat                                                  */
/* ------------------------------------------------------------------ */

/** People and wording in the reviewed file. */
export const REVIEW = {
  question: 'Is this the final number?',
  answer: 'Yes, signed off on Monday.',
  thanks: 'Thanks, Ben.',
  sticky: 'Please add a summary here.',
  replacement: 'expenses',
  box: 'This block needs a heading.',
  typed: 'Typed on the page',
  direct: 'Spelling?',
  last: 'Last page note',
};

/**
 * A document two people reviewed, with annotations as Acrobat writes them:
 * markup with a popup and rich text, answers and statuses as hidden text
 * annotations in reply, a replacement made of two grouped annotations, a sticky
 * note without an appearance, shapes, a typed comment, a rubber stamp, and one
 * annotation written straight into the page's list. Page 2 has none.
 */
export async function reviewed() {
  const doc = await PDFDocument.create({ updateMetadata: false });
  const ctx = doc.context;
  const helv = ctx.register(ctx.obj({ Type: 'Font', Subtype: 'Type1', BaseFont: 'Helvetica', Encoding: 'WinAnsiEncoding' } as never));
  const pages = [1, 2, 3].map((n) =>
    rawPage(
      doc,
      [612, 792],
      `BT\n/F1 12 Tf\n72 700 Td\n(Budget total of 4200 dollars on page ${n}.) Tj\n0 -40 Td\n(Second paragraph about costs in detail.) Tj\nET`,
      { Font: { F1: helv } },
    ),
  );
  const str = (s: string) => PDFHexString.fromText(s);
  // pdf.js reads these as they are, so they're plain strings, as Acrobat writes them.
  const lit = (s: string) => PDFString.of(s);
  const date = (d: number, h = 9) => `D:202603${String(d).padStart(2, '0')}${String(h).padStart(2, '0')}0000Z`;
  const annot = (page: PDFPage, dict: Record<string, unknown>) => {
    const ref = ctx.register(ctx.obj({ Type: 'Annot', P: page.ref, ...dict } as never));
    page.node.addAnnot(ref);
    return ref;
  };
  const by = (author: string, d: number, text?: string, h?: number) => ({
    T: str(author),
    M: lit(date(d, h)),
    CreationDate: lit(date(d, h)),
    NM: str(`nm-${author}-${d}-${h ?? 9}`),
    ...(text === undefined ? {} : { Contents: str(text) }),
  });
  const rich = (text: string) => lit(`<?xml version="1.0"?><body xmlns="http://www.w3.org/1999/xhtml" xmlns:xfa="http://www.xfa.org/schema/xfa-data/1.0/"><p>${text}</p></body>`);
  const [p1, , p3] = pages;
  /** A filled box, as tall as its rectangle or only `h` from the bottom. */
  const box = (color: string, [x1, y1, x2, y2]: number[], h = y2 - y1, up = 0) =>
    formXObject(doc, `/G0 gs\n${color}\n${x1} ${y1 + up} ${x2 - x1} ${h} re f`, [x1, y1, x2, y2], { Resources: { ExtGState: { G0: { BM: 'Multiply' } } } });
  const popup = (page: PDFPage, parent: PDFRef, y: number) => {
    const ref = annot(page, { Subtype: 'Popup', Rect: [612, y, 792, y + 120], Parent: parent, F: 28, Open: false });
    (ctx.lookup(parent) as PDFDict).set(PDFName.of('Popup'), ref);
  };

  // "4200" is highlighted, asked about, answered, thanked for, and marked twice by the same person.
  const quad = [153, 697, 179, 711];
  const markup = ([x1, y1, x2, y2]: number[]) => ({ Rect: [x1, y1, x2, y2], QuadPoints: [x1, y2, x2, y2, x1, y1, x2, y1] });
  const highlight = annot(p1, { Subtype: 'Highlight', ...markup(quad), C: [1, 0.82, 0], CA: 0.5, F: 4, Subj: str('Highlight'), RC: rich(REVIEW.question), AP: { N: box('1 0.82 0 rg', quad) }, ...by('Ana Ruiz', 2, REVIEW.question) });
  popup(p1, highlight, 640);
  const answer = annot(p1, { Subtype: 'Text', Name: 'Comment', Rect: quad, F: 30, IRT: highlight, RT: 'R', RC: rich(REVIEW.answer), Subj: str('Sticky Note'), ...by('Ben Cole', 3, REVIEW.answer) });
  popup(p1, answer, 640);
  annot(p1, { Subtype: 'Text', Name: 'Comment', Rect: quad, F: 30, IRT: answer, Subj: str('Sticky Note'), ...by('Ana Ruiz', 4, REVIEW.thanks) });
  const state = (irt: PDFRef, model: string, value: string, author: string, d: number) =>
    annot(p1, { Subtype: 'Text', Name: 'Comment', Rect: quad, F: 30, IRT: irt, State: lit(value), StateModel: lit(model), ...by(author, d, `${value} set by ${author}`) });
  const accepted = state(highlight, 'Review', 'Accepted', 'Ben Cole', 5);
  state(accepted, 'Review', 'Completed', 'Ben Cole', 6);
  state(highlight, 'Marked', 'Marked', 'Ana Ruiz', 7);

  annot(p1, { Subtype: 'Text', Name: 'Comment', Rect: [500, 700, 520, 720], F: 28, C: [1, 0.82, 0], Subj: str('Sticky Note'), ...by('Ben Cole', 8, REVIEW.sticky) });
  // Replace "costs": a caret with the new wording, and the crossed-out word grouped with it.
  const costs = [208, 657, 235, 671];
  const caret = annot(p1, { Subtype: 'Caret', Rect: [234, 655, 242, 665], F: 4, C: [0, 0, 1], AP: { N: box('0 0 1 rg', [234, 655, 242, 665], 5) }, Subj: str('Inserted Text'), ...by('Ana Ruiz', 9, REVIEW.replacement) });
  annot(p1, { Subtype: 'StrikeOut', ...markup(costs), F: 4, C: [1, 0, 0], IRT: caret, RT: 'Group', AP: { N: box('1 0 0 rg', costs, 1, 6) }, Subj: str('Cross-Out'), ...by('Ana Ruiz', 9, '') });
  annot(p1, { Subtype: 'Square', Rect: [60, 500, 300, 600], F: 4, C: [0, 0.5, 0], BS: { W: 2, S: 'S' }, AP: { N: formXObject(doc, '0 0.5 0 RG\n2 w\n61 501 238 98 re S', [60, 500, 300, 600], { Resources: {} }) }, ...by('Ana Ruiz', 10, REVIEW.box) });
  annot(p1, { Subtype: 'FreeText', Rect: [320, 500, 500, 520], F: 4, DA: lit('/Helv 12 Tf 0 g'), AP: { N: formXObject(doc, `BT /F1 12 Tf 322 505 Td (${REVIEW.typed}) Tj ET`, [320, 500, 500, 520], { Resources: { Font: { F1: helv } } }) }, ...by('Ben Cole', 11, REVIEW.typed) });
  annot(p1, { Subtype: 'Stamp', Name: 'SBApproved', Rect: [400, 600, 500, 640], F: 4, C: [0, 0.6, 0], AP: { N: box('0 0.6 0 rg', [400, 600, 500, 640]) }, ...by('Ana Ruiz', 12) });
  annot(p1, { Subtype: 'Link', Rect: [72, 400, 200, 420], Border: [0, 0, 0], A: { S: 'URI', URI: str('https://example.com') } });
  const direct = [72, 697, 110, 711];
  p1.node.Annots()!.push(ctx.obj({ Type: 'Annot', Subtype: 'Underline', ...markup(direct), F: 4, C: [0, 0, 1], AP: { N: box('0 0 1 rg', direct, 1) }, ...by('Ben Cole', 13, REVIEW.direct) } as never));

  annot(p3, { Subtype: 'Text', Name: 'Note', Rect: [72, 600, 92, 620], F: 28, C: [1, 0.82, 0], ...by('Ana Ruiz', 1, REVIEW.last) });
  return doc.save({ useObjectStreams: false });
}

/* ------------------------------------------------------------------ */
/* Flat form                                                            */
/* ------------------------------------------------------------------ */

type Blank = { name: string; kind: 'text' | 'multiline' | 'checkbox' | 'radio' | 'signature'; x: number; y: number; w: number; h: number; comb?: number; choice?: string };

/**
 * A form to print and fill in by hand: blank lines, boxes with a label inside
 * and beside them, one-character boxes, check boxes, radio buttons and a table,
 * with headings, a filled bar and small print between them. Returns where
 * its blanks are (page space).
 */
export async function flatForm(opts: { signature?: boolean } = {}): Promise<{ bytes: Uint8Array; blanks: Blank[] }> {
  const doc = await PDFDocument.create({ updateMetadata: false });
  const page = doc.addPage([612, 792]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const blanks: Blank[] = [];
  const text = (s: string, x: number, y: number, size = 10, f = font, color = rgb(0, 0, 0)) => {
    page.drawText(s, { x, y: 792 - y, size, font: f, color });
    return x + f.widthOfTextAtSize(s, size);
  };
  const line = (x1: number, x2: number, y: number, thickness = 0.7) => page.drawLine({ start: { x: x1, y: 792 - y }, end: { x: x2, y: 792 - y }, thickness });
  const box = (x: number, y: number, w: number, h: number) => page.drawRectangle({ x, y: 792 - y - h, width: w, height: h, borderWidth: 0.7, borderColor: rgb(0, 0, 0) });
  const field = (label: string, x: number, y: number, end: number, name = label.replace(/:$/, ''), kind: Blank['kind'] = 'text') => {
    const from = text(label, x, y) + 4;
    line(from, end, y + 2);
    blanks.push({ name, kind, x: from, y: y - 12, w: end - from, h: 14 });
  };

  text('Membership application', 60, 70, 20, bold);
  text('Please print clearly. Return the completed form to the front desk.', 60, 88, 9);
  field('Full name:', 60, 120, 340);
  field('Date of birth:', 352, 120, 540);
  field('Email:', 60, 146, 300);
  field('Phone:', 312, 146, 540);

  // Boxes with their label inside, and one-character boxes.
  for (const [label, x, w] of [['Street address', 60, 320], ['City', 380, 160]] as const) {
    box(x, 170, w, 32);
    text(label, x + 3, 179, 7);
    blanks.push({ name: label, kind: 'text', x: x + 1.5, y: 181, w: w - 3, h: 20 });
  }
  text('Member number', 60, 226);
  for (let i = 0; i < 8; i++) box(150 + i * 16, 214, 16, 18);
  blanks.push({ name: 'Member number', kind: 'text', x: 150, y: 214, w: 128, h: 18, comb: 8 });

  page.drawRectangle({ x: 60, y: 792 - 266, width: 480, height: 16, color: rgb(0.15, 0.2, 0.3) });
  text('Membership details', 65, 262, 10, bold, rgb(1, 1, 1));
  let x = 60;
  for (const name of ['Adult', 'Student', 'Senior']) {
    box(x, 280, 10, 10);
    blanks.push({ name, kind: 'checkbox', x, y: 280, w: 10, h: 10 });
    x = text(name, x + 15, 289) + 24;
  }
  x = text('Pay by:', 330, 289) + 10;
  for (const choice of ['Card', 'Cash']) {
    page.drawEllipse({ x: x + 5, y: 792 - 285, xScale: 5, yScale: 5, borderWidth: 0.8, borderColor: rgb(0, 0, 0) });
    blanks.push({ name: 'Pay by', kind: 'radio', choice, x, y: 280, w: 10, h: 10 });
    x = text(choice, x + 14, 289) + 20;
  }

  const cols = [60, 240, 340, 540];
  for (let r = 0; r <= 3; r++) line(60, 540, 310 + r * 22);
  for (const c of cols) page.drawLine({ start: { x: c, y: 792 - 310 }, end: { x: c, y: 792 - 376 }, thickness: 0.7 });
  ['Family member', 'Age', 'Relationship'].forEach((h, c) => {
    text(h, cols[c] + 4, 325, 9, bold);
    for (let r = 1; r <= 2; r++) blanks.push({ name: `${h} ${r}`, kind: 'text', x: cols[c] + 1.5, y: 311.5 + r * 22, w: cols[c + 1] - cols[c] - 3, h: 19 });
  });

  text('Anything else we should know?', 60, 402);
  box(60, 410, 480, 60);
  blanks.push({ name: 'Anything else we should know?', kind: 'multiline', x: 61.5, y: 411.5, w: 477, h: 57 });
  text('I agree to the rules of the club and confirm that the details above are correct.', 60, 496, 9);
  if (opts.signature !== false) {
    line(60, 300, 540);
    text('Signature', 60, 550, 8);
    blanks.push({ name: 'Signature', kind: 'signature', x: 60, y: 518, w: 240, h: 22 });
    line(340, 540, 540);
    text('Date', 340, 550, 8);
    blanks.push({ name: 'Date', kind: 'text', x: 340, y: 524, w: 200, h: 16 });
  }
  return { bytes: await doc.save({ useObjectStreams: false }), blanks };
}

/** Papers that look a little like forms and aren't: filled tables, rules, boxes around text. */
export async function notAForm() {
  const doc = await PDFDocument.create({ updateMetadata: false });
  const page = doc.addPage([612, 792]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const text = (s: string, x: number, y: number, size = 10, f = font) => page.drawText(s, { x, y: 792 - y, size, font: f });
  const line = (x1: number, y1: number, x2: number, y2: number, thickness = 0.7) => page.drawLine({ start: { x: x1, y: 792 - y1 }, end: { x: x2, y: 792 - y2 }, thickness });
  text('Invoice 20417', 60, 70, 20, bold);
  line(60, 78, 540, 78, 1.5);
  text('Bill to: Harmon Dental Group, 880 Lake Street, Akron', 60, 100);
  const rows = [['Item', 'Description', 'Amount'], ['N-210', 'Nitrile gloves', '358.00'], ['M-118', 'Procedure masks', '155.00'], ['', 'Shipping', '12.00'], ['', 'Total', '525.00']];
  const cols = [60, 160, 420, 540];
  rows.forEach((r, i) => r.forEach((t, c) => t && text(t, cols[c] + 5, 134 + i * 20, 9, i ? font : bold)));
  for (let i = 0; i <= rows.length; i++) line(60, 120 + i * 20, 540, 120 + i * 20);
  for (const c of cols) line(c, 120, c, 220);
  text('Terms', 60, 250, 13, bold);
  line(60, 255, 540, 255);
  text('Payment is due within thirty days of the date on this invoice.', 60, 272);
  page.drawRectangle({ x: 60, y: 792 - 330, width: 480, height: 40, borderWidth: 0.7, borderColor: rgb(0.4, 0.4, 0.4) });
  text('Questions? Call 555-0142 on weekdays between nine and five.', 70, 314);
  line(60, 700, 200, 700);
  text('1. Prices include packaging.', 60, 712, 8);
  return doc.save({ useObjectStreams: false });
}

/** A page of a file as a scanner would deliver it: crooked, grainy, a picture. With the words recognition finds. */
export async function scanOf(bytes: Uint8Array, tilt = 0.006): Promise<{ bytes: Uint8Array; ocr: OcrPage }> {
  const { pdfjs, docParams, textItems } = await import('../src/lib/pdfjs');
  const pdf = await pdfjs.getDocument(docParams(bytes.slice())).promise;
  const page = await pdf.getPage(1);
  const k = 200 / 72;
  const vp = page.getViewport({ scale: k });
  const flat = createCanvas(Math.round(vp.width), Math.round(vp.height));
  await page.render({ canvas: flat as never, viewport: vp, intent: 'print' }).promise;
  const c = createCanvas(flat.width, flat.height);
  const g = c.getContext('2d');
  g.fillStyle = '#f7f5f0';
  g.fillRect(0, 0, c.width, c.height);
  g.translate(c.width / 2, c.height / 2);
  g.rotate(tilt);
  g.globalAlpha = 0.9;
  g.drawImage(flat, -c.width / 2, -c.height / 2);
  g.setTransform(1, 0, 0, 1, 0, 0);
  const img = g.getImageData(0, 0, c.width, c.height);
  let seed = 7;
  for (let i = 0; i < img.data.length; i += 4) {
    seed = (seed * 16807) % 2147483647;
    const n = (seed / 2147483647 - 0.5) * 28;
    for (let q = 0; q < 3; q++) img.data[i + q] += n;
  }
  g.putImageData(img, 0, 0);

  const [W, H] = [vp.width / k, vp.height / k];
  const turn = (x: number, y: number) => [W / 2 + (x - W / 2) * Math.cos(tilt) - (y - H / 2) * Math.sin(tilt), H / 2 + (x - W / 2) * Math.sin(tilt) + (y - H / 2) * Math.cos(tilt)];
  const ocr: OcrPage = { lang: 'eng', m: [1, 0, 0, -1, 0, H], lines: [] };
  for (const it of textItems(await page.getTextContent())) {
    if (!it.str.trim()) continue;
    const size = Math.hypot(it.transform[2], it.transform[3]);
    const each = it.width / it.str.length;
    const words = [...it.str.matchAll(/\S+/g)].map((m) => {
      const [x, base] = turn(it.transform[4] + m.index * each, H - it.transform[5]);
      return { text: m[0], x, y: base - size * 0.72, w: m[0].length * each, h: size * 0.9, base };
    });
    ocr.lines.push({ size, words });
  }
  await pdf.loadingTask.destroy();
  const doc = await PDFDocument.create({ updateMetadata: false });
  const jpg = await doc.embedJpg(new Uint8Array(c.encodeSync('jpeg', 70)));
  rawPage(doc, [W, H], `q\n${W} 0 0 ${H} 0 0 cm\n/Im0 Do\nQ`, { XObject: { Im0: jpg.ref } });
  return { bytes: await doc.save({ useObjectStreams: false }), ocr };
}
