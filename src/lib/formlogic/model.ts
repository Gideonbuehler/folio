/**
 * The fillable fields of one open document with their rules, and the values
 * they have right now. Values live where pdf.js keeps them until the file is
 * saved (the annotation storage): the raw value goes into the file, the
 * formatted one into what the field shows.
 */
import type { PDFDocumentProxy } from 'pdfjs-dist';
import { calcOrder, calculate, inputsOf, readCalc, type Program, type Values } from './calc';
import { parseInput, showValue, type FieldFormat, type Parsed } from './format';
import { readFormat, type FieldScripts } from './scripts';

export type FieldType = 'text' | 'checkbox' | 'radio' | 'combo' | 'list' | 'signature' | 'button';

export interface FormField {
  name: string;
  type: FieldType;
  /** Its widgets: the places on the pages it shows up in. */
  widgets: { id: string; page: number; /** Check boxes and radio buttons: the value that stands for "on". */ on?: string }[];
  /** The value in the file. */
  initial: string;
  readOnly: boolean;
  multiline?: boolean;
  /** 0 when there is no limit. */
  maxLength: number;
  /** Dropdowns and lists: what can be chosen. */
  choices?: { value: string; label: string }[];
  format?: FieldFormat;
  /** How it is worked out from other fields. */
  calc?: Program;
  /** Triggers with scripts Folio doesn't follow. */
  foreign: string[];
}

/** What pdf.js reports about one widget. */
interface FieldObject {
  id: string;
  type: string;
  name: string;
  value?: unknown;
  page?: number;
  editable?: boolean;
  multiline?: boolean;
  charLimit?: number;
  exportValues?: unknown;
  items?: { displayValue?: string; exportValue?: string }[] | null;
  actions?: Map<string, string[]> | null;
}

const TYPES: Record<string, FieldType> = { text: 'text', checkbox: 'checkbox', radiobutton: 'radio', combobox: 'combo', listbox: 'list', signature: 'signature', button: 'button' };

function scriptsOf(actions: FieldObject['actions']): { scripts: FieldScripts; more: string[] } {
  const all = (key: string) => (actions?.get(key) ?? []).filter((s) => typeof s === 'string' && s.trim());
  const [format, keystroke, validate, calculate] = ['Format', 'Keystroke', 'Validate', 'Calculate'].map(all);
  // pdf.js moves the keystroke script of date fields over to the format scripts.
  const scripts = { F: format[0], K: keystroke[0] ?? format[1], V: validate[0], C: calculate[0] };
  const more = [format.length > (keystroke.length ? 1 : 2) && 'F', keystroke.length > 1 && 'K', validate.length > 1 && 'V', calculate.length > 1 && 'C'].filter((k): k is string => !!k);
  return { scripts, more };
}

export class FormModel {
  readonly fields = new Map<string, FormField>();
  readonly byWidget = new Map<string, FormField>();
  /** Fields calculated by a script Folio doesn't run, or from themselves. */
  readonly unfollowed: string[] = [];
  /** Whether that was said already. */
  warned = false;
  /** Calculated fields, each after the ones it reads, with the fields that make it change. */
  private readonly calculated: { f: FormField; reads: Set<string> }[] = [];
  private watchers = new Set<(changed: Set<string>) => void>();

  constructor(
    private readonly pdf: Pick<PDFDocumentProxy, 'annotationStorage'>,
    objects: Map<string, FieldObject[]>,
    /** The document's calculation order: ids of the fields Acrobat calculates. Without one, every calculation counts. */
    calcIds: string[] | null = null,
  ) {
    const calcs = new Map<string, string[]>();
    for (const [name, all] of objects) {
      const list = all.filter((o) => TYPES[o.type]);
      if (!list.length) continue;
      const first = list[0];
      const type = TYPES[first.type];
      const { scripts, more } = scriptsOf(first.actions);
      const { format, foreign } = type === 'text' || type === 'combo' ? readFormat(scripts) : { format: undefined, foreign: [] };
      const f: FormField = {
        name,
        type,
        widgets: list.map((o) => ({ id: o.id, page: o.page ?? 0, ...(type === 'checkbox' || type === 'radio' ? { on: String(o.exportValues ?? 'Yes') } : {}) })),
        initial: '',
        readOnly: list.every((o) => o.editable === false),
        multiline: first.multiline,
        maxLength: first.charLimit || 0,
        foreign: [...foreign, ...more],
        ...(format ? { format } : {}),
      };
      if (type === 'checkbox' || type === 'radio') f.initial = list.find((o) => o.value && o.value !== 'Off' && o.value === o.exportValues)?.value as string ?? '';
      else if (typeof first.value === 'string') f.initial = first.value;
      if (first.items) f.choices = first.items.map((i) => ({ value: i.exportValue ?? i.displayValue ?? '', label: i.displayValue ?? i.exportValue ?? '' }));
      this.fields.set(name, f);
      for (const w of f.widgets) this.byWidget.set(w.id, f);
      if (!scripts.C || (calcIds?.length && !all.some((o) => calcIds.includes(o.id)))) continue;
      const calc = more.includes('C') ? null : readCalc(scripts.C);
      if (calc && (type === 'text' || type === 'combo')) {
        f.calc = calc;
        calcs.set(name, inputsOf(calc));
      } else {
        if (!f.foreign.includes('C')) f.foreign.push('C');
        this.unfollowed.push(name);
      }
    }
    const { order, circular } = calcOrder(calcs);
    for (const name of circular) {
      const f = this.fields.get(name)!;
      delete f.calc;
      f.foreign.push('C');
      this.unfollowed.push(name);
    }
    for (const name of order) this.calculated.push({ f: this.fields.get(name)!, reads: new Set(calcs.get(name)!.flatMap((n) => this.named(n)).map((f) => f.name)) });
  }

  /** The field with this name, or all fields under it. */
  private named(name: string): FormField[] {
    const f = this.fields.get(name);
    return f ? [f] : [...this.fields.values()].filter((x) => x.name.startsWith(`${name}.`));
  }

  private stored(id: string): unknown {
    return (this.pdf.annotationStorage.getRawValue(id) as { value?: unknown } | undefined)?.value;
  }

  /** Whether the field's value was changed since the file was opened. */
  touched(f: FormField) {
    return f.widgets.some((w) => this.stored(w.id) !== undefined);
  }

  /** The value as it will be saved. Check boxes and radio buttons: the chosen one's value, or nothing. */
  raw(f: FormField): string {
    if (f.type === 'checkbox' || f.type === 'radio') {
      return (
        f.widgets.find((w) => {
          const v = this.stored(w.id);
          return v === undefined ? !!f.initial && f.initial === w.on : v === true || (typeof v === 'string' && v === w.on);
        })?.on ?? ''
      );
    }
    for (const w of f.widgets) {
      const v = this.stored(w.id);
      if (v !== undefined) return Array.isArray(v) ? (v as unknown[]).map(String).join('\n') : v === null ? '' : String(v);
    }
    return f.initial;
  }

  /** The value as the field shows it. */
  shown(f: FormField): string {
    return showValue(f.format, this.raw(f));
  }

  /** What is wrong with the value the field has, if anything. */
  problem(f: FormField): string | null {
    const p = f.format && f.type === 'text' ? parseInput(f.format, this.shown(f)) : null;
    return p && 'problem' in p ? p.problem : null;
  }

  /** Stores what someone typed: as the value it stands for, or as typed while it isn't right. */
  type(f: FormField, text: string): Parsed {
    const p: Parsed = f.format ? parseInput(f.format, text) : { raw: text };
    this.store(f, 'raw' in p ? p.raw : text, 'raw' in p);
    this.changed([f.name]);
    return p;
  }

  /** Sets a field to a value as `raw` gives it. Call `changed` once everything is in. */
  put(f: FormField, raw: string, fits = true) {
    const { annotationStorage } = this.pdf;
    if (f.type === 'checkbox' || f.type === 'radio') for (const w of f.widgets) annotationStorage.setValue(w.id, { value: !!raw && w.on === raw });
    else if (f.type === 'combo' || f.type === 'list') for (const w of f.widgets) annotationStorage.setValue(w.id, { value: raw.includes('\n') ? raw.split('\n') : raw });
    else this.store(f, raw, fits);
  }

  /** Forgets everything filled in since the file was opened. */
  reset() {
    for (const w of this.byWidget.keys()) this.pdf.annotationStorage.remove(w);
  }

  private store(f: FormField, raw: string, fits: boolean) {
    const formattedValue = f.format && fits && raw ? showValue(f.format, raw) : undefined;
    for (const w of f.widgets) this.pdf.annotationStorage.setValue(w.id, { value: raw, formattedValue });
  }

  /** Follows up on changed values and tells whoever shows them. */
  changed(names: Iterable<string>) {
    const all = new Set(names);
    const values: Values = (name) => this.named(name).map((f) => ({ raw: this.raw(f), format: f.format }));
    for (const { f, reads } of this.calculated) {
      if (!all.has(f.name) && ![...reads].some((n) => all.has(n))) continue;
      const v = calculate(f.calc!, values);
      if (v !== this.raw(f)) this.store(f, v, true);
      all.add(f.name);
    }
    for (const w of this.watchers) w(all);
  }

  watch(fn: (changed: Set<string>) => void) {
    this.watchers.add(fn);
    return () => void this.watchers.delete(fn);
  }
}

const models = new WeakMap<PDFDocumentProxy, Promise<FormModel | null>>();

/** The document's form; null when it has none. */
export function formModel(pdf: PDFDocumentProxy): Promise<FormModel | null> {
  let m = models.get(pdf);
  if (!m) {
    m = Promise.all([pdf.getFieldObjects() as Promise<unknown>, pdf.getCalculationOrderIds()])
      .then(([objects, calcIds]) => {
        const map = objects instanceof Map ? objects : new Map(Object.entries(objects ?? {}));
        return map.size ? new FormModel(pdf, map as Map<string, FieldObject[]>, calcIds) : null;
      })
      .catch((e) => {
        console.warn('Form fields could not be read', e);
        return null;
      });
    models.set(pdf, m);
  }
  return m;
}
