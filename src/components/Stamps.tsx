import { useEffect, useMemo, useState } from 'react';
import { ImagePlus, Plus, Stamp, Trash2 } from 'lucide-react';
import type { PageItem, StampObj } from '../types';
import { actions, setTool, setUserName, toast, useStore } from '../store';
import { pickFiles } from '../lib/files';
import { useFontsVersion } from '../lib/fonts';
import { normalizeImage } from '../lib/images';
import { DYNAMIC_STAMPS, loadStamps, placeStamp, setCustomStamps, STAMPS, useStamps, type StampDesign } from '../lib/stamps';
import { loadImage, uid } from '../lib/util';
import { StampShape } from './objects';
import { Button, ColorButton, Field, Modal, Popover, Segmented, Toggle, usePopover } from './ui';

const S = 18;

/** A stand-in page big enough that a preview is drawn at its natural size. */
const ANYWHERE = { id: '', rotation: 0, w: 4000, h: 4000 } as PageItem;

function StampPreview({ design }: { design: StampDesign }) {
  const user = useStore((s) => s.userName);
  const fonts = useFontsVersion();
  const o: StampObj = useMemo(
    () => placeStamp(design, ANYWHERE, { x: 1000, y: 1000 }, { id: 'preview', user }),
    // Measured again once the stamp font has loaded.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [design, user, fonts],
  );
  return (
    <svg className="stamp-preview" viewBox={`${o.x - 1} ${o.y - 1} ${o.w + 2} ${o.h + 2}`} role="img" aria-label={design.label || 'Picture stamp'}>
      <StampShape o={o} />
    </svg>
  );
}

/** Toolbar button that opens the stamp palette; picking one turns on the stamp tool. */
export function StampsButton() {
  const active = useStore((s) => s.tool === 'stamp');
  const custom = useStamps((s) => s.custom);
  const current = useStamps((s) => s.current);
  const p = usePopover();
  useEffect(() => {
    if (p.open) void loadStamps();
  }, [p.open]);

  const pick = (d: StampDesign) => {
    useStamps.setState({ current: d });
    setTool('stamp');
    p.close();
  };
  const tile = (d: StampDesign) => (
    <button key={d.id} type="button" className={`stamp-tile ${active && current.id === d.id ? 'on' : ''}`} onClick={() => pick(d)}>
      <StampPreview design={d} />
    </button>
  );

  return (
    <>
      <button
        ref={p.anchor}
        type="button"
        className={`icon-btn ${active ? 'active' : ''}`}
        aria-label="Stamp"
        aria-haspopup="dialog"
        aria-expanded={p.open}
        data-tip={p.open ? undefined : 'Stamp  ·  P'}
        onClick={p.toggle}
      >
        <Stamp size={S} />
      </button>
      <Popover anchor={p.anchor} open={p.open} onClose={p.close} className="stamp-palette">
        <div className="stamp-head">
          <span className="menu-heading">Your stamps</span>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => {
              p.close();
              actions.set({ dialog: { kind: 'stamp' } });
            }}
          >
            <Plus size={14} /> New stamp
          </button>
        </div>
        {custom.length ? (
          <div className="stamp-grid">
            {custom.map((d) => (
              <div key={d.id} className="stamp-own">
                {tile(d)}
                <button
                  type="button"
                  className="icon-btn sm stamp-del"
                  aria-label={`Delete ${d.label || 'picture'} stamp`}
                  data-tip="Delete from this list"
                  onClick={() => void setCustomStamps((list) => list.filter((x) => x.id !== d.id))}
                >
                  <Trash2 size={13} />
                </button>
              </div>
            ))}
          </div>
        ) : (
          <p className="stamp-none">Make one from your own words or a picture.</p>
        )}
        <div className="stamp-head">
          <span className="menu-heading">With name and date</span>
          <NameInput />
        </div>
        <div className="stamp-grid">{DYNAMIC_STAMPS.map(tile)}</div>
        <div className="stamp-head">
          <span className="menu-heading">Standard</span>
        </div>
        <div className="stamp-grid">{STAMPS.map(tile)}</div>
      </Popover>
    </>
  );
}

/** The name dynamic stamps (and comments) carry. */
function NameInput() {
  const userName = useStore((s) => s.userName);
  const [name, setName] = useState(userName === 'Me' ? '' : userName);
  const save = () => {
    const next = name.trim() || 'Me';
    if (next !== userName) setUserName(next);
  };
  return (
    <input
      className="input stamp-name"
      placeholder="Your name"
      aria-label="Your name on stamps and comments"
      value={name}
      onChange={(e) => setName(e.target.value)}
      onBlur={save}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === 'Enter') save();
      }}
    />
  );
}

/* ------------------------------------------------------------------ */
/* Custom stamps                                                        */
/* ------------------------------------------------------------------ */

/** Pictures are kept no larger than a stamp needs. */
const MAX_SIDE = 1000;

async function stampImage(file: Blob): Promise<NonNullable<StampDesign['image']>> {
  const img = await normalizeImage(file);
  const k = MAX_SIDE / Math.max(img.w, img.h);
  if (k >= 1) return img;
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(img.w * k));
  canvas.height = Math.max(1, Math.round(img.h * k));
  const ctx = canvas.getContext('2d')!;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(await loadImage(img.src), 0, 0, canvas.width, canvas.height);
  const jpeg = /^data:image\/jpe?g/i.test(img.src);
  return { src: canvas.toDataURL(jpeg ? 'image/jpeg' : 'image/png', 0.92), w: canvas.width, h: canvas.height };
}

export function StampDialog() {
  const [kind, setKind] = useState<'text' | 'image'>('text');
  const [label, setLabel] = useState('');
  const [color, setColor] = useState('#1c5fb8');
  const [dynamic, setDynamic] = useState(false);
  const [image, setImage] = useState<StampDesign['image']>();
  const close = () => actions.set({ dialog: null });

  const text = label
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .join('\n');
  const design = useMemo<StampDesign>(
    () => (kind === 'image' ? { id: 'new', name: 'Custom', label: '', color, image } : { id: 'new', name: 'Custom', label: text || 'YOUR TEXT', color, dynamic }),
    [kind, text, color, dynamic, image],
  );
  const ready = kind === 'image' ? !!image : !!text;

  const choose = async () => {
    const [picked] = await pickFiles({ accept: 'image' });
    if (!picked) return;
    try {
      setImage(await stampImage(picked.file));
    } catch (e) {
      toast(`Couldn't read that image: ${(e as Error).message}`, 'error');
    }
  };

  const save = async () => {
    if (!ready) return;
    const d = { ...design, id: uid() };
    close();
    useStamps.setState({ current: d });
    setTool('stamp');
    if (!(await setCustomStamps((list) => [d, ...list]))) toast("The stamp is ready to place, but it couldn't be kept for next time.", 'error');
  };

  return (
    <Modal
      title="New stamp"
      onClose={close}
      footer={
        <>
          <Button onClick={close}>Cancel</Button>
          <Button variant="primary" disabled={!ready} onClick={() => void save()}>
            Save and place
          </Button>
        </>
      }
    >
      <Segmented
        value={kind}
        onChange={setKind}
        options={[
          { value: 'text', label: 'Text' },
          { value: 'image', label: 'Picture' },
        ]}
      />
      <div className="stamp-stage">{kind === 'image' && !image ? <span className="muted">No picture chosen</span> : <StampPreview design={design} />}</div>
      {kind === 'text' ? (
        <>
          <div className="row">
            <Field label="Text" hint="Press Enter for a second line">
              <textarea className="input stamp-text" rows={2} value={label} maxLength={120} placeholder="PAID" onChange={(e) => setLabel(e.target.value)} />
            </Field>
            <ColorButton tip="Stamp color" value={color} onChange={(c) => c && setColor(c)} />
          </div>
          <Toggle checked={dynamic} onChange={setDynamic} label="Add my name, the date and the time" />
        </>
      ) : (
        <Button onClick={() => void choose()}>
          <ImagePlus size={16} /> {image ? 'Choose another picture…' : 'Choose a picture…'}
        </Button>
      )}
      <p className="muted stamp-kept">The stamp is kept on this device, so you can use it again.</p>
    </Modal>
  );
}
