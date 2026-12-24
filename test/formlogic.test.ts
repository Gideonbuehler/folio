/** The rules of form fields: what they accept, how they show it, and the actions written for Acrobat. */
import { describe, expect, it } from 'vitest';
import { PDFDict, PDFDocument, PDFName, PDFString, PDFHexString, PDFTextField } from '@cantoo/pdf-lib';
import type { FieldObj } from '../src/types';
import { editText, parseInput, readNumber, roundTo, showValue, type FieldFormat } from '../src/lib/formlogic/format';
import { FormModel, formModel } from '../src/lib/formlogic/model';
import { formatScripts, readCall, readFormat } from '../src/lib/formlogic/scripts';
import { plain } from './fixtures';
import { open, pdfOf, save, type Opened } from './helpers';

const money: FieldFormat = { kind: 'number', decimals: 2, sep: 0, currency: '$' };
const euro: FieldFormat = { kind: 'number', decimals: 2, sep: 2, currency: ' €', after: true };
const raw = (f: FieldFormat, text: string) => {
  const p = parseInput(f, text);
  return 'raw' in p ? p.raw : p;
};
const bad = (f: FieldFormat, text: string) => {
  const p = parseInput(f, text);
  return 'problem' in p ? p : null;
};

export const field = (o: Opened, name: string, more: Partial<FieldObj> = {}): FieldObj => ({
  id: name,
  page: o.pages[0].id,
  created: 0,
  opacity: 1,
  type: 'field',
  kind: 'text',
  x: 72,
  y: 120,
  w: 160,
  h: 20,
  name,
  fontSize: 0,
  ...more,
});

describe('Numbers', () => {
  it('reads them the way people write them', () => {
    const cases: [string, 0 | 1 | 2 | 3 | 4, number | null][] = [
      ['1,234.50', 0, 1234.5],
      [' $ 1,234.5 ', 0, 1234.5],
      ['1234,5', 2, 1234.5],
      ['1.234.567,8', 2, 1234567.8],
      ["1'234.5", 4, 1234.5],
      ['(12)', 0, -12],
      ['−7.25', 0, -7.25],
      ['12-', 0, -12],
      ['.5', 0, 0.5],
      ['12,5', 0, 12.5],
      ['1.5', 2, 1.5],
      ['1.234', 2, 1234],
      ['1,23,4', 0, null],
      ['1.2.3', 0, null],
      ['12 apples', 0, null],
      ['', 0, null],
      ['1e5', 0, null],
    ];
    for (const [text, sep, n] of cases) expect(readNumber(text, sep), text).toBe(n);
  });

  it('shows them with separators, currency and rounding', () => {
    expect(showValue(money, '1234567.005')).toBe('$1,234,567.01');
    expect(showValue(money, '-5')).toBe('-$5.00');
    expect(showValue({ ...money, negative: 2 }, '-5')).toBe('($5.00)');
    expect(showValue(money, '-0.001')).toBe('$0.00');
    expect(showValue(euro, '1234.5')).toBe('1.234,50 €');
    expect(showValue({ kind: 'percent', decimals: 2, sep: 0 }, '0.0825')).toBe('8.25%');
    expect(showValue(money, 'n/a')).toBe('n/a');
    expect(showValue(money, '')).toBe('');
    expect([roundTo(1.005, 2), roundTo(-2.5, 0), roundTo(1e21, 2), roundTo(0.1 + 0.2, 10)]).toEqual([1.01, -3, 1e21, 0.3]);
  });

  it('keeps the plain number and gives it back for editing', () => {
    expect(raw(money, '$1,234.5')).toBe('1234.5');
    expect(raw(euro, '1.234,5 €')).toBe('1234.5');
    expect(editText(euro, '1234.5')).toBe('1234,5');
    for (const text of ['8.25', '8.25%', '8.25 %']) expect(raw({ kind: 'percent', decimals: 1, sep: 0 }, text)).toBe('0.0825');
    expect(editText({ kind: 'percent', decimals: 1, sep: 0 }, '0.0825')).toBe('8.25');
  });

  it('says what is wrong, and whether typing on can fix it', () => {
    expect(bad(money, '-')).toEqual({ problem: 'Enter an amount, like $1,234.50', partial: true });
    expect(bad(money, 'ten')?.partial).toBe(false);
    const age: FieldFormat = { kind: 'number', decimals: 0, sep: 0, min: 18, max: 120 };
    expect(bad(age, '1')).toEqual({ problem: 'Enter a number from 18 to 120', partial: true });
    expect(bad(age, '150')?.partial).toBe(false);
    expect(raw(age, '18')).toBe('18');
    expect(bad({ ...money, max: 1000 }, '1,000.01')?.problem).toBe('Enter $1,000 or less');
  });
});

describe('Dates, phone numbers and addresses', () => {
  const date = (pattern: string): FieldFormat => ({ kind: 'date', pattern });

  it('reads dates in the pattern’s order and writes them in the pattern', () => {
    const us = date('mm/dd/yyyy');
    for (const text of ['3/4/26', '03-04-2026', '3.4.2026', '03042026', 'Mar 4, 2026', 'March 4th 2026', '2026-03-04', 'Wed, March 4 2026']) expect(raw(us, text), text).toBe('03/04/2026');
    expect(raw(date('dd.mm.yyyy'), '3/4/26')).toBe('03.04.2026');
    expect(raw(date('d mmmm yyyy'), '4 sept 1987')).toBe('4 September 1987');
    expect(raw(date('mmm d, yyyy'), '12/31/99')).toBe('Dec 31, 1999');
    expect(raw(date('mm/yyyy'), '7/2026')).toBe('07/2026');
    expect(raw(date('ddd, mmm d, yyyy'), '3/4/2026')).toBe('Wed, Mar 4, 2026');
    expect(raw(date('h:MM tt'), '2:05 PM')).toBe('2:05 pm');
    expect(raw(date('HH:MM'), '9:30pm')).toBe('21:30');
    expect(raw(date('mm/dd/yyyy h:MM tt'), '3/4/26 12:15 am')).toBe('03/04/2026 12:15 am');
    // What it writes, it reads again.
    for (const p of ['mm/dd/yyyy', 'd-mmm-yy', 'yyyy-mm-dd', 'mmmm d, yyyy', 'h:MM tt', 'ddd, mmm d, yyyy']) expect(raw(date(p), raw(date(p), p.includes('h') ? '4:07 pm' : '4 Mar 2026') as string)).toBe(raw(date(p), p.includes('h') ? '4:07 pm' : '4 Mar 2026'));
  });

  it('turns down days that don’t exist, and waits for unfinished ones', () => {
    const us = date('mm/dd/yyyy');
    expect(bad(us, '2/30/2026')?.problem).toMatch(/doesn’t exist.*12\/31\//);
    expect(raw(us, '2/29/2028')).toBe('02/29/2028');
    expect(bad(us, '2/29/2026')?.partial).toBe(false);
    expect(bad(us, '13/1/2026')?.partial).toBe(false);
    for (const text of ['3', '3/4', '3/4/2', 'Mar 4']) expect(bad(us, text)?.partial, text).toBe(true);
    for (const text of ['soon!', '1/2/3/4', 'Foo 4 2026']) expect(bad(us, text)?.partial, text).toBe(false);
    expect(bad(date('HH:MM'), '25:00')?.problem).toMatch(/That time doesn’t exist/);
  });

  it('checks phone numbers, email addresses, ZIP codes and Social Security numbers', () => {
    for (const text of ['5551234567', '555.123.4567', '+1 (555) 123-4567']) expect(raw({ kind: 'phone' }, text)).toBe('(555) 123-4567');
    expect(bad({ kind: 'phone' }, '555 123')?.partial).toBe(true);
    expect(bad({ kind: 'phone' }, 'call me')?.partial).toBe(false);
    expect(raw({ kind: 'phone', any: true }, '+49 30 901820')).toBe('+49 30 901820');
    expect(bad({ kind: 'phone', any: true }, '12')?.partial).toBe(true);
    expect(raw({ kind: 'email' }, ' first.last+tag@mail.example.co.uk ')).toBe('first.last+tag@mail.example.co.uk');
    expect(bad({ kind: 'email' }, 'name@exam')?.partial).toBe(true);
    for (const text of ['a b@c.de', 'a@@b.com', 'a@b,com']) expect(bad({ kind: 'email' }, text)?.partial, text).toBe(false);
    expect(raw({ kind: 'zip' }, '44303')).toBe('44303');
    expect(raw({ kind: 'zip4' }, '443031234')).toBe('44303-1234');
    expect(raw({ kind: 'ssn' }, '123456789')).toBe('123-45-6789');
  });
});

const FORMATS: FieldFormat[] = [
  money,
  euro,
  { kind: 'number', decimals: 0, sep: 1, min: 0, max: 10.5 },
  { kind: 'number', decimals: 2, sep: 4, currency: 'CHF ', negative: 3 },
  { kind: 'percent', decimals: 1, sep: 0, max: 1 },
  { kind: 'date', pattern: 'mm/dd/yyyy' },
  { kind: 'date', pattern: 'h:MM tt' },
  { kind: 'phone' },
  { kind: 'phone', any: true },
  { kind: 'zip' },
  { kind: 'zip4' },
  { kind: 'ssn' },
  { kind: 'email' },
];

describe('Acrobat’s format actions', () => {
  it('writes the calls Acrobat writes, and reads every one back', () => {
    expect(formatScripts(money)).toEqual({ K: 'AFNumber_Keystroke(2, 0, 0, 0, "$", true);', F: 'AFNumber_Format(2, 0, 0, 0, "$", true);' });
    expect(formatScripts(euro).F).toBe('AFNumber_Format(2, 2, 0, 0, " \\u20ac", false);');
    expect(formatScripts({ kind: 'date', pattern: 'mm/dd/yyyy' })).toEqual({ K: 'AFDate_KeystrokeEx("mm/dd/yyyy");', F: 'AFDate_FormatEx("mm/dd/yyyy");' });
    expect(formatScripts({ kind: 'phone' })).toEqual({ K: 'AFSpecial_Keystroke(2);', F: 'AFSpecial_Format(2);' });
    expect(formatScripts(FORMATS[2]).V).toBe('AFRange_Validate(true, 0, true, 10.5);');
    for (const f of FORMATS) expect(readFormat(formatScripts(f)), JSON.stringify(f)).toEqual({ format: f, foreign: [] });
  });

  it('reads the variants other programs write', () => {
    expect(readFormat({ F: "AFDate_Format(2)", K: 'AFDate_Keystroke( 2 );' }).format).toEqual({ kind: 'date', pattern: 'mm/dd/yy' });
    expect(readFormat({ F: 'AFNumber_Format(2,0,0,0,"\\u20ac",true)' }).format).toMatchObject({ currency: '€' });
    expect(readCall("AFSimple_Calculate('SUM', new Array ('a','b\\'s'));")).toEqual({ name: 'AFSimple_Calculate', args: ['SUM', ['a', "b's"]] });
  });

  it('never runs a script: anything but a plain call is reported and left alone', () => {
    const g = globalThis as Record<string, unknown>;
    for (const js of [
      'globalThis.hacked = true;',
      'AFNumber_Format(2, 0, 0, 0, "", true); globalThis.hacked = true;',
      'AFNumber_Format((globalThis.hacked = true, 2), 0, 0, 0, "", true);',
      'AFDate_FormatEx("mm/dd/yyyy" + (globalThis.hacked = true));',
      'AFSpecial_Format(2)\n/**/;globalThis.hacked = true',
      'AFDate_FormatEx(`${globalThis.hacked = true}`);',
      'constructor.constructor("globalThis.hacked = true")()',
    ]) {
      expect(readCall(js), js).toBeNull();
      expect(readFormat({ F: js, V: js }), js).toEqual({ format: undefined, foreign: ['F', 'V'] });
    }
    expect(g.hacked).toBeUndefined();
  });
});

describe('Fields with a format in a file', () => {
  async function filled() {
    const o = await open(await plain(1));
    const { bytes } = await save(o, [
      field(o, 'Amount', { format: money, value: '1250' }),
      field(o, 'Due', { y: 150, format: { kind: 'date', pattern: 'mm/dd/yyyy' } }),
      field(o, 'Mail', { y: 180, format: { kind: 'email' } }),
      field(o, 'State', { y: 210, maxLength: 2 }),
    ]);
    return bytes;
  }

  it('writes the actions, the plain value and the formatted appearance', async () => {
    const doc = await PDFDocument.load(await filled());
    const f = doc.getForm().getField('Amount') as PDFTextField;
    const aa = f.acroField.dict.lookup(PDFName.of('AA'), PDFDict);
    const js = (aa.lookup(PDFName.of('F'), PDFDict).lookup(PDFName.of('JS')) as PDFString | PDFHexString).decodeText();
    expect(js).toBe('AFNumber_Format(2, 0, 0, 0, "$", true);');
    expect(f.getText()).toBe('1250');
    expect((doc.getForm().getField('State') as PDFTextField).getMaxLength()).toBe(2);
    const pdf = await pdfOf(await filled());
    const annots = (await (await pdf.getPage(1)).getAnnotations()) as { fieldName: string; textContent?: string[]; fieldValue: string }[];
    expect(annots.find((a) => a.fieldName === 'Amount')).toMatchObject({ fieldValue: '1250', textContent: ['$1,250.00'] });
  });

  it('keeps what is typed as the plain value and saves it formatted', async () => {
    const pdf = await pdfOf(await filled());
    const model = (await formModel(pdf)) as FormModel;
    const [amount, due, mail] = ['Amount', 'Due', 'Mail'].map((n) => model.fields.get(n)!);
    expect([amount.format, due.format, mail.format]).toEqual([money, { kind: 'date', pattern: 'mm/dd/yyyy' }, { kind: 'email' }]);
    expect(model.shown(amount)).toBe('$1,250.00');
    model.type(amount, '99,000.5');
    model.type(due, 'Mar 4 2026');
    model.type(mail, 'nobody');
    expect([model.raw(amount), model.shown(amount), model.shown(due), model.problem(amount)]).toEqual(['99000.5', '$99,000.50', '03/04/2026', null]);
    // What doesn't fit stays as typed, and is said.
    expect([model.raw(mail), model.problem(mail)]).toEqual(['nobody', 'Enter an email address, like name@example.com']);

    const back = await pdfOf(await pdf.saveDocument());
    const annots = (await (await back.getPage(1)).getAnnotations()) as { fieldName: string; textContent?: string[]; fieldValue: string }[];
    expect(annots.find((a) => a.fieldName === 'Amount')).toMatchObject({ fieldValue: '99000.5', textContent: ['$99,000.50'] });
    expect(annots.find((a) => a.fieldName === 'Due')).toMatchObject({ fieldValue: '03/04/2026' });
  });

  it('creates fields with a fixed text size', async () => {
    const o = await open(await plain(1));
    const kinds = ['text', 'multiline', 'dropdown'] as const;
    const { bytes, warnings } = await save(o, kinds.map((kind, i) => field(o, kind, { kind, y: 120 + 60 * i, h: 40, fontSize: 10, value: 'Red', options: ['Red'] })));
    expect(warnings).toEqual([]);
    const annots = (await (await (await pdfOf(bytes)).getPage(1)).getAnnotations()) as { fieldName: string; defaultAppearanceData: { fontSize: number } }[];
    expect(annots.map((x) => [x.fieldName, x.defaultAppearanceData.fontSize])).toEqual(kinds.map((k) => [k, 10]));
  });

  it('keeps its actions through another save in Folio', async () => {
    const again = await save(await open(await filled()));
    const model = (await formModel(await pdfOf(again.bytes))) as FormModel;
    expect(model.fields.get('Amount')!.format).toEqual(money);
    expect(model.fields.get('State')!.maxLength).toBe(2);
  });
});
