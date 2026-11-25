/**
 * Reads TIFF images (one frame per page, as scanners write them) into what a
 * PDF image needs. Fax-compressed (CCITT G3/G4) and JPEG-compressed data is
 * passed through untouched, since PDF readers decode both; uncompressed,
 * PackBits, LZW and Deflate data is unpacked to samples.
 */
import { inflateSync, unzlibSync } from 'fflate';

export interface TiffChunk {
  /** Where the strip or tile sits in the frame, in pixels. */
  x: number;
  y: number;
  w: number;
  h: number;
  data: Uint8Array;
}

interface FrameBase {
  width: number;
  height: number;
  /** Pixels per inch; 0 when the file doesn't say. */
  dpiX: number;
  dpiY: number;
  /** EXIF-style orientation, 1 to 8. */
  orientation: number;
}

/** Fax data, one stream per strip or tile. `k` as in PDF's CCITTFaxDecode. */
export interface CcittFrame extends FrameBase {
  kind: 'ccitt';
  k: number;
  byteAlign: boolean;
  /** Bits come out inverted (BlackIsZero fax data). */
  invert: boolean;
  chunks: TiffChunk[];
}

/** Complete JPEG streams, one per strip or tile. */
export interface JpegFrame extends FrameBase {
  kind: 'jpeg';
  /** 0 when the data is RGB or CMYK as stored, 1 when it is YCbCr. */
  colorTransform: 0 | 1;
  chunks: TiffChunk[];
}

/** Decoded samples: rows padded to whole bytes, components interleaved. */
export interface RawFrame extends FrameBase {
  kind: 'raw';
  colorSpace: 'gray' | 'rgb' | 'cmyk' | 'indexed';
  bpc: 1 | 2 | 4 | 8;
  data: Uint8Array;
  /** 8-bit alpha, one byte per pixel. */
  alpha?: Uint8Array;
  /** Gray values run white to black (PDF Decode [1 0]). */
  invert?: boolean;
  /** RGB triples for 'indexed'. */
  palette?: Uint8Array;
}

export type TiffFrame = CcittFrame | JpegFrame | RawFrame;

export class TiffError extends Error {}

export const isTiff = (b: Uint8Array) => b.length > 8 && ((b[0] === 0x49 && b[1] === 0x49 && b[2] === 42 && b[3] === 0) || (b[0] === 0x4d && b[1] === 0x4d && b[2] === 0 && b[3] === 42));

const TYPE_SIZE = [0, 1, 1, 2, 4, 8, 1, 1, 2, 4, 8, 4, 8, 4];

type Tags = Map<number, number[]>;

function readIfds(b: Uint8Array): Tags[] {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const le = b[0] === 0x49;
  if ((le ? dv.getUint16(2, true) : dv.getUint16(2)) === 43) throw new TiffError('BigTIFF files are not supported');
  const u16 = (o: number) => dv.getUint16(o, le);
  const u32 = (o: number) => dv.getUint32(o, le);
  const out: Tags[] = [];
  const seen = new Set<number>();
  let off = u32(4);
  while (off && off + 2 <= b.length && !seen.has(off) && out.length < 2000) {
    seen.add(off);
    const n = u16(off);
    const tags: Tags = new Map();
    for (let i = 0; i < n; i++) {
      const e = off + 2 + i * 12;
      if (e + 12 > b.length) break;
      const tag = u16(e);
      const type = u16(e + 2);
      const count = u32(e + 4);
      const size = TYPE_SIZE[type] ?? 0;
      if (!size || count > 1e8) continue;
      let p = size * count <= 4 ? e + 8 : u32(e + 8);
      if (p + size * count > b.length) continue;
      const vals: number[] = [];
      for (let k = 0; k < count; k++, p += size) {
        switch (type) {
          case 1:
          case 2:
          case 7:
            vals.push(b[p]);
            break;
          case 6:
            vals.push(dv.getInt8(p));
            break;
          case 3:
            vals.push(u16(p));
            break;
          case 8:
            vals.push(dv.getInt16(p, le));
            break;
          case 4:
          case 13:
            vals.push(u32(p));
            break;
          case 9:
            vals.push(dv.getInt32(p, le));
            break;
          case 5:
            vals.push(u32(p) / (u32(p + 4) || 1));
            break;
          case 10:
            vals.push(dv.getInt32(p, le) / (dv.getInt32(p + 4, le) || 1));
            break;
          case 11:
            vals.push(dv.getFloat32(p, le));
            break;
          case 12:
            vals.push(dv.getFloat64(p, le));
            break;
        }
      }
      tags.set(tag, vals);
    }
    out.push(tags);
    const next = off + 2 + n * 12;
    off = next + 4 <= b.length ? u32(next) : 0;
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Decompression                                                        */
/* ------------------------------------------------------------------ */

function packBits(src: Uint8Array, expected: number): Uint8Array {
  const out = new Uint8Array(expected);
  let i = 0;
  let o = 0;
  while (i < src.length && o < expected) {
    const n = (src[i++] << 24) >> 24;
    if (n >= 0) {
      const len = Math.min(n + 1, expected - o, src.length - i);
      out.set(src.subarray(i, i + len), o);
      i += n + 1;
      o += len;
    } else if (n !== -128) {
      const len = Math.min(1 - n, expected - o);
      out.fill(src[i++], o, o + len);
      o += len;
    }
  }
  return out;
}

function lzw(src: Uint8Array, expected: number): Uint8Array {
  const out = new Uint8Array(expected);
  // The table as (prefix code, last byte, length); strings are rebuilt backwards.
  const prefix = new Int32Array(4096);
  const suffix = new Uint8Array(4096);
  const length = new Uint16Array(4096);
  for (let i = 0; i < 256; i++) {
    prefix[i] = -1;
    suffix[i] = i;
    length[i] = 1;
  }
  let next = 258;
  let width = 9;
  let bitPos = 0;
  let o = 0;
  let prev = -1;
  const totalBits = src.length * 8;
  const first = (code: number) => {
    while (prefix[code] >= 0) code = prefix[code];
    return suffix[code];
  };
  const emit = (code: number) => {
    const len = length[code];
    let p = o + len - 1;
    let c = code;
    while (c >= 0) {
      if (p < expected) out[p] = suffix[c];
      p--;
      c = prefix[c];
    }
    o += len;
  };
  while (bitPos + width <= totalBits && o < expected) {
    // Codes are packed most significant bit first.
    let code = 0;
    for (let k = 0; k < width; k++, bitPos++) code = (code << 1) | ((src[bitPos >> 3] >> (7 - (bitPos & 7))) & 1);
    if (code === 257) break;
    if (code === 256) {
      next = 258;
      width = 9;
      prev = -1;
      continue;
    }
    if (prev < 0) {
      if (code > 255) break;
      emit(code);
      prev = code;
      continue;
    }
    if (code < next) {
      emit(code);
      if (next < 4096) {
        prefix[next] = prev;
        suffix[next] = first(code);
        length[next] = length[prev] + 1;
        next++;
      }
    } else {
      if (next < 4096) {
        prefix[next] = prev;
        suffix[next] = first(prev);
        length[next] = length[prev] + 1;
        next++;
      }
      emit(next - 1);
    }
    prev = code;
    // "Early change": the width grows one code before the table fills.
    if (next + 1 >= 1 << width && width < 12) width++;
  }
  return out;
}

function inflate(src: Uint8Array): Uint8Array {
  try {
    return unzlibSync(src);
  } catch {
    return inflateSync(src);
  }
}

const REVERSE = new Uint8Array(256);
for (let i = 0; i < 256; i++) {
  let r = 0;
  for (let k = 0; k < 8; k++) r |= ((i >> k) & 1) << (7 - k);
  REVERSE[i] = r;
}
const reverseBits = (b: Uint8Array) => b.map((v) => REVERSE[v]);

/* ------------------------------------------------------------------ */
/* Frames                                                               */
/* ------------------------------------------------------------------ */

const one = (t: Tags, tag: number, dflt: number) => t.get(tag)?.[0] ?? dflt;

/** The frames of a TIFF file, skipping reduced-resolution previews. */
export function readTiff(bytes: Uint8Array): TiffFrame[] {
  const ifds = readIfds(bytes);
  const frames: TiffFrame[] = [];
  for (const t of ifds) {
    if (one(t, 254, 0) & 1) continue;
    if (!t.has(256) || !t.has(257)) continue;
    frames.push(readFrame(bytes, t));
  }
  if (!frames.length) throw new TiffError('The file has no images');
  return frames;
}

function readFrame(bytes: Uint8Array, t: Tags): TiffFrame {
  const width = one(t, 256, 0);
  const height = one(t, 257, 0);
  if (!width || !height) throw new TiffError('The image has no size');
  const compression = one(t, 259, 1);
  const photometric = one(t, 262, compression >= 2 && compression <= 4 ? 0 : 1);
  const spp = one(t, 277, 1);
  const bps = t.get(258)?.[0] ?? 1;
  const fillOrder = one(t, 266, 1);
  const planar = one(t, 284, 1);
  const unit = one(t, 296, 2);
  const toDpi = (v: number) => (unit === 3 ? v * 2.54 : unit === 2 ? v : 0);
  const base: FrameBase = {
    width,
    height,
    dpiX: toDpi(one(t, 282, 0)),
    dpiY: toDpi(one(t, 283, one(t, 282, 0))),
    orientation: Math.min(8, Math.max(1, one(t, 274, 1))),
  };

  // Strips or tiles, as rectangles of the frame.
  const tiled = t.has(322);
  const offsets = t.get(tiled ? 324 : 273) ?? [];
  const counts = t.get(tiled ? 325 : 279) ?? [];
  if (!offsets.length) throw new TiffError('The image has no data');
  const tw = tiled ? one(t, 322, width) : width;
  const th = tiled ? one(t, 323, height) : Math.min(one(t, 278, height), height);
  const across = Math.ceil(width / tw);
  const down = Math.ceil(height / th);
  const perPlane = across * down;
  const rects: { x: number; y: number; w: number; h: number; plane: number; data: Uint8Array }[] = [];
  for (let i = 0; i < offsets.length; i++) {
    const plane = Math.floor(i / perPlane);
    const k = i % perPlane;
    const x = (k % across) * tw;
    const y = Math.floor(k / across) * th;
    if (y >= height) continue;
    const start = offsets[i];
    const len = counts[i] ?? bytes.length - start;
    let data = bytes.subarray(start, Math.min(bytes.length, start + len));
    if (fillOrder === 2) data = reverseBits(data);
    rects.push({ x, y, w: tiled ? tw : width, h: tiled ? th : Math.min(th, height - y), plane, data });
  }

  if (compression === 2 || compression === 3 || compression === 4) {
    const t4 = one(t, 292, 0);
    return {
      ...base,
      kind: 'ccitt',
      k: compression === 4 ? -1 : compression === 3 && t4 & 1 ? 4 : 0,
      byteAlign: compression === 2 || (compression === 3 && !!(t4 & 4)),
      invert: photometric === 1,
      chunks: rects.map(({ x, y, w, h, data }) => ({ x, y, w, h, data })),
    };
  }

  if (compression === 7) {
    const tables = t.get(347);
    const chunks = rects.map(({ x, y, w, h, data }) => ({ x, y, w, h, data: tables ? mergeJpegTables(Uint8Array.from(tables), data) : data }));
    return { ...base, kind: 'jpeg', colorTransform: photometric === 6 ? 1 : 0, chunks };
  }
  if (compression === 6) throw new TiffError('This TIFF uses old-style JPEG compression, which Folio can’t read');

  const decode = (src: Uint8Array, expected: number) => {
    switch (compression) {
      case 1:
        // Undoing a predictor works in place; never on the file's own bytes.
        return predictor === 2 ? src.slice() : src;
      case 32773:
        return packBits(src, expected);
      case 5:
        return lzw(src, expected);
      case 8:
      case 32946:
        return inflate(src);
      default:
        throw new TiffError(`This TIFF uses a compression Folio can’t read (${compression})`);
    }
  };

  if (one(t, 339, 1) === 3) throw new TiffError('Floating-point TIFF images are not supported');
  if (![1, 2, 4, 8, 16].includes(bps)) throw new TiffError(`${bps}-bit TIFF images are not supported`);
  if (photometric === 6 || photometric === 8 || photometric > 8) throw new TiffError('This TIFF’s color format is not supported');

  const extra = t.get(338)?.length ?? 0;
  const colors = photometric === 2 ? 3 : photometric === 5 ? one(t, 332, 1) === 1 ? 4 : spp - extra : 1;
  const chunky = planar === 1;
  const samplesPerChunk = chunky ? spp : 1;
  const predictor = one(t, 317, 1);
  const le = bytes[0] === 0x49;

  // Unpack every chunk into planes of whole rows.
  const planes = chunky ? 1 : spp;
  const rowBytes = Math.ceil((width * samplesPerChunk * bps) / 8);
  const planesData = Array.from({ length: planes }, () => new Uint8Array(rowBytes * height));
  for (const r of rects) {
    if (r.plane >= planes) continue;
    const chunkRow = Math.ceil((r.w * samplesPerChunk * bps) / 8);
    const raw = decode(r.data, chunkRow * r.h);
    if (predictor === 2) undoPredictor(raw, r.w, r.h, samplesPerChunk, bps, chunkRow, le);
    else if (predictor === 3) throw new TiffError('Floating-point TIFF images are not supported');
    const dst = planesData[r.plane];
    const cw = Math.min(r.w, width - r.x);
    const copy = Math.ceil((cw * samplesPerChunk * bps) / 8);
    const xByte = (r.x * samplesPerChunk * bps) / 8;
    for (let row = 0; row < r.h && r.y + row < height; row++) {
      const s = row * chunkRow;
      if (s >= raw.length) break;
      dst.set(raw.subarray(s, Math.min(raw.length, s + copy)), (r.y + row) * rowBytes + xByte);
    }
  }

  // 16-bit samples become 8-bit (high byte); separate planes are interleaved.
  let data: Uint8Array;
  let depth = bps;
  if (chunky) data = planesData[0];
  else {
    if (bps < 8) throw new TiffError('This TIFF’s layout is not supported');
    const bytesPer = bps / 8;
    data = new Uint8Array(width * height * spp * bytesPer);
    for (let p = 0; p < spp; p++) {
      const src = planesData[p];
      for (let i = 0, n = width * height; i < n; i++) for (let b = 0; b < bytesPer; b++) data[(i * spp + p) * bytesPer + b] = src[i * bytesPer + b];
    }
  }
  if (depth === 16) {
    const out = new Uint8Array(data.length / 2);
    for (let i = 0; i < out.length; i++) out[i] = data[i * 2 + (le ? 1 : 0)];
    data = out;
    depth = 8;
  }

  // Alpha (or other extra samples) goes into its own buffer.
  let alpha: Uint8Array | undefined;
  if (spp > colors) {
    if (depth !== 8) throw new TiffError('This TIFF’s transparency is not supported');
    const n = width * height;
    const color = new Uint8Array(n * colors);
    const isAlpha = (t.get(338)?.[0] ?? 0) !== 0;
    if (isAlpha) alpha = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      for (let c = 0; c < colors; c++) color[i * colors + c] = data[i * spp + c];
      if (alpha) alpha[i] = data[i * spp + colors];
    }
    data = color;
    // Premultiplied alpha (ExtraSamples 1) is undone so the colors aren't darkened.
    if (alpha && t.get(338)?.[0] === 1) for (let i = 0; i < n; i++) if (alpha[i] && alpha[i] < 255) for (let c = 0; c < colors; c++) data[i * colors + c] = Math.min(255, Math.round((data[i * colors + c] * 255) / alpha[i]));
    if (alpha?.every((a) => a === 255)) alpha = undefined;
  }

  const bpc = depth as RawFrame['bpc'];
  if (photometric === 3) {
    const map = t.get(320);
    if (!map) throw new TiffError('The palette is missing');
    const n = 1 << bps;
    const palette = new Uint8Array(n * 3);
    for (let i = 0; i < n; i++) for (let c = 0; c < 3; c++) palette[i * 3 + c] = (map[c * n + i] ?? 0) >> 8;
    return { ...base, kind: 'raw', colorSpace: 'indexed', bpc, data, alpha, palette };
  }
  if (photometric === 2) return { ...base, kind: 'raw', colorSpace: 'rgb', bpc, data, alpha };
  if (photometric === 5) {
    if (colors !== 4) throw new TiffError('Only CMYK separations are supported');
    return { ...base, kind: 'raw', colorSpace: 'cmyk', bpc, data, alpha };
  }
  return { ...base, kind: 'raw', colorSpace: 'gray', bpc, data, alpha, invert: photometric === 0 };
}

function undoPredictor(raw: Uint8Array, w: number, h: number, spp: number, bps: number, rowBytes: number, le: boolean) {
  if (bps === 8) {
    for (let y = 0; y < h; y++) {
      const o = y * rowBytes;
      for (let i = spp; i < w * spp && o + i < raw.length; i++) raw[o + i] = (raw[o + i] + raw[o + i - spp]) & 0xff;
    }
  } else if (bps === 16) {
    const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    for (let y = 0; y < h; y++) {
      const o = y * rowBytes;
      for (let i = spp; i < w * spp && o + i * 2 + 1 < raw.length; i++) dv.setUint16(o + i * 2, (dv.getUint16(o + i * 2, le) + dv.getUint16(o + (i - spp) * 2, le)) & 0xffff, le);
    }
  }
}

/** A strip's JPEG stream with the shared tables (TIFF tag 347) put in front. */
function mergeJpegTables(tables: Uint8Array, strip: Uint8Array): Uint8Array {
  // tables: SOI ... EOI; strip: SOI ... EOI. Result: SOI + tables' segments + strip's segments.
  if (tables.length < 4 || strip.length < 2) return strip;
  const head = tables.subarray(2, tables[tables.length - 2] === 0xff && tables[tables.length - 1] === 0xd9 ? tables.length - 2 : tables.length);
  const out = new Uint8Array(2 + head.length + strip.length - 2);
  out[0] = 0xff;
  out[1] = 0xd8;
  out.set(head, 2);
  out.set(strip.subarray(2), 2 + head.length);
  return out;
}
