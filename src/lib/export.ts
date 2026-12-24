import {
  PDFDocument,
  PDFPage,
  PDFFont,
  PDFImage,
  PDFName,
  PDFDict,
  PDFArray,
  PDFRef,
  PDFNumber,
  PDFHexString,
  PDFString,
  PDFStream,
  PDFContext,
  PDFObject,
  PDFObjectCopier,
  PDFTextField,
  LineCapStyle,
  LineJoinStyle,
  PDFOperator,
  degrees,
  pushGraphicsState,
  popGraphicsState,
  concatTransformationMatrix,
  setGraphicsState,
  setFillingRgbColor,
  setStrokingRgbColor,
  setLineWidth,
  setLineCap,
  setLineJoin,
  moveTo,
  lineTo,
  appendBezierCurve,
  closePath,
  rectangle,
  fill,
  stroke,
  fillAndStroke,
  beginText,
  endText,
  setFontAndSize,
  setTextMatrix,
  setCharacterSqueeze,
  showText,
  drawObject,
} from '@cantoo/pdf-lib';
import { AnnotationMode } from 'pdfjs-dist';
import type { Bookmark, CropBox, DocMeta, FillObj, ImageObj, Matrix, Obj, PageItem, Rect, SourceDoc, StampObj, TextObj } from '../types';
import { applyMatrix, arrowHead, invertMatrix, markupQuads, NOTE_SIZE, objBounds } from './geometry';
import { calcOrder, inputsOf, readCalc } from './formlogic/calc';
import { firstBaseline, layoutText, LINE_HEIGHT, measureText, TEXT_PAD } from './fonts';
import { covers, faceBytes, fontChain, ignorable, loadFontsFor, splitRuns, uncovered, type Face } from './fontdb';
import { analyzePage, ContentEdits, isolateImage, mul, overlap, quadRect, silenceRun, wrapInTransform, type ImageHit } from './content';
import { hexToRgb } from './util';
import { fillMatchingBackground } from './sample';
import { applyRedaction, hiddenByMarks, marksOn, planRedaction, type RedactionPlan } from './redact';
import { settleGeometry } from './pdfjs';
import { ocrKey, type OcrPage } from './ocrModel';
import { addOcrText } from './ocrPdf';
import { reduceDocument, type ReduceOptions, type ReduceStats } from './reduce';
import { addFormFields, encodable, type FieldEntry } from './formfields';
import { clearSignatures } from './certsign';
import { applyLinks, pageDest, tagLinks } from './linkpdf';
import { addThread, adoptAnnotations, applyCommentEdits, hasComments, type Adopted } from './commentpdf';
import { hasThread, isComment, pageRect } from './threads';
import { outlineSource, pruneOutline, sourceOutline } from './bookmarks';
import { cropStrips } from './crop';
import { layoutStamp, stampInner, stampMatrix, stampTexts, stampWords, STAMP_TINT } from './stamps';
import { signedAt, signerById, signingDate, STAMP_PREFIX, writeEnvelope, type Envelope, type EnvelopeField } from './envelope';

export interface ExportInput {
  docs: Record<string, SourceDoc>;
  pages: PageItem[];
  objects: Obj[];
  meta: DocMeta;
  /** Text recognized on scanned pages, by source page; saved as invisible text. */
  ocr?: Record<string, OcrPage>;
  /** Signature request, written into the file with the names its fields got. */
  envelope?: Envelope | null;
  /** Bookmarks as edited in Folio; without them the first source's own are written. */
  outline?: Bookmark[] | null;
}

export interface ExportOptions {
  /** Only these pages, in document order. */
  pageIds?: string[];
  flattenForms?: boolean;
  /** Draw comments into the page instead of keeping them as annotations. */
  flattenComments?: boolean;
  userPassword?: string;
  ownerPassword?: string;
  /** Downsample and recompress images, drop duplicate and private data. */
  reduce?: ReduceOptions;
  /** Object and cross-reference streams (smaller); off for files about to be signed. */
  objectStreams?: boolean;
  onProgress?: (text: string) => void;
}

export interface ExportResult {
  bytes: Uint8Array;
  warnings: string[];
  reduced?: ReduceStats;
  /** The signature request as written, with the fields designed in this save included. */
  envelope?: Envelope | null;
}

const REDACT_SCALE = 2.5; // ~180 dpi raster for redacted pages

export async function buildPdf(input: ExportInput, opts: ExportOptions = {}): Promise<ExportResult> {
  const warnings = new Set<string>();
  const want = opts.pageIds ? new Set(opts.pageIds) : null;
  // Large documents open with guessed sizes for pages not measured yet.
  const pages = await settleGeometry(
    input.pages.filter((p) => !want || want.has(p.id)),
    input.docs,
  );
  const byPage = new Map<string, Obj[]>();
  for (const o of input.objects) {
    const list = byPage.get(o.page);
    if (list) list.push(o);
    else byPage.set(o.page, [o]);
  }
  // Crops with "remove" delete what's outside the box through the redaction engine.
  const cropOnly = new Set<string>();
  const marksFor = (item: PageItem) => [...marksOn(byPage.get(item.id) ?? []), ...(item.crop?.remove && !cropOnly.has(item.id) ? cropStrips(item) : [])];
  const marked = pages.filter((p) => byPage.get(p.id)?.some((o) => o.type === 'redact') || p.crop?.remove);
  const texts = pages.flatMap((p) => byPage.get(p.id) ?? []).flatMap((o): Parameters<typeof loadFontsFor>[0] => (o.type === 'text' ? [o] : o.type === 'stamp' ? stampTexts([o]) : []));
  if (texts.length) {
    // Text is measured and embedded with the same fonts the editor showed.
    opts.onProgress?.('Loading fonts…');
    await loadFontsFor(texts);
  }

  /* 1. Load every source we need with pdf-lib, form values included. */
  opts.onProgress?.('Preparing pages…');
  const srcIds = [...new Set(pages.map((p) => p.src))];
  const libDocs = new Map<string, PDFDocument>();
  for (const id of srcIds) {
    const doc = input.docs[id];
    let bytes = doc.bytes;
    if (doc.pdf.annotationStorage.size > 0) {
      try {
        bytes = await doc.pdf.saveDocument();
      } catch (e) {
        console.warn('Could not merge form values', e);
        warnings.add('Some form values could not be saved.');
      }
    }
    libDocs.set(id, await loadLib(bytes, doc.password));
  }

  /* 1b. Links: tag them, and resolve links to pages of the same file, before copying. */
  for (const [id, lib] of libDocs) {
    try {
      await tagLinks(lib, input.docs[id], new Set(pages.filter((p) => p.src === id).map((p) => p.index)));
    } catch (e) {
      console.warn('Links could not be prepared', e);
    }
  }

  /* 2. Plan redactions. Only what's under a mark is removed; pages with content
        that can't be removed precisely are flattened to an image instead. */
  const plans = new Map<string, RedactionPlan>();
  const redacted = new Set<string>(); // pages to flatten
  for (const item of marked) {
    opts.onProgress?.(`Preparing redactions on page ${pages.indexOf(item) + 1}…`);
    let plan: RedactionPlan;
    try {
      const pdfPage = await input.docs[item.src].pdf.getPage(item.index + 1);
      plan = await planRedaction(libDocs.get(item.src)!, item, pdfPage, marksFor(item));
    } catch (e) {
      console.warn('Redaction planning failed; flattening the page', e);
      plan = { fallback: 'its content could not be analysed', images: [] };
    }
    plans.set(item.id, plan);
    if (plan.fallback && !marksOn(byPage.get(item.id) ?? []).length) {
      // Only the crop asked for removal: the page isn't flattened for that; the box still hides the rest.
      cropOnly.add(item.id);
      warnings.add(`On page ${pages.indexOf(item) + 1}, content outside the crop box was hidden but not deleted, because ${plan.fallback.replace(/redaction mark/g, 'crop edge')}.`);
      continue;
    }
    if (plan.fallback) {
      redacted.add(item.id);
      const after = input.ocr?.[ocrKey(item)] ? 'Its recognized text is kept.' : 'Its text is no longer selectable.';
      const comments = hasComments(libDocs.get(item.src)!, item.index) ? ' Its earlier comments became part of the image.' : '';
      warnings.add(`Page ${pages.indexOf(item) + 1} was flattened to an image because ${plan.fallback}. ${after}${comments}`);
    }
  }

  /* 2b. Flattened pages: nothing copied may still point at them. */
  for (const [id, lib] of libDocs) {
    const redactedIdx = new Set(pages.filter((p) => p.src === id && redacted.has(p.id)).map((p) => p.index));
    if (!redactedIdx.size) continue;
    const srcPages = lib.getPages();
    try {
      // Form fields with a widget on a redacted page are dropped (the page is
      // rasterized with their values); fields elsewhere stay fillable.
      const onRedacted = new Set<PDFObject>();
      for (const i of redactedIdx) {
        const annots = srcPages[i].node.Annots();
        for (let k = 0; k < (annots?.size() ?? 0); k++) {
          const a = lib.context.lookup(annots!.get(k));
          if (a) onRedacted.add(a);
        }
      }
      const form = lib.getForm();
      for (const field of form.getFields()) {
        if (field.acroField.getWidgets().some((w) => onRedacted.has(w.dict))) form.removeField(field);
      }
    } catch (e) {
      console.warn('Could not detach form fields from redacted pages', e);
    }
    const refs = new Set([...redactedIdx].map((i) => srcPages[i].ref.tag));
    srcPages.forEach((pg, i) => {
      if (!redactedIdx.has(i)) scrubDestinations(lib, pg, refs);
    });
  }

  /* 3. Assemble pages in order. */
  const out = await PDFDocument.create({ updateMetadata: false });
  const copies = new Map<string, PDFPage[]>();
  for (const [id, lib] of libDocs) {
    const indices = pages.filter((p) => p.src === id && !redacted.has(p.id)).map((p) => p.index);
    if (!indices.length) continue;
    const copied = await out.copyPages(lib, indices);
    for (const page of copied) ownContents(page);
    copies.set(id, copied);
  }
  const cursor = new Map<string, number>();
  const res = new Resources(out, warnings);
  const outPages: { item: PageItem; page: PDFPage; m: Matrix; raster?: Set<string> }[] = [];
  const adopted = new Map<string, Adopted>();
  const annotLists = new Set<PDFArray>();
  for (const item of pages) {
    if (redacted.has(item.id)) {
      opts.onProgress?.(`Redacting page ${outPages.length + 1}…`);
      const { page, native } = await rasterizeRedacted(out, input.docs[item.src], item, byPage.get(item.id) ?? [], res);
      page.setRotation(degrees(item.rotation));
      const m: Matrix = [1, 0, 0, -1, 0, item.h];
      if (item.crop) setCrop(page, m, item.crop);
      outPages.push({ item, page, m, raster: native });
    } else {
      const k = cursor.get(item.src) ?? 0;
      cursor.set(item.src, k + 1);
      const page = out.addPage(copies.get(item.src)![k]);
      page.setRotation(degrees((item.baseRotate + item.rotation) % 360));
      adopted.set(item.id, adoptAnnotations(out, libDocs.get(item.src)!, item.index, page, annotLists));
      if (item.crop) setCrop(page, item.m, item.crop);
      outPages.push({ item, page, m: item.m });
    }
  }
  relinkDestinations(out, libDocs, outPages);

  /* 3b. Comments the files already had, as changed in Folio. */
  let lost = 0;
  for (const { item, page, raster } of outPages) if (!raster) lost += applyCommentEdits(out, page, adopted.get(item.id)!, byPage.get(item.id) ?? []);
  if (lost) warnings.add(`Changes to ${lost} comment${lost === 1 ? '' : 's'} could not be saved.`);

  /* 4. Draw objects and add annotations. */
  const fields: FieldEntry[] = [];
  const env = input.envelope ?? null;
  const stamped = new Set<string>();
  for (const [i, { item, page, m, raster }] of outPages.entries()) {
    const objs = byPage.get(item.id) ?? [];
    // Recognized text goes in first, so redaction and Edit-mode changes below
    // remove it like any other text (it also skips what they cover itself).
    const ocr = input.ocr?.[ocrKey(item)];
    if (ocr) addOcrText(out, page, m, ocr, objs);
    const marks = marksFor(item);
    if (!objs.length && !marks.length) continue;
    opts.onProgress?.(`Writing page ${i + 1} of ${outPages.length}…`);
    // Redaction first: it works on the page exactly as the plan saw it.
    if (marks.length && !raster) {
      opts.onProgress?.(`Redacting page ${i + 1}…`);
      await applyRedaction(out, page, m, marks, plans.get(item.id)!);
      if (marks.some((mk) => mk.match)) await matchPatches(out, input.docs[item.src], item, objs, res);
    }
    // Edits to the page's own text and images change its content stream directly.
    // Rasterized pages already show their Edit-mode changes.
    let native = raster ?? new Set<string>();
    if (!raster) {
      try {
        native = applyContentEdits(out, page, m, objs);
      } catch (e) {
        console.warn('Content edit failed; falling back to covering', e);
      }
    }
    const content: Obj[] = [];
    const annots: Obj[] = [];
    /** Edits of the page someone commented on, which get a note next to them. */
    const noted: Obj[] = [];
    for (const o of objs) {
      // Anything of ours that sits mostly under a redaction mark is left out too.
      if (hiddenByMarks(o, marks)) continue;
      if (o.type === 'link' || o.type === 'existing') continue;
      const isShape = o.type === 'rect' || o.type === 'ellipse' || o.type === 'line' || o.type === 'arrow' || o.type === 'ink';
      const commented = isComment(o) && !opts.flattenComments;
      if (commented && hasThread(o) && !isShape && !ANNOTATIONS.has(o.type)) {
        if (o.type === 'redact') warnings.add('Comments on redaction marks are not saved, so they can’t give away what was redacted.');
        else noted.push(o);
      }
      if (o.type === 'field') {
        const who = o.signer && env ? signerById(env, o.signer) : undefined;
        fields.push({ o, page, m, signer: who && { name: who.name || who.email, color: who.color } });
        continue;
      }
      if (o.type === 'image' && o.stamp) {
        // A signer's signature in a request field: a locked stamp, so the sender can merge it.
        const who = env && signerById(env, o.stamp.signer);
        await addStamp(out, page, m, o, res, who?.name || who?.email || o.author || 'Signer');
        stamped.add(o.stamp.field);
        continue;
      }
      if (commented && (isShape || ANNOTATIONS.has(o.type))) annots.push(o);
      else if (o.type === 'note') continue;
      else if (o.type === 'whiteout' && o.erase && native.has(o.id)) continue;
      else if (o.type === 'image' && o.orig && (native.has(o.id) || sameRect(o, o.orig))) continue;
      else content.push(o);
    }
    content.sort((a, b) => layer(a) - layer(b));
    if (content.length) await drawContent(out, page, m, content, res, native);
    for (const o of [...annots, ...noted]) addThread(out, page, await addAnnotation(out, page, m, o, res), o);
  }

  /* 4b. Links: originals point at their pages' new copies; edited and new links are written. */
  try {
    const dropped = applyLinks(out, outPages, byPage);
    if (dropped) warnings.add(`${dropped} link${dropped === 1 ? '' : 's'} pointed to pages that aren't in this file and ${dropped === 1 ? 'was' : 'were'} removed.`);
  } catch (e) {
    console.warn('Links could not be written', e);
    warnings.add('Some links could not be saved.');
  }

  /* 5. Forms, bookmarks, metadata. */
  let names = new Map<string, string>();
  let envelope: Envelope | null = null;
  if (opts.flattenForms) {
    try {
      rebuildAcroForm(out, outPages.map((p) => p.page), libDocs);
      names = addFormFields(out, fields, warnings);
      out.getForm().flatten();
    } catch (e) {
      console.warn(e);
      warnings.add('Form fields could not be flattened.');
    }
  } else {
    rebuildAcroForm(out, outPages.map((p) => p.page), libDocs);
    names = addFormFields(out, fields, warnings);
  }
  if (env) {
    envelope = envelopeAsWritten(env, fields, names);
    try {
      if (!opts.flattenForms) applyEnvelope(out, envelope, stamped, warnings);
    } catch (e) {
      console.warn('Signature request fields not updated', e);
    }
    writeEnvelope(out, envelope);
  }
  try {
    // Signatures cover the original bytes; a rewritten file can't keep them.
    if (clearSignatures(out)) warnings.add('Digital signatures were removed because the document was rewritten. Sign it again if needed.');
  } catch (e) {
    console.warn('Could not clear signatures', e);
  }
  try {
    // A file with some of the pages keeps the bookmarks that point at them.
    await writeOutline(out, input, outPages);
  } catch (e) {
    console.warn('Bookmarks were not copied', e);
  }
  out.setTitle(input.meta.title || '');
  out.setAuthor(input.meta.author || '');
  out.setSubject(input.meta.subject || '');
  out.setKeywords(input.meta.keywords ? input.meta.keywords.split(/\s*[,;]\s*/).filter(Boolean) : []);
  out.setProducer('Folio PDF Editor');
  out.setCreator('Folio');
  out.setModificationDate(new Date());

  opts.onProgress?.('Saving…');
  await out.flush();
  detachStrayPages(out);
  collectGarbage(out);
  let reduced: ReduceStats | undefined;
  if (opts.reduce) {
    reduced = await reduceDocument(out, opts.reduce, opts.onProgress);
    collectGarbage(out);
    opts.onProgress?.('Saving…');
  }
  if (opts.userPassword || opts.ownerPassword) {
    out.encrypt({
      userPassword: opts.userPassword ?? '',
      ownerPassword: opts.ownerPassword || opts.userPassword || '',
      permissions: { printing: 'highResolution', modifying: false, copying: true, annotating: true, fillingForms: true },
    });
  }
  const bytes = await out.save({ useObjectStreams: opts.objectStreams ?? true });
  return { bytes, warnings: [...warnings], reduced, envelope };
}

/* ------------------------------------------------------------------ */
/* Signature requests                                                   */
/* ------------------------------------------------------------------ */

/** The envelope with the request fields designed in this save added under their names in the file. */
function envelopeAsWritten(env: Envelope, fields: FieldEntry[], names: Map<string, string>): Envelope {
  const designed: EnvelopeField[] = [];
  for (const { o } of fields) {
    const name = names.get(o.id);
    if (!o.signer || !name || designed.some((f) => f.name === name)) continue;
    const role = o.role ?? (o.kind === 'signature' ? 'signature' : o.kind === 'checkbox' ? 'checkbox' : 'text');
    designed.push({ name, signer: o.signer, role, required: !!o.required });
  }
  const taken = new Set(designed.map((f) => f.name));
  return { ...env, fields: [...env.fields.filter((f) => !taken.has(f.name)), ...designed] };
}

/**
 * Brings the request's fields up to date: a signed signature field gives way
 * to its stamp, and once a signer has finished, their date and name fields
 * are filled in and all their fields locked.
 */
function applyEnvelope(out: PDFDocument, env: Envelope, stamped: Set<string>, warnings: Set<string>) {
  const form = out.getForm();
  const font = form.getDefaultFont();
  for (const f of env.fields) {
    const field = form.getFieldMaybe(f.name);
    if (!field) continue;
    if (stamped.has(f.name) && (f.role === 'signature' || f.role === 'initials')) {
      form.removeField(field);
      continue;
    }
    const at = signedAt(env, f.signer);
    if (at === undefined) continue;
    if (field instanceof PDFTextField && !field.getText()) {
      const who = signerById(env, f.signer);
      if (f.role === 'date') field.setText(signingDate(at));
      else if (f.role === 'name' && who) field.setText(encodable(font, who.name, warnings));
    }
    field.enableReadOnly();
  }
}

/** A signature or initials placed in a request field, as a locked stamp annotation. */
async function addStamp(doc: PDFDocument, page: PDFPage, m: Matrix, o: ImageObj, res: Resources, signer: string) {
  const ctx = doc.context;
  const inv = invertMatrix(m);
  const pts = [applyMatrix(inv, o.x, o.y), applyMatrix(inv, o.x + o.w, o.y), applyMatrix(inv, o.x + o.w, o.y + o.h), applyMatrix(inv, o.x, o.y + o.h)];
  const xs = pts.map((p) => p.x);
  const ys = pts.map((p) => p.y);
  const bbox = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
  const img = await res.image(o.src);
  // The appearance's own space is user space (its box is the annotation's
  // rectangle), so the image goes where it is on the page, upright as shown.
  const ap = ctx.formXObject(
    [concatTransformationMatrix(...inv), concatTransformationMatrix(o.w, 0, 0, -o.h, o.x, o.y + o.h), drawObject('Im0')],
    { BBox: bbox, Resources: { XObject: { Im0: img.ref } } },
  );
  const dict = ctx.obj({
    Type: 'Annot',
    Subtype: 'Stamp',
    Rect: bbox,
    // Print, read-only, locked, locked contents.
    F: 4 | 64 | 128 | 512,
    P: page.ref,
    NM: PDFHexString.fromText(`${STAMP_PREFIX}${o.stamp!.field}`),
    T: PDFHexString.fromText(signer),
    Contents: PDFHexString.fromText(`Signed by ${signer}`),
    M: PDFString.fromDate(new Date()),
    CreationDate: PDFString.fromDate(new Date(o.created)),
    AP: { N: ctx.register(ap) },
  });
  page.node.addAnnot(ctx.register(dict));
}

export async function loadLib(bytes: Uint8Array, password?: string) {
  try {
    return await PDFDocument.load(bytes, { updateMetadata: false, ...(password !== undefined ? { password } : {}) });
  } catch (e) {
    if (password === undefined && /encrypt/i.test(String(e))) {
      return PDFDocument.load(bytes, { updateMetadata: false, password: '' });
    }
    throw e;
  }
}

/** Writes a page's crop box; with `remove`, the media box shrinks to it too. */
function setCrop(page: PDFPage, m: Matrix, c: CropBox) {
  const inv = invertMatrix(m);
  const a = applyMatrix(inv, c.x, c.y);
  const b = applyMatrix(inv, c.x + c.w, c.y + c.h);
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  const w = Math.abs(b.x - a.x);
  const h = Math.abs(b.y - a.y);
  page.setCropBox(x, y, w, h);
  if (c.remove) page.setMediaBox(x, y, w, h);
}

/** Paint order, matching the editor: whiteouts, shapes, text, stamps, redactions. */
function layer(o: Obj) {
  if (o.type === 'whiteout') return 0;
  if (o.type === 'redact') return 4;
  if (o.type === 'stamp') return 3;
  if (o.type === 'text') return 2;
  return 1;
}

/* ------------------------------------------------------------------ */
/* Resources: fonts, images, graphics states                           */
/* ------------------------------------------------------------------ */

/** Glyphs at their plain advances, as the editor shows them (no ligatures or contextual forms). */
const PLAIN_TEXT = { liga: false, clig: false, dlig: false, hlig: false, calt: false, kern: false };

type Fontkit = Parameters<PDFDocument['registerFontkit']>[0];

/** The six-letter tag PDF readers expect in front of a subset font's name. */
function subsetTag() {
  let tag = '';
  for (let i = 0; i < 6; i++) tag += String.fromCharCode(65 + Math.floor(Math.random() * 26));
  return tag;
}

class Resources {
  private fonts = new Map<string, Promise<PDFFont>>();
  private fontkit: Promise<void> | null = null;
  private fontKeys = new WeakMap<PDFPage, Map<PDFFont, PDFName>>();
  private images = new Map<string, Promise<PDFImage>>();
  /** Background-matched redaction fills, by object id. */
  readonly redactPatches = new Map<string, PDFImage>();
  constructor(
    private doc: PDFDocument,
    private warnings: Set<string>,
  ) {}

  /** A face embedded as a subset holding just the glyphs the file uses. */
  font(face: Face) {
    let f = this.fonts.get(face.id);
    if (!f) {
      f = (async () => {
        this.fontkit ??= import('@cantoo/fontkit').then((fk) => this.doc.registerFontkit(fk as unknown as Fontkit));
        await this.fontkit;
        return this.doc.embedFont(await faceBytes(face), { subset: true, features: PLAIN_TEXT, customName: `${subsetTag()}+${face.ps}` });
      })();
      this.fonts.set(face.id, f);
    }
    return f;
  }

  /** The page's resource name for a font, added on first use. */
  fontKey(page: PDFPage, font: PDFFont) {
    let keys = this.fontKeys.get(page);
    if (!keys) this.fontKeys.set(page, (keys = new Map()));
    let key = keys.get(font);
    if (!key) {
      key = page.node.newFontDictionary(font.name, font.ref);
      keys.set(font, key);
    }
    return key;
  }

  warn(text: string) {
    this.warnings.add(text);
  }

  image(src: string) {
    let img = this.images.get(src);
    if (!img) {
      const bytes = dataUrlBytes(src);
      img = /^data:image\/jpe?g/i.test(src) ? this.doc.embedJpg(bytes) : this.doc.embedPng(bytes);
      this.images.set(src, img);
    }
    return img;
  }

}

function dataUrlBytes(src: string) {
  const b64 = src.slice(src.indexOf(',') + 1);
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function gs(doc: PDFDocument, page: PDFPage, opacity: number, multiply = false) {
  const dict = doc.context.obj({
    Type: 'ExtGState',
    ca: opacity,
    CA: opacity,
    ...(multiply ? { BM: 'Multiply' } : {}),
  });
  return page.node.newExtGState('GS', dict);
}

const rgb = (hex: string) => hexToRgb(hex);

/* ------------------------------------------------------------------ */
/* Page content                                                        */
/* ------------------------------------------------------------------ */

const wrapped = new WeakSet<PDFPage>();

async function drawContent(doc: PDFDocument, page: PDFPage, m: Matrix, objs: Obj[], res: Resources, native: Set<string>) {
  if (!wrapped.has(page)) {
    // Isolate the existing content so its graphics state can't leak into ours.
    page.node.wrapContentStreams(doc.context.getPushGraphicsStateContentStream(), doc.context.getPopGraphicsStateContentStream());
    wrapped.add(page);
  }
  const ops: PDFOperator[] = [pushGraphicsState(), concatTransformationMatrix(...invertMatrix(m))];
  // Where the original couldn't be removed from the content, cover it instead.
  for (const o of objs) {
    if ((o.type !== 'text' && o.type !== 'image') || !o.cover || native.has(o.id)) continue;
    const c = o.cover;
    ops.push(setFillingRgbColor(...rgb(c.color)), rectangle(c.x, c.y, c.w, c.h), fill());
  }
  for (const o of objs) {
    ops.push(pushGraphicsState());
    if (o.opacity < 1) ops.push(setGraphicsState(gs(doc, page, o.opacity)));
    ops.push(...(await objectOps(page, o, res)));
    ops.push(popGraphicsState());
  }
  ops.push(popGraphicsState());
  page.pushOperators(...ops);
}

async function objectOps(page: PDFPage, o: Obj, res: Resources): Promise<PDFOperator[]> {
  const round = [setLineCap(LineCapStyle.Round), setLineJoin(LineJoinStyle.Round)];
  switch (o.type) {
    case 'rect':
    case 'ellipse': {
      const path = o.type === 'rect' ? [rectangle(o.x, o.y, o.w, o.h)] : ellipsePath(o.x + o.w / 2, o.y + o.h / 2, o.w / 2, o.h / 2);
      const ops: PDFOperator[] = [...path];
      if (o.fill) ops.unshift(setFillingRgbColor(...rgb(o.fill)));
      if (o.stroke) ops.unshift(setStrokingRgbColor(...rgb(o.stroke)), setLineWidth(o.width), setLineJoin(LineJoinStyle.Miter));
      ops.push(o.fill && o.stroke ? fillAndStroke() : o.fill ? fill() : stroke());
      return o.fill || o.stroke ? ops : [];
    }
    case 'line':
    case 'arrow': {
      const ops: PDFOperator[] = [setStrokingRgbColor(...rgb(o.stroke)), setLineWidth(o.width), ...round];
      let { x2, y2 } = o;
      if (o.type === 'arrow') {
        const head = arrowHead(o.x1, o.y1, o.x2, o.y2, o.width);
        x2 = head.base.x;
        y2 = head.base.y;
        ops.push(moveTo(o.x1, o.y1), lineTo(x2, y2), stroke());
        ops.push(setFillingRgbColor(...rgb(o.stroke)), moveTo(o.x2, o.y2), lineTo(head.l.x, head.l.y), lineTo(head.r.x, head.r.y), closePath(), fill());
        return ops;
      }
      ops.push(moveTo(o.x1, o.y1), lineTo(x2, y2), stroke());
      return ops;
    }
    case 'ink': {
      const ops: PDFOperator[] = [setStrokingRgbColor(...rgb(o.stroke)), setLineWidth(o.width), ...round];
      for (const s of o.strokes) ops.push(...smoothPath(s), stroke());
      return ops;
    }
    case 'redact': {
      const patch = o.match ? res.redactPatches.get(o.id) : undefined;
      if (patch) {
        const name = page.node.newXObject('Image', patch.ref);
        return [concatTransformationMatrix(o.w, 0, 0, -o.h, o.x, o.y + o.h), drawObject(name)];
      }
      return [setFillingRgbColor(...rgb(o.color)), rectangle(o.x, o.y, o.w, o.h), fill()];
    }
    case 'whiteout':
      return [setFillingRgbColor(...rgb(o.color)), rectangle(o.x, o.y, o.w, o.h), fill()];
    case 'image': {
      const img = await res.image(o.src);
      const name = page.node.newXObject('Image', img.ref);
      return [concatTransformationMatrix(o.w, 0, 0, -o.h, o.x, o.y + o.h), drawObject(name)];
    }
    case 'text': {
      const ops: PDFOperator[] = [];
      const chain = fontChain(o);
      const missing = uncovered(chain, o.text);
      if (missing.length) res.warn(`Some characters (${missing.slice(0, 6).join(' ')}) aren't in Folio's fonts and may show as boxes in the saved file.`);
      const box = measureText(o);
      if (o.rotate) {
        const cx = o.x + box.w / 2;
        const cy = o.y + box.h / 2;
        const r = (o.rotate * Math.PI) / 180;
        const cos = Math.cos(r);
        const sin = Math.sin(r);
        ops.push(concatTransformationMatrix(1, 0, 0, 1, cx, cy), concatTransformationMatrix(cos, sin, -sin, cos, 0, 0), concatTransformationMatrix(1, 0, 0, 1, -cx, -cy));
      }
      const lh = o.lineHeight ?? LINE_HEIGHT;
      ops.push(setFillingRgbColor(...rgb(o.color)), beginText());
      if (o.hscale && o.hscale !== 1) ops.push(setCharacterSqueeze(o.hscale * 100));
      const base = firstBaseline(o, lh);
      let current: PDFFont | null = null;
      for (const [i, line] of layoutText(o).entries()) {
        const text = line.text.replace(/\s+$/, '');
        if (!text) continue;
        ops.push(setTextMatrix(1, 0, 0, -1, o.x + TEXT_PAD, o.y + base + i * o.size * lh));
        // One text-showing operator per font run; each continues where the last ended.
        for (const run of visualRuns(chain, text)) {
          const font = await res.font(run.face);
          if (font !== current) ops.push(setFontAndSize(res.fontKey(page, font), o.size));
          current = font;
          ops.push(showText(font.encodeText(run.text)));
        }
      }
      ops.push(endText());
      return ops;
    }
    case 'highlight':
    case 'underline':
    case 'strike': {
      // Only reached when comments are flattened.
      const ops: PDFOperator[] = [setFillingRgbColor(...rgb(o.color))];
      for (const q of markupQuads(o)) ops.push(rectangle(q.x, q.y, q.w, q.h), fill());
      if (o.type === 'highlight') ops.unshift(setGraphicsState(gs(page.doc, page, Math.min(o.opacity, 0.45), true)));
      return ops;
    }
    case 'stamp': {
      // Only reached when comments are flattened.
      const name = page.node.newXObject('Stamp', await stampForm(page.doc, o, res));
      return [concatTransformationMatrix(...mul([1, 0, 0, -1, 0, stampInner(o).h], stampMatrix(o))), drawObject(name)];
    }
    case 'note':
    case 'field':
    case 'link':
    case 'existing':
      return [];
  }
}

/** A rectangle with rounded corners. */
function roundedRect(x: number, y: number, w: number, h: number, r: number): PDFOperator[] {
  const k = r * (1 - KAPPA);
  return [
    moveTo(x + r, y),
    lineTo(x + w - r, y),
    appendBezierCurve(x + w - k, y, x + w, y + k, x + w, y + r),
    lineTo(x + w, y + h - r),
    appendBezierCurve(x + w, y + h - k, x + w - k, y + h, x + w - r, y + h),
    lineTo(x + r, y + h),
    appendBezierCurve(x + k, y + h, x, y + h - k, x, y + h - r),
    lineTo(x, y + r),
    appendBezierCurve(x, y + k, x + k, y, x + r, y),
    closePath(),
  ];
}

/** A stamp drawn upright in its own box (origin bottom-left), as a form XObject; `matrix` turns it for a rotated page. */
async function stampForm(doc: PDFDocument, o: StampObj, res: Resources, matrix?: Matrix): Promise<PDFRef> {
  const box = stampInner(o);
  const ops: PDFOperator[] = [setGraphicsState(PDFName.of('GS0'))];
  const resources: Record<string, unknown> = {};
  if (o.src) {
    resources.XObject = { Im0: (await res.image(o.src)).ref };
    ops.push(concatTransformationMatrix(box.w, 0, 0, box.h, 0, 0), drawObject('Im0'));
  } else {
    const l = layoutStamp(o);
    const frame = roundedRect(l.stroke / 2, l.stroke / 2, Math.max(0, box.w - l.stroke), Math.max(0, box.h - l.stroke), l.radius);
    ops.push(
      setFillingRgbColor(...rgb(o.color)),
      setStrokingRgbColor(...rgb(o.color)),
      setLineWidth(l.stroke),
      pushGraphicsState(),
      setGraphicsState(PDFName.of('GS1')),
      ...frame,
      fill(),
      popGraphicsState(),
      ...frame,
      stroke(),
      beginText(),
    );
    const fonts = new Map<PDFFont, string>();
    for (const line of l.lines) {
      const chain = fontChain(line.style);
      const missing = uncovered(chain, line.text);
      if (missing.length) res.warn(`Some characters (${missing.slice(0, 6).join(' ')}) aren't in Folio's fonts and may show as boxes in the saved file.`);
      ops.push(setTextMatrix(1, 0, 0, 1, line.x, box.h - line.y));
      for (const run of visualRuns(chain, line.text)) {
        const font = await res.font(run.face);
        if (!fonts.has(font)) fonts.set(font, `F${fonts.size}`);
        ops.push(setFontAndSize(fonts.get(font)!, line.size), showText(font.encodeText(run.text)));
      }
    }
    ops.push(endText());
    resources.Font = Object.fromEntries([...fonts].map(([font, key]) => [key, font.ref]));
  }
  resources.ExtGState = {
    GS0: { Type: 'ExtGState', ca: o.opacity, CA: o.opacity },
    GS1: { Type: 'ExtGState', ca: o.opacity * STAMP_TINT },
  };
  const form = doc.context.formXObject(ops, { BBox: [0, 0, box.w, box.h], ...(matrix ? { Matrix: matrix } : {}), Resources: resources } as Parameters<typeof doc.context.formXObject>[1]);
  return doc.context.register(form);
}

const RTL = /[\p{Script=Hebrew}\p{Script=Arabic}\p{Script=Syriac}\p{Script=Thaana}\p{Script=Nko}]/u;
const LETTER = /\p{L}/u;
const DIGIT = /\p{Nd}/u;
const reverse = (s: string) => [...s].reverse().join('');

/**
 * A line's font runs in the order they appear, left to right. Right-to-left
 * words are drawn reversed (fontkit reverses runs in an RTL script; neutral
 * runs between them are reversed here); numbers inside them keep their order.
 * The line itself is taken as left-to-right, like the editor shows it.
 */
function visualRuns(chain: Face[], text: string) {
  const runs = (s: string) =>
    splitRuns(chain, s).map((r) => {
      // Joiners and variation selectors a font lacks would draw as boxes.
      let t = '';
      for (const ch of r.text) if (!ignorable(ch.codePointAt(0)!) || covers(r.face, ch.codePointAt(0)!)) t += ch;
      return { ...r, text: t };
    });
  if (!RTL.test(text)) return runs(text);
  const chars = [...text];
  const out: ReturnType<typeof runs> = [];
  for (let i = 0; i < chars.length; ) {
    let j = i;
    if (!RTL.test(chars[i])) {
      while (j < chars.length && !RTL.test(chars[j])) j++;
      out.push(...runs(chars.slice(i, j).join('')));
    } else {
      // From this RTL letter to the last RTL letter or digit before the next
      // left-to-right letter (numbers after RTL text belong to it).
      let end = i;
      for (j = i; j < chars.length && !(LETTER.test(chars[j]) && !RTL.test(chars[j])); j++) if (RTL.test(chars[j]) || DIGIT.test(chars[j])) end = j;
      j = end + 1;
      const parts = chars.slice(i, j).join('').match(/\p{Nd}+(?:[.,:]\p{Nd}+)*|\P{Nd}+/gu) ?? [];
      for (const part of parts.reverse()) {
        if (/^\p{Nd}/u.test(part)) out.push(...runs(part));
        else for (const r of runs(part).reverse()) out.push(RTL.test(r.text) ? r : { ...r, text: reverse(r.text) });
      }
    }
    i = j;
  }
  return out.filter((r) => r.text);
}

const KAPPA = 0.5522847498;

function ellipsePath(cx: number, cy: number, rx: number, ry: number): PDFOperator[] {
  const ox = rx * KAPPA;
  const oy = ry * KAPPA;
  return [
    moveTo(cx - rx, cy),
    appendBezierCurve(cx - rx, cy - oy, cx - ox, cy - ry, cx, cy - ry),
    appendBezierCurve(cx + ox, cy - ry, cx + rx, cy - oy, cx + rx, cy),
    appendBezierCurve(cx + rx, cy + oy, cx + ox, cy + ry, cx, cy + ry),
    appendBezierCurve(cx - ox, cy + ry, cx - rx, cy + oy, cx - rx, cy),
    closePath(),
  ];
}

/** Quadratic smoothing through stroke midpoints, emitted as cubic curves. */
function smoothPath(s: number[]): PDFOperator[] {
  const n = s.length / 2;
  if (n === 1) return [moveTo(s[0], s[1]), lineTo(s[0] + 0.01, s[1])];
  const ops: PDFOperator[] = [moveTo(s[0], s[1])];
  let px = s[0];
  let py = s[1];
  for (let i = 1; i < n - 1; i++) {
    const cx = s[i * 2];
    const cy = s[i * 2 + 1];
    const mx = (cx + s[i * 2 + 2]) / 2;
    const my = (cy + s[i * 2 + 3]) / 2;
    ops.push(appendBezierCurve(px + (2 / 3) * (cx - px), py + (2 / 3) * (cy - py), mx + (2 / 3) * (cx - mx), my + (2 / 3) * (cy - my), mx, my));
    px = mx;
    py = my;
  }
  ops.push(lineTo(s[(n - 1) * 2], s[(n - 1) * 2 + 1]));
  return ops;
}

/* ------------------------------------------------------------------ */
/* Edits to the page's own content                                      */
/* ------------------------------------------------------------------ */

function sameRect(a: Rect, b: Rect) {
  return Math.abs(a.x - b.x) < 0.05 && Math.abs(a.y - b.y) < 0.05 && Math.abs(a.w - b.w) < 0.05 && Math.abs(a.h - b.h) < 0.05;
}

function iou(a: Rect, b: Rect) {
  const o = overlap(a, b);
  return o / Math.max(1e-6, a.w * a.h + b.w * b.h - o);
}

/**
 * Removes replaced text, and moves or removes edited images, inside the page's
 * content stream. Returns the ids of objects fully handled this way; anything
 * else falls back to being covered.
 */
export function applyContentEdits(_doc: PDFDocument, page: PDFPage, m: Matrix, objs: Obj[]): Set<string> {
  const native = new Set<string>();
  const texts = objs.filter((o): o is TextObj => o.type === 'text' && !!o.cover);
  const erases = objs.filter((o): o is FillObj => o.type === 'whiteout' && !!o.erase);
  const moves = objs.filter((o): o is ImageObj => o.type === 'image' && !!o.orig);
  if (!texts.length && !erases.length && !moves.length) return native;
  const analysis = analyzePage(page);
  if (!analysis) return native;
  const { runs, images } = analysis;
  const edits = new ContentEdits(page);
  const runRects = runs.map((r) => ({ r, rect: quadRect(r.quad, m) }));
  const imageRects = images.map((im) => ({ im, rect: quadRect(im.quad, m) }));

  /** Silences every text run that lies (almost) entirely inside `area`. */
  const removeText = (area: Rect) => {
    let removed = 0;
    for (const { r, rect } of runRects) {
      const a = rect.w * rect.h;
      if (a <= 0 || overlap(rect, area) / a < 0.85) continue;
      if (!edits.has(r.node, r.index)) edits.set(r.node, r.index, silenceRun(r.node.ops[r.index], r));
      removed += a;
    }
    return removed;
  };

  for (const t of texts) {
    const c = t.cover!;
    if (removeText(c) >= 0.45 * c.w * c.h) native.add(t.id);
  }
  for (const e of erases) {
    if (e.erase === 'text') {
      if (removeText(e) > 0) native.add(e.id);
    } else {
      for (const { im, rect } of imageRects) {
        if (iou(rect, e) > 0.85) {
          edits.set(im.node, im.index, '');
          native.add(e.id);
        }
      }
    }
  }
  const used = new Set<ImageHit>();
  for (const o of moves) {
    let best: (typeof imageRects)[number] | null = null;
    let score = 0.85;
    for (const cand of imageRects) {
      const sc = iou(cand.rect, o.orig!);
      if (sc > score && !used.has(cand.im)) {
        score = sc;
        best = cand;
      }
    }
    if (!best) continue;
    used.add(best.im);
    native.add(o.id);
    if (sameRect(o, o.orig!)) continue;
    // Map the old spot onto the new one in page space, then express that as an
    // extra transform applied just before the image is drawn.
    const r0 = o.orig!;
    const sx = o.w / r0.w;
    const sy = o.h / r0.h;
    const pageMove: Matrix = [sx, 0, 0, sy, o.x - r0.x * sx, o.y - r0.y * sy];
    const userMove = mul(mul(m, pageMove), invertMatrix(m));
    const { node } = best.im;
    const range = isolateImage(best.im);
    const ctm = range.ctm;
    edits.set(node, range.start, wrapInTransform(node.bytes, node.ops[range.start], node.ops[range.end], mul(mul(ctm, userMove), invertMatrix(ctm))));
    for (let k = range.start + 1; k <= range.end; k++) edits.set(node, k, '');
    // Inside a form, the image may now reach past the form's box.
    edits.include(node, best.im.quad.map((p) => applyMatrix(userMove, p.x, p.y)));
  }
  if (edits.size) edits.commit();
  return native;
}

/* ------------------------------------------------------------------ */
/* Annotations                                                          */
/* ------------------------------------------------------------------ */

/** Objects always saved as annotations; shapes are when they have a comment, and other edits get a note. */
const ANNOTATIONS = new Set<Obj['type']>(['highlight', 'underline', 'strike', 'note', 'stamp']);

/** Writes an object as an annotation (a note next to it, if it's an edit of the page itself). */
async function addAnnotation(doc: PDFDocument, page: PDFPage, m: Matrix, o: Obj, res: Resources): Promise<PDFRef> {
  const ctx = doc.context;
  const inv = invertMatrix(m);
  const toPdf = (x: number, y: number) => applyMatrix(inv, x, y);
  const common = {
    Type: 'Annot',
    F: 4,
    P: page.ref,
    NM: PDFHexString.fromText(o.id),
    T: PDFHexString.fromText(o.author || 'Folio'),
    M: PDFString.fromDate(new Date()),
    CreationDate: PDFString.fromDate(new Date(o.created)),
    ...(o.comment ? { Contents: PDFHexString.fromText(o.comment) } : {}),
  };
  const add = (dict: PDFDict) => {
    const ref = ctx.register(dict);
    page.node.addAnnot(ref);
    return ref;
  };
  const rectAround = (x: number, y: number, w: number, h: number) => {
    const [a, b] = [toPdf(x, y), toPdf(x + w, y + h)];
    return [Math.min(a.x, b.x), Math.min(a.y, b.y), Math.max(a.x, b.x), Math.max(a.y, b.y)];
  };
  if (o.type === 'rect' || o.type === 'ellipse' || o.type === 'line' || o.type === 'arrow' || o.type === 'ink') {
    const b = objBounds(o);
    const pad = o.width + (o.type === 'arrow' ? Math.max(8, o.width * 4) / 2 : 1);
    const box = { x: b.x - pad, y: b.y - pad, w: b.w + pad * 2, h: b.h + pad * 2 };
    // The appearance is drawn in page space, as the shape would be on the page itself.
    const ap = ctx.formXObject([setGraphicsState(PDFName.of('GS0')), ...(await objectOps(page, o, res))], {
      BBox: [box.x, box.y, box.x + box.w, box.y + box.h],
      Matrix: inv,
      Resources: { ExtGState: { GS0: { Type: 'ExtGState', ca: o.opacity, CA: o.opacity } } },
    });
    const at = (x: number, y: number) => {
      const p = toPdf(x, y);
      return [p.x, p.y];
    };
    const own =
      'x1' in o
        ? { Subtype: 'Line', L: [...at(o.x1, o.y1), ...at(o.x2, o.y2)], ...(o.type === 'arrow' ? { LE: ['None', 'ClosedArrow'], IC: rgb(o.stroke), Subj: 'Arrow' } : { Subj: 'Line' }) }
        : 'strokes' in o
          ? { Subtype: 'Ink', InkList: o.strokes.map((s) => s.flatMap((_, i) => (i % 2 ? [] : at(s[i], s[i + 1])))), Subj: 'Drawing' }
          : { Subtype: o.type === 'rect' ? 'Square' : 'Circle', RD: [pad, pad, pad, pad], ...(o.fill ? { IC: rgb(o.fill) } : {}), Subj: o.type === 'rect' ? 'Rectangle' : 'Ellipse' };
    return add(
      ctx.obj({
        ...common,
        ...own,
        Rect: rectAround(box.x, box.y, box.w, box.h),
        C: o.stroke ? rgb(o.stroke) : [],
        CA: o.opacity,
        BS: { W: o.stroke ? o.width : 0, S: 'S' },
        AP: { N: ctx.register(ap) },
      }),
    );
  }
  if (o.type !== 'highlight' && o.type !== 'underline' && o.type !== 'strike' && o.type !== 'stamp') {
    const b = objBounds(o, measureText);
    let { x, y } = b;
    if (o.type !== 'note') {
      // Beside the edit, but on the page.
      const box = page.getCropBox();
      const seen = pageRect(m, [box.x, box.y, box.x + box.width, box.y + box.height]);
      x = Math.max(seen.x, Math.min(x + b.w + 2, seen.x + seen.w - NOTE_SIZE));
      y = Math.max(seen.y, Math.min(y, seen.y + seen.h - NOTE_SIZE));
    }
    const dict = ctx.obj({
      ...common,
      F: 28,
      Subtype: 'Text',
      Name: 'Comment',
      Rect: rectAround(x, y, NOTE_SIZE, NOTE_SIZE),
      C: rgb(o.type === 'note' ? o.color : '#fcc419'),
      Open: false,
      Subj: 'Note',
    });
    return add(dict);
  }
  if (o.type === 'stamp') {
    // Readers fit the turned appearance box to the rectangle, so only the turn matters here.
    const [ma, mb, mc, md] = mul(mul([1, 0, 0, -1, 0, 0], stampMatrix(o)), inv);
    const turned = Math.abs(mb) > 1e-6 || ma < 0;
    const dict = ctx.obj({
      ...common,
      Subtype: 'Stamp',
      Name: o.name,
      Rect: rectAround(o.x, o.y, o.w, o.h),
      C: rgb(o.color),
      CA: o.opacity,
      Subj: 'Stamp',
      // Without a comment, what the stamp says; other readers list and read this out.
      ...(o.comment || !stampWords(o) ? {} : { Contents: PDFHexString.fromText(stampWords(o)) }),
      AP: { N: await stampForm(doc, o, res, turned ? [ma, mb, mc, md, 0, 0] : undefined) },
    });
    return add(dict);
  }

  // QuadPoints follow the text orientation: upper-left, upper-right, lower-left, lower-right.
  const quadPoints: number[] = [];
  for (const r of o.rects) {
    for (const [x, y] of [
      [r.x, r.y],
      [r.x + r.w, r.y],
      [r.x, r.y + r.h],
      [r.x + r.w, r.y + r.h],
    ]) {
      const p = toPdf(x, y);
      quadPoints.push(p.x, p.y);
    }
  }
  const paint = markupQuads(o).map((q) => [toPdf(q.x, q.y), toPdf(q.x + q.w, q.y), toPdf(q.x + q.w, q.y + q.h), toPdf(q.x, q.y + q.h)]);
  const xs = [...paint.flat().map((p) => p.x), ...quadPoints.filter((_, i) => i % 2 === 0)];
  const ys = [...paint.flat().map((p) => p.y), ...quadPoints.filter((_, i) => i % 2 === 1)];
  const bbox = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
  const opacity = o.type === 'highlight' ? Math.min(o.opacity, 1) : o.opacity;
  const ops: PDFOperator[] = [setGraphicsState(PDFName.of('GS0')), setFillingRgbColor(...rgb(o.color))];
  for (const quad of paint) {
    ops.push(moveTo(quad[0].x, quad[0].y));
    for (const p of quad.slice(1)) ops.push(lineTo(p.x, p.y));
    ops.push(closePath(), fill());
  }
  const ap = ctx.formXObject(ops, {
    BBox: bbox,
    Resources: { ExtGState: { GS0: { Type: 'ExtGState', ca: opacity, CA: opacity, ...(o.type === 'highlight' ? { BM: 'Multiply' } : {}) } } },
  });
  const subtype = o.type === 'highlight' ? 'Highlight' : o.type === 'underline' ? 'Underline' : 'StrikeOut';
  const dict = ctx.obj({
    ...common,
    Subtype: subtype,
    Rect: bbox,
    QuadPoints: quadPoints,
    C: rgb(o.color),
    CA: opacity,
    Subj: subtype === 'StrikeOut' ? 'Strikethrough' : subtype,
    AP: { N: ctx.register(ap) },
  });
  return add(dict);
}

/* ------------------------------------------------------------------ */
/* Redaction                                                            */
/* ------------------------------------------------------------------ */

/**
 * A redacted page is replaced by a picture of itself with the redacted areas
 * painted black, so the hidden text and images no longer exist in the file.
 */
/** Renders a source page (with any Edit-mode changes applied) at the redaction resolution. */
async function renderForRedaction(src: SourceDoc, item: PageItem, objs: Obj[]) {
  let pg = await src.pdf.getPage(item.index + 1);
  let native = new Set<string>();
  const { getLive, pageLiveKeys } = await import('./live');
  if (pageLiveKeys(objs, new Set()).key) {
    try {
      const live = await getLive(src, item, objs, new Set());
      pg = live.page;
      native = live.native;
    } catch (e) {
      console.warn('Redaction: could not apply edits to the page first', e);
    }
  }
  const vp = pg.getViewport({ scale: REDACT_SCALE });
  const canvas = document.createElement('canvas');
  canvas.width = Math.ceil(vp.width);
  canvas.height = Math.ceil(vp.height);
  await pg.render({ canvas, viewport: vp, intent: 'print', annotationMode: AnnotationMode.ENABLE_STORAGE }).promise;
  return { canvas, native };
}

/** Background-matched fills for "Match background" redactions, sampled around each mark. */
async function matchPatches(out: PDFDocument, src: SourceDoc, item: PageItem, objs: Obj[], res: Resources, rendered?: HTMLCanvasElement) {
  const canvas = rendered ?? (await renderForRedaction(src, item, objs)).canvas;
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
  const S = REDACT_SCALE;
  for (const o of objs) {
    if (o.type !== 'redact' || !o.match) continue;
    fillMatchingBackground(ctx, o.x * S, o.y * S, o.w * S, o.h * S);
    const patch = document.createElement('canvas');
    patch.width = Math.max(1, Math.round(o.w * S));
    patch.height = Math.max(1, Math.round(o.h * S));
    patch.getContext('2d')!.drawImage(canvas, o.x * S, o.y * S, o.w * S, o.h * S, 0, 0, patch.width, patch.height);
    const bytes = await new Promise<Blob>((ok, no) => patch.toBlob((b) => (b ? ok(b) : no(new Error('patch failed'))), 'image/png'));
    res.redactPatches.set(o.id, await out.embedPng(new Uint8Array(await bytes.arrayBuffer())));
  }
  if (!rendered) canvas.width = canvas.height = 0;
}

/** Fallback: the whole page becomes an image with the marks painted in. */
async function rasterizeRedacted(out: PDFDocument, src: SourceDoc, item: PageItem, objs: Obj[], res: Resources) {
  // A page that also has Edit-mode changes is rasterized with them applied.
  let pg = await src.pdf.getPage(item.index + 1);
  let native = new Set<string>();
  const { getLive, pageLiveKeys } = await import('./live');
  if (pageLiveKeys(objs, new Set()).key) {
    try {
      const live = await getLive(src, item, objs, new Set());
      pg = live.page;
      native = live.native;
    } catch (e) {
      console.warn('Redaction: could not apply edits to the page first', e);
    }
  }
  const vp = pg.getViewport({ scale: REDACT_SCALE });
  const canvas = document.createElement('canvas');
  canvas.width = Math.ceil(vp.width);
  canvas.height = Math.ceil(vp.height);
  await pg.render({
    canvas,
    viewport: vp,
    intent: 'print',
    annotationMode: AnnotationMode.ENABLE_STORAGE,
  }).promise;
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
  const S = REDACT_SCALE;
  // Solid fills first, then background matches, which may sample next to a solid box.
  for (const o of objs) {
    if (o.type !== 'redact' || o.match) continue;
    ctx.fillStyle = o.color;
    ctx.fillRect(o.x * S, o.y * S, o.w * S, o.h * S);
  }
  // The same patches are drawn again on top, over anything placed in the boxes.
  await matchPatches(out, src, item, objs, res, canvas);
  const blob = await new Promise<Blob>((ok, no) => canvas.toBlob((b) => (b ? ok(b) : no(new Error('Rasterize failed'))), 'image/png'));
  canvas.width = canvas.height = 0;
  const img = await out.embedPng(new Uint8Array(await blob.arrayBuffer()));
  const page = out.addPage([item.w, item.h]);
  page.drawImage(img, { x: 0, y: 0, width: item.w, height: item.h });
  return { page, native };
}

/**
 * Gives a copied page its own list of content streams. pdf-lib copies each
 * object once, so a page used twice (or pages naming the same list) would share
 * it, and whatever is drawn on one would show on the others. The streams in it
 * are never changed, so those stay shared, as do the page's resources: they only
 * gain entries, under names not used yet.
 */
function ownContents(page: PDFPage) {
  const contents = page.node.Contents();
  if (contents instanceof PDFArray) page.node.set(PDFName.of('Contents'), contents.clone(page.doc.context));
}

/**
 * Points copied links at the pages they lead to in the new document. pdf-lib's
 * copyPages copies a link's target page along with the link, as a page outside
 * the document: the link then leads nowhere, and that copy keeps the page's
 * original content in the file, including anything redacted on the real page.
 * Links to pages that weren't saved lose their target.
 */
function relinkDestinations(out: PDFDocument, sources: Map<string, PDFDocument>, outPages: { item: PageItem; page: PDFPage; raster?: Set<string> }[]) {
  const target = new Map<string, PDFRef>();
  for (const { item, page } of outPages) if (!target.has(`${item.src}:${item.index}`)) target.set(`${item.src}:${item.index}`, page.ref);
  const indices = new Map<string, Map<string, number>>();
  for (const { item, page, raster } of outPages) {
    if (raster) continue;
    const lib = sources.get(item.src)!;
    let index = indices.get(item.src);
    if (!index) indices.set(item.src, (index = new Map(lib.getPages().map((p, i) => [p.ref.tag, i]))));
    const from = lib.getPage(item.index).node.Annots();
    const to = page.node.Annots();
    if (!from || !to) continue;
    // The copy's annotations are in the same order as the source's.
    for (let i = 0; i < Math.min(from.size(), to.size()); i++) {
      const src = lib.context.lookup(from.get(i));
      const dst = out.context.lookup(to.get(i));
      if (!(src instanceof PDFDict) || !(dst instanceof PDFDict)) continue;
      const retarget = (s: PDFObject | undefined, d: PDFObject | undefined, drop: () => void) => {
        const sa = s instanceof PDFRef ? lib.context.lookup(s) : s;
        const da = d instanceof PDFRef ? out.context.lookup(d) : d;
        if (!(sa instanceof PDFArray) || !(da instanceof PDFArray) || !sa.size()) return;
        const first = sa.get(0);
        const at = first instanceof PDFRef ? index.get(first.tag) : undefined;
        if (at === undefined) return;
        const ref = target.get(`${item.src}:${at}`);
        if (ref) da.set(0, ref);
        else drop();
      };
      retarget(src.get(PDFName.of('Dest')), dst.get(PDFName.of('Dest')), () => dst.delete(PDFName.of('Dest')));
      const sa = lib.context.lookup(src.get(PDFName.of('A')));
      const da = out.context.lookup(dst.get(PDFName.of('A')));
      if (sa instanceof PDFDict && da instanceof PDFDict) retarget(sa.get(PDFName.of('D')), da.get(PDFName.of('D')), () => dst.delete(PDFName.of('A')));
    }
  }
}

/** Drops link targets that point at pages being redacted. */
function scrubDestinations(doc: PDFDocument, page: PDFPage, refs: Set<string>) {
  const annots = page.node.Annots();
  if (!annots) return;
  const hits = (v: PDFObject | undefined) => {
    const arr = v instanceof PDFRef ? doc.context.lookup(v) : v;
    if (!(arr instanceof PDFArray) || !arr.size()) return false;
    const first = arr.get(0);
    return first instanceof PDFRef && refs.has(first.tag);
  };
  for (let i = 0; i < annots.size(); i++) {
    const a = doc.context.lookup(annots.get(i));
    if (!(a instanceof PDFDict)) continue;
    if (hits(a.get(PDFName.of('Dest')))) a.delete(PDFName.of('Dest'));
    const act = doc.context.lookup(a.get(PDFName.of('A')));
    if (act instanceof PDFDict && hits(act.get(PDFName.of('D')))) a.delete(PDFName.of('A'));
  }
}

/* ------------------------------------------------------------------ */
/* Forms                                                                */
/* ------------------------------------------------------------------ */

/** Points the new document's AcroForm at the widgets that came along with copied pages. */
function rebuildAcroForm(out: PDFDocument, pages: PDFPage[], sources: Map<string, PDFDocument>) {
  const ctx = out.context;
  const roots: PDFRef[] = [];
  const seen = new Set<string>();
  for (const page of pages) {
    const annots = page.node.Annots();
    if (!annots) continue;
    for (let i = 0; i < annots.size(); i++) {
      const first = annots.get(i);
      if (!(first instanceof PDFRef)) continue;
      let ref: PDFRef = first;
      const dict = ctx.lookup(ref);
      if (!(dict instanceof PDFDict) || dict.get(PDFName.of('Subtype'))?.toString() !== '/Widget') continue;
      let cur: PDFDict = dict;
      for (let guard = 0; guard < 32; guard++) {
        const parent = cur.get(PDFName.of('Parent'));
        if (!(parent instanceof PDFRef)) break;
        const pd = ctx.lookup(parent);
        if (!(pd instanceof PDFDict)) break;
        ref = parent;
        cur = pd;
      }
      if (!seen.has(ref.tag)) {
        seen.add(ref.tag);
        roots.push(ref);
      }
    }
  }
  if (!roots.length) return;
  const acro = ctx.obj({ Fields: roots });
  for (const src of sources.values()) {
    const srcAcro = src.catalog.lookupMaybe(PDFName.of('AcroForm'), PDFDict);
    if (!srcAcro) continue;
    const copier = PDFObjectCopier.for(src.context, ctx);
    for (const key of ['DA', 'DR', 'Q']) {
      const v = srcAcro.get(PDFName.of(key));
      if (v && !acro.has(PDFName.of(key))) acro.set(PDFName.of(key), copier.copy(v));
    }
    break;
  }
  const order = calculationOrder(ctx, roots, [...sources.values()]);
  if (order.length) acro.set(PDFName.of('CO'), ctx.obj(order));
  out.catalog.set(PDFName.of('AcroForm'), ctx.register(acro));
}

/** Every field below these, with its full name. */
function* fieldsBelow(ctx: PDFContext, refs: PDFObject[], prefix = '', depth = 0): Generator<{ name: string; ref: PDFRef; dict: PDFDict }> {
  for (const ref of refs) {
    const dict = ctx.lookup(ref);
    if (!(ref instanceof PDFRef) || !(dict instanceof PDFDict) || depth > 32) continue;
    const t = dict.lookup(PDFName.of('T'));
    // Kids without a name of their own are the field's widgets.
    if (!(t instanceof PDFString || t instanceof PDFHexString)) continue;
    const name = prefix ? `${prefix}.${t.decodeText()}` : t.decodeText();
    yield { name, ref, dict };
    const kids = dict.lookup(PDFName.of('Kids'));
    if (kids instanceof PDFArray) yield* fieldsBelow(ctx, kids.asArray(), name, depth + 1);
  }
}

/**
 * Acrobat only runs the calculations listed in the form's calculation order.
 * The new one follows the sources', by field name. A source without one lost it
 * (files saved by earlier versions of Folio did), so all its calculations count.
 */
function calculationOrder(ctx: PDFContext, roots: PDFRef[], sources: PDFDocument[]): PDFRef[] {
  const calculated = new Map<string, PDFRef[]>();
  for (const { name, ref, dict } of fieldsBelow(ctx, roots)) {
    const aa = dict.lookup(PDFName.of('AA'));
    if (aa instanceof PDFDict && aa.has(PDFName.of('C'))) calculated.set(name, [...(calculated.get(name) ?? []), ref]);
  }
  if (!calculated.size) return [];
  const names = new Set<string>();
  for (const src of sources) {
    const form = src.catalog.lookupMaybe(PDFName.of('AcroForm'), PDFDict);
    const fields = form?.lookup(PDFName.of('Fields'));
    if (!form || !(fields instanceof PDFArray)) continue;
    const all = [...fieldsBelow(src.context, fields.asArray())];
    const co = form.lookup(PDFName.of('CO'));
    if (co instanceof PDFArray && co.size()) {
      const byRef = new Map(all.map((f) => [f.ref.tag, f.name]));
      for (const ref of co.asArray()) if (ref instanceof PDFRef && byRef.has(ref.tag)) names.add(byRef.get(ref.tag)!);
    } else {
      const reads = all.map((f) => {
        const js = src.context.lookup((f.dict.lookup(PDFName.of('AA')) as PDFDict | undefined)?.lookup?.(PDFName.of('C')));
        const text = js instanceof PDFDict ? js.lookup(PDFName.of('JS')) : null;
        const p = text instanceof PDFString || text instanceof PDFHexString ? readCalc(text.decodeText()) : null;
        return [f.name, p ? inputsOf(p) : []] as [string, string[]];
      });
      const { order, circular } = calcOrder(new Map(reads));
      for (const n of [...order, ...circular]) names.add(n);
    }
  }
  return [...names].flatMap((n) => calculated.get(n) ?? []);
}

/* ------------------------------------------------------------------ */
/* Bookmarks                                                            */
/* ------------------------------------------------------------------ */

async function writeOutline(out: PDFDocument, input: ExportInput, outPages: { item: PageItem; page: PDFPage; m: Matrix }[]) {
  const tree = input.outline ?? (await sourceOutline(outlineSource(input.pages, input.docs), input.pages));
  const kept = pruneOutline(tree, new Set(outPages.map((p) => p.item.id)));
  if (!kept.length) return;
  const byItem = new Map(outPages.map((p) => [p.item.id, p]));
  const ctx = out.context;

  const build = (items: Bookmark[], parent: PDFRef): { first: PDFRef; last: PDFRef; count: number } | null => {
    const refs = items.map(() => ctx.nextRef());
    for (const [i, item] of items.entries()) {
      const dict = ctx.obj({ Title: PDFHexString.fromText(item.title || 'Untitled'), Parent: parent });
      if (i > 0) dict.set(PDFName.of('Prev'), refs[i - 1]);
      if (i < items.length - 1) dict.set(PDFName.of('Next'), refs[i + 1]);
      const t = item.target;
      if (t && 'url' in t) dict.set(PDFName.of('A'), ctx.obj({ S: 'URI', URI: PDFString.of(t.url) }));
      else if (t) {
        const to = byItem.get(t.page);
        if (to) dict.set(PDFName.of('Dest'), pageDest(out, to, t.y));
      }
      const flags = (item.italic ? 1 : 0) | (item.bold ? 2 : 0);
      if (flags) dict.set(PDFName.of('F'), PDFNumber.of(flags));
      if (item.items.length) {
        const kids = build(item.items, refs[i]);
        if (kids) {
          dict.set(PDFName.of('First'), kids.first);
          dict.set(PDFName.of('Last'), kids.last);
          dict.set(PDFName.of('Count'), PDFNumber.of(-kids.count));
        }
      }
      ctx.assign(refs[i], dict);
    }
    return refs.length ? { first: refs[0], last: refs[refs.length - 1], count: refs.length } : null;
  };

  const rootRef = ctx.nextRef();
  const top = build(kept, rootRef);
  if (!top) return;
  ctx.assign(rootRef, ctx.obj({ Type: 'Outlines', First: top.first, Last: top.last, Count: top.count }));
  out.catalog.set(PDFName.of('Outlines'), rootRef);
}

/* ------------------------------------------------------------------ */
/* Garbage collection                                                   */
/* ------------------------------------------------------------------ */

/**
 * Copying a page also copies the page each of its annotations names as its own
 * (/P), as a page outside the document. Left in, that second copy keeps the
 * page as it was before any edit, with the text that was redacted from it.
 */
function detachStrayPages(doc: PDFDocument) {
  const ctx = doc.context;
  const real = new Set(doc.getPages().map((p) => p.ref.tag));
  const P = PDFName.of('P');
  for (const [, o] of ctx.enumerateIndirectObjects()) {
    const p = o instanceof PDFDict ? o.get(P) : undefined;
    if (!(p instanceof PDFRef) || real.has(p.tag)) continue;
    const to = ctx.lookup(p);
    if (to instanceof PDFDict && to.get(PDFName.of('Type'))?.toString() === '/Page') (o as PDFDict).delete(P);
  }
}

/** Removes objects nothing references, e.g. leftovers pulled in by copying. */
function collectGarbage(doc: PDFDocument) {
  const ctx = doc.context;
  const seen = new Set<string>();
  const stack: PDFObject[] = [];
  const { Root, Info } = ctx.trailerInfo;
  if (Root) stack.push(Root);
  if (Info) stack.push(Info);
  while (stack.length) {
    const o = stack.pop()!;
    if (o instanceof PDFRef) {
      if (seen.has(o.tag)) continue;
      seen.add(o.tag);
      const v = ctx.lookup(o);
      if (v) stack.push(v);
    } else if (o instanceof PDFDict) {
      for (const [, v] of o.entries()) stack.push(v);
    } else if (o instanceof PDFArray) {
      for (const v of o.asArray()) stack.push(v);
    } else if (o instanceof PDFStream) {
      stack.push(o.dict);
    }
  }
  for (const [ref] of ctx.enumerateIndirectObjects()) if (!seen.has(ref.tag)) ctx.delete(ref);
}
