/**
 * Batch runs (src/lib/batch): steps over many files, with good, protected and
 * damaged files mixed, and what ends up in the results.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { strFromU8, unzipSync } from 'fflate';
import { PDFDocument } from '@cantoo/pdf-lib';

// Nothing here has a window: the store, the file pickers and the recognition engine are stood in for.
vi.mock('../src/store', () => ({ actions: { get: () => ({}), set() {} }, insertDocuments: async () => {}, openDocuments: async () => null, toast() {} }));
vi.mock('../src/lib/files', () => ({ download: async () => true, pickFiles: async () => [], isPathRef: () => false }));
const scanWords = vi.hoisted(() => ({ page: null as unknown }));
vi.mock('../src/lib/ocr', () => ({
  recognizeText: async () => {},
  recognizeScans: async (docs: Record<string, SourceDoc>, pages: PageItem[]) => {
    const found: Record<string, unknown> = {};
    for (const p of pages) if (!(await getText(docs[p.src], p.index)).items.length) found[ocrKey(p)] = scanWords.page;
    return found;
  },
}));
/** The disk the desktop app writes to, by lower-case path. */
const disk = vi.hoisted(() => new Map<string, Uint8Array>());
vi.mock('../src/lib/native', async (original) => ({
  ...(await original<typeof import('../src/lib/native')>()),
  pathsExist: async (paths: string[]) => paths.map((p) => disk.has(p.toLowerCase())),
  writeNewPath: async (path: string, bytes: Uint8Array) => {
    if (disk.has(path.toLowerCase())) return false;
    disk.set(path.toLowerCase(), bytes);
    return true;
  },
}));

import { outputTo, type BatchInput, type BatchOutput } from '../src/lib/batch/files';
import { COMBINED, runBatch, startingRows, StopSignal, summary, type Row } from '../src/lib/batch/run';
import { addStep, canMove, continueNumbers, deleteSet, loadSets, missing, newStep, saveSet, savesPdf, type Step, type StepKind, type StepOf } from '../src/lib/batch/steps';
import { BATES, saveBates, savedBates } from '../src/lib/pagemarks';
import { getText } from '../src/lib/pdfjs';
import { ocrKey } from '../src/lib/ocrModel';
import type { PageItem, SourceDoc } from '../src/types';
import { encrypted, picture, plain, scanned, SCAN, SECRET } from './fixtures';
import { pageImages, pageTexts, pdfOf, squash } from './helpers';

const encode = (s: string) => new TextEncoder().encode(s);

function file(name: string, bytes: Uint8Array, dir = ''): BatchInput {
  return { id: `${dir}/${name}`, name, dir, size: bytes.length, read: async () => new File([bytes as BlobPart], name) };
}

/** A step with its defaults changed. */
const step = <K extends StepKind>(kind: K, patch: Partial<StepOf<K>> = {}) => ({ ...newStep(kind), ...patch }) as StepOf<K>;
const bates = (patch: Partial<typeof BATES> = {}) => step('bates', { options: { ...BATES, prefix: 'ABC', ...patch } });

interface Ran {
  rows: Row[];
  row(name: string): Row;
  files: Record<string, Uint8Array>;
}

async function run(inputs: BatchInput[], steps: Step[], opts: { stop?: StopSignal; onUpdate?: (id: string, patch: Partial<Row>) => void; out?: BatchOutput } = {}): Promise<Ran> {
  let rows = startingRows(inputs, steps);
  const files: Record<string, Uint8Array> = {};
  const zip = outputTo({ kind: 'zip' });
  const out: BatchOutput = opts.out ?? {
    async save(dir, stem, ext, bytes, label) {
      const saved = await zip.save(dir, stem, ext, bytes, label);
      files[dir ? `${dir}/${saved.name}` : saved.name] = bytes;
      return saved;
    },
    finish: async () => {},
  };
  await runBatch(inputs, steps, out, {
    stop: opts.stop ?? new StopSignal(),
    author: 'Tester',
    update: (id, patch) => {
      rows = rows.map((r) => (r.id === id ? { ...r, ...patch } : r));
      opts.onUpdate?.(id, patch);
    },
  });
  return { rows, files, row: (name) => rows.find((r) => r.name === name)! };
}

beforeEach(() => {
  localStorage.clear();
  disk.clear();
});

describe('Mixed files', () => {
  it('goes on past protected, damaged and empty files, and says why each failed', async () => {
    const good = await plain(2);
    const inputs = [
      file('one.pdf', good),
      file('secret.pdf', await encrypted('user')),
      file('cut off.pdf', good.slice(0, good.length / 2)),
      file('restricted.pdf', await encrypted('owner')),
      file('web page.pdf', encode('<html>Not found</html>')),
      file('empty.pdf', new Uint8Array()),
      { ...file('gone.pdf', good), read: () => Promise.reject(new Error('it was moved')) },
      file('letter.docx', encode('PK')),
      file('notes.xyz', encode('?')),
      file('last.pdf', await plain(3)),
    ];
    const { row, rows, files } = await run(inputs, [bates()]);
    expect(row('secret.pdf')).toMatchObject({ status: 'failed', detail: expect.stringMatching(/password/) });
    expect(row('cut off.pdf')).toMatchObject({ status: 'failed', detail: expect.stringMatching(/Damaged/) });
    expect(row('web page.pdf')).toMatchObject({ status: 'failed', detail: expect.stringMatching(/not really a PDF/) });
    expect(row('empty.pdf')).toMatchObject({ status: 'failed', detail: 'The file is empty' });
    expect(row('gone.pdf')).toMatchObject({ status: 'failed', detail: expect.stringMatching(/moved/) });
    expect(row('letter.docx')).toMatchObject({ status: 'skipped', detail: expect.stringMatching(/Convert to PDF/) });
    expect(row('notes.xyz').status).toBe('skipped');
    expect(Object.keys(files)).toEqual(['one.pdf', 'restricted.pdf', 'last.pdf']);
    expect(summary(rows)).toBe('3 of 10 files done · 5 failed · 2 skipped');

    // The numbers run on from file to file, without gaps for the ones that failed.
    expect(row('one.pdf').notes).toContain('ABC000001 to ABC000002');
    expect(row('last.pdf').notes).toContain('ABC000004 to ABC000006');
    const texts = [...(await pageTexts(files['one.pdf'])), ...(await pageTexts(files['restricted.pdf'])), ...(await pageTexts(files['last.pdf']))];
    expect(texts.map((t) => /ABC\d+/.exec(t)?.[0])).toEqual([1, 2, 3, 4, 5, 6].map((n) => `ABC00000${n}`));
    // The page's own text is still there, and losing the restrictions is mentioned.
    expect(texts[2]).toContain(SECRET.text);
    expect(row('restricted.pdf').notes.join()).toMatch(/protection/);
    // Numbering can continue in the next run.
    expect(savedBates()).toMatchObject({ prefix: 'ABC', start: 7 });
  });

  it('reports a file whose result cannot be saved, and does not reuse or lose numbers', async () => {
    const zip = outputTo({ kind: 'zip' });
    let n = 0;
    const saved: Uint8Array[] = [];
    const out: BatchOutput = {
      save: async (...a) => {
        if (++n === 2) throw new Error('the disk is full');
        saved.push(a[3]);
        return zip.save(...a);
      },
      finish: async () => {},
    };
    const { row } = await run([file('a.pdf', await plain(1)), file('b.pdf', await plain(1)), file('c.pdf', await plain(1))], [bates()], { out });
    expect(row('b.pdf')).toMatchObject({ status: 'failed', detail: 'Couldn’t be saved: the disk is full' });
    expect((await Promise.all(saved.map((b) => pageTexts(b)))).map(([t]) => /ABC\d+/.exec(t)![0])).toEqual(['ABC000001', 'ABC000002']);
  });

  it('stops when cancelled, keeping what is finished', async () => {
    const stop = new StopSignal();
    const inputs = [file('a.pdf', await plain(1)), file('b.pdf', await plain(1)), file('c.pdf', await plain(1))];
    const { rows, files } = await run(inputs, [step('watermark'), bates()], {
      stop,
      onUpdate: (id, patch) => {
        if (id === '/b.pdf' && patch.detail === 'Writing the PDF…') stop.stop();
      },
    });
    expect(rows.map((r) => r.status)).toEqual(['done', 'cancelled', 'cancelled']);
    expect(Object.keys(files)).toEqual(['a.pdf']);
    expect(savedBates().start).toBe(2);
  });

  it('gives up waiting for something slow the moment it is cancelled', async () => {
    const stop = new StopSignal();
    setTimeout(() => stop.stop(), 20);
    const never = { ...file('slow.pdf', await plain(1)), read: () => stop.stopped };
    const { rows } = await run([never], [bates()], { stop });
    expect(rows[0].status).toBe('cancelled');
  });
});

describe('Steps', () => {
  it('converts images and text, and leaves files that are PDFs already', async () => {
    const { row, files } = await run(
      [file('photo.png', picture(80, 60)), file('notes.md', encode('# Minutes\n\nEveryone agreed.')), file('done.pdf', await plain(1)), file('report.docx', encode('PK')), file('broken.png', encode('no'))],
      [step('convert')],
    );
    expect(Object.keys(files)).toEqual(['photo.pdf', 'notes.pdf']);
    expect((await pageImages(files['photo.pdf'])).length).toBe(1);
    expect((await pageTexts(files['notes.pdf']))[0]).toContain('Everyone agreed.');
    expect(row('done.pdf')).toMatchObject({ status: 'skipped', detail: 'Already a PDF' });
    expect(row('report.docx')).toMatchObject({ status: 'failed', detail: expect.stringMatching(/desktop app/) });
    expect(row('broken.png').status).toBe('failed');
  });

  it('recognizes scans and copies files without any as they are', async () => {
    const scan = await scanned();
    scanWords.page = scan.ocr;
    const digital = await plain(1);
    const { row, files } = await run([file('scan.pdf', scan.bytes), file('digital.pdf', digital)], [step('ocr')]);
    expect(squash((await pageTexts(files['scan.pdf']))[0])).toContain(squash(SCAN.lines[0]));
    expect(row('scan.pdf').notes[0]).toMatch(/^Recognized \d+ words on 1 page$/);
    expect(row('digital.pdf').notes).toEqual(['No scanned pages']);
    expect(files['digital.pdf']).toEqual(digital);
  });

  it('exports with what came before, and saves the PDF only if asked or if steps follow', async () => {
    const scan = await scanned();
    scanWords.page = scan.ocr;
    const inputs = [file('scan.pdf', scan.bytes)];
    const word = await run(inputs, [step('ocr'), step('export')]);
    expect(Object.keys(word.files)).toEqual(['scan.docx']);
    expect(strFromU8(unzipSync(word.files['scan.docx'])['word/document.xml'])).toContain('Northwind');
    expect(Object.keys((await run(inputs, [step('export', { keepPdf: true })])).files)).toEqual(['scan.docx', 'scan.pdf']);

    const after = await run([file('a.pdf', await plain(1))], [step('export'), bates()]);
    expect(strFromU8(unzipSync(after.files['a.docx'])['word/document.xml'])).not.toContain('ABC000001');
    expect((await pageTexts(after.files['a.pdf']))[0]).toContain('ABC000001');
  });

  it('protects the PDF with the password', async () => {
    const { files } = await run([file('a.pdf', await plain(1))], [step('password', { password: 'pass phrase' })]);
    await expect(PDFDocument.load(files['a.pdf'])).rejects.toThrow(/encrypt/i);
    expect((await pageTexts(files['a.pdf'], 'pass phrase'))[0]).toContain('Plain page 1');
  });

  it('reduces a file with a large picture, and copies one that would not get smaller', async () => {
    const doc = await PDFDocument.create();
    const noisy = picture(1600, 1200, 'png', (u, v) => [(u * 9301 + v * 49297) % 256, (u * 233280) % 256, (v * 7919) % 256]);
    doc.addPage([400, 300]).drawImage(await doc.embedPng(noisy), { x: 50, y: 50, width: 200, height: 150 });
    const big = await doc.save();
    const small = await (await PDFDocument.load(await plain(1))).save();
    const { row, files } = await run([file('big.pdf', big), file('small.pdf', small)], [step('reduce')]);
    expect(files['big.pdf'].length).toBeLessThan(big.length / 2);
    expect(row('big.pdf').notes[0]).toMatch(/→.*\(−\d+%\)/);
    expect(files['small.pdf'].length).toBeLessThanOrEqual(small.length);
  });
});

describe('Combine', () => {
  it('joins the files that work, in order, with earlier steps on each and later ones on the whole', async () => {
    const inputs = [file('b.pdf', await plain(2)), file('bad.pdf', encode('x')), file('a.png', picture(40, 40)), file('c.pdf', await plain(1))];
    const steps = [
      step('convert'),
      bates(),
      step('combine', { name: 'Case: 12' }),
      step('pageNumbers', { options: { format: 'p{n} of {total} {file}', pos: 'tc', start: 1, size: 10, margin: 30, color: '#000000', skipFirst: false } }),
    ];
    const { row, rows, files } = await run(inputs, steps);
    expect(Object.keys(files)).toEqual(['Case- 12.pdf']);
    const texts = await pageTexts(files['Case- 12.pdf']);
    expect(texts.map((t) => /ABC\d+/.exec(t)?.[0])).toEqual(['ABC000001', 'ABC000002', 'ABC000003', 'ABC000004']);
    expect(texts.map((t) => /p\d of \d Case- 12/.exec(t)?.[0])).toEqual([1, 2, 3, 4].map((n) => `p${n} of 4 Case- 12`));
    expect(row('b.pdf')).toMatchObject({ status: 'done', detail: 'In the combined PDF, pages 1 to 2' });
    expect(row('a.png').detail).toBe('In the combined PDF, page 3');
    expect(row('bad.pdf').status).toBe('failed');
    expect(rows.at(-1)).toMatchObject({ id: COMBINED, status: 'done', detail: 'Saved Case- 12.pdf' });
    expect(summary(rows)).toBe('3 of 4 files done · 1 failed');
  });

  it('says so when no file could be used', async () => {
    const { rows, files } = await run([file('bad.pdf', encode('x'))], [step('combine')]);
    expect(rows.map((r) => r.status)).toEqual(['failed', 'failed']);
    expect(files).toEqual({});
  });
});

describe('Saving', () => {
  it('never replaces a file, and keeps subfolders apart', async () => {
    const original = await plain(1);
    disk.set('c:\\in\\report.pdf', original);
    disk.set('c:\\in\\report (reduced).pdf', original);
    const out = outputTo({ kind: 'path', path: 'C:\\In\\' });
    const { rows } = await run([file('Report.pdf', original), file('Report.pdf', original, '2024/May'), file('new.pdf', original)], [step('reduce')], { out });
    expect(rows.map((r) => r.saved[0].name)).toEqual(['Report (reduced 2).pdf', 'Report.pdf', 'new.pdf']);
    expect([...disk.keys()].slice(2)).toEqual(['c:\\in\\report (reduced 2).pdf', 'c:\\in\\2024\\may\\report.pdf', 'c:\\in\\new.pdf']);
    expect(disk.get('c:\\in\\report.pdf')).toBe(original);
  });

  it('gives two files with the same name different results', async () => {
    const { files } = await run([file('a.md', encode('one')), file('a.txt', encode('two'))], [step('convert')]);
    expect(Object.keys(files)).toEqual(['a.pdf', 'a (2).pdf']);
  });
});

describe('Step order and saved sets', () => {
  it('keeps conversion first and the password last', () => {
    let steps: Step[] = [];
    for (const kind of ['password', 'bates', 'convert', 'reduce'] as const) steps = addStep(steps, newStep(kind));
    expect(steps.map((s) => s.kind)).toEqual(['convert', 'bates', 'reduce', 'password']);
    expect(canMove(steps, 1, -1)).toBe(false);
    expect(canMove(steps, 1, 1)).toBe(true);
    expect(canMove(steps, 2, 1)).toBe(false);
  });

  it('knows when the PDF itself is a result', () => {
    expect(savesPdf([newStep('ocr')])).toBe(true);
    expect(savesPdf([newStep('ocr'), newStep('export')])).toBe(false);
    expect(savesPdf([newStep('export'), newStep('bates')])).toBe(true);
    expect(savesPdf([step('export', { keepPdf: true })])).toBe(true);
  });

  it('goes on after the last Bates number when steps are used again', () => {
    saveBates({ ...BATES, prefix: 'A-' }, 41);
    const starts = continueNumbers([bates({ prefix: 'A-', start: 1 }), bates({ prefix: 'B-', start: 7 }), bates({ prefix: 'A-', start: 500 })]);
    expect(starts).toMatchObject([{ options: { prefix: 'A-', start: 41 } }, { options: { prefix: 'B-', start: 7 } }, { options: { start: 500 } }]);
  });

  it('stores no password, and asks for it again', () => {
    const secret = 'hunter2-hunter2';
    const steps = [bates({ digits: 8 }), step('export', { format: 'xlsx' }), step('password', { password: secret })];
    expect(missing(steps[2])).toBeNull();
    const [set] = saveSet(' Discovery ', steps);
    expect(set.name).toBe('Discovery');
    expect(set.steps).toMatchObject([{ kind: 'bates', options: { prefix: 'ABC', digits: 8 } }, { kind: 'export', format: 'xlsx' }, { kind: 'password', password: '' }]);
    expect(missing(set.steps[2])).toMatch(/password/);
    for (let i = 0; i < 20; i++) expect(localStorage.getItem('folio.batchSets')).not.toContain(secret);
    // Saving under the same name replaces the set.
    expect(saveSet('discovery', [newStep('ocr')])).toHaveLength(1);
    expect(deleteSet('Discovery')).toEqual([]);
  });

  it('survives stored settings it does not understand', () => {
    localStorage.setItem('folio.batchSets', JSON.stringify([{ name: 'Old', steps: [{ kind: 'fax' }, { kind: 'bates', options: { digits: 900, pos: 'zz' } }, null] }, 7]));
    expect(loadSets()).toMatchObject([{ name: 'Old', steps: [{ kind: 'bates', options: { digits: 15, pos: BATES.pos } }] }]);
    localStorage.setItem('folio.batchSets', 'not json');
    expect(loadSets()).toEqual([]);
  });

  it('opens results with a browser that reads them', async () => {
    const { files } = await run([file('a.pdf', await plain(1))], [step('watermark')]);
    expect((await pdfOf(files['a.pdf'])).numPages).toBe(1);
    expect((await pageTexts(files['a.pdf']))[0]).toContain('CONFIDENTIAL');
  });
});
