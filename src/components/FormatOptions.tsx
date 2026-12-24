import { useState } from 'react';
import { exampleDate, showValue, type FieldFormat, type Negative, type Separators } from '../lib/formlogic/format';
import { Field } from './ui';

type Kind = 'none' | 'number' | 'currency' | 'percent' | 'date' | 'phone' | 'zip' | 'ssn' | 'email';

const KINDS: [Kind, string][] = [
  ['none', 'Any text'],
  ['number', 'Number'],
  ['currency', 'Currency'],
  ['percent', 'Percentage'],
  ['date', 'Date or time'],
  ['phone', 'Phone number'],
  ['email', 'Email address'],
  ['zip', 'ZIP code'],
  ['ssn', 'Social Security number'],
];

const SEPARATORS: [Separators, string][] = [
  [0, '1,234.56'],
  [1, '1234.56'],
  [2, '1.234,56'],
  [3, '1234,56'],
  [4, "1'234.56"],
];

const PATTERNS = ['mm/dd/yyyy', 'm/d/yy', 'dd/mm/yyyy', 'dd.mm.yyyy', 'yyyy-mm-dd', 'mmm d, yyyy', 'mmmm d, yyyy', 'd mmmm yyyy', 'mm/yyyy', 'h:MM tt', 'HH:MM', 'mm/dd/yyyy h:MM tt'];

const kindOf = (f: FieldFormat | undefined): Kind => (!f ? 'none' : f.kind === 'number' ? (f.currency ? 'currency' : 'number') : f.kind === 'zip4' ? 'zip' : f.kind);

const START: Record<Kind, FieldFormat | undefined> = {
  none: undefined,
  number: { kind: 'number', decimals: 0, sep: 0 },
  currency: { kind: 'number', decimals: 2, sep: 0, currency: '$' },
  percent: { kind: 'percent', decimals: 2, sep: 0 },
  date: { kind: 'date', pattern: 'mm/dd/yyyy' },
  phone: { kind: 'phone' },
  email: { kind: 'email' },
  zip: { kind: 'zip' },
  ssn: { kind: 'ssn' },
};

/** A number box that may be left empty. Percentages are edited as such and kept as fractions. */
function Limit({ label, value, scale, onChange }: { label: string; value: number | undefined; scale: number; onChange: (n: number | undefined) => void }) {
  const [text, setText] = useState(value === undefined ? '' : String(Number((value * scale).toPrecision(12))));
  return (
    <Field label={label}>
      <input
        className="input"
        type="number"
        step="any"
        placeholder="Any"
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          const n = Number(e.target.value);
          onChange(e.target.value.trim() && Number.isFinite(n) ? Number((n / scale).toPrecision(12)) : undefined);
        }}
      />
    </Field>
  );
}

/** What a text field accepts, and how it shows it. */
export function FormatOptions({ format, calculated, onChange }: { format: FieldFormat | undefined; calculated: boolean; onChange: (f: FieldFormat | undefined) => void }) {
  const kind = kindOf(format);
  const [custom, setCustom] = useState(format?.kind === 'date' && !PATTERNS.includes(format.pattern));
  const patch = (p: object) => onChange({ ...format, ...p } as FieldFormat);
  const numeric = format?.kind === 'number' || format?.kind === 'percent' ? format : null;
  const sample = numeric ? showValue(numeric, numeric.kind === 'percent' ? '0.075' : '-1234.5') : format?.kind === 'date' ? exampleDate(format.pattern) : null;
  return (
    <div className="format-options">
      <div className="row">
        <Field label={calculated ? 'Shown as' : 'Accepts'}>
          <select className="select" value={kind} onChange={(e) => (setCustom(false), onChange(START[e.target.value as Kind]))}>
            {KINDS.map(([k, label]) => (
              <option key={k} value={k}>
                {label}
              </option>
            ))}
          </select>
        </Field>
        {numeric && (
          <Field label="Decimals">
            <input className="input" type="number" min={0} max={10} value={numeric.decimals} onChange={(e) => patch({ decimals: Math.max(0, Math.min(10, Math.floor(Number(e.target.value)) || 0)) })} />
          </Field>
        )}
        {numeric && (
          <Field label="Separators">
            <select className="select" value={numeric.sep} onChange={(e) => patch({ sep: Number(e.target.value) as Separators })}>
              {SEPARATORS.map(([v, label]) => (
                <option key={v} value={v}>
                  {label}
                </option>
              ))}
            </select>
          </Field>
        )}
        {format?.kind === 'date' && (
          <Field label="Pattern">
            <select className="select" value={custom ? '' : format.pattern} onChange={(e) => (setCustom(!e.target.value), e.target.value && patch({ pattern: e.target.value }))}>
              {PATTERNS.map((p) => (
                <option key={p} value={p}>
                  {p} ({exampleDate(p)})
                </option>
              ))}
              <option value="">Other…</option>
            </select>
          </Field>
        )}
        {format?.kind === 'phone' && (
          <Field label="Numbers">
            <select className="select" value={format.any ? 'any' : 'us'} onChange={(e) => onChange(e.target.value === 'any' ? { kind: 'phone', any: true } : { kind: 'phone' })}>
              <option value="us">US: (555) 123-4567</option>
              <option value="any">Any country</option>
            </select>
          </Field>
        )}
        {(format?.kind === 'zip' || format?.kind === 'zip4') && (
          <Field label="Digits">
            <select className="select" value={format.kind} onChange={(e) => onChange({ kind: e.target.value as 'zip' | 'zip4' })}>
              <option value="zip">44303</option>
              <option value="zip4">44303-1234</option>
            </select>
          </Field>
        )}
      </div>
      {format?.kind === 'date' && custom && (
        <Field label="Your pattern" hint="d or dd day, m or mm month, mmm Jan, mmmm January, yy or yyyy year, HH or h hour, MM minute, tt am or pm">
          <input className="input" value={format.pattern} maxLength={40} onChange={(e) => patch({ pattern: e.target.value })} />
        </Field>
      )}
      {format?.kind === 'number' && kind === 'currency' && (
        <div className="row">
          <Field label="Symbol">
            <input className="input" value={format.currency?.trim() ?? ''} maxLength={5} onChange={(e) => e.target.value.trim() && patch({ currency: format.after ? ` ${e.target.value.trim()}` : e.target.value.trim() })} />
          </Field>
          <Field label="Position">
            <select className="select" value={format.after ? 'after' : 'before'} onChange={(e) => patch(e.target.value === 'after' ? { after: true, currency: ` ${format.currency?.trim()}` } : { after: undefined, currency: format.currency?.trim() })}>
              <option value="before">Before</option>
              <option value="after">After</option>
            </select>
          </Field>
          <Field label="Negative">
            <select className="select" value={format.negative ?? 0} onChange={(e) => patch({ negative: (Number(e.target.value) || undefined) as Negative | undefined })}>
              <option value={0}>-5.00</option>
              <option value={2}>(5.00)</option>
            </select>
          </Field>
        </div>
      )}
      {numeric && (
        <div className="row">
          <Limit key={`${kind}-min`} label={numeric.kind === 'percent' ? 'At least (%)' : 'At least'} value={numeric.min} scale={numeric.kind === 'percent' ? 100 : 1} onChange={(min) => patch({ min })} />
          <Limit key={`${kind}-max`} label={numeric.kind === 'percent' ? 'At most (%)' : 'At most'} value={numeric.max} scale={numeric.kind === 'percent' ? 100 : 1} onChange={(max) => patch({ max })} />
        </div>
      )}
      {sample && <div className="format-sample">Shown like {sample}</div>}
    </div>
  );
}

/** Whether the format's own settings make sense. */
export const formatProblem = (f: FieldFormat | undefined): string | null => {
  if (f?.kind === 'date' && !/[ymdhHM]/.test(f.pattern)) return 'The date pattern has no day, month, year or time in it.';
  if ((f?.kind === 'number' || f?.kind === 'percent') && f.min !== undefined && f.max !== undefined && f.min > f.max) return 'The smallest value allowed is larger than the largest.';
  return null;
};
