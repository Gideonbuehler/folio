/**
 * Plain text and Markdown laid out as PDF pages, set in the bundled fonts
 * (Liberation Sans and Mono, falling back to Noto and the CJK font for
 * characters those lack, as everywhere else in Folio).
 *
 * Markdown covers what notes and READMEs use: headings, paragraphs, bold,
 * italic, strikethrough, code, links (kept clickable), block quotes, nested
 * and numbered lists with task boxes, rules, fenced code and pipe tables.
 */
import { PDFString, rgb, type PDFDocument, type PDFFont, type PDFPage, type RGB } from '@cantoo/pdf-lib';
import { bundledFace, faceBytes, splitRuns, type Face } from './fontdb';

type Fontkit = Parameters<PDFDocument['registerFontkit']>[0];

const PLAIN_TEXT = { liga: false, clig: false, dlig: false, hlig: false, calt: false, kern: false };

export interface TextPageOptions {
  markdown: boolean;
  /** Page size in points. */
  paper: [number, number];
}

/* ------------------------------------------------------------------ */
/* Styles and spans                                                     */
/* ------------------------------------------------------------------ */

interface Style {
  bold?: boolean;
  italic?: boolean;
  mono?: boolean;
  strike?: boolean;
  link?: string;
  color?: RGB;
}

export interface Span extends Style {
  text: string;
}

export const INK = rgb(0.13, 0.13, 0.15);
export const MUTED = rgb(0.38, 0.4, 0.44);
const LINK = rgb(0.06, 0.36, 0.78);
const RULE = rgb(0.82, 0.83, 0.86);
const CODE_BG = rgb(0.95, 0.955, 0.965);

/* ------------------------------------------------------------------ */
/* Blocks                                                               */
/* ------------------------------------------------------------------ */

export type Block =
  | { kind: 'para'; spans: Span[]; size: number; before: number; after: number; indent: number; quote: number; marker?: string; keepSpaces?: boolean; heading?: number }
  | { kind: 'code'; lines: string[]; indent: number; quote: number }
  | { kind: 'rule'; indent: number; quote: number }
  | { kind: 'table'; head: Span[][]; rows: Span[][][]; align: ('left' | 'center' | 'right')[]; indent: number; quote: number }
  | { kind: 'page' };

const BODY = 11;
const HEADING_SIZE = [0, 22, 17, 14, 12.5, 11.5, 11];
const LIST_INDENT = 20;
const QUOTE_INDENT = 16;

/** Plain text: monospaced, spaces kept, tabs every 8 columns, form feeds start a new page. */
function plainBlocks(text: string): Block[] {
  const blocks: Block[] = [];
  for (const [n, page] of text.split('\f').entries()) {
    if (n) blocks.push({ kind: 'page' });
    for (const line of page.split('\n')) {
      let col = 0;
      let out = '';
      for (const ch of line) {
        if (ch === '\t') {
          const pad = 8 - (col % 8);
          out += ' '.repeat(pad);
          col += pad;
        } else {
          out += ch;
          col++;
        }
      }
      blocks.push({ kind: 'para', spans: [{ text: out, mono: true }], size: 10, before: 0, after: 0, indent: 0, quote: 0, keepSpaces: true });
    }
  }
  return blocks;
}

const FENCE = /^ {0,3}(`{3,}|~{3,})\s*([^`]*)$/;
const ATX = /^ {0,3}(#{1,6})(?:\s+(.*?))?(?:\s+#+)?\s*$/;
const RULE_LINE = /^ {0,3}([-*_])(?:\s*\1){2,}\s*$/;
const QUOTE = /^ {0,3}>\s?(.*)$/;
const ITEM = /^(\s*)([-*+]|\d{1,9}[.)])(\s+(.*))?$/;
const TABLE_SEP = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;

function markdownBlocks(text: string, quote = 0): Block[] {
  const lines = text.split('\n');
  const blocks: Block[] = [];
  let para: string[] = [];
  /** Open list levels: the column each level's items start at. */
  let listIndents: number[] = [];
  const counters: number[] = [];
  let itemIndent = -1;
  /** Whether the outermost open list is numbered. */
  let topOrdered = false;
  let item: { marker: string; level: number; lines: string[] } | null = null;

  const flushPara = () => {
    if (!para.length) return;
    blocks.push({ kind: 'para', spans: inline(joinLines(para)), size: BODY, before: 0, after: 8, indent: 0, quote });
    para = [];
  };
  const flushItem = () => {
    if (!item) return;
    const indent = (item.level + 1) * LIST_INDENT;
    blocks.push({ kind: 'para', spans: inline(joinLines(item.lines)), size: BODY, before: 0, after: 3, indent, quote, marker: item.marker });
    item = null;
  };
  const endList = () => {
    flushItem();
    if (listIndents.length) {
      const last = blocks[blocks.length - 1];
      if (last?.kind === 'para') last.after = 8;
    }
    listIndents = [];
    counters.length = 0;
    itemIndent = -1;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) {
      flushPara();
      // A blank line inside a list keeps it open if the next line continues it: a deeper line,
      // a nested item, or another item of the same kind (bullets and numbers are separate lists).
      const next = lines.slice(i + 1).find((l) => l.trim());
      const nextItem = next === undefined ? null : ITEM.exec(next);
      const continues =
        next !== undefined && (nextItem ? indentOf(next) > (listIndents[0] ?? 0) + 1 || /\d/.test(nextItem[2]) === topOrdered : indentOf(next) > itemIndent);
      if (item && continues) {
        flushItem();
        continue;
      }
      endList();
      continue;
    }
    const fence = FENCE.exec(line);
    if (fence) {
      flushPara();
      endList();
      const close = new RegExp(`^ {0,3}${fence[1][0] === '`' ? '`' : '~'}{${fence[1].length},}\\s*$`);
      const body: string[] = [];
      for (i++; i < lines.length && !close.test(lines[i]); i++) body.push(lines[i]);
      blocks.push({ kind: 'code', lines: body, indent: 0, quote });
      continue;
    }
    const atx = ATX.exec(line);
    if (atx) {
      flushPara();
      endList();
      const level = atx[1].length;
      blocks.push({ kind: 'para', spans: inline(atx[2] ?? '', { bold: true }), size: HEADING_SIZE[level], before: level <= 2 ? 14 : 10, after: level <= 2 ? 6 : 4, indent: 0, quote, heading: level });
      if (level <= 2) blocks.push({ kind: 'rule', indent: 0, quote });
      continue;
    }
    // Setext headings: a paragraph underlined with === or ---.
    if (para.length && !item && /^ {0,3}(=+|-+)\s*$/.test(line)) {
      const level = line.trim()[0] === '=' ? 1 : 2;
      const textLine = joinLines(para);
      para = [];
      blocks.push({ kind: 'para', spans: inline(textLine, { bold: true }), size: HEADING_SIZE[level], before: 14, after: 6, indent: 0, quote, heading: level });
      blocks.push({ kind: 'rule', indent: 0, quote });
      continue;
    }
    if (RULE_LINE.test(line)) {
      flushPara();
      endList();
      blocks.push({ kind: 'rule', indent: 0, quote });
      continue;
    }
    if (QUOTE.test(line) && !item) {
      flushPara();
      endList();
      const inner: string[] = [];
      for (; i < lines.length && (QUOTE.test(lines[i]) || (lines[i].trim() && inner.length && !ITEM.test(lines[i]))); i++) inner.push(QUOTE.exec(lines[i])?.[1] ?? lines[i]);
      i--;
      blocks.push(...markdownBlocks(inner.join('\n'), quote + 1));
      continue;
    }
    // Pipe tables: a header row, a separator row, then rows.
    if (!item && line.includes('|') && i + 1 < lines.length && TABLE_SEP.test(lines[i + 1]) && lines[i + 1].includes('-')) {
      flushPara();
      endList();
      const head = cells(line);
      const align = cells(lines[i + 1]).map((c) => (c.startsWith(':') && c.endsWith(':') ? 'center' : c.endsWith(':') ? 'right' : 'left') as 'left' | 'center' | 'right');
      const rows: string[][] = [];
      for (i += 2; i < lines.length && lines[i].trim() && lines[i].includes('|'); i++) rows.push(cells(lines[i]));
      i--;
      const n = head.length;
      blocks.push({
        kind: 'table',
        head: head.map((c) => inline(c, { bold: true })),
        rows: rows.map((r) => Array.from({ length: n }, (_, k) => inline(r[k] ?? ''))),
        align: Array.from({ length: n }, (_, k) => align[k] ?? 'left'),
        indent: 0,
        quote,
      });
      continue;
    }
    const li = ITEM.exec(line);
    if (li && (li[3] || item || para.length === 0)) {
      flushPara();
      flushItem();
      const col = li[1].replace(/\t/g, '    ').length;
      const ordered = /\d/.test(li[2]);
      // Switching between bullets and numbers at the outer level starts a new list.
      if (listIndents.length && col <= listIndents[0] + 1 && ordered !== topOrdered) endList();
      if (!listIndents.length) topOrdered = ordered;
      while (listIndents.length && col < listIndents[listIndents.length - 1] - 1) listIndents.pop();
      if (!listIndents.length || col > listIndents[listIndents.length - 1] + 1) listIndents.push(col);
      const level = listIndents.length - 1;
      counters.length = level + 1;
      let marker: string;
      let content = li[4] ?? '';
      if (/\d/.test(li[2])) {
        const n = parseInt(li[2], 10);
        counters[level] = counters[level] === undefined ? n : counters[level] + 1;
        marker = `${counters[level]}.`;
      } else {
        counters[level] = undefined as unknown as number;
        marker = ['•', '◦', '▪'][level % 3];
      }
      const task = /^\[([ xX])\]\s+/.exec(content);
      if (task) {
        marker = task[1] === ' ' ? '☐' : '☑';
        content = content.slice(task[0].length);
      }
      itemIndent = col + li[2].length;
      item = { marker, level, lines: [content] };
      continue;
    }
    if (item) {
      // A continuation line of the item; deeper code or quotes stay plain text here.
      item.lines.push(line.trim());
      continue;
    }
    if (!para.length && /^( {4}|\t)/.test(line)) {
      endList();
      const body: string[] = [];
      for (; i < lines.length && (/^( {4}|\t)/.test(lines[i]) || !lines[i].trim()); i++) body.push(lines[i].replace(/^( {4}|\t)/, ''));
      i--;
      while (body.length && !body[body.length - 1].trim()) body.pop();
      blocks.push({ kind: 'code', lines: body, indent: 0, quote });
      continue;
    }
    para.push(line);
  }
  flushPara();
  endList();
  return blocks;
}

const indentOf = (line: string) => line.replace(/\t/g, '    ').search(/\S/);

/** Joins a paragraph's lines; a line ending in two spaces or a backslash breaks there. */
function joinLines(lines: string[]) {
  return lines
    .map((l, k) => {
      const last = k === lines.length - 1;
      if (!last && / {2,}$/.test(l)) return l.trim() + '\n';
      if (!last && /\\$/.test(l)) return l.trim().slice(0, -1) + '\n';
      return l.trim() + (last ? '' : ' ');
    })
    .join('');
}

function cells(line: string): string[] {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
  return s.split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));
}

/* ------------------------------------------------------------------ */
/* Inline Markdown                                                      */
/* ------------------------------------------------------------------ */

const PUNCT = /[!-/:-@[-`{-~]/;

function inline(src: string, base: Style = {}): Span[] {
  const out: Span[] = [];
  let buf = '';
  const push = (text: string, style: Style) => {
    if (!text) return;
    const last = out[out.length - 1];
    if (last && sameStyle(last, style)) last.text += text;
    else out.push({ ...style, text });
  };
  const flush = () => {
    push(buf, base);
    buf = '';
  };
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    const rest = src.slice(i);
    if (ch === '\\' && i + 1 < src.length && PUNCT.test(src[i + 1])) {
      buf += src[i + 1];
      i += 2;
      continue;
    }
    if (ch === '`') {
      const ticks = /^`+/.exec(rest)![0];
      const end = src.indexOf(ticks, i + ticks.length);
      if (end > 0) {
        flush();
        push(src.slice(i + ticks.length, end).replace(/^ (.*) $/, '$1'), { ...base, mono: true });
        i = end + ticks.length;
        continue;
      }
    }
    if (ch === '!' && src[i + 1] === '[') {
      const m = /^!\[([^\]]*)\]\([^)]*\)/.exec(rest);
      if (m) {
        flush();
        push(m[1] ? `[${m[1]}]` : '[image]', { ...base, italic: true, color: MUTED });
        i += m[0].length;
        continue;
      }
    }
    if (ch === '[') {
      const m = /^\[((?:[^[\]]|\[[^\]]*\])*)\]\(\s*<?([^)\s>]*)>?(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*\)/.exec(rest);
      if (m) {
        flush();
        for (const s of inline(m[1], { ...base, link: m[2], color: LINK })) push(s.text, s);
        i += m[0].length;
        continue;
      }
    }
    if (ch === '<') {
      const auto = /^<((?:https?|mailto):[^>\s]+)>/i.exec(rest);
      if (auto) {
        flush();
        push(auto[1].replace(/^mailto:/i, ''), { ...base, link: auto[1], color: LINK });
        i += auto[0].length;
        continue;
      }
      if (/^<br\s*\/?>/i.test(rest)) {
        buf += '\n';
        i += /^<br\s*\/?>/i.exec(rest)![0].length;
        continue;
      }
      const tag = /^<\/?[a-zA-Z][\w-]*(?:\s[^<>]*)?\/?>/.exec(rest);
      if (tag) {
        i += tag[0].length;
        continue;
      }
    }
    if ((ch === 'h' || ch === 'H') && (i === 0 || /[\s(]/.test(src[i - 1])) && !base.link) {
      const url = /^https?:\/\/[^\s<]*[^\s<.,:;"')\]!?]/i.exec(rest);
      if (url) {
        flush();
        push(url[0], { ...base, link: url[0], color: LINK });
        i += url[0].length;
        continue;
      }
    }
    if (ch === '*' || ch === '_' || ch === '~') {
      const run = new RegExp(`^\\${ch}+`).exec(rest)![0];
      const intraword = ch === '_' && i > 0 && /[\p{L}\p{N}]/u.test(src[i - 1]);
      const len = ch === '~' ? (run.length >= 2 ? 2 : 0) : Math.min(run.length, 3);
      if (len && !intraword && rest[len] && !/\s/.test(rest[len])) {
        const delim = ch.repeat(len);
        const end = findClose(src, i + len, delim, ch);
        if (end > 0) {
          flush();
          const style: Style =
            ch === '~' ? { ...base, strike: true } : len === 3 ? { ...base, bold: true, italic: true } : len === 2 ? { ...base, bold: true } : { ...base, italic: true };
          for (const s of inline(src.slice(i + len, end), style)) push(s.text, s);
          i = end + len;
          continue;
        }
      }
      buf += run;
      i += run.length;
      continue;
    }
    buf += ch;
    i++;
  }
  flush();
  return out;
}

function findClose(src: string, from: number, delim: string, ch: string) {
  for (let k = src.indexOf(delim, from); k > 0; k = src.indexOf(delim, k + 1)) {
    if (/\s/.test(src[k - 1])) continue;
    // The closing run must be exactly this long (or part of a longer run at its end).
    if (src[k + delim.length] === ch && delim.length < 3) {
      let e = k;
      while (src[e] === ch) e++;
      return e - delim.length;
    }
    if (ch === '_' && /[\p{L}\p{N}]/u.test(src[k + delim.length] ?? '')) continue;
    return k;
  }
  return -1;
}

const sameStyle = (a: Style, b: Style) => !!a.bold === !!b.bold && !!a.italic === !!b.italic && !!a.mono === !!b.mono && !!a.strike === !!b.strike && a.link === b.link && a.color === b.color;

/* ------------------------------------------------------------------ */
/* Fonts                                                                */
/* ------------------------------------------------------------------ */

class Fonts {
  private fonts = new Map<string, Promise<PDFFont>>();
  private ready = new Map<string, PDFFont>();
  private widths = new Map<string, number>();
  private fontkit: Promise<void> | null = null;
  constructor(private doc: PDFDocument) {}

  chain(s: Style): Face[] {
    const main = bundledFace(s.mono ? 'mono' : 'sans', !!s.bold, !!s.italic);
    return [main, bundledFace('noto', !!s.bold, !!s.italic), bundledFace('symbols', false, false), bundledFace('cjk', false, false)];
  }

  /** Embeds every face these spans need, so measuring and drawing can be synchronous. */
  async load(spans: Span[]) {
    const faces = new Set<Face>();
    for (const s of spans) {
      const chain = this.chain(s);
      faces.add(chain[0]);
      for (const line of s.text.split('\n')) for (const r of splitRuns(chain, line)) faces.add(r.face);
    }
    await Promise.all([...faces].map((f) => this.embed(f)));
  }

  private embed(face: Face) {
    let p = this.fonts.get(face.id);
    if (!p) {
      p = (async () => {
        this.fontkit ??= import('@cantoo/fontkit').then((fk) => this.doc.registerFontkit(fk as unknown as Fontkit));
        await this.fontkit;
        const font = await this.doc.embedFont(await faceBytes(face), { subset: true, features: PLAIN_TEXT });
        this.ready.set(face.id, font);
        return font;
      })();
      this.fonts.set(face.id, p);
    }
    return p;
  }

  font(face: Face) {
    return this.ready.get(face.id) ?? this.ready.get(bundledFace('sans', false, false).id)!;
  }

  runs(s: Style, text: string) {
    return splitRuns(this.chain(s), text);
  }

  width(s: Style, text: string, size: number) {
    const key = `${s.mono ? 'm' : 's'}${s.bold ? 'b' : ''}${s.italic ? 'i' : ''}|${size}|${text}`;
    let w = this.widths.get(key);
    if (w === undefined) {
      w = 0;
      for (const r of this.runs(s, text)) w += this.font(r.face).widthOfTextAtSize(r.text, size);
      this.widths.set(key, w);
    }
    return w;
  }
}

/* ------------------------------------------------------------------ */
/* Line breaking                                                        */
/* ------------------------------------------------------------------ */

interface Piece extends Style {
  text: string;
  width: number;
  space: boolean;
}

type Line = Piece[];

const CJK = '⺀-鿿가-힯豈-﫿＀-￯';
const TOKENS = new RegExp(`(\\n)|( +)|([${CJK}])|([^\\s${CJK}]+)`, 'gu');

function breakLines(fonts: Fonts, spans: Span[], size: number, maxWidth: number, keepSpaces = false): Line[] {
  const lines: Line[] = [[]];
  let width = 0;
  const newLine = () => {
    if (!keepSpaces) while (lines[lines.length - 1].length && lines[lines.length - 1][lines[lines.length - 1].length - 1].space) lines[lines.length - 1].pop();
    lines.push([]);
    width = 0;
  };
  for (const span of spans) {
    const text = keepSpaces ? span.text : span.text.replace(/[ \t\r]+/g, ' ');
    for (const m of text.matchAll(TOKENS)) {
      if (m[1]) {
        newLine();
        continue;
      }
      const tok = m[0];
      const space = !!m[2];
      const line = lines[lines.length - 1];
      if (space && !line.length && !keepSpaces) continue;
      let w = fonts.width(span, tok, size);
      if (!space && width + w > maxWidth && line.length) {
        newLine();
      }
      // A word wider than the line is split between characters.
      let rest = tok;
      while (!space && w > maxWidth && rest.length > 1) {
        let cut = 1;
        const chars = [...rest];
        while (cut < chars.length && width + fonts.width(span, chars.slice(0, cut + 1).join(''), size) <= maxWidth) cut++;
        const head = chars.slice(0, cut).join('');
        lines[lines.length - 1].push({ ...span, text: head, width: fonts.width(span, head, size), space: false });
        newLine();
        rest = chars.slice(cut).join('');
        w = fonts.width(span, rest, size);
      }
      if (space && keepSpaces && width + w > maxWidth) {
        newLine();
        continue;
      }
      lines[lines.length - 1].push({ ...span, text: rest, width: w, space });
      width += w;
    }
  }
  if (!keepSpaces) {
    const last = lines[lines.length - 1];
    while (last.length && last[last.length - 1].space) last.pop();
  }
  return lines;
}

/* ------------------------------------------------------------------ */
/* Pages                                                                */
/* ------------------------------------------------------------------ */

class Writer {
  page!: PDFPage;
  y = 0;
  pages = 0;
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly bottom: number;
  constructor(
    private doc: PDFDocument,
    private fonts: Fonts,
    private paper: [number, number],
    margin: number,
  ) {
    this.left = margin;
    this.right = paper[0] - margin;
    this.top = paper[1] - margin;
    this.bottom = margin;
    this.newPage();
  }

  newPage() {
    this.page = this.doc.addPage(this.paper);
    this.y = this.top;
    this.pages++;
  }

  /** Makes room for `h` points, starting a new page if needed (unless at the top already). */
  ensure(h: number) {
    if (this.y - h < this.bottom && this.y < this.top) this.newPage();
  }

  drawLine(line: Line, x: number, baseline: number, size: number) {
    // Neighbouring pieces in one style are drawn together.
    const groups: Piece[] = [];
    for (const p of line) {
      const last = groups[groups.length - 1];
      if (last && sameStyle(last, p)) {
        last.text += p.text;
        last.width += p.width;
      } else groups.push({ ...p });
    }
    for (const g of groups) {
      let cx = x;
      for (const r of this.fonts.runs(g, g.text)) {
        const font = this.fonts.font(r.face);
        const w = font.widthOfTextAtSize(r.text, size);
        if (r.text.trim()) this.page.drawText(r.text, { x: cx, y: baseline, size, font, color: g.color ?? INK });
        cx += w;
      }
      if (g.strike) this.page.drawLine({ start: { x, y: baseline + size * 0.3 }, end: { x: x + g.width, y: baseline + size * 0.3 }, thickness: size / 16, color: g.color ?? INK });
      if (g.link) {
        this.page.drawLine({ start: { x, y: baseline - size * 0.12 }, end: { x: x + g.width, y: baseline - size * 0.12 }, thickness: size / 18, color: LINK });
        this.link(g.link, x, baseline - size * 0.25, g.width, size * 1.15);
      }
      x += g.width;
    }
  }

  private link(url: string, x: number, y: number, w: number, h: number) {
    if (!/^(https?:|mailto:)/i.test(url)) return;
    const ctx = this.doc.context;
    const annot = ctx.obj({
      Type: 'Annot',
      Subtype: 'Link',
      Rect: [x, y, x + w, y + h],
      Border: [0, 0, 0],
      A: { Type: 'Action', S: 'URI', URI: PDFString.of(url) },
    });
    this.page.node.addAnnot(ctx.register(annot));
  }
}

function quoteBars(w: Writer, quote: number, yTop: number, yBottom: number) {
  for (let q = 0; q < quote; q++) {
    const x = w.left + q * QUOTE_INDENT + 3;
    w.page.drawLine({ start: { x, y: yTop }, end: { x, y: yBottom }, thickness: 2.5, color: RULE });
  }
}

function render(w: Writer, fonts: Fonts, blocks: Block[]) {
  let prevAfter = 0;
  for (const [n, b] of blocks.entries()) {
    if (b.kind === 'page') {
      w.newPage();
      prevAfter = 0;
      continue;
    }
    const qx = b.quote * QUOTE_INDENT;
    const x0 = w.left + qx + b.indent;
    const maxWidth = w.right - x0;
    if (b.kind === 'para') {
      const before = Math.max(prevAfter, b.before);
      if (w.y < w.top) w.y -= before;
      const lh = b.size * (b.keepSpaces ? 1.3 : b.heading ? 1.25 : 1.45);
      const lines = breakLines(fonts, b.spans, b.size, maxWidth, b.keepSpaces);
      // Headings stay with the start of what follows them.
      if (b.heading) w.ensure(lh * 3);
      for (const [k, line] of lines.entries()) {
        w.ensure(lh);
        const top = w.y;
        const baseline = w.y - b.size * 0.95 - (lh - b.size * 1.2) / 2;
        if (k === 0 && b.marker) {
          const mw = fonts.width({}, b.marker, b.size);
          w.drawLine([{ text: b.marker, width: mw, space: false, color: /\d/.test(b.marker) ? INK : MUTED }], x0 - 6 - mw, baseline, b.size);
        }
        w.drawLine(line, x0, baseline, b.size);
        w.y -= lh;
        if (b.quote) quoteBars(w, b.quote, top, w.y);
      }
      prevAfter = b.after;
      // The rule under a top-level heading sits close to it.
      if (blocks[n + 1]?.kind === 'rule' && b.heading) prevAfter = 2;
      continue;
    }
    if (b.kind === 'rule') {
      const gap = Math.max(prevAfter, 6);
      w.ensure(gap + 8);
      if (w.y < w.top) w.y -= gap;
      w.page.drawLine({ start: { x: x0, y: w.y }, end: { x: w.right, y: w.y }, thickness: 0.75, color: RULE });
      w.y -= 1;
      prevAfter = 8;
      continue;
    }
    if (b.kind === 'code') {
      const size = 9.5;
      const lh = size * 1.35;
      const pad = 6;
      const gap = Math.max(prevAfter, 4);
      if (w.y < w.top) w.y -= gap;
      const lines = b.lines.flatMap((l) => breakLines(fonts, [{ text: l.replace(/\t/g, '    '), mono: true }], size, maxWidth - 2 * pad, true));
      // One shaded box per page the block runs over.
      for (let k = 0; k < lines.length; ) {
        w.ensure(lh + 2 * pad);
        const room = w.y - w.bottom - 2 * pad;
        const n = Math.max(1, Math.min(lines.length - k, Math.floor(room / lh)));
        const h = n * lh + 2 * pad;
        const top = w.y;
        w.page.drawRectangle({ x: x0, y: top - h, width: maxWidth, height: h, color: CODE_BG });
        for (let j = 0; j < n; j++) w.drawLine(lines[k + j], x0 + pad, top - pad - size - j * lh, size);
        w.y -= h;
        if (b.quote) quoteBars(w, b.quote, top, w.y);
        k += n;
        if (k < lines.length) w.newPage();
      }
      prevAfter = 10;
      continue;
    }
    if (b.kind === 'table') {
      const gap = Math.max(prevAfter, 4);
      if (w.y < w.top) w.y -= gap;
      drawTable(w, fonts, b, x0, maxWidth);
      prevAfter = 10;
    }
  }
}

function drawTable(w: Writer, fonts: Fonts, t: Extract<Block, { kind: 'table' }>, x0: number, maxWidth: number) {
  const size = 10;
  const lh = size * 1.35;
  const pad = 5;
  const n = t.head.length;
  const natural = (row: Span[][]) => row.map((c) => c.reduce((s, sp) => s + fonts.width(sp, sp.text, size), 0) + 2 * pad + 1);
  const widths = natural(t.head);
  for (const r of t.rows) natural(r).forEach((v, k) => (widths[k] = Math.max(widths[k], v)));
  const total = widths.reduce((a, b) => a + b, 0);
  if (total > maxWidth) {
    // Columns shrink in proportion, but none below a share of the page.
    const floor = Math.min(60, maxWidth / n);
    let rest = maxWidth;
    let big = 0;
    for (const v of widths) if (v > floor) big += v;
    for (let k = 0; k < n; k++) if (widths[k] <= floor) rest -= widths[k];
    for (let k = 0; k < n; k++) if (widths[k] > floor) widths[k] = Math.max(floor, (widths[k] / big) * rest);
  }
  const drawRow = (row: Span[][], head: boolean) => {
    const laid = row.map((c, k) => breakLines(fonts, c, size, widths[k] - 2 * pad));
    const h = Math.max(...laid.map((l) => l.length)) * lh + 2 * pad;
    w.ensure(h);
    const top = w.y;
    if (head) w.page.drawRectangle({ x: x0, y: top - h, width: widths.reduce((a, b) => a + b, 0), height: h, color: CODE_BG });
    let x = x0;
    for (let k = 0; k < n; k++) {
      laid[k].forEach((line, j) => {
        const lw = line.reduce((s, p) => s + p.width, 0);
        const inner = widths[k] - 2 * pad;
        const dx = t.align[k] === 'right' ? inner - lw : t.align[k] === 'center' ? (inner - lw) / 2 : 0;
        w.drawLine(line, x + pad + dx, top - pad - size * 0.95 - j * lh - (lh - size * 1.2) / 2, size);
      });
      w.page.drawRectangle({ x, y: top - h, width: widths[k], height: h, borderColor: RULE, borderWidth: 0.75 });
      x += widths[k];
    }
    w.y -= h;
  };
  drawRow(t.head, true);
  for (const r of t.rows) drawRow(r, false);
}

/* ------------------------------------------------------------------ */
/* Entry point                                                          */
/* ------------------------------------------------------------------ */

/** Lays out text as pages added to `doc`. Returns how many were added. */
export async function addTextPages(doc: PDFDocument, source: string, opts: TextPageOptions): Promise<number> {
  const text = source
    .replace(/^﻿/, '')
    .replace(/\r\n?/g, '\n')
    // Control characters other than tab, newline and form feed draw as boxes.
    .replace(/[\u0000-\u0008\u000b\u000e-\u001f\u007f]/g, '');
  return addBlocks(doc, opts.markdown ? markdownBlocks(text) : plainBlocks(text), { paper: opts.paper, margin: opts.markdown ? 64 : 54 });
}

/** Lays out blocks as pages added to `doc`. Returns how many were added. */
export async function addBlocks(doc: PDFDocument, blocks: Block[], opts: { paper: [number, number]; margin: number }): Promise<number> {
  const fonts = new Fonts(doc);
  const spans: Span[] = [{ text: '•◦▪0123456789.' }, { text: 'x', mono: true }];
  for (const b of blocks) {
    if (b.kind === 'para') spans.push(...b.spans);
    else if (b.kind === 'code') spans.push(...b.lines.map((l) => ({ text: l, mono: true })));
    else if (b.kind === 'table') spans.push(...b.head.flat(), ...b.rows.flat(2));
  }
  await fonts.load(spans);
  const w = new Writer(doc, fonts, opts.paper, opts.margin);
  render(w, fonts, blocks);
  return w.pages;
}

/** Reads a text file: UTF-8 (with or without BOM), UTF-16 with a BOM, else Windows-1252. */
export async function readText(file: Blob): Promise<string> {
  const b = new Uint8Array(await file.arrayBuffer());
  if (b[0] === 0xff && b[1] === 0xfe) return new TextDecoder('utf-16le').decode(b);
  if (b[0] === 0xfe && b[1] === 0xff) return new TextDecoder('utf-16be').decode(b);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(b);
  } catch {
    return new TextDecoder('windows-1252').decode(b);
  }
}
