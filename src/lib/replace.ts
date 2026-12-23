/**
 * Find and replace. Every replacement goes through the Edit-mode engine: the
 * paragraph holding a match becomes a text object that takes the original
 * wording out of the page's content stream and sets the new wording in the
 * matching font, reflowed inside the original column. Matches that can't be
 * rewritten that way (scanned pages, text the content engine can't remove)
 * are left alone and reported; nothing is ever painted over.
 */
import type { PDFPageProxy } from 'pdfjs-dist';
import type { TextItem } from 'pdfjs-dist/types/src/display/api';
import type { Obj, PageItem, Point, Rect, SourceDoc, TextObj } from '../types';
import { actions, commit, gotoHit, matcher, runSearch, type MatchOptions, type SearchHit } from '../store';
import { applyMatrix, objBounds, pointInRect, rectsIntersect } from './geometry';
import { measureText } from './fonts';
import { activeDocFont, loadFontsFor } from './fontdb';
import { prepareDocFonts } from './docfonts';
import { buildLines, buildParagraphs, getText, textItems, viewportFor, type Paragraph } from './pdfjs';
import { paragraphObject, paragraphStyle, paragraphText } from './paragraph';
import { pageText } from './pagetext';
import { getLive } from './live';
import { ocrKey } from './ocrModel';
import { sampleColorsAt } from './sample';
import { uid } from './util';

const { get } = actions;

export interface ReplaceReport {
  replaced: number;
  /** Matches left as they were, by reason. */
  skipped: { scanned: number; content: number; other: number };
}

/** A piece of text a replacement can rewrite: a text object, or a paragraph of the page's own text. */
type Unit = { kind: 'obj'; o: TextObj; rect: Rect; text: string } | { kind: 'para'; p: Paragraph; rect: Rect; text: string };

const SAMPLE_SCALE = 2;

function overlapRatio(a: Rect, b: Rect) {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  return w > 0 && h > 0 ? (w * h) / Math.max(1, a.w * a.h) : 0;
}

/** Replaces the `nth` match (or every match when nth is null), returning the new text and how many changed. */
function replaceIn(text: string, re: RegExp, replacement: string, nth: number | null) {
  let n = 0;
  let count = 0;
  re.lastIndex = 0;
  const out = text.replace(re, (m) => {
    const hit = nth === null || n === nth;
    n++;
    if (!hit) return m;
    count++;
    return replacement;
  });
  return { text: out, count };
}

function countIn(text: string, re: RegExp) {
  re.lastIndex = 0;
  return [...text.matchAll(re)].length;
}

/** Where on the page a search hit is, in page space. */
function hitPoint(page: PageItem, items: TextItem[], hit: SearchHit): Point | null {
  const part = hit.parts[0];
  const it = part && items[part.item];
  if (!it) return null;
  const [a, b, c, d, e, f] = it.transform as number[];
  const len = Math.hypot(a, b) || 1;
  const t = it.str.length ? (part.start + part.end) / 2 / it.str.length : 0;
  const up = Math.hypot(c, d) ? (it.height || Math.hypot(c, d)) * 0.35 : 0;
  const ux = Math.hypot(c, d) ? c / Math.hypot(c, d) : 0;
  const uy = Math.hypot(c, d) ? d / Math.hypot(c, d) : 1;
  const x = e + (a / len) * it.width * t + ux * up;
  const y = f + (b / len) * it.width * t + uy * up;
  return applyMatrix(page.m, x, y);
}

/** Renders the page off-screen once, for reading text and background colors. */
async function renderForColors(pdfPage: PDFPageProxy, page: PageItem) {
  const vp = viewportFor(pdfPage, page, SAMPLE_SCALE);
  const canvas = document.createElement('canvas');
  canvas.width = Math.ceil(vp.width);
  canvas.height = Math.ceil(vp.height);
  await pdfPage.render({ canvas, viewport: vp }).promise;
  return canvas;
}

interface PagePlan {
  updated: TextObj[];
  added: TextObj[];
  replaced: number;
  skipped: ReplaceReport['skipped'];
}

/**
 * Works out the replacements on one page. `target` limits it to one search
 * hit (Replace); otherwise every match on the page is replaced.
 */
async function planPage(
  doc: SourceDoc,
  page: PageItem,
  objects: Obj[],
  re: RegExp,
  replacement: string,
  pageHits: SearchHit[],
  target: SearchHit | null,
): Promise<PagePlan> {
  const plan: PagePlan = { updated: [], added: [], replaced: 0, skipped: { scanned: 0, content: 0, other: 0 } };
  const pdfPage = await doc.pdf.getPage(page.index + 1);
  const ocr = get().ocr[ocrKey(page)];

  /* Text objects first (they sit on top), then the page's own paragraphs not replaced yet. */
  const units: Unit[] = [];
  for (const o of objects) if (o.type === 'text' && o.text.trim()) units.push({ kind: 'obj', o, rect: objBounds(o, measureText), text: o.text });
  const taken: Rect[] = [];
  for (const o of objects) {
    if ((o.type === 'text' || o.type === 'image') && o.cover) taken.push(o.cover);
    if (o.type === 'whiteout' && o.erase) taken.push(o);
  }
  // Recognized words of a scan are left out: there is no text in the file to rewrite.
  const tc = await getText(doc, page.index);
  const paragraphs = buildParagraphs(buildLines(tc, page)).filter((p) => !taken.some((t) => rectsIntersect(t, p) && overlapRatio(p, t) > 0.6));
  for (const p of paragraphs) units.push({ kind: 'para', p, rect: p, text: paragraphText(p) });

  /* Which matches to change: all of them, or the one the target hit points at. */
  const picks = new Map<Unit, number | null>();
  if (target) {
    const { content } = await pageText(doc, page, objects, ocr);
    const items = textItems(content);
    const unitOf = (h: SearchHit) => {
      const pt = hitPoint(page, items, h);
      return pt ? (units.find((u) => pointInRect(pt, u.rect, 2)) ?? null) : null;
    };
    const unit = unitOf(target);
    if (unit) {
      // The target is the k-th hit inside its paragraph.
      let k = 0;
      for (const h of pageHits) {
        if (h === target) break;
        if (unitOf(h) === unit) k++;
      }
      const n = countIn(unit.text, re);
      if (n) picks.set(unit, Math.min(k, n - 1));
    }
  } else {
    for (const u of units) if (countIn(u.text, re)) picks.set(u, null);
  }

  /* Text objects: just their wording changes (the document's font stays while it can draw it). */
  const paras: { u: Extract<Unit, { kind: 'para' }>; text: string; count: number }[] = [];
  for (const [u, nth] of picks) {
    const r = replaceIn(u.text, re, replacement, nth);
    if (!r.count) continue;
    if (u.kind === 'obj') {
      const next: TextObj = { ...u.o, text: r.text };
      if (next.embedded && !activeDocFont(next)) delete next.embedded;
      plan.updated.push(next);
      plan.replaced += r.count;
    } else paras.push({ u, text: r.text, count: r.count });
  }

  /* Paragraphs of the page's own text become Edit-mode text objects. */
  if (paras.length) {
    const styles = () => paras.map(({ u, text }) => paragraphStyle(pdfPage, doc.id, u.p, text));
    await loadFontsFor(styles());
    const firstLines = new Map(paras.map(({ u }) => [u.p.lines[0].fontName, u.p.lines[0]]));
    await prepareDocFonts(doc, pdfPage, page.index, [...firstLines.values()]);
    await loadFontsFor(styles());
    const canvas = await renderForColors(pdfPage, page);
    const made = paras.map(({ u, text, count }) => {
      const size = Math.round(u.p.size * 10) / 10;
      const pad = Math.max(0.6, size * 0.08);
      const ring = { x: u.p.x - pad, y: u.p.y - pad, w: u.p.w + pad * 2, h: u.p.h + pad * 2 };
      const base = { id: uid(), page: page.id, created: Date.now(), opacity: 1, author: get().userName };
      return { o: paragraphObject(pdfPage, doc.id, u.p, sampleColorsAt(canvas, page, SAMPLE_SCALE, ring), base, text), count };
    });
    canvas.width = canvas.height = 0;
    await loadFontsFor(made.map((m) => m.o));
    // Keep only what the content engine takes out of the page itself: no patches over text.
    const after = [...objects.map((o) => plan.updated.find((x) => x.id === o.id) ?? o), ...made.map((m) => m.o)];
    let native = new Set<string>();
    try {
      native = (await getLive(doc, page, after, new Set())).native;
    } catch (e) {
      console.warn('Replace: could not rewrite the page content', e);
    }
    for (const { o, count } of made) {
      if (native.has(o.id)) {
        plan.added.push(o);
        plan.replaced += count;
      } else plan.skipped.content += count;
    }
  }

  /* Matches no paragraph accounts for: recognized text on scans, or text Edit mode doesn't handle. */
  if (!target) {
    const left = Math.max(0, pageHits.length - plan.replaced - plan.skipped.content);
    const own = units.reduce((t, u) => t + countIn(u.text, re), 0);
    const scanned = ocr ? Math.min(left, Math.max(0, pageHits.length - own)) : 0;
    plan.skipped.scanned += scanned;
    plan.skipped.other += left - scanned;
  } else if (!plan.replaced && !plan.skipped.content) {
    if (ocr) plan.skipped.scanned++;
    else plan.skipped.other++;
  }
  return plan;
}

function sameOptions(a: MatchOptions, b: MatchOptions) {
  return a.matchCase === b.matchCase && a.wholeWord === b.wholeWord;
}

/**
 * Replaces the current search hit (`which: 'one'`) or every match. One undo
 * step; the search runs again afterwards so its hits show what's left.
 */
export async function replaceMatches(query: string, replacement: string, opts: MatchOptions, which: 'one' | 'all'): Promise<ReplaceReport | null> {
  const q = query.trim();
  if (!q) return null;
  const s0 = get();
  if (s0.search.query.trim() !== q || !sameOptions(s0.search, opts) || s0.search.running) await runSearch(query, { ...opts, quiet: true });
  const s = get();
  const hits = s.search.hits;
  const report: ReplaceReport = { replaced: 0, skipped: { scanned: 0, content: 0, other: 0 } };
  if (!hits.length) return report;
  const re = matcher(q, opts);
  const active = Math.max(0, s.search.active);
  const target = which === 'one' ? hits[active] : null;
  const pageIds = target ? [target.page] : [...new Set(hits.map((h) => h.page))];
  const updated = new Map<string, TextObj>();
  const added: TextObj[] = [];
  for (const [i, id] of pageIds.entries()) {
    const page = s.pages.find((p) => p.id === id);
    const doc = page && s.docs[page.src];
    if (!page || !doc) continue;
    if (pageIds.length > 1) actions.set({ busy: `Replacing on page ${s.pages.indexOf(page) + 1} (${i + 1} of ${pageIds.length})…` });
    const plan = await planPage(
      doc,
      page,
      s.objects.filter((o) => o.page === id),
      re,
      replacement,
      hits.filter((h) => h.page === id),
      target,
    );
    for (const o of plan.updated) updated.set(o.id, o);
    added.push(...plan.added);
    report.replaced += plan.replaced;
    report.skipped.scanned += plan.skipped.scanned;
    report.skipped.content += plan.skipped.content;
    report.skipped.other += plan.skipped.other;
  }
  actions.set({ busy: null });
  if (updated.size || added.length) {
    commit((st) => ({ objects: [...st.objects.map((o) => updated.get(o.id) ?? o), ...added] }));
  }
  // Search again; Replace moves on to the next match (past this one if the new text matches too).
  await runSearch(query, { ...opts, quiet: true });
  const n = get().search.hits.length;
  if (n) {
    re.lastIndex = 0;
    const stays = which === 'one' && (re.test(replacement) || !report.replaced);
    gotoHit(which === 'one' ? Math.min(active + (stays ? 1 : 0), n - 1) : 0);
  }
  return report;
}

/** The report as one sentence. */
export function describeReport(r: ReplaceReport) {
  const skipped = r.skipped.scanned + r.skipped.content + r.skipped.other;
  const head = r.replaced ? `Replaced ${r.replaced} match${r.replaced === 1 ? '' : 'es'}` : 'Nothing was replaced';
  if (!skipped) return `${head}.`;
  const why: string[] = [];
  if (r.skipped.scanned) why.push(`${r.skipped.scanned} on scanned pages`);
  if (r.skipped.content) why.push(`${r.skipped.content} in text that can't be rewritten in place`);
  if (r.skipped.other) why.push(`${r.skipped.other} in text Edit mode can't change (rotated, split across blocks, or in a form field)`);
  return `${head}. ${skipped} couldn't be replaced: ${why.join(', ')}.`;
}
