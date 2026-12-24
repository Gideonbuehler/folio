import { useState } from 'react';
import type { FieldObj } from '../types';
import { actions, commit, useStore } from '../store';
import { parseInput, type FieldFormat } from '../lib/formlogic/format';
import { calcProblem, inputsOf, otherRows, programOf, renameIn, type Calculation } from '../lib/formlogic/calc';
import { CalcOptions, unformatted, useOtherFields } from './CalcOptions';
import { FormatOptions, formatProblem } from './FormatOptions';
import { Button, Field, Modal, Toggle } from './ui';
import { FIELD_LABEL } from './labels';

const close = () => actions.set({ dialog: null });

/** Properties of a form field being designed. Applying them is one undo step. */
export function FieldDialog({ id }: { id: string }) {
  const o = useStore((s) => s.objects.find((x): x is FieldObj => x.id === id && x.type === 'field'));
  if (!o) return null;
  return <FieldForm o={o} />;
}

function FieldForm({ o }: { o: FieldObj }) {
  const [name, setName] = useState(o.name);
  const [tooltip, setTooltip] = useState(o.tooltip ?? '');
  const [required, setRequired] = useState(!!o.required);
  const [value, setValue] = useState(o.value ?? '');
  const [checked, setChecked] = useState(!!o.checked);
  const [choice, setChoice] = useState(o.choice ?? '');
  const [options, setOptions] = useState((o.options ?? []).join('\n'));
  const [autoSize, setAutoSize] = useState(!o.fontSize);
  const [fontSize, setFontSize] = useState(o.fontSize || 10);
  const [bare, setBare] = useState(!!o.bare);
  const [maxLength, setMaxLength] = useState(o.maxLength ? String(o.maxLength) : '');
  const [comb, setComb] = useState(!!o.comb);
  const [format, setFormat] = useState<FieldFormat | undefined>(o.format);
  const [calc, setCalc] = useState<Calculation | undefined>(o.calc);
  const [ownFormat, setOwnFormat] = useState(!!o.format);
  const [rowsToo, setRowsToo] = useState(true);
  const [formatChoice, setFormatToo] = useState<boolean | null>(null);
  const others = useOtherFields(o.name);
  const isText = o.kind === 'text' || o.kind === 'multiline';
  const optionList = options
    .split('\n')
    .map((v) => v.trim())
    .filter(Boolean);
  const rules = o.kind === 'text' ? format : undefined;
  const fits = rules && value && !calc ? parseInput(rules, value) : null;
  const objects = useStore((s) => s.objects);
  const program = calc && programOf(calc);
  const rows = calc ? otherRows(o.name, calc, objects.flatMap((x) => (x.type === 'field' && x.kind !== 'signature' ? [x.name] : []))).filter((r) => objects.some((x) => x.type === 'field' && x.kind === 'text' && x.name === r.name)) : [];
  // Fields read as numbers that would take any text.
  const loose = program && rules ? unformatted([...inputsOf(program), ...(rowsToo ? rows.flatMap((r) => inputsOf(programOf(r.calc)!)) : [])], objects) : [];
  // What is added up is usually alike; a price and a quantity aren't.
  const formatToo = formatChoice ?? !!(calc && 'op' in calc && calc.op !== 'PRD');
  const problem = formatProblem(rules) ?? (calc ? calcProblem(o.name, calc, new Set(others.names), others.calcs) : null) ?? (fits && 'problem' in fits ? `Default value: ${fits.problem}` : null);
  const valid = !problem && !!name.trim() && (o.kind !== 'radio' || !!choice.trim()) && (o.kind !== 'dropdown' || optionList.length > 0);

  const apply = () => {
    if (!valid) return;
    const group = o.kind === 'radio' ? o.name : null;
    const patch: Partial<FieldObj> = {
      name: name.trim(),
      tooltip: tooltip.trim() || undefined,
      required: required || undefined,
    };
    if (!o.signer) patch.bare = bare || undefined;
    if (isText) {
      const limit = Math.max(0, Math.floor(Number(maxLength) || 0));
      patch.maxLength = limit || undefined;
      patch.comb = (o.kind === 'text' && limit > 0 && comb) || undefined;
      patch.format = rules;
      patch.calc = o.kind === 'text' ? calc : undefined;
      patch.value = (calc ? '' : limit ? value.slice(0, limit) : value) || undefined;
    }
    if (o.kind === 'dropdown') {
      patch.options = optionList;
      patch.value = optionList.includes(value) ? value : undefined;
    }
    if (isText || o.kind === 'dropdown') patch.fontSize = autoSize ? 0 : Math.max(4, Math.min(72, fontSize));
    if (o.kind === 'checkbox') patch.checked = checked || undefined;
    if (o.kind === 'radio') {
      patch.choice = choice.trim();
      patch.checked = checked || undefined;
    }
    // Calculations follow a field to its new name, unless another one keeps the old.
    const from = o.name;
    const moved = patch.name !== from && (o.kind === 'radio' || !objects.some((x) => x.type === 'field' && x.id !== o.id && x.name === from));
    const rowCalc = new Map(rowsToo ? rows.map((r) => [r.name, r.calc]) : []);
    const numbers = new Set(formatToo ? loose.map((x) => x.id) : []);
    const follow = (x: FieldObj): FieldObj => {
      // The same field shown in another place.
      if (isText && x.name === from && patch.name === from && x.kind === o.kind) return { ...x, calc: patch.calc, format: patch.format, value: patch.value };
      const c = rowCalc.get(x.name) ?? x.calc;
      return {
        ...x,
        ...(c && x.kind === 'text' ? { calc: moved ? renameIn(c, (n) => (n === from ? patch.name! : n)) : c } : {}),
        ...(rowCalc.has(x.name) ? { value: undefined, format: rules } : numbers.has(x.id) ? { format: rules } : {}),
      };
    };
    commit((s) => ({
      objects: s.objects.map((before) => {
        if (before.id === o.id) return { ...before, ...patch } as FieldObj;
        const x = before.type === 'field' ? follow(before) : before;
        // The group's name, tooltip and "required" belong to all its buttons; only one starts selected.
        if (group && x.type === 'field' && x.kind === 'radio' && x.name === group) {
          return { ...x, name: patch.name!, tooltip: patch.tooltip, required: patch.required, checked: checked ? undefined : x.checked };
        }
        return x;
      }),
    }));
    close();
  };

  return (
    <Modal
      title={`${FIELD_LABEL[o.kind]} properties`}
      onClose={close}
      width={440}
      footer={
        <>
          <span className="spacer" />
          <Button onClick={close}>Cancel</Button>
          <Button variant="primary" onClick={apply} disabled={!valid}>
            Apply
          </Button>
        </>
      }
    >
      <div className="row">
        <Field label={o.kind === 'radio' ? 'Group name' : 'Name'} hint={o.kind === 'radio' ? 'Buttons with the same group name are one choice.' : undefined}>
          <input className="input" value={name} onChange={(e) => setName(e.target.value)} autoFocus />
        </Field>
        {o.kind === 'radio' && (
          <Field label="Value of this button">
            <input className="input" value={choice} onChange={(e) => setChoice(e.target.value)} />
          </Field>
        )}
      </div>
      <Field label="Tooltip" hint="Shown when the pointer is over the field; also read out by screen readers.">
        <input className="input" value={tooltip} onChange={(e) => setTooltip(e.target.value)} />
      </Field>
      {o.kind === 'text' && !o.signer && (
        <CalcOptions
          calc={calc}
          others={others}
          onChange={(c) => {
            setCalc(c);
            if (!c || ownFormat) return;
            // Until someone chooses a format, a sum of amounts is an amount.
            const p = programOf(c);
            const read = p ? inputsOf(p) : [];
            const like = objects.find((x): x is FieldObj => x.type === 'field' && x.format?.kind === 'number' && read.includes(x.name))?.format;
            setFormat(like?.kind === 'number' ? { ...like, min: undefined, max: undefined } : { kind: 'number', decimals: 2, sep: 0 });
          }}
        />
      )}
      {calc && !problem && rows.length > 0 && <Toggle checked={rowsToo} onChange={setRowsToo} label={`Do the same in ${rows.length === 1 ? rows[0].name : `the other ${rows.length} rows (${rows[0].name} to ${rows[rows.length - 1].name})`}`} />}
      {o.kind === 'text' && (
        <FormatOptions
          format={format}
          calculated={!!calc}
          onChange={(f) => {
            setOwnFormat(true);
            setFormat(f);
          }}
        />
      )}
      {calc && !problem && loose.length > 0 && <Toggle checked={formatToo} onChange={setFormatToo} label={`Use this format for ${loose.length === 1 ? loose[0].name : `the ${loose.length} fields it reads`} too`} />}
      {o.kind === 'text' && !calc && (
        <Field label="Default value">
          <input className="input" value={value} onChange={(e) => setValue(e.target.value)} />
        </Field>
      )}
      {o.kind === 'multiline' && (
        <Field label="Default value">
          <textarea className="input textarea" rows={3} value={value} onChange={(e) => setValue(e.target.value)} />
        </Field>
      )}
      {o.kind === 'dropdown' && (
        <>
          <Field label="Choices" hint="One per line.">
            <textarea className="input textarea" rows={4} value={options} onChange={(e) => setOptions(e.target.value)} />
          </Field>
          <Field label="Default value">
            <select className="select" value={optionList.includes(value) ? value : ''} onChange={(e) => setValue(e.target.value)}>
              <option value="">(none)</option>
              {optionList.map((v) => (
                <option key={v} value={v}>
                  {v}
                </option>
              ))}
            </select>
          </Field>
        </>
      )}
      {(isText || o.kind === 'dropdown') && (
        <div className="row field-size-row">
          <Toggle checked={autoSize} onChange={setAutoSize} label="Fit text to the field" />
          {!autoSize && (
            <div className="input-suffix field-size">
              <input className="input" type="number" min={4} max={72} value={fontSize} onChange={(e) => setFontSize(Number(e.target.value) || 10)} aria-label="Font size" />
              <span>pt</span>
            </div>
          )}
        </div>
      )}
      {isText && (
        <div className="row field-size-row">
          <Field label="Maximum length">
            <div className="input-suffix field-size">
              <input className="input" type="number" min={1} max={9999} placeholder="Any" value={maxLength} onChange={(e) => setMaxLength(e.target.value)} />
            </div>
          </Field>
          {o.kind === 'text' && Number(maxLength) > 0 && <Toggle checked={comb} onChange={setComb} label="One box per character" />}
        </div>
      )}
      {o.kind === 'checkbox' && <Toggle checked={checked} onChange={setChecked} label="Checked by default" />}
      {o.kind === 'radio' && <Toggle checked={checked} onChange={setChecked} label="Selected by default" />}
      <Toggle checked={required} onChange={setRequired} label="Required" />
      {problem && <p className="error">{problem}</p>}
      {!o.signer && <Toggle checked={!bare} onChange={(v) => setBare(!v)} label="Border and white background" />}
    </Modal>
  );
}
