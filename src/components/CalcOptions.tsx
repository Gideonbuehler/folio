import { useEffect, useMemo, useRef, useState } from 'react';
import { actions, useStore } from '../store';
import { inputsOf, nameRef, programOf, type Calculation, type ListOp } from '../lib/formlogic/calc';
import { formModel, type FormField } from '../lib/formlogic/model';
import type { FieldObj } from '../types';
import { Field } from './ui';

const OPS: [ListOp | 'none' | 'expr', string][] = [
  ['none', 'Typed in'],
  ['SUM', 'Sum of fields'],
  ['PRD', 'Product of fields'],
  ['AVG', 'Average of fields'],
  ['MIN', 'Smallest of fields'],
  ['MAX', 'Largest of fields'],
  ['expr', 'Expression'],
];

export interface OtherFields {
  /** Names of the fields a calculation can use. */
  names: string[];
  /** What the other calculated fields read. */
  calcs: Map<string, string[]>;
}

/** The fields besides this one: designed ones, and those already in the open files. */
export function useOtherFields(self: string): OtherFields {
  const objects = useStore((s) => s.objects);
  const [existing, setExisting] = useState<FormField[]>([]);
  useEffect(() => {
    let alive = true;
    const { docs, pages } = actions.get();
    const used = new Set(pages.map((p) => p.src));
    void Promise.all(Object.values(docs).filter((d) => used.has(d.id)).map((d) => formModel(d.pdf))).then((models) => {
      if (alive) setExisting(models.flatMap((m) => (m ? [...m.fields.values()] : [])));
    });
    return () => {
      alive = false;
    };
  }, []);
  return useMemo(() => {
    const names = new Set<string>();
    const calcs = new Map<string, string[]>();
    for (const o of objects) {
      if (o.type !== 'field' || o.kind === 'signature' || o.name === self) continue;
      names.add(o.name);
      const p = o.calc && programOf(o.calc);
      if (p) calcs.set(o.name, inputsOf(p));
    }
    for (const f of existing) {
      if (f.type === 'signature' || f.type === 'button' || f.name === self) continue;
      names.add(f.name);
      if (f.calc) calcs.set(f.name, inputsOf(f.calc));
    }
    return { names: [...names], calcs };
  }, [objects, existing, self]);
}

/** Text fields being designed that would be read as numbers but take any text. */
export const unformatted = (names: string[], objects: { type: string }[]) =>
  objects.filter((o): o is FieldObj => o.type === 'field' && (o as FieldObj).kind === 'text' && !(o as FieldObj).format && names.includes((o as FieldObj).name));

/** How a field is worked out from others. */
export function CalcOptions({ calc, others, onChange }: { calc: Calculation | undefined; others: OtherFields; onChange: (c: Calculation | undefined) => void }) {
  const [find, setFind] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const kind = !calc ? 'none' : 'op' in calc ? calc.op : 'expr';
  const picked = calc && 'op' in calc ? calc.fields : [];
  // Fields that are gone stay listed, so they can be taken out.
  const names = [...others.names, ...picked.filter((n) => !others.names.includes(n))];
  const shown = names.filter((n) => n.toLowerCase().includes(find.trim().toLowerCase()));
  const all = shown.length > 0 && shown.every((n) => picked.includes(n));
  const pick = (which: string[], on: boolean) => {
    if (calc && 'op' in calc) onChange({ ...calc, fields: names.filter((n) => (which.includes(n) ? on : picked.includes(n))) });
  };
  const insert = (name: string) => {
    const el = input.current;
    if (!el || !calc || !('expr' in calc)) return;
    const [from, to] = [el.selectionStart ?? calc.expr.length, el.selectionEnd ?? calc.expr.length];
    const ref = nameRef(name);
    onChange({ expr: calc.expr.slice(0, from) + ref + calc.expr.slice(to) });
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(from + ref.length, from + ref.length);
    });
  };
  return (
    <div className="format-options">
      <Field label="Value" hint={kind === 'AVG' ? 'Empty fields count as 0, as they do in Acrobat.' : undefined}>
        <select
          className="select"
          value={kind}
          onChange={(e) => {
            const k = e.target.value as (typeof OPS)[number][0];
            onChange(k === 'none' ? undefined : k === 'expr' ? { expr: picked.map(nameRef).join(' + ') } : { op: k, fields: calc && 'expr' in calc ? others.names.filter((n) => (programOf(calc) ? inputsOf(programOf(calc)!) : []).includes(n)) : picked });
          }}
        >
          {OPS.map(([k, label]) => (
            <option key={k} value={k}>
              {label}
            </option>
          ))}
        </select>
      </Field>
      {calc && 'op' in calc && (
        <div className="calc-fields">
          <div className="row">
            <input className="input" placeholder="Find a field" aria-label="Find a field" value={find} onChange={(e) => setFind(e.target.value)} />
            <label className="calc-all">
              <input type="checkbox" checked={all} disabled={!shown.length} onChange={(e) => pick(shown, e.target.checked)} />
              {find.trim() ? 'All found' : 'All'}
            </label>
          </div>
          <div className="calc-list" role="group" aria-label="Fields to calculate with">
            {shown.map((n) => (
              <label key={n}>
                <input type="checkbox" checked={picked.includes(n)} onChange={(e) => pick([n], e.target.checked)} />
                <span>{n}</span>
              </label>
            ))}
            {!shown.length && <p>{names.length ? 'No field with that name' : 'There are no other fields yet'}</p>}
          </div>
        </div>
      )}
      {calc && 'expr' in calc && (
        <>
          <Field label="Expression" hint="Names go in brackets. Use + - * / ( ) and %, and SUM, AVERAGE, MIN, MAX, ROUND, ABS.">
            <input ref={input} className="input" value={calc.expr} placeholder="[Qty] * [Price]" spellCheck={false} onChange={(e) => onChange({ expr: e.target.value })} />
          </Field>
          <select className="select" aria-label="Insert a field" value="" onChange={(e) => insert(e.target.value)}>
            <option value="">Insert a field…</option>
            {others.names.map((n) => (
              <option key={n} value={n}>
                {n}
              </option>
            ))}
          </select>
        </>
      )}
    </div>
  );
}
