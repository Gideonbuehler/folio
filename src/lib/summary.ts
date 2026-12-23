/**
 * The comment summary: a PDF of its own listing every comment in the open
 * document, page by page, with who wrote it and when, the text it's about,
 * its status and its answers.
 */
import { rgb, type RGB } from '@cantoo/pdf-lib';
import type { PageItem, ReviewState, SourceDoc } from '../types';
import { actions, openDocuments, toast, useStore } from '../store';
import { KIND_LABEL } from '../components/labels';
import { fileComments, useFileComments } from './comments';
import { buildThreads, type Thread } from './threads';
import { INK, MUTED, type Block, type Span } from './textpdf';

const STATUS_COLOR: Record<ReviewState, RGB> = {
  Accepted: rgb(0.1, 0.45, 0.22),
  Completed: rgb(0.1, 0.45, 0.22),
  Rejected: rgb(0.7, 0.13, 0.13),
  Cancelled: MUTED,
  None: MUTED,
};

const SIZE = 10.5;
const SMALL = 9.5;
const REPLY_INDENT = 18;

const dateTime = (t: number) => (t ? new Date(t).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : '');
/** Control characters draw as boxes. */
// eslint-disable-next-line no-control-regex
const clean = (s: string) => s.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, ' ').trim();

const para = (spans: Span[], more: Partial<Extract<Block, { kind: 'para' }>> = {}): Block => ({ kind: 'para', spans, size: SIZE, before: 0, after: 3, indent: 0, quote: 0, ...more });

/** How many comments there are, where they stand, and whose they are. */
function overview(threads: Thread[]) {
  const people = [...new Set(threads.flatMap((t) => [t.author, ...t.replies.map((r) => r.author)]).filter(Boolean))].sort((a, b) => a.localeCompare(b));
  const counts = new Map<ReviewState, number>();
  for (const t of threads) counts.set(t.status?.state ?? 'None', (counts.get(t.status?.state ?? 'None') ?? 0) + 1);
  const states = (['Accepted', 'Rejected', 'Completed', 'Cancelled', 'None'] as const).flatMap((s) => (counts.has(s) ? [`${counts.get(s)} ${s === 'None' ? 'without a status' : s.toLowerCase()}`] : []));
  const replies = threads.reduce((n, t) => n + t.replies.length, 0);
  return [`${threads.length} comment${threads.length === 1 ? '' : 's'}`, `${replies} ${replies === 1 ? 'reply' : 'replies'}`, ...states].join(' · ') + (people.length ? `\nBy ${people.join(', ')}` : '');
}

/** The summary's content. `threads` in reading order. */
export function summaryBlocks(threads: Thread[], opts: { name: string; now?: number }): Block[] {
  const blocks: Block[] = [
    para([{ text: 'Comments', bold: true }], { size: 22, after: 4, heading: 1 }),
    para([{ text: clean(opts.name), bold: true }], { size: 12, after: 4 }),
    para([{ text: `${overview(threads)}\nSummary made ${dateTime(opts.now ?? Date.now())}`, color: MUTED }], { size: SMALL, after: 8 }),
  ];
  let page = -1;
  threads.forEach((t, i) => {
    if (t.index !== page) {
      page = t.index;
      blocks.push(para([{ text: `Page ${page + 1}`, bold: true }], { size: 14, before: 16, after: 4, heading: 2 }), { kind: 'rule', indent: 0, quote: 0 });
    }
    const status: Span[] = t.status
      ? [{ text: `  ·  ${t.status.state}`, bold: true, color: STATUS_COLOR[t.status.state] }, { text: t.status.author ? ` by ${clean(t.status.author)}` : '', color: MUTED }]
      : [];
    const who = [clean(t.author), dateTime(t.created)].filter(Boolean).join(', ');
    blocks.push(para([{ text: `${i + 1}. ${KIND_LABEL[t.kind]}`, bold: true }, { text: `  ·  ${who}`, color: MUTED }, ...status], { before: 12, heading: 3 }));
    const quote = clean(t.quote ?? '').replace(/\s+/g, ' ');
    if (quote) blocks.push(para([{ text: quote, italic: true, color: MUTED }], { quote: 1, after: 4 }));
    const text = clean(t.text);
    if (text) blocks.push(para([{ text, color: INK }], { after: 4 }));
    else if (!quote) blocks.push(para([{ text: 'No text', italic: true, color: MUTED }], { after: 4 }));
    for (const r of t.replies) {
      const indent = REPLY_INDENT * (1 + Math.min(r.depth, 4));
      blocks.push(
        para([{ text: clean(r.author) || 'Unknown', bold: true }, { text: r.created ? `  ·  ${dateTime(r.created)}` : '', color: MUTED }], { size: SMALL, before: 4, after: 1, indent, heading: 4 }),
        para([{ text: clean(r.text), color: INK }], { indent, after: 4 }),
      );
    }
  });
  return blocks;
}

/** The summary as a PDF. */
export async function buildSummary(threads: Thread[], opts: { name: string; paper: [number, number]; now?: number }): Promise<Uint8Array> {
  const [{ PDFDocument }, { addBlocks }] = await Promise.all([import('@cantoo/pdf-lib'), import('./textpdf')]);
  const doc = await PDFDocument.create();
  doc.setTitle(`Comments on ${opts.name}`);
  doc.setProducer('Folio PDF Editor');
  doc.setCreator('Folio');
  await addBlocks(doc, summaryBlocks(threads, opts), { paper: opts.paper, margin: 54 });
  return doc.save();
}

/** Every comment of the open document, waiting for the ones its files have. */
async function allThreads(docs: Record<string, SourceDoc>, pages: PageItem[]) {
  await Promise.all([...new Set(pages.map((p) => p.src))].map((id) => docs[id] && fileComments(docs[id])));
  const s = useStore.getState();
  return buildThreads(s.pages, s.objects, useFileComments.getState().byDoc, s.userName);
}

/** Makes the open document's summary and opens it in a tab of its own. */
export async function openSummary() {
  const s = useStore.getState();
  actions.set({ busy: 'Summarizing comments…' });
  let file: File;
  try {
    const threads = await allThreads(s.docs, s.pages);
    if (!threads.length) {
      toast('This document has no comments to summarize.');
      return;
    }
    const { defaultPaper } = await import('./create');
    const stem = s.fileName.replace(/\.pdf$/i, '') || 'Document';
    const bytes = await buildSummary(threads, { name: s.fileName || 'Document', paper: defaultPaper() });
    file = new File([bytes as BlobPart], `${stem} comments.pdf`, { type: 'application/pdf' });
  } catch (e) {
    console.error(e);
    toast(`Couldn't summarize the comments: ${(e as Error).message}`, 'error');
    return;
  } finally {
    actions.set({ busy: null });
  }
  // A new document that isn't saved anywhere yet.
  if (await openDocuments([{ file, handle: null }])) actions.set({ dirty: true });
}
