/**
 * Comments: reading the ones a file already has, threads and statuses
 * (src/lib/threads.ts, src/lib/comments.ts), and saving them as the reply
 * and state annotations other readers use (src/lib/commentpdf.ts).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFNumber, PDFRef, PDFString } from '@cantoo/pdf-lib';
import type { ExistingObj, Obj, PageItem } from '../src/types';
import { actions, deleteObjects, duplicatePages, undo, useStore } from '../src/store';
import { addReply, editReply, fileComments, removeReply, removeThread, setCommentText, setStatus, threadsOf, useFileComments } from '../src/lib/comments';
import { buildLive } from '../src/lib/live';
import { buildSummary } from '../src/lib/summary';
import { buildThreads, filterChoices, filterThreads, isComment, sortThreads, type Thread, type ThreadFilter } from '../src/lib/threads';
import { acroForm, opaqueForm, plain, REVIEW, reviewed } from './fixtures';
import { bytesContain, near, open, pageTexts, redaction, render, save, textPositions, type Opened } from './helpers';

// The store looks for the browser's file pickers when it loads; pdf.js must not find a window later.
const g = globalThis as { window?: unknown };
vi.hoisted(() => void ((globalThis as { window?: unknown }).window = globalThis));
delete g.window;

const ME = 'Dana Ortiz';

/** Loads a file into the app's own store, as opening it does. */
async function start(bytes: Uint8Array) {
  const o = await open(bytes);
  useStore.setState({ docs: { [o.doc.id]: o.doc }, pages: o.pages, objects: [], past: [], future: [], userName: ME, openNote: null });
  await fileComments(o.doc);
  return o;
}
const threads = () => {
  const s = useStore.getState();
  return threadsOf(s.pages, s.objects, useFileComments.getState().byDoc, s.userName);
};
const thread = (text: string) => threads().find((t) => t.text === text || t.quote === text)!;
/** Saves what's in the store. */
const saved = async (o: Opened, opts = {}) => {
  const s = useStore.getState();
  return save({ doc: o.doc, pages: s.pages }, s.objects, opts);
};
/** Saves and opens the result, as reopening the file would. */
const reopened = async (o: Opened, opts = {}) => {
  const r = await saved(o, opts);
  await start(r.bytes);
  return r;
};
const outline = (t: Thread) => t.replies.map((r) => `${'>'.repeat(r.depth)}${r.author}: ${r.text}`);

const str = (d: PDFDict, key: string) => {
  const v = d.lookup(PDFName.of(key));
  return v instanceof PDFHexString || v instanceof PDFString ? v.decodeText() : undefined;
};
const name = (d: PDFDict, key: string) => d.get(PDFName.of(key))?.toString();

interface Saved {
  ref: PDFRef;
  dict: PDFDict;
  page: PDFRef;
}
async function annots(bytes: Uint8Array, index = 0): Promise<Saved[]> {
  const doc = await PDFDocument.load(bytes, { updateMetadata: false });
  const page = doc.getPage(index);
  return (page.node.Annots()?.asArray() ?? []).map((ref) => ({ ref: ref as PDFRef, dict: doc.context.lookup(ref) as PDFDict, page: page.ref }));
}
/** Everything an annotation says, without the parts that point elsewhere. */
const facts = (a: Saved) =>
  a.dict
    .entries()
    .filter(([k]) => !['/P', '/IRT', '/Popup', '/Parent', '/AP'].includes(k.toString()))
    .map(([k, v]) => `${k}=${v}`)
    .sort()
    .join(' ');

const base = (page: string, id: string) => ({ id, page, created: Date.UTC(2026, 11, 23, 9), opacity: 1, author: ME });

beforeEach(() => {
  useStore.setState({ docs: {}, pages: [], objects: [], past: [], future: [], userName: ME });
});

describe("a file's own comments", () => {
  it('lists every comment with its author, date, quoted text, answers and status', async () => {
    await start(await reviewed());
    const all = threads();
    expect(all.map((t) => [t.index, t.kind, t.author, t.text, t.quote])).toEqual([
      [0, 'note', 'Ben Cole', REVIEW.sticky, undefined],
      [0, 'underline', 'Ben Cole', REVIEW.direct, 'Budget'],
      [0, 'highlight', 'Ana Ruiz', REVIEW.question, '4200'],
      [0, 'replacement', 'Ana Ruiz', REVIEW.replacement, 'costs'],
      [0, 'stamp', 'Ana Ruiz', '', undefined],
      [0, 'rect', 'Ana Ruiz', REVIEW.box, undefined],
      [0, 'text', 'Ben Cole', REVIEW.typed, undefined],
      [2, 'note', 'Ana Ruiz', REVIEW.last, undefined],
    ]);
    const t = thread(REVIEW.question);
    expect(outline(t)).toEqual([`Ben Cole: ${REVIEW.answer}`, `>Ana Ruiz: ${REVIEW.thanks}`]);
    // Ben changed their mind; the check mark ("Marked") is not a review status.
    expect(t.statuses.map((s) => `${s.author} ${s.state}`)).toEqual(['Ben Cole Completed']);
    expect(t.status?.state).toBe('Completed');
    expect(t.created).toBe(Date.UTC(2026, 2, 2, 9));
    expect(t.box.x).toBeCloseTo(153, 1);
    expect(t.box.y).toBeCloseTo(792 - 711, 1);
    expect(t.editable).toBe(false);
  });

  it('has none for a file with only links and form fields', async () => {
    await start(await acroForm());
    expect(threads()).toEqual([]);
  });

  it('leaves them exactly as they were when nothing about them changed', async () => {
    const bytes = await reviewed();
    const o = await start(bytes);
    const before = await annots(bytes);
    const page = o.pages[0];
    const { bytes: out } = await save(o, [{ ...base(page.id, 'n1'), type: 'note', x: 300, y: 300, color: '#fcc419', comment: 'Mine' }]);
    const after = await annots(out);
    expect(after.slice(0, before.length).map(facts)).toEqual(before.map(facts));
    // Every link between them still leads to the same neighbor, and to the page itself.
    const at = (list: Saved[], a: Saved, key: string) => list.findIndex((b) => b.ref === a.dict.get(PDFName.of(key)));
    for (const [i, a] of before.entries()) {
      for (const key of ['IRT', 'Popup', 'Parent']) expect(at(after, after[i], key)).toBe(at(before, a, key));
      if (a.dict.has(PDFName.of('P'))) expect(after[i].dict.get(PDFName.of('P'))).toBe(after[i].page);
    }
    expect((await PDFDocument.load(out)).getPageCount()).toBe(3);
  });
});

describe('answers and statuses', () => {
  it('answers anyone, at any depth, and saves standard reply annotations', async () => {
    const o = await start(await reviewed());
    addReply(thread(REVIEW.question), 'Checked against the ledger.');
    const ben = thread(REVIEW.question).replies.find((r) => r.text === REVIEW.answer)!;
    addReply(thread(REVIEW.question), 'Which Monday?', ben.id);
    const mine = thread(REVIEW.question).replies.find((r) => r.text === 'Which Monday?')!;
    addReply(thread(REVIEW.question), 'The 2nd, I see.', mine.id);
    const expected = [`Ben Cole: ${REVIEW.answer}`, `>Ana Ruiz: ${REVIEW.thanks}`, `>${ME}: Which Monday?`, `>>${ME}: The 2nd, I see.`, `${ME}: Checked against the ledger.`];
    expect(outline(thread(REVIEW.question))).toEqual(expected);

    const { bytes, warnings } = await reopened(o);
    expect(warnings).toEqual([]);
    expect(outline(thread(REVIEW.question))).toEqual(expected);
    const list = await annots(bytes);
    const reply = list.find((a) => str(a.dict, 'Contents') === 'Which Monday?')!;
    const parent = list.find((a) => str(a.dict, 'Contents') === REVIEW.answer && name(a.dict, 'Subtype') === '/Text')!;
    expect(name(reply.dict, 'Subtype')).toBe('/Text');
    expect(name(reply.dict, 'RT')).toBe('/R');
    expect(reply.dict.get(PDFName.of('IRT'))).toBe(parent.ref);
    expect(reply.dict.get(PDFName.of('P'))).toBe(reply.page);
    expect(str(reply.dict, 'T')).toBe(ME);
    // Hidden, so readers without threads don't scatter icons over the page.
    expect((reply.dict.get(PDFName.of('F')) as PDFNumber).asNumber() & 2).toBe(2);
  });

  it("saves statuses as state annotations, each following the same person's last one", async () => {
    const o = await start(await reviewed());
    setStatus(thread(REVIEW.question), 'Rejected');
    expect(thread(REVIEW.question).status).toMatchObject({ author: ME, state: 'Rejected' });
    useStore.setState({ userName: 'Ben Cole' });
    setStatus(thread(REVIEW.question), 'Accepted');
    const { bytes } = await reopened(o);
    expect(thread(REVIEW.question).statuses.map((s) => `${s.author} ${s.state}`)).toEqual([`${ME} Rejected`, 'Ben Cole Accepted']);

    const list = await annots(bytes);
    const states = list.filter((a) => a.dict.has(PDFName.of('State')) && str(a.dict, 'StateModel') === 'Review');
    const root = list.find((a) => name(a.dict, 'Subtype') === '/Highlight')!;
    const irt = (a: Saved) => a.dict.get(PDFName.of('IRT'));
    const [accepted, completed, rejected, again] = states;
    expect(states.map((a) => str(a.dict, 'State'))).toEqual(['Accepted', 'Completed', 'Rejected', 'Accepted']);
    expect(irt(accepted)).toBe(root.ref);
    expect(irt(rejected)).toBe(root.ref);
    expect(irt(again)).toBe(completed.ref);
    // The private check mark is still there.
    expect(list.some((a) => str(a.dict, 'State') === 'Marked')).toBe(true);
  });

  it('clears a status, and keeps no change when it goes back to what it was', async () => {
    const o = await start(await reviewed());
    setStatus(thread(REVIEW.sticky), 'Accepted');
    expect(useStore.getState().objects).toHaveLength(1);
    setStatus(thread(REVIEW.sticky), 'None');
    expect(useStore.getState().objects).toHaveLength(0);
    // Clearing someone else's status is a mark of one's own.
    setStatus(thread(REVIEW.question), 'None');
    expect(thread(REVIEW.question).status).toBeUndefined();
    await reopened(o);
    expect(thread(REVIEW.question).status).toBeUndefined();
    expect(thread(REVIEW.question).statuses.map((s) => s.state)).toEqual(['Completed', 'None']);
  });

  it("saves the thread of Folio's own comments, of every kind", async () => {
    const o = await start(await plain(1));
    const p = o.pages[0].id;
    const box = { x: 100, y: 200, w: 120, h: 60 };
    const objects: Obj[] = [
      { ...base(p, 'note'), type: 'note', x: 40, y: 40, color: '#fcc419', comment: 'A note' },
      { ...base(p, 'mark'), type: 'highlight', rects: [{ x: 72, y: 82, w: 60, h: 14 }], color: '#ffd43b', text: 'Plain page', comment: 'A highlight' },
      { ...base(p, 'rect'), type: 'rect', ...box, stroke: '#e03131', fill: '#ffe3e3', width: 3, comment: 'A rectangle' },
      { ...base(p, 'ellipse'), type: 'ellipse', ...box, y: 300, stroke: '#1971c2', fill: null, width: 2, comment: 'An ellipse' },
      { ...base(p, 'arrow'), type: 'arrow', x1: 300, y1: 200, x2: 400, y2: 260, stroke: '#2f9e44', width: 3, comment: 'An arrow' },
      { ...base(p, 'ink'), type: 'ink', strokes: [[300, 300, 340, 330, 380, 300]], stroke: '#1c7ed6', width: 3, comment: 'A drawing' },
      { ...base(p, 'cover'), type: 'whiteout', ...box, y: 400, color: '#ffffff', comment: 'A whiteout' },
    ];
    useStore.setState({ objects });
    for (const text of ['A note', 'A rectangle', 'A whiteout']) {
      addReply(thread(text), `Re: ${text}`);
      setStatus(thread(text), 'Completed');
    }
    const shown = await render((await save(o, objects.map((x) => ({ ...x, comment: undefined })))).bytes);
    const { bytes } = await reopened(o);
    expect(threads().map((t) => [t.kind, t.text]).sort()).toEqual(
      [['note', 'A note'], ['highlight', 'A highlight'], ['rect', 'A rectangle'], ['ellipse', 'An ellipse'], ['line', 'An arrow'], ['ink', 'A drawing'], ['note', 'A whiteout']].sort(),
    );
    for (const text of ['A note', 'A rectangle', 'A whiteout']) {
      expect(outline(thread(text))).toEqual([`${ME}: Re: ${text}`]);
      expect(thread(text).status?.state).toBe('Completed');
      expect(thread(text).editable).toBe(true);
    }
    // Shapes look the same as annotations as they do drawn on the page.
    const after = await render(bytes);
    for (const [x, y] of [[101, 230], [160, 230], [160, 300.5], [160, 330], [350, 230], [397, 258], [340, 322], [450, 230]]) expect(near(after.at(x, y), shown.at(x, y), 6)).toBe(true);
  });

  it('says so when a comment on a redaction mark is left out', async () => {
    const o = await start(await plain(1));
    const mark = { ...redaction(o.pages[0], { x: 60, y: 78, w: 100, h: 20 }), comment: 'Name of the client' };
    const { bytes, warnings } = await save(o, [mark]);
    expect(warnings.join()).toContain('Comments on redaction marks');
    expect(await annots(bytes)).toEqual([]);
  });
});

describe('changing and deleting', () => {
  it('changes the wording of your own comments only, and undoes it', async () => {
    const o = await start(await reviewed());
    useStore.setState({ userName: 'Ana Ruiz' });
    expect(thread(REVIEW.question).editable).toBe(true);
    expect(thread(REVIEW.sticky).editable).toBe(false);
    expect(thread(REVIEW.typed).editable).toBe(false);
    setCommentText(thread(REVIEW.question), 'Is 4200 final?');
    undo();
    expect(thread(REVIEW.question).text).toBe(REVIEW.question);
    setCommentText(thread(REVIEW.question), 'Is 4200 final?');
    const { bytes } = await reopened(o);
    expect(thread('Is 4200 final?').replies).toHaveLength(2);
    // The rich text copy of the old wording would win in other readers.
    const root = (await annots(bytes)).find((a) => name(a.dict, 'Subtype') === '/Highlight')!;
    expect(root.dict.has(PDFName.of('RC'))).toBe(false);
    expect(root.dict.has(PDFName.of('AP'))).toBe(true);
  });

  it('deletes a comment with its popup, answers and statuses', async () => {
    const o = await start(await reviewed());
    removeThread(thread(REVIEW.question));
    removeThread(thread(REVIEW.replacement));
    expect(threads()).toHaveLength(6);
    const { bytes } = await reopened(o);
    expect(threads()).toHaveLength(6);
    const left = (await annots(bytes)).map((a) => name(a.dict, 'Subtype'));
    expect(left.sort()).toEqual(['/FreeText', '/Link', '/Square', '/Stamp', '/Text', '/Underline']);
    for (const text of [REVIEW.question, REVIEW.answer, REVIEW.thanks, REVIEW.replacement]) expect(await says(bytes, text)).toBe(false);
  });

  it('deletes one answer and moves the answers to it up', async () => {
    const o = await start(await reviewed());
    const t = thread(REVIEW.question);
    removeReply(t, t.replies[0].id);
    addReply(thread(REVIEW.question), 'First');
    const first = thread(REVIEW.question).replies.find((r) => r.text === 'First')!;
    addReply(thread(REVIEW.question), 'Second', first.id);
    editReply(thread(REVIEW.question), first.id, 'First, reworded');
    expect(outline(thread(REVIEW.question))).toEqual([`Ana Ruiz: ${REVIEW.thanks}`, `${ME}: First, reworded`, `>${ME}: Second`]);
    removeReply(thread(REVIEW.question), first.id);
    const expected = [`Ana Ruiz: ${REVIEW.thanks}`, `${ME}: Second`];
    expect(outline(thread(REVIEW.question))).toEqual(expected);
    const { bytes } = await reopened(o);
    expect(outline(thread(REVIEW.question))).toEqual(expected);
    expect(await says(bytes, REVIEW.answer)).toBe(false);
    expect(thread(REVIEW.question).status?.state).toBe('Completed');
  });

  it('shows the page without a deleted comment', async () => {
    const o = await start(await reviewed());
    const at = (r: { at(x: number, y: number): number[] }) => r.at(450, 172);
    expect(near(at(await render(o.doc.bytes)), [0, 153, 0], 20)).toBe(true);
    removeThread(threads().find((t) => t.kind === 'stamp')!);
    const live = await buildLive(o.doc, o.pages[0], useStore.getState().objects, new Set());
    const bytes = await live.pdf.getData();
    expect(near(at(await render(bytes)), [255, 255, 255], 5)).toBe(true);
    // Everything else stays.
    expect(near((await render(bytes)).at(160, 88), [255, 209, 0], 30)).toBe(true);
  });

  it('keeps edits of a file comment out of what Folio treats as objects', async () => {
    await start(await reviewed());
    setStatus(thread(REVIEW.sticky), 'Accepted');
    const [edit] = useStore.getState().objects as ExistingObj[];
    expect(edit.type).toBe('existing');
    expect(isComment(edit)).toBe(false);
    deleteObjects([edit.id]);
    expect(threads().some((t) => t.text === REVIEW.sticky)).toBe(false);
  });
});

describe('the panel', () => {
  it('counts comments only, not form fields, signatures or other edits', async () => {
    const o = await start(await acroForm());
    const p = o.pages[0].id;
    const box = { x: 100, y: 200, w: 120, h: 60 };
    const objects: Obj[] = [
      { ...base(p, 'field'), type: 'field', kind: 'text', ...box, name: 'extra', fontSize: 0 },
      { ...base(p, 'signature'), type: 'image', ...box, src: '', signature: true },
      { ...base(p, 'text'), type: 'text', x: 10, y: 10, text: 'Typed', font: 'sans', size: 12, bold: false, italic: false, color: '#000000' },
      { ...base(p, 'white'), type: 'whiteout', ...box, color: '#ffffff' },
      { ...base(p, 'link'), type: 'link', ...box, target: { url: 'https://example.com' } },
      { ...base(p, 'shape'), type: 'rect', ...box, stroke: '#000000', fill: null, width: 1 },
    ];
    useStore.setState({ objects });
    expect(threads()).toHaveLength(0);
    const said: Obj[] = objects.map((x) => (x.type === 'rect' || x.type === 'field' ? { ...x, comment: 'About this' } : x));
    const marks: Obj[] = [
      { ...base(p, 'mark'), type: 'highlight', rects: [box], color: '#ffd43b' },
      { ...base(p, 'stamp'), type: 'stamp', ...box, name: 'Approved', label: 'APPROVED', color: '#2f9e44' },
    ];
    useStore.setState({ objects: [...said, ...marks] });
    expect(threads().map((t) => t.kind).sort()).toEqual(['field', 'highlight', 'rect', 'stamp']);
  });

  it('filters by type, author and status', async () => {
    await start(await reviewed());
    setStatus(thread(REVIEW.sticky), 'Accepted');
    const all = threads();
    const texts = (f: Partial<ThreadFilter>) => filterThreads(all, { kind: null, author: null, status: null, ...f }).map((t) => t.text);
    expect(texts({})).toHaveLength(8);
    expect(texts({ kind: 'note' })).toEqual([REVIEW.sticky, REVIEW.last]);
    // Ben answered Ana's question, so it's one of Ben's too.
    expect(texts({ author: 'Ben Cole' })).toEqual([REVIEW.sticky, REVIEW.direct, REVIEW.question, REVIEW.typed]);
    expect(texts({ status: 'Completed' })).toEqual([REVIEW.question]);
    expect(texts({ status: 'None' })).toHaveLength(6);
    expect(texts({ author: 'Ben Cole', status: 'Accepted' })).toEqual([REVIEW.sticky]);
    expect(filterChoices(all)).toEqual({
      kinds: [['note', 2], ['underline', 1], ['highlight', 1], ['replacement', 1], ['stamp', 1], ['rect', 1], ['text', 1]],
      authors: ['Ana Ruiz', 'Ben Cole'],
      statuses: [['None', 6], ['Accepted', 1], ['Completed', 1]],
    });
  });

  it('sorts by page or by date', async () => {
    await start(await reviewed());
    expect(sortThreads(threads(), 'page').map((t) => t.index)).toEqual([0, 0, 0, 0, 0, 0, 0, 2]);
    const dates = sortThreads(threads(), 'date').map((t) => t.created);
    expect(dates).toEqual([...dates].sort((a, b) => b - a));
    expect(sortThreads(threads(), 'date')[0].text).toBe(REVIEW.direct);
  });
});

describe('pages', () => {
  it('gives a duplicated page its own comments', async () => {
    const o = await start(await reviewed());
    addReply(thread(REVIEW.question), 'Before copying');
    duplicatePages([o.pages[0].id]);
    const [first, copy] = threads().filter((t) => t.text === REVIEW.question);
    expect([first.index, copy.index]).toEqual([0, 1]);
    expect(outline(copy)).toContain(`${ME}: Before copying`);
    addReply(copy, 'Only on the copy');
    removeThread(threads().find((t) => t.index === 1 && t.text === REVIEW.box)!);
    const page = useStore.getState().pages[1].id;
    actions.set({ objects: [...useStore.getState().objects, { ...base(page, 'n'), type: 'note', x: 300, y: 300, color: '#fcc419', comment: 'Note on the copy' }] });
    await reopened(o);
    const on = (i: number) => threads().filter((t) => t.index === i);
    expect(on(0).some((t) => t.text === REVIEW.box)).toBe(true);
    expect(on(1).some((t) => t.text === REVIEW.box)).toBe(false);
    expect(on(0).some((t) => t.text === 'Note on the copy')).toBe(false);
    expect(on(1).some((t) => t.text === 'Note on the copy')).toBe(true);
    expect(on(0).find((t) => t.text === REVIEW.question)!.replies).toHaveLength(3);
    expect(on(1).find((t) => t.text === REVIEW.question)!.replies).toHaveLength(4);
  });

  it('follows the page when pages move, and leaves with it', async () => {
    const o = await start(await reviewed());
    const [a, b, c] = o.pages;
    useStore.setState({ pages: [c, a] as PageItem[] });
    expect(threads()[0]).toMatchObject({ index: 0, text: REVIEW.last });
    addReply(thread(REVIEW.last), 'Moved');
    await reopened(o);
    expect(threads()[0]).toMatchObject({ index: 0, text: REVIEW.last });
    expect(outline(threads()[0])).toEqual([`${ME}: Moved`]);
    expect(buildThreads([b], [], {}, ME)).toEqual([]);
  });

  it('places comments on rotated pages', async () => {
    const doc = await PDFDocument.load(await reviewed());
    doc.getPage(0).node.set(PDFName.of('Rotate'), PDFNumber.of(90));
    await start(await doc.save());
    const box = thread(REVIEW.question).box;
    // Turned a quarter: user space (x, y) shows at (y, x).
    expect([box.x, box.y, box.w, box.h].map(Math.round)).toEqual([697, 153, 14, 26]);
  });
});

/** Whether the file still says this anywhere: in a text string, plain or UTF-16. */
async function says(bytes: Uint8Array, text: string) {
  const doc = await PDFDocument.load(bytes, { updateMetadata: false });
  const seen = (v: unknown): boolean => {
    if (v instanceof PDFHexString || v instanceof PDFString) return v.decodeText().includes(text);
    if (v instanceof PDFDict) return v.values().some(seen);
    if (v instanceof PDFArray) return v.asArray().some(seen);
    return false;
  };
  return doc.context.enumerateIndirectObjects().some(([, v]) => seen(v)) || (await bytesContain(bytes, text));
}

describe('redaction', () => {
  it('takes the whole thread of a comment on redacted text', async () => {
    const o = await start(await reviewed());
    addReply(thread(REVIEW.question), 'My own words');
    const { bytes, warnings } = await save(o, [...useStore.getState().objects, redaction(o.pages[0], { x: 151, y: 80, w: 30, h: 16 })]);
    expect(warnings).toEqual([]);
    for (const text of [REVIEW.question, REVIEW.answer, REVIEW.thanks, 'My own words', 'Completed set by']) expect(await says(bytes, text)).toBe(false);
    for (const text of [REVIEW.sticky, REVIEW.direct, REVIEW.replacement]) expect(await says(bytes, text)).toBe(true);
  });

  it("doesn't keep the page as it was before, through the comments left on it", async () => {
    const o = await start(await reviewed());
    const { bytes } = await save(o, [redaction(o.pages[0], { x: 60, y: 118, w: 300, h: 20 })]);
    // The strikethrough on that line goes; what else is on the page stays.
    expect(await says(bytes, REVIEW.question)).toBe(true);
    expect(await bytesContain(bytes, 'Second paragraph about costs in detail.) Tj\nET')).toBe(true); // pages 2 and 3
    const doc = await PDFDocument.load(bytes, { updateMetadata: false });
    const pages = doc.context.enumerateIndirectObjects().filter(([, v]) => v instanceof PDFDict && v.get(PDFName.of('Type'))?.toString() === '/Page');
    expect(pages).toHaveLength(3);
  });

  it('says that comments became part of the image when a page has to be flattened', async () => {
    const doc = await PDFDocument.load(await opaqueForm(), { updateMetadata: false });
    const page = doc.getPage(0);
    const note = { Type: 'Annot', Subtype: 'Text', Rect: [500, 700, 520, 720], P: page.ref, Contents: PDFHexString.fromText('About this page') };
    page.node.addAnnot(doc.context.register(doc.context.obj(note as never)));
    const o = await start(await doc.save());
    const { bytes, warnings } = await save(o, [redaction(o.pages[0], { x: 60, y: 380, w: 240, h: 140 })]);
    expect(warnings.join()).toContain('Its earlier comments became part of the image.');
    expect(await says(bytes, 'About this page')).toBe(false);
  });
});

describe('the summary', () => {
  const paper: [number, number] = [612, 792];

  it('lists every comment with its page, author, date, quoted text, status and answers', async () => {
    const o = await start(await reviewed());
    addReply(thread(REVIEW.sticky), 'Added on page 2.');
    setStatus(thread(REVIEW.sticky), 'Rejected');
    const p = o.pages[1].id;
    actions.set({ objects: [...useStore.getState().objects, { ...base(p, 'n'), type: 'note', x: 72, y: 300, color: '#fcc419', comment: 'First line\nSecond line, für Übersicht' }] });
    const bytes = await buildSummary(threads(), { name: 'budget.pdf', paper, now: Date.UTC(2026, 11, 23, 12) });
    const text = (await pageTexts(bytes)).join('\n');
    const flat = text.replace(/\s+/g, ' ');
    expect(flat).toContain('budget.pdf');
    expect(flat).toContain('9 comments · 3 replies · 1 rejected · 1 completed · 7 without a status');
    expect(flat).toContain(`By Ana Ruiz, Ben Cole, ${ME}`);
    // In reading order, each page's comments under its heading.
    const at = (s: string) => {
      expect(flat).toContain(s);
      return flat.indexOf(s);
    };
    const order = ['Page 1', '1. Note · Ben Cole', REVIEW.sticky, 'Added on page 2.', '2. Underline · Ben Cole', '3. Highlight · Ana Ruiz', '4200', REVIEW.question, REVIEW.answer, REVIEW.thanks, '4. Replacement', 'costs', REVIEW.replacement, 'Page 2', '8. Note', 'First line', 'Page 3', REVIEW.last].map(at);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(flat).toContain(`Rejected by ${ME}`);
    expect(flat).toContain('Completed by Ben Cole');
    expect(flat).toContain(new Date(Date.UTC(2026, 2, 2, 9)).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }).replace(/\s+/g, ' '));
    expect(text).toMatch(/First line\n+Second line, für Übersicht/);
    // The stamp has neither text nor a quote.
    expect(flat).toContain('No text');
  });

  it('runs over as many pages as it needs, inside the margins', async () => {
    const o = await start(await plain(1));
    const objects: Obj[] = Array.from({ length: 60 }, (_, i) => ({
      ...base(o.pages[0].id, `n${i}`),
      type: 'note',
      x: 20,
      y: 10 + i * 12,
      color: '#fcc419',
      comment: `Comment number ${i + 1}. ${'A long explanation that wraps. '.repeat(8)}`,
      replies: [{ id: `r${i}`, author: 'Ben Cole', created: 0, text: 'Averyveryverylongwordwithoutanyspaces'.repeat(6) }],
    }));
    useStore.setState({ objects });
    const bytes = await buildSummary(threads(), { name: 'long.pdf', paper });
    const pages = await pageTexts(bytes);
    expect(pages.length).toBeGreaterThan(5);
    for (const n of [1, 30, 60]) expect(pages.join('\n')).toContain(`Comment number ${n}.`);
    for (let i = 0; i < pages.length; i++)
      for (const t of await textPositions(bytes, i)) {
        expect(t.x).toBeGreaterThanOrEqual(53);
        expect(t.x + t.w).toBeLessThanOrEqual(612 - 53);
        expect(t.y).toBeGreaterThan(40);
      }
  });
});
