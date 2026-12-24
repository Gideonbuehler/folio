import { useEffect, useMemo, useState } from 'react';
import { actions, useStore } from '../store';
import { fillEachRow, fillFromRow, openForms } from '../lib/formdata';
import { checkRows, fillable, matchColumns, namingColumn, rowNames, type Table } from '../lib/formlogic/data';
import type { FormModel } from '../lib/formlogic/model';
import { isDesktop } from '../lib/native';
import { baseName } from '../lib/util';
import { Button, Field, Modal, Segmented, Toggle } from './ui';

const close = () => actions.set({ dialog: null });

const short = (s: string, n = 40) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** Where the values of a CSV or JSON file go, and whether they fill this form or make one PDF per row. */
export function FormDataDialog({ name, table }: { name: string; table: Table }) {
  const [models, setModels] = useState<FormModel[] | null>(null);
  useEffect(() => {
    let alive = true;
    void openForms().then((m) => alive && setModels(m));
    return () => {
      alive = false;
    };
  }, []);
  return models && <Matching name={name} table={table} models={models} />;
}

function Matching({ name, table, models }: { name: string; table: Table; models: FormModel[] }) {
  const fileName = useStore((s) => s.fileName);
  const busy = useStore((s) => s.busy);
  const byName = useMemo(() => {
    const m = new Map<string, ReturnType<typeof fillable>[number]>();
    for (const f of fillable(models)) if (!m.has(f.name)) m.set(f.name, f);
    return m;
  }, [models]);
  const calculated = useMemo(() => new Set(models.flatMap((m) => [...m.fields.values()].filter((f) => f.calc).map((f) => f.name))), [models]);
  const [fields, setFields] = useState(() => matchColumns(table.columns, [...byName.keys()]));
  const [each, setEach] = useState(table.rows.length > 1);
  const [row, setRow] = useState(0);
  const [column, setColumn] = useState(() => namingColumn(table));
  const [flatten, setFlatten] = useState(false);

  const used = fields.filter((f) => f !== null).length;
  const rows = useMemo(() => (each ? table : { ...table, rows: [table.rows[row]] }), [table, each, row]);
  const problems = useMemo(() => checkRows(rows, fields.map((f) => (f === null ? null : (byName.get(f) ?? null)))), [rows, fields, byName]);
  const names = useMemo(() => rowNames(table, column, baseName(fileName)), [table, column, fileName]);
  // Moving a field to another column takes it away from the first.
  const assign = (i: number, to: string | null) => setFields((all) => all.map((f, k) => (k === i ? to : f !== null && f === to ? null : f)));
  const rowLabel = (i: number) => {
    const first = table.rows[i][column ?? 0];
    return `Row ${i + 1}${String(first).trim() ? `: ${short(String(first))}` : ''}`;
  };

  const run = () => {
    close();
    if (each) void fillEachRow(table, fields, names, flatten);
    else void fillFromRow(table, row, fields);
  };

  return (
    <Modal
      title="Fill from data"
      onClose={close}
      width={560}
      footer={
        <>
          <span className="spacer" />
          <Button onClick={close}>Cancel</Button>
          <Button variant="primary" disabled={!used || !!busy} onClick={run}>
            {!each ? 'Fill in' : isDesktop ? `Make ${table.rows.length} PDF${table.rows.length === 1 ? '' : 's'} and choose folder…` : `Make ${table.rows.length} PDF${table.rows.length === 1 ? '' : 's'}…`}
          </Button>
        </>
      }
    >
      <p className="field-hint">
        {name} has {table.rows.length} row{table.rows.length === 1 ? '' : 's'} and {table.columns.length} column{table.columns.length === 1 ? '' : 's'}.
      </p>
      <Segmented
        value={each ? 'each' : 'one'}
        onChange={(v) => setEach(v === 'each')}
        options={[
          { value: 'one', label: 'Fill this form' },
          { value: 'each', label: 'One PDF per row' },
        ]}
      />
      {!each && table.rows.length > 1 && (
        <Field label="Use">
          <select className="select" value={row} onChange={(e) => setRow(Number(e.target.value))}>
            {table.rows.map((_, i) => (
              <option key={i} value={i}>
                {rowLabel(i)}
              </option>
            ))}
          </select>
        </Field>
      )}
      <div className="data-map" role="table" aria-label="Columns and fields">
        <div role="row" className="data-head">
          <span role="columnheader">Column</span>
          <span role="columnheader">Goes into</span>
        </div>
        {table.columns.map((c, i) => {
          const sample = String(rows.rows[0][i]).trim();
          const worked = fields[i] === null && calculated.has(c);
          return (
            <div role="row" key={i}>
              <span role="cell" className="data-column">
                {c}
                {sample && <small>{short(sample)}</small>}
              </span>
              <span role="cell">
                <select className="select" aria-label={`Field for ${c}`} value={fields[i] ?? ''} onChange={(e) => assign(i, e.target.value || null)}>
                  <option value="">{worked ? 'Not used: the form calculates it' : 'Not used'}</option>
                  {[...byName.keys()].map((f) => (
                    <option key={f} value={f}>
                      {f}
                    </option>
                  ))}
                </select>
              </span>
            </div>
          );
        })}
      </div>
      {!used && <p className="error">No column matches a field yet. Choose where the values go.</p>}
      {each && (
        <>
          <Field label="Name the files after" hint={`${names[0]}${names.length > 1 ? `, ${names[1]}` : ''}${names.length > 2 ? ', …' : ''}`}>
            <select className="select" value={column ?? ''} onChange={(e) => setColumn(e.target.value === '' ? null : Number(e.target.value))}>
              <option value="">Their number</option>
              {table.columns.map((c, i) => (
                <option key={i} value={i}>
                  {c}
                </option>
              ))}
            </select>
          </Field>
          <Toggle checked={flatten} onChange={setFlatten} label="Make the values permanent, so they can’t be changed" />
        </>
      )}
      {problems.length > 0 && (
        <div className="data-problems" role="status">
          <strong>
            {problems.length} value{problems.length === 1 ? ' doesn’t' : 's don’t'} fit {problems.length === 1 ? 'its field' : 'their fields'}
          </strong>
          <ul>
            {problems.slice(0, 5).map((p) => (
              <li key={`${p.row}:${p.column}`}>
                {each ? `Row ${p.row + 1}, ` : ''}
                {p.column} “{short(p.text, 24)}”: {p.problem}
              </li>
            ))}
            {problems.length > 5 && <li>and {problems.length - 5} more</li>}
          </ul>
        </div>
      )}
    </Modal>
  );
}
