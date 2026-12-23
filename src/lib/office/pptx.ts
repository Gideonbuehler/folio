/**
 * PowerPoint export: one slide per page. The page, drawn without its text,
 * is the slide background; every paragraph is an editable text box on top,
 * in the font, size and color it had. Text recognized on a scan stays
 * invisible over the scan, so the slide looks the same but can be searched
 * and copied.
 */
import PptxGenJS from 'pptxgenjs';
import type { DocMeta } from '../../types';
import type { Span } from './extract';
import { EAST_ASIAN_FONT, eastAsian } from './fonts';
import { allParas, paraSpans, type PageModel, type Para } from './layout';

export interface SlideImage {
  bytes: Uint8Array;
  type: 'png' | 'jpg';
}

const inch = (pt: number) => pt / 72;

function dataUrl(img: SlideImage): string {
  let s = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < img.bytes.length; i += CHUNK) s += String.fromCharCode(...img.bytes.subarray(i, i + CHUNK));
  return `data:image/${img.type === 'jpg' ? 'jpeg' : 'png'};base64,${btoa(s)}`;
}

/** Paragraphs on a page, including the ones in table cells. */
const parasOf = (page: PageModel) => [...allParas([page])];

/** Text set apart with tabs (labels along an axis, columns without lines) as pieces that each keep their place. */
function apart(p: Para): Para[] {
  if (!p.lines.some((l) => l.spans.some((s) => s.text === '\t'))) return [p];
  const out: Para[] = [];
  for (const l of p.lines) {
    let spans: Span[] = [];
    const flush = () => {
      if (spans.length) {
        const x = Math.min(...spans.map((s) => s.x));
        const right = Math.max(...spans.map((s) => s.x + s.w));
        const text = spans.map((s) => s.text).join('');
        out.push({ ...p, lines: [{ ...l, spans, x, right, text }], firstX: x, textX: x, right, align: 'left', leading: 0, list: out.length ? undefined : p.list });
      }
      spans = [];
    };
    for (const s of l.spans) {
      if (s.text === '\t') flush();
      else spans.push(s);
    }
    flush();
  }
  return out;
}

function textBox(slide: PptxGenJS.Slide, p: Para, k: number, ox: number, oy: number) {
  const spans = paraSpans(p);
  if (!spans.length) return;
  const first = p.lines[0];
  const last = p.lines[p.lines.length - 1];
  const lead = p.leading || first.size * 1.2;
  const left = Math.min(p.firstX, p.textX);
  const multi = p.lines.length > 1;
  const width = p.right - left;
  const runs: PptxGenJS.TextProps[] = spans.map((s) => {
    const ea = eastAsian(s.text);
    return {
      text: s.text,
      options: {
        fontFace: ea ? EAST_ASIAN_FONT[ea] : s.font,
        fontSize: Math.max(1, Math.round(s.size * k * 2) / 2),
        bold: s.bold,
        italic: s.italic,
        color: s.color,
        superscript: s.script === 'super',
        subscript: s.script === 'sub',
        ...(s.link ? { hyperlink: { url: s.link } } : {}),
        ...(s.hidden ? { transparency: 100 } : {}),
      },
    };
  });
  if (p.list && runs[0]) runs[0] = { ...runs[0], text: `${p.list.marker}  ${runs[0].text}` };
  slide.addText(runs, {
    x: inch(ox + left * k),
    y: inch(oy + (first.baseline - lead * 0.8) * k),
    w: inch((width * (multi ? 1.03 : 1.08) + 2) * k),
    h: inch((last.baseline - first.baseline + lead) * k),
    margin: 0,
    valign: 'top',
    fit: 'none',
    wrap: multi,
    align: p.align === 'justify' ? 'justify' : p.align,
    rtlMode: p.rtl,
    ...(multi ? { lineSpacing: Math.round(lead * k * 10) / 10 } : {}),
    paraSpaceBefore: 0,
    paraSpaceAfter: 0,
  });
}

/**
 * Writes the presentation. `backgrounds[i]` is page i drawn without text
 * (null for a blank page).
 */
export async function writePptx(pages: PageModel[], backgrounds: (SlideImage | null)[], meta: DocMeta): Promise<Blob> {
  const pptx = new PptxGenJS();
  const sw = pages[0]?.w ?? 720;
  const sh = pages[0]?.h ?? 540;
  pptx.defineLayout({ name: 'FOLIO', width: inch(sw), height: inch(sh) });
  pptx.layout = 'FOLIO';
  if (meta.title) pptx.title = meta.title;
  if (meta.author) pptx.author = meta.author;
  if (meta.subject) pptx.subject = meta.subject;
  pages.forEach((page, i) => {
    const slide = pptx.addSlide();
    // Pages of another size are scaled to fit the slide and centered.
    const k = Math.min(sw / page.w, sh / page.h);
    const ox = (sw - page.w * k) / 2;
    const oy = (sh - page.h * k) / 2;
    const bg = backgrounds[i];
    if (bg) {
      const same = Math.abs(k - 1) < 0.01 && ox < 0.5 && oy < 0.5;
      if (same) slide.background = { data: dataUrl(bg) };
      else slide.addImage({ data: dataUrl(bg), x: inch(ox), y: inch(oy), w: inch(page.w * k), h: inch(page.h * k) });
    }
    for (const p of parasOf(page).flatMap(apart)) textBox(slide, p, k, ox, oy);
  });
  return (await pptx.write({ outputType: 'blob' })) as Blob;
}
