import { useState } from 'react';
import type { CropBox, PageItem, Rect } from '../types';
import { actions, commit, setTool, toast, useStore } from '../store';
import { contentBox, cropFromMargins, marginsOf, type Margins } from '../lib/crop';
import { parseRange } from '../lib/pageranges';
import { Button, Field, Modal, Segmented, Toggle } from './ui';

const { get, set } = actions;
const close = () => set({ dialog: null });

type Scope = 'page' | 'selected' | 'all' | 'range';
const SIDES: (keyof Margins)[] = ['top', 'bottom', 'left', 'right'];
const SIDE_LABEL: Record<keyof Margins, string> = { top: 'Top', bottom: 'Bottom', left: 'Left', right: 'Right' };

/** Points to inches as typed in the margin fields, and back. */
const toIn = (pt: number) => (Math.round((pt / 72) * 100) / 100).toString();
const toPt = (v: string) => Math.max(0, Number(v.replace(',', '.')) || 0) * 72;

/** Sets the crop of the given pages as one undoable step. */
function setCrops(crops: Map<string, CropBox | undefined>) {
  commit((s) => ({
    pages: s.pages.map((p) => {
      if (!crops.has(p.id)) return p;
      const crop = crops.get(p.id);
      const next = { ...p, crop };
      if (!crop) delete next.crop;
      return next;
    }),
  }));
}

/**
 * Crop pages: the margins of a box drawn on one page (or that page's crop),
 * applied to that page, the selected pages, all pages or a range; or each
 * page cropped to its own content (white margins removed).
 */
export function CropDialog({ page: pageId, rect }: { page: string; rect?: Rect }) {
  const pages = useStore((s) => s.pages);
  const selection = useStore((s) => s.pageSelection);
  const page = pages.find((p) => p.id === pageId);
  const start = rect ?? page?.crop ?? (page ? { x: 0, y: 0, w: page.w, h: page.h } : { x: 0, y: 0, w: 0, h: 0 });
  const startMargins = page ? marginsOf(page, start) : { left: 0, top: 0, right: 0, bottom: 0 };
  const [margins, setMargins] = useState<Record<keyof Margins, string>>({
    top: toIn(startMargins.top),
    bottom: toIn(startMargins.bottom),
    left: toIn(startMargins.left),
    right: toIn(startMargins.right),
  });
  const [auto, setAuto] = useState(false);
  const [scope, setScope] = useState<Scope>(selection.length > 1 && selection.includes(pageId) ? 'selected' : 'page');
  const [range, setRange] = useState('');
  const [remove, setRemove] = useState(!!page?.crop?.remove);
  const [working, setWorking] = useState(false);

  if (!page) return null;

  const targets = (): PageItem[] => {
    const s = get();
    if (scope === 'page') return s.pages.filter((p) => p.id === pageId);
    if (scope === 'selected') return s.pages.filter((p) => s.pageSelection.includes(p.id));
    if (scope === 'range') return parseRange(range, s.pages.length).map((i) => s.pages[i]);
    return s.pages;
  };
  const list = targets();
  // A margin left as shown keeps its exact value (the field rounds to hundredths of an inch).
  const exact = (k: keyof Margins) => (margins[k] === toIn(startMargins[k]) ? startMargins[k] : toPt(margins[k]));
  const m: Margins = { top: exact('top'), bottom: exact('bottom'), left: exact('left'), right: exact('right') };
  const preview = cropFromMargins(page, m);
  const size = preview ?? { w: page.w, h: page.h };

  const apply = async () => {
    if (!list.length || working) return;
    const crops = new Map<string, CropBox | undefined>();
    if (auto) {
      setWorking(true);
      const s = get();
      let blank = 0;
      try {
        for (const [i, p] of list.entries()) {
          if (list.length > 1) set({ busy: `Finding margins on page ${s.pages.indexOf(p) + 1} (${i + 1} of ${list.length})…` });
          const doc = s.docs[p.src];
          const box = doc ? await contentBox(doc, p, s.objects.filter((o) => o.page === p.id)) : null;
          if (!box) {
            blank++;
            continue;
          }
          crops.set(p.id, cropFromMargins(p, marginsOf(p, box), remove));
        }
      } catch (e) {
        console.error(e);
        toast(`Couldn't find the margins: ${(e as Error).message}`, 'error');
        return;
      } finally {
        set({ busy: null });
        setWorking(false);
      }
      if (blank) toast(`${blank} blank page${blank === 1 ? ' was' : 's were'} left as ${blank === 1 ? 'it was' : 'they were'}.`, 'info');
    } else {
      for (const p of list) crops.set(p.id, cropFromMargins(p, m, remove));
    }
    if (!crops.size) return;
    setCrops(crops);
    const n = crops.size;
    toast(`Cropped ${n} page${n === 1 ? '' : 's'}${remove ? '; content outside the box is deleted when you save' : ''}`, 'success');
    close();
    setTool('select');
  };

  const uncrop = () => {
    const crops = new Map<string, CropBox | undefined>(list.filter((p) => p.crop).map((p) => [p.id, undefined]));
    if (crops.size) setCrops(crops);
    close();
  };

  const scopes: { value: Scope; label: string }[] = [{ value: 'page', label: `Page ${pages.indexOf(page) + 1}` }];
  if (selection.length > 1) scopes.push({ value: 'selected', label: `Selected (${selection.length})` });
  scopes.push({ value: 'all', label: 'All pages' }, { value: 'range', label: 'Range' });

  return (
    <Modal
      title="Crop pages"
      onClose={close}
      width={500}
      footer={
        <>
          {list.some((p) => p.crop) && (
            <Button variant="ghost" onClick={uncrop}>
              Remove crop
            </Button>
          )}
          <span className="spacer" />
          <Button onClick={close}>Cancel</Button>
          <Button variant="primary" disabled={!list.length || working} onClick={() => void apply()}>
            {working ? 'Cropping…' : 'Crop'}
          </Button>
        </>
      }
    >
      <Toggle checked={auto} onChange={setAuto} label="Remove white margins (crop each page to what's printed on it)" />
      {!auto && (
        <Field label="Margins (inches)" hint={`The crop box is ${toIn(size.w)} × ${toIn(size.h)} in on page ${pages.indexOf(page) + 1}. Other pages keep the same margins.`}>
          <div className="crop-margins">
            {SIDES.map((k) => (
              <label key={k} className="field">
                <span className="field-label">{SIDE_LABEL[k]}</span>
                <input className="input" inputMode="decimal" value={margins[k]} onChange={(e) => setMargins({ ...margins, [k]: e.target.value })} />
              </label>
            ))}
          </div>
        </Field>
      )}
      <Field label="Pages">
        <div className="row">
          <Segmented value={scope} onChange={setScope} options={scopes} />
          {scope === 'range' && <input className="input" placeholder="e.g. 1-3, 5" value={range} onChange={(e) => setRange(e.target.value)} />}
        </div>
      </Field>
      <Toggle checked={remove} onChange={setRemove} label="Delete the content outside the crop box when saving" />
      <p className="field-hint crop-note">
        {remove
          ? "Text, images and drawings outside the box are removed from the file, as with a redaction."
          : 'The content outside stays in the file, hidden by the crop box; any PDF editor can uncrop it.'}
      </p>
    </Modal>
  );
}
