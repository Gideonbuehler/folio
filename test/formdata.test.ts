/** Form values as CSV and JSON: out of a form, back into it, and one filled PDF per row. */
import { describe, expect, it } from 'vitest';
import { PDFDocument, PDFDropdown, PDFRadioGroup, PDFTextField } from '@cantoo/pdf-lib';
import type { FieldObj } from '../src/types';
import type { FieldFormat } from '../src/lib/formlogic/format';
import { fillForms } from '../src/lib/formlogic/batch';
import { checkRows, decodeText, fillable, fillRow, formTable, matchColumns, namingColumn, parseCsv, parseJson, readCell, readTable, rowNames, writeCsv, writeJson, type Table } from '../src/lib/formlogic/data';
import { formModel, type FormField, type FormModel } from '../src/lib/formlogic/model';
import { plain } from './fixtures';
import { open, pageTexts, pdfOf, save, type Opened } from './helpers';

const money: FieldFormat = { kind: 'number', decimals: 2, sep: 0, currency: '$' };
const field = (o: Opened, name: string, more: Partial<FieldObj> = {}): FieldObj => ({ id: `${name}${more.choice ?? ''}`, page: o.pages[0].id, created: 0, opacity: 1, type: 'field', kind: 'text', x: 72, y: 120, w: 160, h: 20, name, fontSize: 10, ...more });

/** An order form with every kind of field. */
async function orderForm() {
  const o = await open(await plain(1));
  const { bytes } = await save(o, [
    field(o, 'Full name', { y: 130 }),
    field(o, 'Qty', { y: 155, format: { kind: 'number', decimals: 0, sep: 0, min: 1 } }),
    field(o, 'Price', { y: 180, format: money }),
    field(o, 'Total', { y: 205, format: money, calc: { expr: '[Qty] * [Price]' } }),
    field(o, 'Discount', { y: 230, format: { kind: 'percent', decimals: 1, sep: 0 }, value: '5' }),
    field(o, 'State', { y: 255, maxLength: 2 }),
    field(o, 'Notes', { y: 280, h: 50, kind: 'multiline' }),
    field(o, 'Agree', { y: 340, w: 14, h: 14, kind: 'checkbox' }),
    field(o, 'Size', { y: 365, w: 14, h: 14, kind: 'radio', choice: 'Small' }),
    field(o, 'Size', { y: 365, x: 100, w: 14, h: 14, kind: 'radio', choice: 'Large' }),
    field(o, 'Color', { y: 390, kind: 'dropdown', options: ['Red', 'Dark blue'] }),
    field(o, 'Sign', { y: 420, kind: 'signature' }),
  ]);
  return bytes;
}
const modelOf = async (bytes: Uint8Array) => (await formModel(await pdfOf(bytes))) as FormModel;
const values = (m: FormModel) => Object.fromEntries([...m.fields.values()].map((f) => [f.name, m.raw(f)]));

describe('CSV', () => {
  it('reads quotes, line breaks, delimiters and line ends', () => {
    expect(parseCsv('\uFEFFName,Note\r\n"Ellis, Ann","He said ""hi""\nand left"\r\nBo,\r\n\r\n')).toEqual({ columns: ['Name', 'Note'], rows: [['Ellis, Ann', 'He said "hi"\nand left'], ['Bo', '']] });
    expect(parseCsv('a;b\n1,5;2').rows).toEqual([['1,5', '2']]);
    expect(parseCsv('a\tb\r1\t2').rows).toEqual([['1', '2']]);
    expect(parseCsv('sep=;\na;b,c\n1;2').columns).toEqual(['a', 'b,c']);
    // A comma inside a quoted name doesn't make a comma file.
    expect(parseCsv('"Last, first, middle";Age\n"Ellis, Ann";4').columns).toEqual(['Last, first, middle', 'Age']);
    // Rows of uneven length, a column without a name, a quote in the middle of a cell.
    expect(parseCsv('a,,c\n1\n1,2,3,4\n5" pipe,"",x')).toEqual({ columns: ['a', 'Column 2', 'c'], rows: [['1', '', ''], ['1', '2', '3'], ['5" pipe', '', 'x']] });
    expect(() => parseCsv(' \n')).toThrow(/empty/);
    expect(() => parseCsv('a,b\n')).toThrow(/no rows/);
  });

  it('reads what it writes, whatever the values', () => {
    const t: Table = { columns: ['A', '=B', 'C, "D"'], rows: [['=1+1', '-5', '+49 30 1234'], ["'=x", '@me', ' padded '], ['a\r\nb', '-cmd|calc', "it's"], ['', '-1,234.5', '\tx']] };
    expect(parseCsv(writeCsv(t))).toEqual(t);
  });

  it('writes nothing a spreadsheet would run as a formula', () => {
    const csv = writeCsv({ columns: ['v'], rows: [['=HYPERLINK("http://x","y")'], ['+1+cmd|A1'], ['-2+3'], ['@SUM(A1)'], ['-12.5'], [true]] });
    expect(csv.split('\r\n').slice(1, 7)).toEqual(['"\'=HYPERLINK(""http://x"",""y"")"', "'+1+cmd|A1", "'-2+3", "'@SUM(A1)", '-12.5', 'Yes']);
  });

  it('finds the encoding', () => {
    expect(decodeText(new TextEncoder().encode('Größe'))).toBe('Größe');
    expect(decodeText(new Uint8Array([0x47, 0x72, 0xf6, 0xdf, 0x65]))).toBe('Größe');
    expect(decodeText(new Uint8Array([0xff, 0xfe, 0x41, 0, 0xe9, 0]))).toBe('Aé');
    expect(decodeText(new Uint8Array([0xfe, 0xff, 0, 0x41]))).toBe('A');
    expect(() => readTable(new Uint8Array([0x25, 0x50, 0x00, 0x46]), 'x.csv')).toThrow(/isn’t a CSV or JSON/);
  });
});

describe('JSON', () => {
  it('reads an object, a list of them, and nested names', () => {
    expect(parseJson('{"Name":"Ann","Address":{"City":"Akron"},"Tags":["a","b"],"n":3,"ok":true,"x":null}')).toEqual({ columns: ['Name', 'Address.City', 'Tags', 'n', 'ok', 'x'], rows: [['Ann', 'Akron', 'a\nb', 3, true, '']] });
    expect(parseJson('[{"a":1},{"b":2}]')).toEqual({ columns: ['a', 'b'], rows: [[1, ''], ['', 2]] });
    for (const bad of ['[1,2]', '"x"', 'null', '[]', '{}', '{a:1}', '[[1]]']) expect(() => parseJson(bad), bad).toThrow();
  });

  it('keeps a field that is called __proto__', () => {
    const t: Table = { columns: ['__proto__', 'a'], rows: [['x', 1]] };
    expect(parseJson(writeJson(t))).toEqual(t);
    expect(({} as Record<string, unknown>).x).toBeUndefined();
  });

  it('is told from CSV by its content', () => {
    expect(readTable(new TextEncoder().encode(' [{"a":"1"}]'), 'data.txt').rows).toEqual([['1']]);
    expect(readTable(new TextEncoder().encode('a\n1'), 'data.txt').rows).toEqual([['1']]);
  });
});

describe('Columns and fields', () => {
  it('matches exact names first, then without case and punctuation', () => {
    expect(matchColumns(['full_name', 'Zip', 'ZIP', 'E-mail', 'Other', 'Größe'], ['Full name', 'ZIP', 'Email', 'grosse', 'Grosse'])).toEqual(['Full name', null, 'ZIP', 'Email', null, null]);
    // One field, two columns: the first keeps it.
    expect(matchColumns(['name', 'NAME'], ['Name'])).toEqual(['Name', null]);
    expect(matchColumns(['Año', '#'], ['ano', '!'])).toEqual(['ano', null]);
  });

  it('reads yes and no, choices and limits', async () => {
    const m = await modelOf(await orderForm());
    const f = (n: string) => m.fields.get(n) as FormField;
    for (const yes of ['Yes', 'x', 'TRUE', '1', true]) expect(readCell(f('Agree'), yes).value, String(yes)).toBeTruthy();
    for (const no of ['No', '', 'false', '0', 'Off', false]) expect(readCell(f('Agree'), no), String(no)).toEqual({ value: '' });
    expect(readCell(f('Agree'), 'maybe').problem).toMatch(/Neither/);
    expect(readCell(f('Size'), 'large')).toEqual({ value: 'Large' });
    expect(readCell(f('Size'), 'Huge')).toEqual({ value: '', problem: 'Not one of the choices (Small, Large)' });
    expect(readCell(f('Color'), 'dark-blue')).toEqual({ value: 'Dark blue' });
    expect(readCell(f('State'), 'Ohio')).toEqual({ value: 'Oh', problem: 'At most 2 characters; the rest is cut off' });
    expect(readCell(f('Full name'), 'Ann\r\nEllis')).toEqual({ value: 'Ann Ellis' });
    expect(readCell(f('Notes'), 'a\r\nb')).toEqual({ value: 'a\nb' });
    expect(readCell(f('Price'), '$1,200.5')).toEqual({ value: '1200.5' });
    expect(readCell(f('Price'), 1200.5)).toEqual({ value: '1200.5' });
    expect(readCell(f('Qty'), 0)).toEqual({ value: '0', problem: 'Enter 1 or more' });
    expect(readCell(f('Discount'), '7.5%')).toEqual({ value: '0.075' });
  });

  it('names files after a column, once each and safe on every system', () => {
    const t: Table = { columns: ['Id', 'Customer name', 'City'], rows: [['1', 'A/B: Co.', 'Akron'], ['2', 'a-b- co', 'Akron'], ['3', 'Ünal', '']] };
    expect(namingColumn(t)).toBe(1);
    expect(rowNames(t, 1, 'Order')).toEqual(['Order - A-B- Co.pdf', 'Order - a-b- co (2).pdf', 'Order - Ünal.pdf']);
    expect(rowNames(t, 2, 'Order')).toEqual(['Order - Akron.pdf', 'Order - Akron (2).pdf', 'Order - 03.pdf']);
    expect(rowNames(t, null, '..')).toEqual(['Form - 01.pdf', 'Form - 02.pdf', 'Form - 03.pdf']);
    expect(namingColumn({ columns: ['a'], rows: [['x'], ['X']] })).toBeNull();
  });
});

describe('A form’s data', () => {
  const row = { 'Full name': '=Ann "A" Ellis', Qty: '3', Price: '1200.5', Total: '3601.5', Discount: '0.075', State: 'OH', Notes: 'one\ntwo', Agree: 'on', Size: 'Large', Color: 'Dark blue', Sign: '' };

  it('goes out as CSV and JSON and comes back the same', async () => {
    const bytes = await orderForm();
    const m = await modelOf(bytes);
    fillRow([m], ['=Ann "A" Ellis', 3, '$1,200.50', '7.5%', 'OH', 'one\ntwo', 'yes', 'large', 'dark blue'], ['Full name', 'Qty', 'Price', 'Discount', 'State', 'Notes', 'Agree', 'Size', 'Color']);
    const filled = values(m);
    expect({ ...filled, Agree: filled.Agree && 'on' }).toEqual(row);

    const json = formTable([m], 'json');
    expect(Object.fromEntries(json.columns.map((c, i) => [c, json.rows[0][i]]))).toEqual({ 'Full name': '=Ann "A" Ellis', Qty: 3, Price: 1200.5, Total: 3601.5, Discount: '7.5%', State: 'OH', Notes: 'one\ntwo', Agree: true, Size: 'Large', Color: 'Dark blue' });
    for (const text of [writeCsv(formTable([m], 'csv')), writeJson(json)]) {
      const t = readTable(new TextEncoder().encode(text), 'x');
      const fresh = await modelOf(bytes);
      const fields = matchColumns(t.columns, fillable([fresh]).map((f) => f.name));
      expect(fields[t.columns.indexOf('Total')]).toBeNull();
      expect(checkRows(t, fields.map((n) => (n ? fresh.fields.get(n)! : null)))).toEqual([]);
      fillRow([fresh], t.rows[0], fields);
      expect(values(fresh)).toEqual(filled);
    }
  });

  it('empties a field for an empty cell, and leaves fields without a column alone', async () => {
    const m = await modelOf(await orderForm());
    fillRow([m], ['', 'Bo'], ['Discount', 'Full name']);
    expect(values(m)).toMatchObject({ Discount: '', 'Full name': 'Bo', Total: '' });
    const again = await modelOf(await orderForm());
    fillRow([again], ['Bo'], ['Full name']);
    expect(again.raw(again.fields.get('Discount')!)).toBe('0.05');
  });

  it('makes one filled PDF per row, none carrying over from the last', async () => {
    const template = await orderForm();
    const table: Table = {
      columns: ['Full name', 'Qty', 'Price', 'Agree', 'Size', 'Color', 'Discount'],
      rows: [
        ['Ann Ellis', '3', '1,200.50', 'yes', 'Large', 'Red', '10%'],
        ['Bo', '', '', '', '', '', ''],
        ['Cy', '2', '5', 'no', 'small', 'dark blue', '5'],
      ],
    };
    const before = template.slice();
    const out: Uint8Array[] = [];
    for await (const b of fillForms(template, table, table.columns, false)) out.push(b);
    expect(template).toEqual(before);
    const got = [];
    for (const b of out) {
      const form = (await PDFDocument.load(b)).getForm();
      const text = (n: string) => (form.getField(n) as PDFTextField).getText() ?? '';
      got.push([text('Full name'), text('Qty'), text('Price'), text('Total'), text('Discount'), form.getCheckBox('Agree').isChecked(), (form.getField('Size') as PDFRadioGroup).getSelected() ?? '', (form.getField('Color') as PDFDropdown).getSelected()[0] ?? '']);
    }
    expect(got).toEqual([
      ['Ann Ellis', '3', '1200.5', '3601.5', '0.1', true, 'Large', 'Red'],
      ['Bo', '', '', '', '', false, '', ''],
      ['Cy', '2', '5', '10', '0.05', false, 'Small', 'Dark blue'],
    ]);
  });

  it('can make the values permanent, looking as they did in the fields', async () => {
    const table: Table = { columns: ['Full name', 'Qty', 'Price'], rows: [['Ann Ellis', '3', '1200.5']] };
    for await (const b of fillForms(await orderForm(), table, table.columns, true)) {
      expect((await PDFDocument.load(b)).getForm().getFields()).toEqual([]);
      const [text] = await pageTexts(b);
      expect(text).toContain('Ann Ellis');
      expect(text).toContain('$1,200.50');
      expect(text).toContain('$3,601.50');
      expect(text).toContain('Plain page 1');
    }
  });
});
