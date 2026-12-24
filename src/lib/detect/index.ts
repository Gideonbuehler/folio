/**
 * "Detect form fields": looks at each page of a flat form for the places that
 * want an answer and puts designed fields there, all in one undo step.
 */
import type { FieldObj, PageItem, Rect } from '../../types';
import { actions, commit, setTool, toast } from '../../store';
import { namesInUse, primeFieldNames } from '../forms';
import { isScanned, recognizeText } from '../ocr';
import { ocrKey } from '../ocrModel';
import { loadSource } from '../pdfjs';
import { uid } from '../util';
import type { Detected } from './fields';
import { detectOnPage } from './page';

const { get, set } = actions;

/** The page as it looks now, with edits and drawings on it; the source page itself when there are none. */
async function currentPage(p: PageItem) {
  const s = get();
  const drawn = s.objects.filter((o) => o.page === p.id && o.type !== 'field');
  if (!drawn.length) return s.docs[p.src].pdf.getPage(p.index + 1);
  const { buildPdf } = await import('../export');
  // User rotation and cropping stay out of it so page space is the same.
  const page = { ...p, rotation: 0 as const, crop: undefined };
  const { bytes } = await buildPdf({ docs: s.docs, pages: [page], objects: drawn, meta: s.meta });
  const { doc } = await loadSource(bytes, s.fileName, async () => null);
  return doc.pdf.getPage(1);
}

const middleIn = (r: Rect, box: Rect) => r.x + r.w / 2 > box.x && r.x + r.w / 2 < box.x + box.w && r.y + r.h / 2 > box.y && r.y + r.h / 2 < box.y + box.h;

/** A detected place as a field that can be adjusted. The form already draws its line or box. */
export function toField(d: Detected, page: string, author: string): FieldObj {
  // Text sized to a tall box would fill it with one word.
  const f: FieldObj = { id: uid(), page, created: Date.now(), author, opacity: 1, type: 'field', kind: d.kind, x: d.x, y: d.y, w: d.w, h: d.h, name: d.name, fontSize: d.kind === 'multiline' ? 10 : 0, bare: true };
  if (d.full) f.tooltip = d.full;
  if (d.choice) f.choice = d.choice;
  if (d.comb) Object.assign(f, { comb: true, maxLength: d.comb });
  return f;
}

const plural = (n: number, what: string) => `${n} ${what}${n === 1 ? '' : 's'}`;

/** Detects fields on the given pages, or the whole document. Returns how many were added. */
export async function detectFormFields(pageIds?: string[]): Promise<number> {
  if (get().busy) return 0;
  const want = pageIds ? new Set(pageIds) : null;
  const wanted = () => get().pages.filter((p) => !want || want.has(p.id));
  if (!wanted().length) return 0;

  // Labels on a scan are only known once its text is recognized.
  const unread = async () => {
    const out: PageItem[] = [];
    for (const p of wanted()) if (!get().ocr[ocrKey(p)] && get().docs[p.src] && (await isScanned(get().docs[p.src], p))) out.push(p);
    return out;
  };
  let skip = await unread();
  if (skip.length) {
    await recognizeText(skip.map((p) => p.id));
    skip = await unread();
    if (skip.length === wanted().length) return 0; // stopped
  }

  const pages = wanted().filter((p) => !skip.includes(p));
  const added: FieldObj[] = [];
  set({ busy: 'Looking for form fields…', editing: null });
  try {
    await primeFieldNames();
    const names = namesInUse();
    for (const [i, p] of pages.entries()) {
      if (pages.length > 1) set({ busy: `Looking for form fields: page ${i + 1} of ${pages.length}…` });
      const s = get();
      const taken = s.objects.filter((o): o is FieldObj => o.type === 'field' && o.page === p.id);
      const found = await detectOnPage(await currentPage(p), { ocr: s.ocr[ocrKey(p)], taken, names });
      for (const d of found) {
        if (p.crop && !middleIn(d, p.crop)) continue;
        names.add(d.name);
        added.push(toField(d, p.id, s.userName));
      }
    }
    if (!added.length) {
      toast(pages.length === 1 ? 'No blanks to fill in were found on this page' : 'No blanks to fill in were found', 'info');
      return 0;
    }
    commit((s) => ({ objects: [...s.objects, ...added] }));
    setTool('select');
    const on = new Set(added.map((f) => f.page)).size;
    toast(`Added ${plural(added.length, 'field')}${pages.length > 1 ? ` on ${plural(on, 'page')}` : ''}. Check them, then make them fillable or save.`, 'success');
    if (skip.length) toast(`${plural(skip.length, 'scanned page')} skipped: the text there isn't recognized yet`, 'info');
    return added.length;
  } catch (e) {
    console.error(e);
    toast(`Couldn't look for form fields: ${(e as Error).message}`, 'error');
    return 0;
  } finally {
    set({ busy: null });
  }
}
