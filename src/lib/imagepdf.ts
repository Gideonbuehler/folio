/**
 * Images as PDF pages, one page per image (or per frame of a multi-page TIFF).
 *
 * JPEGs are embedded as they are, never recompressed, and turned the way their
 * EXIF orientation says. PNGs keep their exact pixels. TIFF fax and JPEG data
 * passes straight through (see tiff.ts). Everything else the browser can
 * decode (WebP, GIF, BMP, AVIF) is drawn once and stored losslessly, or as a
 * high-quality JPEG when the source was a lossy photo format anyway.
 */
import { zlibSync } from 'fflate';
import {
  clip,
  concatTransformationMatrix,
  drawObject,
  endPath,
  PDFHexString,
  popGraphicsState,
  pushGraphicsState,
  rectangle,
  type PDFDocument,
  type PDFPage,
  type PDFRef,
} from '@cantoo/pdf-lib';
import { isTiff, readTiff, type TiffFrame } from './tiff';
import { decodeImageNative, isDesktop } from './native';
import { PAPER, type PageSize } from './sources';

export interface ImagePageOptions {
  size: PageSize;
  /** Space around the image on paper sizes, in points. */
  margin: number;
}

/** Resolution assumed when an image doesn't state one. */
const DEFAULT_DPI = 96;
/** PDF page sides must lie between these, in points. */
const MAX_SIDE = 14400;
const MIN_SIDE = 3;

/** One embedded image, possibly in several pieces (TIFF strips or tiles). */
interface Prepared {
  /** Stored size in pixels, before orientation. */
  w: number;
  h: number;
  dpiX: number;
  dpiY: number;
  orientation: number;
  parts: { ref: PDFRef; x: number; y: number; w: number; h: number }[];
}

export class ImageError extends Error {}

/** Adds a page for each image in the file. Returns how many were added. */
export async function addImagePages(doc: PDFDocument, file: File, opts: ImagePageOptions): Promise<number> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const images = await prepare(doc, bytes, file);
  for (const img of images) drawPage(doc, img, opts);
  return images.length;
}

/* ------------------------------------------------------------------ */
/* Formats                                                              */
/* ------------------------------------------------------------------ */

type Format = 'jpeg' | 'png' | 'gif' | 'webp' | 'bmp' | 'tiff' | 'heic' | 'avif' | null;

function sniff(b: Uint8Array): Format {
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpeg';
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'png';
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return 'gif';
  if (b[0] === 0x42 && b[1] === 0x4d) return 'bmp';
  if (ascii(b, 0, 4) === 'RIFF' && ascii(b, 8, 4) === 'WEBP') return 'webp';
  if (isTiff(b)) return 'tiff';
  if (ascii(b, 4, 4) === 'ftyp') {
    const brands = ascii(b, 8, Math.min(64, b.length - 8));
    if (/avif|avis/.test(brands)) return 'avif';
    if (/heic|heix|heim|heis|hevc|hevx|mif1|msf1/.test(brands)) return 'heic';
  }
  return null;
}

const ascii = (b: Uint8Array, at: number, n: number) => String.fromCharCode(...b.subarray(at, at + n));

async function prepare(doc: PDFDocument, bytes: Uint8Array, file: File): Promise<Prepared[]> {
  const format = sniff(bytes);
  switch (format) {
    case 'jpeg': {
      const info = jpegInfo(bytes);
      try {
        const img = await doc.embedJpg(bytes);
        return [{ w: img.width, h: img.height, dpiX: info.dpiX, dpiY: info.dpiY, orientation: info.orientation, parts: [{ ref: img.ref, x: 0, y: 0, w: img.width, h: img.height }] }];
      } catch {
        // A JPEG the embedder can't parse: let the browser decode it instead.
        return [await viaBrowser(doc, bytes, 'image/jpeg', true)];
      }
    }
    case 'png': {
      const dpi = pngDpi(bytes);
      try {
        const img = await doc.embedPng(bytes);
        return [{ w: img.width, h: img.height, dpiX: dpi, dpiY: dpi, orientation: 1, parts: [{ ref: img.ref, x: 0, y: 0, w: img.width, h: img.height }] }];
      } catch {
        return [{ ...(await viaBrowser(doc, bytes, 'image/png', false)), dpiX: dpi, dpiY: dpi }];
      }
    }
    case 'tiff':
      return readTiff(bytes).map((f) => embedTiffFrame(doc, f));
    case 'webp':
      // Lossy WebP ("VP8 " without an alpha chunk) is a photo; lossless WebP is kept exact.
      return [await viaBrowser(doc, bytes, 'image/webp', ascii(bytes, 12, 4) === 'VP8 ')];
    case 'gif':
    case 'bmp':
      return [await viaBrowser(doc, bytes, `image/${format}`, false)];
    case 'avif':
      return [await viaBrowser(doc, bytes, 'image/avif', true)];
    case 'heic':
      return [await heic(doc, bytes)];
    default:
      throw new ImageError(`${file.name} isn’t an image Folio can read`);
  }
}

/** HEIC photos: decoded by the browser where it can (Safari), else by Windows in the desktop app. */
async function heic(doc: PDFDocument, bytes: Uint8Array): Promise<Prepared> {
  try {
    return await viaBrowser(doc, bytes, 'image/heic', true);
  } catch {
    if (!isDesktop) throw new ImageError('HEIC photos can be converted in the Folio desktop app. In the browser, save the photo as JPEG first.');
  }
  const { width, height, orientation, rgba } = await decodeImageNative(bytes, 'heic').catch((e) => {
    throw new ImageError(
      /codec|component|0x88982F50/i.test(String(e?.message ?? e))
        ? 'Windows can’t read HEIC photos on this computer. Install the HEIF Image Extensions from the Microsoft Store, or save the photo as JPEG first.'
        : String(e?.message ?? e),
    );
  });
  const pixels = new Uint8ClampedArray(rgba.byteLength);
  pixels.set(rgba);
  const img = await fromPixels(doc, new ImageData(pixels, width, height), true);
  return { ...img, orientation };
}

/** Decodes with the browser. Its decoders already apply EXIF orientation. */
async function viaBrowser(doc: PDFDocument, bytes: Uint8Array, type: string, lossy: boolean): Promise<Prepared> {
  let bmp: ImageBitmap;
  try {
    bmp = await createImageBitmap(new Blob([bytes as BlobPart], { type }));
  } catch {
    throw new ImageError('The image couldn’t be decoded');
  }
  const canvas = new OffscreenCanvas(bmp.width, bmp.height);
  const ctx = canvas.getContext('2d')!;
  ctx.drawImage(bmp, 0, 0);
  bmp.close();
  return fromPixels(doc, ctx.getImageData(0, 0, canvas.width, canvas.height), lossy);
}

/** Embeds decoded pixels: as JPEG for opaque photos from lossy formats, else losslessly. */
async function fromPixels(doc: PDFDocument, data: ImageData, lossy: boolean): Promise<Prepared> {
  const { width: w, height: h } = data;
  const px = data.data;
  let opaque = true;
  for (let i = 3; i < px.length; i += 4)
    if (px[i] !== 255) {
      opaque = false;
      break;
    }
  const base = { w, h, dpiX: 0, dpiY: 0, orientation: 1 };
  if (lossy && opaque) {
    const canvas = new OffscreenCanvas(w, h);
    canvas.getContext('2d')!.putImageData(data, 0, 0);
    const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.92 });
    const img = await doc.embedJpg(new Uint8Array(await blob.arrayBuffer()));
    return { ...base, parts: [{ ref: img.ref, x: 0, y: 0, w, h }] };
  }
  const rgb = new Uint8Array(w * h * 3);
  const alpha = opaque ? null : new Uint8Array(w * h);
  for (let i = 0, n = w * h; i < n; i++) {
    rgb[i * 3] = px[i * 4];
    rgb[i * 3 + 1] = px[i * 4 + 1];
    rgb[i * 3 + 2] = px[i * 4 + 2];
    if (alpha) alpha[i] = px[i * 4 + 3];
  }
  const smask = alpha ? imageStream(doc, alpha, { Width: w, Height: h, ColorSpace: 'DeviceGray', BitsPerComponent: 8 }) : null;
  const ref = imageStream(doc, rgb, { Width: w, Height: h, ColorSpace: 'DeviceRGB', BitsPerComponent: 8, ...(smask ? { SMask: smask } : {}) });
  return { ...base, parts: [{ ref, x: 0, y: 0, w, h }] };
}

/** An image XObject. `filter` names data that is already compressed; otherwise it is deflated here. */
function imageStream(doc: PDFDocument, data: Uint8Array, dict: Record<string, unknown>, filter?: string): PDFRef {
  const body = filter ? data : zlibSync(data, { level: 6 });
  const stream = doc.context.stream(body, { Type: 'XObject', Subtype: 'Image', ...dict, Filter: filter ?? 'FlateDecode' } as never);
  return doc.context.register(stream);
}

function embedTiffFrame(doc: PDFDocument, f: TiffFrame): Prepared {
  const base = { w: f.width, h: f.height, dpiX: f.dpiX, dpiY: f.dpiY, orientation: f.orientation };
  if (f.kind === 'ccitt') {
    const parts = f.chunks.map((c) => ({
      ref: imageStream(
        doc,
        c.data,
        {
          Width: c.w,
          Height: c.h,
          ColorSpace: 'DeviceGray',
          BitsPerComponent: 1,
          DecodeParms: { K: f.k, Columns: c.w, Rows: c.h, EncodedByteAlign: f.byteAlign, BlackIs1: false },
          ...(f.invert ? { Decode: [1, 0] } : {}),
        },
        'CCITTFaxDecode',
      ),
      x: c.x,
      y: c.y,
      w: c.w,
      h: c.h,
    }));
    return { ...base, parts };
  }
  if (f.kind === 'jpeg') {
    const parts = f.chunks.map((c) => {
      const info = jpegInfo(c.data);
      const w = info.width || c.w;
      const h = info.height || c.h;
      const space = info.components === 1 ? 'DeviceGray' : info.components === 4 ? 'DeviceCMYK' : 'DeviceRGB';
      const ref = imageStream(doc, c.data, { Width: w, Height: h, ColorSpace: space, BitsPerComponent: 8, DecodeParms: { ColorTransform: f.colorTransform } }, 'DCTDecode');
      return { ref, x: c.x, y: c.y, w, h };
    });
    return { ...base, parts };
  }
  const space =
    f.colorSpace === 'indexed'
      ? ['Indexed', 'DeviceRGB', f.palette!.length / 3 - 1, PDFHexString.of([...f.palette!].map((v) => v.toString(16).padStart(2, '0')).join(''))]
      : f.colorSpace === 'rgb'
        ? 'DeviceRGB'
        : f.colorSpace === 'cmyk'
          ? 'DeviceCMYK'
          : 'DeviceGray';
  const smask = f.alpha ? imageStream(doc, f.alpha, { Width: f.width, Height: f.height, ColorSpace: 'DeviceGray', BitsPerComponent: 8 }) : null;
  const ref = imageStream(doc, f.data, {
    Width: f.width,
    Height: f.height,
    ColorSpace: space,
    BitsPerComponent: f.bpc,
    ...(f.invert ? { Decode: [1, 0] } : {}),
    ...(smask ? { SMask: smask } : {}),
  });
  return { ...base, parts: [{ ref, x: 0, y: 0, w: f.width, h: f.height }] };
}

/* ------------------------------------------------------------------ */
/* JPEG and PNG headers                                                 */
/* ------------------------------------------------------------------ */

export interface JpegInfo {
  width: number;
  height: number;
  components: number;
  orientation: number;
  dpiX: number;
  dpiY: number;
}

export function jpegInfo(b: Uint8Array): JpegInfo {
  const info: JpegInfo = { width: 0, height: 0, components: 3, orientation: 1, dpiX: 0, dpiY: 0 };
  let exifDpi: [number, number] = [0, 0];
  let i = 2;
  while (i + 4 <= b.length) {
    if (b[i] !== 0xff) {
      i++;
      continue;
    }
    const marker = b[i + 1];
    if (marker === 0xff) {
      i++;
      continue;
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      i += 2;
      continue;
    }
    if (marker === 0xd9 || marker === 0xda) break;
    const len = (b[i + 2] << 8) | b[i + 3];
    const seg = i + 4;
    if (marker === 0xe0 && ascii(b, seg, 5) === 'JFIF\0') {
      const units = b[seg + 7];
      const x = (b[seg + 8] << 8) | b[seg + 9];
      const y = (b[seg + 10] << 8) | b[seg + 11];
      if (units === 1 || units === 2) {
        const k = units === 2 ? 2.54 : 1;
        info.dpiX = x * k;
        info.dpiY = y * k;
      }
    } else if (marker === 0xe1 && ascii(b, seg, 6) === 'Exif\0\0') {
      const exif = readExif(b.subarray(seg + 6, i + 2 + len));
      info.orientation = exif.orientation;
      exifDpi = [exif.dpiX, exif.dpiY];
    } else if ((marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) && !info.width) {
      info.height = (b[seg + 1] << 8) | b[seg + 2];
      info.width = (b[seg + 3] << 8) | b[seg + 4];
      info.components = b[seg + 5];
    }
    i += 2 + len;
  }
  if (!info.dpiX && exifDpi[0]) [info.dpiX, info.dpiY] = exifDpi;
  return info;
}

/** Orientation and resolution from an EXIF block (a little TIFF file). */
function readExif(t: Uint8Array): { orientation: number; dpiX: number; dpiY: number } {
  const out = { orientation: 1, dpiX: 0, dpiY: 0 };
  if (t.length < 8) return out;
  const dv = new DataView(t.buffer, t.byteOffset, t.byteLength);
  const le = t[0] === 0x49;
  const ifd = dv.getUint32(4, le);
  if (ifd + 2 > t.length) return out;
  const n = dv.getUint16(ifd, le);
  let unit = 2;
  const rational = (e: number) => {
    const off = dv.getUint32(e + 8, le);
    return off + 8 <= t.length ? dv.getUint32(off, le) / (dv.getUint32(off + 4, le) || 1) : 0;
  };
  for (let k = 0; k < n; k++) {
    const e = ifd + 2 + k * 12;
    if (e + 12 > t.length) break;
    const tag = dv.getUint16(e, le);
    if (tag === 0x0112) out.orientation = Math.min(8, Math.max(1, dv.getUint16(e + 8, le)));
    else if (tag === 0x011a) out.dpiX = rational(e);
    else if (tag === 0x011b) out.dpiY = rational(e);
    else if (tag === 0x0128) unit = dv.getUint16(e + 8, le);
  }
  const k = unit === 3 ? 2.54 : unit === 2 ? 1 : 0;
  const y = (out.dpiY || out.dpiX) * k;
  out.dpiX *= k;
  out.dpiY = y;
  return out;
}

function pngDpi(b: Uint8Array): number {
  let i = 8;
  while (i + 12 <= b.length) {
    const len = ((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0;
    const type = ascii(b, i + 4, 4);
    if (type === 'pHYs' && b[i + 16] === 1) {
      const ppm = ((b[i + 8] << 24) | (b[i + 9] << 16) | (b[i + 10] << 8) | b[i + 11]) >>> 0;
      return ppm * 0.0254;
    }
    if (type === 'IDAT' || type === 'IEND') break;
    i += 12 + len;
  }
  return 0;
}

/* ------------------------------------------------------------------ */
/* Placing                                                              */
/* ------------------------------------------------------------------ */

/** Where each stored corner (top-left, top-right, bottom-left) ends up for an EXIF orientation, in a unit square with y up. */
const CORNERS: Record<number, [number, number][]> = {
  1: [[0, 1], [1, 1], [0, 0]],
  2: [[1, 1], [0, 1], [1, 0]],
  3: [[1, 0], [0, 0], [1, 1]],
  4: [[0, 0], [1, 0], [0, 1]],
  5: [[0, 1], [0, 0], [1, 1]],
  6: [[1, 1], [1, 0], [0, 1]],
  7: [[1, 0], [1, 1], [0, 0]],
  8: [[0, 0], [0, 1], [1, 0]],
};

const sane = (dpi: number) => (dpi >= 50 && dpi <= 4800 ? dpi : 0);

function drawPage(doc: PDFDocument, img: Prepared, opts: ImagePageOptions) {
  const turned = img.orientation >= 5;
  const dw = turned ? img.h : img.w;
  const dh = turned ? img.w : img.h;
  const dpiX = sane(turned ? img.dpiY : img.dpiX) || sane(turned ? img.dpiX : img.dpiY) || DEFAULT_DPI;
  const dpiY = sane(turned ? img.dpiX : img.dpiY) || dpiX;

  let pageW: number;
  let pageH: number;
  let rect: { x: number; y: number; w: number; h: number };
  if (opts.size === 'fit') {
    pageW = (dw * 72) / dpiX;
    pageH = (dh * 72) / dpiY;
    const shrink = Math.min(1, MAX_SIDE / pageW, MAX_SIDE / pageH);
    pageW = Math.max(MIN_SIDE, pageW * shrink);
    pageH = Math.max(MIN_SIDE, pageH * shrink);
    rect = { x: 0, y: 0, w: pageW, h: pageH };
  } else {
    const [a, b] = PAPER[opts.size];
    // The page turns to match the image.
    [pageW, pageH] = dw > dh ? [b, a] : [a, b];
    const m = Math.min(opts.margin, pageW / 4, pageH / 4);
    const aw = pageW - 2 * m;
    const ah = pageH - 2 * m;
    const ratio = (dw / dpiX) / (dh / dpiY);
    let w = aw;
    let h = w / ratio;
    if (h > ah) {
      h = ah;
      w = h * ratio;
    }
    rect = { x: (pageW - w) / 2, y: (pageH - h) / 2, w, h };
  }

  const page = doc.addPage([pageW, pageH]);
  drawImage(page, img, rect);
}

function drawImage(page: PDFPage, img: Prepared, r: { x: number; y: number; w: number; h: number }) {
  const [tl, tr, bl] = CORNERS[img.orientation] ?? CORNERS[1];
  const ops = [
    pushGraphicsState(),
    // Unit square of the stored image -> its place on the page, turned as EXIF says.
    concatTransformationMatrix((tr[0] - tl[0]) * r.w, (tr[1] - tl[1]) * r.h, (tl[0] - bl[0]) * r.w, (tl[1] - bl[1]) * r.h, r.x + bl[0] * r.w, r.y + bl[1] * r.h),
  ];
  if (img.parts.length > 1) ops.push(rectangle(0, 0, 1, 1), clip(), endPath());
  for (const p of img.parts) {
    const name = page.node.newXObject('Im', p.ref);
    ops.push(pushGraphicsState(), concatTransformationMatrix(p.w / img.w, 0, 0, p.h / img.h, p.x / img.w, 1 - (p.y + p.h) / img.h), drawObject(name), popGraphicsState());
  }
  ops.push(popGraphicsState());
  page.pushOperators(...ops);
}
