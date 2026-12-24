/**
 * The settings of watermarks, page numbers, Bates numbers and passwords, as
 * the dialogs for the open document and the batch steps both show them.
 */
import { useEffect, useState } from 'react';
import type { FontFamily } from '../types';
import { fontStack, loadFontsFor } from '../lib/fontdb';
import { FONT_LABEL, useFontsVersion } from '../lib/fonts';
import { batesText, pageNumberText, PAGE_NUMBER_FORMATS, POSITION_LABEL, POSITIONS, savedBates, type BatesOptions, type PageNumberOptions, type Position, type WatermarkOptions } from '../lib/pagemarks';
import { ColorButton, Field, Segmented, Slider, Toggle } from './ui';

export function WatermarkFields({ value: o, onChange }: { value: WatermarkOptions; onChange: (o: WatermarkOptions) => void }) {
  const { text, font, bold } = o;
  const update = (patch: Partial<WatermarkOptions>) => onChange({ ...o, ...patch });
  useFontsVersion();
  useEffect(() => {
    void loadFontsFor([{ text, font, bold, italic: false }]);
  }, [text, font, bold]);
  return (
    <>
      <div className="wm-preview">
        <span
          style={{
            fontFamily: fontStack({ font, bold, italic: false }),
            fontWeight: bold ? 700 : 400,
            color: o.color,
            opacity: o.opacity,
            transform: `rotate(${o.angle}deg)`,
            fontSize: Math.min(34, o.size * 0.45),
          }}
        >
          {text || ' '}
        </span>
      </div>
      <Field label="Text">
        <input className="input" value={text} onChange={(e) => update({ text: e.target.value })} autoFocus />
      </Field>
      <div className="row">
        <Field label="Font">
          <select className="select" value={font} onChange={(e) => update({ font: e.target.value as FontFamily })}>
            {(Object.keys(FONT_LABEL) as FontFamily[]).map((f) => (
              <option key={f} value={f}>
                {FONT_LABEL[f]}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Color">
          <ColorButton tip="Color" kind="text" value={o.color} onChange={(c) => c && update({ color: c })} />
        </Field>
        <Field label="Angle">
          <Segmented
            value={String(o.angle)}
            onChange={(a) => update({ angle: Number(a) })}
            options={[
              { value: '-45', label: '⟋' },
              { value: '0', label: '—' },
              { value: '45', label: '⟍' },
            ]}
          />
        </Field>
      </div>
      <Slider label="Size" value={o.size} min={12} max={160} onChange={(size) => update({ size })} format={(v) => `${v}pt`} />
      <Slider label="Opacity" value={Math.round(o.opacity * 100)} min={5} max={100} step={5} onChange={(v) => update({ opacity: v / 100 })} format={(v) => `${v}%`} />
      <Toggle checked={bold} onChange={(b) => update({ bold: b })} label="Bold" />
    </>
  );
}

/** A small page with a slot for each position; the chosen one shows a sample. */
function PositionPicker({ pos, onChange, sample }: { pos: Position; onChange: (p: Position) => void; sample: string }) {
  return (
    <div className="pn-page" aria-label="Position">
      {POSITIONS.map((p) => (
        <button key={p} type="button" className={`pn-slot pn-${p} ${pos === p ? 'sel' : ''}`} onClick={() => onChange(p)} aria-label={POSITION_LABEL[p]} aria-pressed={pos === p}>
          {pos === p ? sample.slice(0, 14) : ''}
        </button>
      ))}
    </div>
  );
}

export function PageNumberFields({ value: o, onChange, fileName }: { value: PageNumberOptions; onChange: (o: PageNumberOptions) => void; fileName: string }) {
  const update = (patch: Partial<PageNumberOptions>) => onChange({ ...o, ...patch });
  return (
    <div className="pn-layout">
      <PositionPicker pos={o.pos} onChange={(pos) => update({ pos })} sample={pageNumberText(o.format, o.start, 12, fileName)} />
      <div className="pn-fields">
        <Field label="Text" hint="Tokens: {n} page, {total} pages, {date}, {file}">
          <input className="input" value={o.format} onChange={(e) => update({ format: e.target.value })} list="pn-formats" />
          <datalist id="pn-formats">
            {PAGE_NUMBER_FORMATS.map((f) => (
              <option key={f} value={f} />
            ))}
          </datalist>
        </Field>
        <div className="row">
          <Field label="Start at">
            <input className="input" type="number" min={0} value={o.start} onChange={(e) => update({ start: Number(e.target.value) || 0 })} />
          </Field>
          <Field label="Size">
            <input className="input" type="number" min={5} max={72} value={o.size} onChange={(e) => update({ size: Number(e.target.value) || 10 })} />
          </Field>
          <Field label="Color">
            <ColorButton tip="Color" kind="text" value={o.color} onChange={(c) => c && update({ color: c })} />
          </Field>
        </div>
        <Slider label="Margin" value={o.margin} min={10} max={90} onChange={(margin) => update({ margin })} format={(v) => `${v}pt`} />
      </div>
    </div>
  );
}

export function BatesFields({ value: o, onChange }: { value: BatesOptions; onChange: (o: BatesOptions) => void }) {
  const update = (patch: Partial<BatesOptions>) => onChange({ ...o, ...patch });
  const [last] = useState(savedBates);
  const used = last.prefix === o.prefix && last.start > o.start;
  return (
    <div className="pn-layout">
      <PositionPicker pos={o.pos} onChange={(pos) => update({ pos })} sample={batesText(o, o.start)} />
      <div className="pn-fields">
        <Field label="Prefix">
          <input className="input" value={o.prefix} maxLength={40} placeholder="e.g. ABC-" onChange={(e) => update({ prefix: e.target.value })} autoFocus />
        </Field>
        <div className="row">
          <Field label="Digits">
            <input className="input" type="number" min={1} max={15} value={o.digits} onChange={(e) => update({ digits: Math.min(15, Math.max(1, Math.round(Number(e.target.value)) || 1)) })} />
          </Field>
          <Field label="Start at">
            <input className="input" type="number" min={0} value={o.start} onChange={(e) => update({ start: Math.max(0, Math.round(Number(e.target.value)) || 0) })} />
          </Field>
          <Field label="Size">
            <input className="input" type="number" min={5} max={72} value={o.size} onChange={(e) => update({ size: Number(e.target.value) || 10 })} />
          </Field>
        </div>
        <Slider label="Margin" value={o.margin} min={10} max={90} onChange={(margin) => update({ margin })} format={(v) => `${v}pt`} />
        <p className="field-hint">
          First number: <strong>{batesText(o, o.start)}</strong>
          {used && (
            <>
              . This prefix was last used up to {batesText(o, last.start - 1)}.{' '}
              <button type="button" className="text-link" onClick={() => update({ start: last.start })}>
                Continue from there
              </button>
            </>
          )}
        </p>
      </div>
    </div>
  );
}

/** A password typed twice. `onChange` gets it once both match, and an empty string until then. */
export function PasswordFields({ initial = '', onChange }: { initial?: string; onChange: (password: string) => void }) {
  const [pw, setPw] = useState(initial);
  const [pw2, setPw2] = useState(initial);
  const type = (a: string, b: string) => {
    setPw(a);
    setPw2(b);
    onChange(a === b ? a : '');
  };
  return (
    <div className="row">
      <Field label="Password" hint={pw && pw.length < 4 ? 'At least 4 characters' : undefined}>
        <input className="input" type="password" value={pw} onChange={(e) => type(e.target.value, pw2)} autoComplete="new-password" />
      </Field>
      <Field label="Confirm" hint={pw2 && pw !== pw2 ? "Passwords don't match" : undefined}>
        <input className="input" type="password" value={pw2} onChange={(e) => type(pw, e.target.value)} autoComplete="new-password" />
      </Field>
    </div>
  );
}
