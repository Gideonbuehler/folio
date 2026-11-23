import type { PDFPageProxy } from 'pdfjs-dist';
import type { TextObj } from '../types';
import { firstBaseline, LINE_HEIGHT, normalizeSymbols, TEXT_PAD, textWidth, wrapWidth } from './fonts';
import { activeDocFont } from './fontdb';
import { docFontFor } from './docfonts';
import { lineFont, type Paragraph } from './pdfjs';

/**
 * Font, style and text a paragraph of page text is rewritten with. `text`
 * is what it will say (the original by default): the PDF's own font is kept
 * only if it can draw that.
 */
export function paragraphStyle(pdfPage: PDFPageProxy | null, docId: string, para: Paragraph, text?: string) {
  const first = para.lines[0];
  const f = pdfPage ? lineFont(pdfPage, first) : { font: 'sans' as const, metric: false, bold: false, italic: false };
  const original = normalizeSymbols(para.lines.length > 1 ? para.text : first.text);
  const style = { font: f.font, bold: f.bold, italic: f.italic, embedded: docFontFor(docId, first.fontName)?.id, text: text ?? original };
  const doc = activeDocFont(style);
  if (!doc) style.embedded = undefined;
  return { ...style, metric: f.metric || !!doc };
}

/** The text a paragraph shows when opened in Edit mode. */
export function paragraphText(para: Paragraph) {
  return normalizeSymbols(para.lines.length > 1 ? para.text : para.lines[0].text);
}

type Base = Pick<TextObj, 'id' | 'page' | 'created' | 'opacity' | 'author'>;

/**
 * Turns a paragraph of page text into a text object that replaces it: same
 * font (or the closest bundled match), size, color and column, with `cover`
 * marking the original to take out of the page. `colors` are the paragraph's
 * background and glyph colors, read from a render of the page. With `text`
 * the object says that instead, reflowed inside the original column.
 */
export function paragraphObject(pdfPage: PDFPageProxy | null, docId: string, para: Paragraph, colors: { fg: string; bg: string }, base: Base, text?: string): TextObj {
  const { metric, ...fs } = paragraphStyle(pdfPage, docId, para, text);
  const size = Math.round(para.size * 10) / 10;
  const pad = Math.max(0.6, size * 0.08);
  const cover = { x: para.x - pad, y: para.y - pad, w: para.w + pad * 2, h: para.h + pad * 2 };
  const multi = para.lines.length > 1;
  const lineHeight = multi ? Math.round(Math.min(2.2, Math.max(0.9, para.lineHeight)) * 1000) / 1000 : LINE_HEIGHT;
  const style = { ...fs, size };
  const lines = para.lines.map((l) => normalizeSymbols(l.text.trim()));
  // Squeeze or stretch a substitute font so lines keep their original length.
  // Metric-compatible fonts (and the document's own) have the original widths.
  let hscale = 1;
  if (!metric) {
    const natural = lines.reduce((t, l) => t + textWidth(style, l), 0);
    const actual = para.lines.reduce((t, l) => t + l.w, 0);
    hscale = natural > 0 ? actual / natural : 1;
    hscale = Math.abs(hscale - 1) < 0.03 ? 1 : Math.round(Math.min(1.25, Math.max(0.75, hscale)) * 1000) / 1000;
  }
  const scaled = { ...style, hscale: hscale === 1 ? undefined : hscale };
  return {
    ...base,
    type: 'text',
    x: para.x - TEXT_PAD,
    y: para.baseline - firstBaseline(style, lineHeight),
    ...scaled,
    color: colors.fg,
    lineHeight,
    // Multi-line paragraphs reflow inside their original column, breaking where the original did.
    width: multi ? wrapWidth({ ...scaled, text: paragraphText(para) }, lines, para.w + size * 0.6) : undefined,
    cover: { ...cover, color: colors.bg },
  };
}
