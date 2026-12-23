/**
 * Runs the app's PDF code in Node. The few browser APIs it needs are backed
 * by @napi-rs/canvas (Skia, the same engine Chrome and WebView2 draw with):
 * canvases for text measurement and image redaction, FontFace for the bundled
 * fonts, and fetch for files under public/. pdf.js runs its worker on the
 * main thread.
 */
import { readFile } from 'node:fs/promises';
import { createCanvas, GlobalFonts, ImageData, loadImage, type Canvas } from '@napi-rs/canvas';
import * as pdfjsWorker from 'pdfjs-dist/legacy/build/pdf.worker.mjs';

const g = globalThis as Record<string, unknown>;

g.pdfjsWorker = pdfjsWorker;

type Element = Canvas & { toBlob(cb: (b: Blob | null) => void, type?: string, quality?: number): void };

/** A canvas with the DOM methods the app calls. */
function canvasElement(): Element {
  const c = createCanvas(300, 150) as Element;
  c.toBlob = (cb, type = 'image/png', quality) => {
    const bytes = type === 'image/jpeg' ? c.encodeSync('jpeg', Math.round((quality ?? 0.92) * 100)) : c.encodeSync('png');
    setTimeout(() => cb(new Blob([new Uint8Array(bytes)], { type })), 0);
  };
  return c;
}

g.document = {
  createElement(tag: string) {
    if (tag === 'canvas') return canvasElement();
    throw new Error(`document.createElement('${tag}') is not available in tests`);
  },
  fonts: { add() {} },
};
g.ImageData ??= ImageData;
g.createImageBitmap ??= async (blob: Blob) => {
  const img = await loadImage(Buffer.from(await blob.arrayBuffer()));
  return Object.assign(img, { close() {} });
};

/** Registers the face with Skia under its CSS family, so canvas text uses it. */
class FontFace {
  constructor(
    readonly family: string,
    private source: Uint8Array,
  ) {}
  async load() {
    if (!GlobalFonts.register(Buffer.from(this.source), this.family)) throw new Error(`Font ${this.family} was rejected`);
    return this;
  }
}
g.FontFace = FontFace;

// Paths without a scheme are files: BASE_URL is the public/ folder in tests (vitest.config.ts).
const realFetch = globalThis.fetch;
g.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  if (/^[a-z][a-z0-9+.-]+:\/\//i.test(url)) return realFetch(input, init);
  try {
    return new Response(new Uint8Array(await readFile(url)));
  } catch {
    return new Response(null, { status: 404 });
  }
};

const store = new Map<string, string>();
g.localStorage ??= {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, String(v)),
  removeItem: (k: string) => void store.delete(k),
  clear: () => store.clear(),
};
