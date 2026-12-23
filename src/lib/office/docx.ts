/**
 * Word export: the page structure from layout.ts written as a .docx with the
 * docx library. Each PDF page starts a new section (so page breaks and page
 * sizes match); a band of text columns becomes a continuous section with
 * Word columns.
 */
import {
  AlignmentType,
  BorderStyle,
  ColumnBreak,
  Document,
  ExternalHyperlink,
  HeadingLevel,
  HorizontalPositionRelativeFrom,
  ImageRun,
  LevelFormat,
  LineRuleType,
  Packer,
  PageOrientation,
  Paragraph,
  SectionType,
  ShadingType,
  Tab,
  Table,
  TableBorders,
  TableCell,
  TableLayoutType,
  TableRow,
  TextRun,
  TextWrappingType,
  UnderlineType,
  VerticalPositionRelativeFrom,
  WidthType,
  Column as DocxColumn,
  type ISectionOptions,
  type IParagraphOptions,
} from 'docx';
import type { DocMeta } from '../../types';
import type { Picture, Span } from './extract';
import { EAST_ASIAN_FONT, eastAsian, hasRtl } from './fonts';
import { bodySize, paraSpans, type Band, type Block, type PageModel, type Para, type TableBlock } from './layout';

const tw = (pt: number) => Math.round(pt * 20);
const px = (pt: number) => Math.max(1, Math.round((pt * 96) / 72));
const emu = (pt: number) => Math.round(pt * 12700);
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

const HEADINGS = [HeadingLevel.HEADING_1, HeadingLevel.HEADING_2, HeadingLevel.HEADING_3, HeadingLevel.HEADING_4];
const ALIGN = { left: AlignmentType.LEFT, center: AlignmentType.CENTER, right: AlignmentType.RIGHT, justify: AlignmentType.JUSTIFIED } as const;
const FORMAT = { decimal: LevelFormat.DECIMAL, lowerLetter: LevelFormat.LOWER_LETTER, lowerRoman: LevelFormat.LOWER_ROMAN } as const;

interface Margins {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

/** One set of margins for the whole document, from where content sits on its pages. */
function documentMargins(pages: PageModel[]): Margins {
  const used = pages.filter((p) => p.bands.length);
  if (!used.length) return { left: 72, right: 72, top: 72, bottom: 72 };
  const min = (f: (p: PageModel) => number) => Math.min(...used.map(f));
  return {
    left: clamp(min((p) => p.bounds.x) - 1, 18, 144),
    right: clamp(min((p) => p.w - p.bounds.x - p.bounds.w) - 1, 18, 144),
    top: clamp(min((p) => p.bands[0].top) - 6, 14, 144),
    // Word sets text a little looser than many PDFs; leave room so a page's text stays on its page.
    bottom: clamp(min((p) => p.h - p.bounds.y - p.bounds.h - Math.max(24, p.h * 0.05)), 14, 90),
  };
}

/** Numbering definitions, made as lists are met. */
class Lists {
  config: { reference: string; levels: { level: number; format: (typeof LevelFormat)[keyof typeof LevelFormat]; text: string; start?: number; alignment: (typeof AlignmentType)[keyof typeof AlignmentType] }[] }[] = [];
  private bullets = new Map<string, string>();
  private open: { ref: string; key: string; last: number } | null = null;

  bullet(glyph: string): string {
    let ref = this.bullets.get(glyph);
    if (!ref) {
      ref = `folio-bullet-${this.bullets.size + 1}`;
      this.bullets.set(glyph, ref);
      this.config.push({
        reference: ref,
        levels: [0, 1, 2, 3].map((level) => ({ level, format: LevelFormat.BULLET, text: glyph, alignment: AlignmentType.LEFT })),
      });
    }
    return ref;
  }

  /** A numbered item: continues the open list when it is the next number, else starts a new one. */
  number(format: keyof typeof FORMAT, suffix: string, value: number): string {
    const key = `${format}${suffix}`;
    if (this.open && this.open.key === key && value === this.open.last + 1) {
      this.open.last = value;
      return this.open.ref;
    }
    const ref = `folio-list-${this.config.length + 1}`;
    this.config.push({ reference: ref, levels: [{ level: 0, format: FORMAT[format], text: `%1${suffix}`, start: value, alignment: AlignmentType.LEFT }] });
    this.open = { ref, key, last: value };
    return ref;
  }
}

interface Ctx {
  lists: Lists;
  body: number;
}

const luminance = (hex: string) => {
  const [r, g, b] = [0, 2, 4].map((i) => {
    const v = parseInt(hex.slice(i, i + 2), 16) / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};

/** The text's color, or black or white where it would vanish: light text loses a dark page background in Word. */
function readable(color: string, behind: string): string {
  const [a, b] = [luminance(color), luminance(behind)];
  const contrast = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
  return contrast >= 1.6 ? color : b > 0.35 ? '000000' : 'ffffff';
}

function runFor(s: Span, rtlPara: boolean, behind = 'ffffff'): TextRun {
  const shade = s.back && s.back !== behind ? s.back : undefined;
  const ea = eastAsian(s.text);
  const font = s.font;
  const half = Math.max(2, Math.round(s.size * 2));
  const parts = s.text.split('\t');
  const children: (string | Tab)[] = [];
  parts.forEach((t, i) => {
    if (i) children.push(new Tab());
    if (t) children.push(t);
  });
  return new TextRun({
    children,
    font: { ascii: font, hAnsi: font, cs: font, eastAsia: ea ? EAST_ASIAN_FONT[ea] : font },
    size: half,
    sizeComplexScript: half,
    bold: s.bold,
    boldComplexScript: s.bold,
    italics: s.italic,
    italicsComplexScript: s.italic,
    color: readable(s.color, shade ?? behind),
    underline: s.underline ? { type: UnderlineType.SINGLE } : undefined,
    strike: s.strike,
    shading: shade ? { type: ShadingType.CLEAR, color: 'auto', fill: shade } : undefined,
    superScript: s.script === 'super',
    subScript: s.script === 'sub',
    rightToLeft: rtlPara || hasRtl(s.text),
    style: s.link ? 'Hyperlink' : undefined,
  });
}

/** Runs for a paragraph, links wrapped as hyperlinks. */
function runsFor(p: Para, behind?: string): (TextRun | ExternalHyperlink)[] {
  behind = p.shade ?? behind;
  const out: (TextRun | ExternalHyperlink)[] = [];
  let link: { url: string; runs: TextRun[] } | null = null;
  const flush = () => {
    if (link) out.push(new ExternalHyperlink({ link: link.url, children: link.runs }));
    link = null;
  };
  for (const s of paraSpans(p)) {
    const r = runFor(s, p.rtl, behind);
    if (s.link) {
      if (!link || link.url !== s.link) {
        flush();
        link = { url: s.link, runs: [] };
      }
      link.runs.push(r);
    } else {
      flush();
      out.push(r);
    }
  }
  flush();
  return out;
}

function paragraphFor(p: Para, colLeft: number, before: number, ctx: Ctx, inCell = false, behind?: string): Paragraph {
  const opts: { -readonly [K in keyof IParagraphOptions]: IParagraphOptions[K] } = {
    children: runsFor(p, behind),
    spacing: { before: tw(clamp(before, 0, 400)), after: 0 },
  };
  if (p.lines.length > 1 && p.leading > 0) {
    const sizes = p.lines.flatMap((l) => l.spans.map((s) => s.size));
    const mixed = Math.max(...sizes) > p.size * 1.3;
    const exact = !mixed && p.leading >= p.size * 0.95;
    opts.spacing = { ...opts.spacing, line: tw(p.leading), lineRule: exact ? LineRuleType.EXACT : LineRuleType.AT_LEAST };
  }
  if (p.shade && !inCell) opts.shading = { type: ShadingType.CLEAR, color: 'auto', fill: p.shade };
  if (p.lineAbove || p.lineBelow) {
    const edge = (color?: string) => (color ? { style: BorderStyle.SINGLE, size: 6, space: 4, color } : undefined);
    opts.border = { top: edge(p.lineAbove), bottom: edge(p.lineBelow) };
  }
  // RTL paragraphs keep Word's default (start = right) unless centered.
  if (!p.rtl || p.align === 'center') {
    if (p.align !== 'left') opts.alignment = ALIGN[p.align];
  }
  if (p.rtl) opts.bidirectional = true;
  if (p.heading && !inCell) {
    opts.heading = HEADINGS[p.heading - 1];
    opts.keepNext = true;
  }
  const textIndent = p.align === 'left' || p.align === 'justify' ? Math.max(0, p.textX - colLeft) : 0;
  if (p.list) {
    const level = clamp(Math.round((p.list.markerX - colLeft) / 22), 0, 3);
    const ref =
      p.list.kind === 'bullet' ? ctx.lists.bullet(p.list.marker) : ctx.lists.number(p.list.format ?? 'decimal', p.list.suffix ?? '.', p.list.value ?? 1);
    opts.numbering = { reference: ref, level: p.list.kind === 'bullet' ? level : 0 };
    const left = Math.max(p.textX - colLeft, p.list.markerX - colLeft + 9);
    opts.indent = { left: tw(left), hanging: tw(Math.max(9, left - Math.max(0, p.list.markerX - colLeft))) };
  } else if (!p.rtl && (p.align === 'left' || p.align === 'justify')) {
    const first = p.firstX - p.textX;
    if (textIndent > 1 || Math.abs(first) > 1)
      opts.indent = { left: tw(textIndent), ...(first > 1 ? { firstLine: tw(first) } : first < -1 ? { hanging: tw(Math.min(-first, textIndent)) } : {}) };
  }
  return new Paragraph(opts as IParagraphOptions);
}

/** A small empty paragraph standing for vertical space (before tables, where no paragraph spacing applies). */
function spacer(gap: number): Paragraph {
  return new Paragraph({ spacing: { before: 0, after: 0, line: tw(clamp(gap, 1, 400)), lineRule: LineRuleType.EXACT }, children: [new TextRun({ text: '', size: 2 })] });
}

function pictureRun(pic: Picture, w: number, h: number) {
  return new ImageRun({ type: pic.type, data: pic.bytes, transformation: { width: px(w), height: px(h) } });
}

function tableFor(t: TableBlock, colLeft: number, colWidth: number, ctx: Ctx): Table {
  // Wide enough that text on one line in the PDF stays on one line, cell margins included.
  const need = t.widths.map((w, i) => {
    const lines = t.rows.flatMap((r) => r.cells[i].paras.flatMap((p) => p.lines));
    return Math.max(w, ...lines.map((l) => (l.right - l.x) * 1.03 + 8));
  });
  const total = need.reduce((a, b) => a + b, 0);
  const room = Math.max(72, colWidth - Math.max(0, t.x - colLeft));
  const k = total > room ? room / total : 1;
  const widths = need.map((w) => w * k);
  const border = t.borders ? { style: BorderStyle.SINGLE, size: 4, color: t.borders } : null;
  const edges = widths.reduce<number[]>((acc, w) => [...acc, acc[acc.length - 1] + w], [t.x]);
  return new Table({
    layout: TableLayoutType.FIXED,
    width: { size: tw(widths.reduce((a, b) => a + b, 0)), type: WidthType.DXA },
    columnWidths: widths.map(tw),
    indent: { size: tw(Math.max(0, t.x - colLeft)), type: WidthType.DXA },
    borders: border
      ? { top: border, bottom: border, left: border, right: border, insideHorizontal: border, insideVertical: border }
      : TableBorders.NONE,
    rows: t.rows.map(
      (r) =>
        new TableRow({
          tableHeader: r.header,
          children: r.cells.map(
            (c, i) =>
              new TableCell({
                width: { size: tw(widths[i]), type: WidthType.DXA },
                margins: { top: 20, bottom: 20, left: 60, right: 60 },
                shading: c.fill ? { type: ShadingType.CLEAR, color: 'auto', fill: c.fill } : undefined,
                children: c.paras.length
                  ? c.paras.map((p, j) => {
                      const q: Para = { ...p, align: p.align === 'justify' ? 'left' : p.align, firstX: edges[i], textX: edges[i] };
                      return paragraphFor(q, edges[i], j ? Math.max(0, p.top - c.paras[j - 1].bottom) : 0, ctx, true, c.fill);
                    })
                  : [new Paragraph({ spacing: { before: 0, after: 0 } })],
              }),
          ),
        }),
    ),
  });
}

/** Blocks of one column, with the vertical space between them. */
function blocksFor(blocks: Block[], colLeft: number, colWidth: number, start: number, ctx: Ctx): (Paragraph | Table)[] {
  const out: (Paragraph | Table)[] = [];
  let prev = start;
  for (const b of blocks) {
    const gap = b.top - prev;
    if (b.kind === 'para') out.push(paragraphFor(b, colLeft, gap, ctx));
    else if (b.kind === 'table') {
      if (gap > 3 || out[out.length - 1] instanceof Table) out.push(spacer(Math.max(gap, 2)));
      out.push(tableFor(b, colLeft, colWidth, ctx));
    } else {
      const r = b.picture.rect;
      const k = r.w > colWidth ? colWidth / r.w : 1;
      const indent = b.align === 'left' ? clamp(r.x - colLeft, 0, Math.max(0, colWidth - r.w * k)) : 0;
      out.push(
        new Paragraph({
          alignment: ALIGN[b.align],
          spacing: { before: tw(clamp(gap, 0, 400)), after: 0 },
          indent: indent > 1 ? { left: tw(indent) } : undefined,
          children: [pictureRun(b.picture, r.w * k, r.h * k)],
        }),
      );
    }
    prev = Math.max(prev, b.bottom);
  }
  return out;
}

function pageSize(p: PageModel) {
  const landscape = p.w > p.h;
  return {
    width: tw(Math.min(p.w, p.h)),
    height: tw(Math.max(p.w, p.h)),
    orientation: landscape ? PageOrientation.LANDSCAPE : PageOrientation.PORTRAIT,
  };
}

/** Sections for one page: one per band, the first starting a new page. */
function pageSections(page: PageModel, m: Margins, ctx: Ctx): ISectionOptions[] {
  const textWidth = page.w - m.left - m.right;
  const props = (first: boolean) => ({
    type: first ? SectionType.NEXT_PAGE : SectionType.CONTINUOUS,
    page: { size: pageSize(page), margin: { top: tw(m.top), bottom: tw(m.bottom), left: tw(m.left), right: tw(m.right), header: tw(Math.min(m.top, 36)), footer: tw(Math.min(m.bottom, 36)) } },
  });
  const backgrounds = page.backgrounds.map(
    (pic) =>
      new ImageRun({
        type: pic.type,
        data: pic.bytes,
        transformation: { width: px(pic.rect.w), height: px(pic.rect.h) },
        floating: {
          horizontalPosition: { relative: HorizontalPositionRelativeFrom.PAGE, offset: emu(pic.rect.x) },
          verticalPosition: { relative: VerticalPositionRelativeFrom.PAGE, offset: emu(pic.rect.y) },
          behindDocument: true,
          allowOverlap: true,
          wrap: { type: TextWrappingType.NONE },
        },
      }),
  );
  if (!page.bands.length) return [{ properties: props(true), children: [new Paragraph({ children: backgrounds })] }];

  const sections: ISectionOptions[] = [];
  let prevBottom = m.top;
  page.bands.forEach((band: Band, i) => {
    const children: (Paragraph | Table)[] = [];
    if (i === 0 && backgrounds.length) children.push(new Paragraph({ spacing: { before: 0, after: 0, line: 20, lineRule: LineRuleType.EXACT }, children: backgrounds }));
    const cols = band.columns;
    if (cols.length === 1) {
      children.push(...blocksFor(cols[0].blocks, m.left, textWidth, prevBottom, ctx));
      sections.push({ properties: props(i === 0), children: children.length ? children : [new Paragraph({})] });
    } else {
      // Word columns: widths and spacing scaled to the text width.
      const x0 = cols[0].x;
      const x1 = cols[cols.length - 1].x + cols[cols.length - 1].w;
      const k = textWidth / Math.max(1, x1 - x0);
      cols.forEach((c, j) => {
        const blocks = blocksFor(c.blocks, c.x, c.w * k, prevBottom, ctx);
        if (j > 0) {
          const first = blocks[0];
          if (first instanceof Paragraph) children.push(new Paragraph({ children: [new ColumnBreak()], spacing: { before: 0, after: 0, line: 20, lineRule: LineRuleType.EXACT } }));
          else children.push(new Paragraph({ children: [new ColumnBreak()] }));
        }
        children.push(...blocks);
      });
      const columns = cols.map((c, j) => new DocxColumn({ width: tw(c.w * k), space: j < cols.length - 1 ? tw((cols[j + 1].x - c.x - c.w) * k) : 0 }));
      sections.push({
        properties: {
          ...props(i === 0),
          column: { count: cols.length, equalWidth: false, space: tw((cols[1].x - cols[0].x - cols[0].w) * k), children: columns },
        },
        children,
      });
    }
    prevBottom = band.bottom;
  });
  return sections;
}

function mostCommonFont(pages: PageModel[]): string {
  const n = new Map<string, number>();
  for (const p of pages) for (const b of p.bands) for (const c of b.columns) for (const bl of c.blocks) if (bl.kind === 'para') for (const l of bl.lines) for (const s of l.spans) n.set(s.font, (n.get(s.font) ?? 0) + s.text.length);
  return [...n].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 'Calibri';
}

export async function writeDocx(pages: PageModel[], meta: DocMeta): Promise<Blob> {
  const ctx: Ctx = { lists: new Lists(), body: bodySize(pages) };
  const margins = documentMargins(pages);
  const sections = pages.flatMap((p) => pageSections(p, margins, ctx));
  const plainHeading = { run: {}, paragraph: { keepNext: true, spacing: { before: 0, after: 0 } } };
  const doc = new Document({
    title: meta.title || undefined,
    creator: meta.author || undefined,
    subject: meta.subject || undefined,
    keywords: meta.keywords || undefined,
    styles: {
      default: {
        document: { run: { font: mostCommonFont(pages), size: Math.round(ctx.body * 2) }, paragraph: { spacing: { before: 0, after: 0 } } },
        heading1: { ...plainHeading, paragraph: { ...plainHeading.paragraph, outlineLevel: 0 } },
        heading2: { ...plainHeading, paragraph: { ...plainHeading.paragraph, outlineLevel: 1 } },
        heading3: { ...plainHeading, paragraph: { ...plainHeading.paragraph, outlineLevel: 2 } },
        heading4: { ...plainHeading, paragraph: { ...plainHeading.paragraph, outlineLevel: 3 } },
        hyperlink: { run: {} },
      },
    },
    numbering: { config: ctx.lists.config },
    sections,
  });
  return Packer.toBlob(doc);
}
