/** Calculated fields: the expression language, the actions written for Acrobat, and recalculating while filling. */
import { describe, expect, it } from 'vitest';
import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFRef, PDFString, PDFTextField } from '@cantoo/pdf-lib';
import type { FieldObj } from '../src/types';
import { calcOrder, calcProblem, calcScript, calculate, inputsOf, otherRows, parseExpression, programOf, readCalc, renameIn, type Calculation, type Program } from '../src/lib/formlogic/calc';
import type { FieldFormat } from '../src/lib/formlogic/format';
import { formModel, type FormModel } from '../src/lib/formlogic/model';
import { plain } from './fixtures';
import { open, pdfOf, save, type Opened } from './helpers';

const money: FieldFormat = { kind: 'number', decimals: 2, sep: 0, currency: '$' };
const field = (o: Opened, name: string, more: Partial<FieldObj> = {}): FieldObj => ({ id: name, page: o.pages[0].id, created: 0, opacity: 1, type: 'field', kind: 'text', x: 72, y: 120, w: 160, h: 20, name, fontSize: 0, ...more });
const expr = (text: string): Program => {
  const p = parseExpression(text);
  if ('problem' in p) throw new Error(p.problem);
  return p;
};
const problem = (text: string) => {
  const p = parseExpression(text);
  return 'problem' in p ? p.problem : null;
};
const of = (values: Record<string, string>) => (name: string) => (name in values ? [{ raw: values[name] }] : Object.keys(values).filter((k) => k.startsWith(`${name}.`)).map((k) => ({ raw: values[k] })));
/** What a program gives, and what its script gives once read back: they must agree. */
const both = (p: Program, values: Record<string, string> = {}) => {
  const v = calculate(p, of(values));
  const back = readCalc(calcScript(p));
  expect(back, calcScript(p)).not.toBeNull();
  expect(calculate(back!, of(values)), calcScript(p)).toBe(v);
  return v;
};

describe('Expressions', () => {
  it('works out arithmetic with the usual precedence', () => {
    const v = { Qty: '3', 'Unit price': '19.99', A: '10', B: '4', 'Odd ]name\\': '7' };
    const cases: [string, string][] = [
      ['[Qty] * [Unit price]', '59.97'],
      ['A - B - 1', '5'],
      ['A - (B - 1)', '7'],
      ['A / B / 5', '0.5'],
      ['A / (B / 2)', '5'],
      ['-A + B * -2', '-18'],
      ['2 * (A + B) * 8.25%', '2.31'],
      ['A%', '0.1'],
      ['A × B ÷ 8 − 1', '4'],
      ['SUM(A, B, Qty)', '17'],
      ['Average(A; B)', '7'],
      ['A / SUM(B, 1)', '2'],
      ['MAX(A, B) - MIN(A, B)', '6'],
      ['ABS(B - A)', '6'],
      ['ROUND(1.005, 2)', '1.01'],
      ['ROUND(A / 3, 1) * 2', '6.6'],
      ['ROUND(2.5)', '3'],
      ['[Odd \\]name\\\\] + 1', '8'],
      ['0.1 + 0.2', '0.3'],
      ['Missing + 1', '1'],
    ];
    for (const [text, result] of cases) expect(both(expr(text), v), text).toBe(result);
  });

  it('leaves the result empty when there is none', () => {
    expect(both(expr('[A] / [B]'), { A: '1', B: '' })).toBe('');
    expect(both(expr('[A] / [B]'), { A: '0', B: '0' })).toBe('');
    expect(both(expr('[A] / 0'), { A: '1' })).toBe('');
  });

  it('says what is wrong with an expression', () => {
    expect(problem('')).toMatch(/Type an expression/);
    expect(problem('[A')).toMatch(/\] is missing/);
    expect(problem('(A + B')).toMatch(/\) is missing/);
    expect(problem('A +')).toMatch(/missing at the end/);
    expect(problem('A B')).toMatch(/“B” doesn’t fit/);
    // Not a comment here: nothing typed is skipped without a word.
    expect(problem('A // B')).toMatch(/doesn’t fit/);
    expect(problem('EVAL(A)')).toMatch(/no function “EVAL”/);
    expect(problem('ROUND(A, B)')).toMatch(/ROUND takes/);
    expect(problem('A = 1; alert(1)')).toMatch(/doesn’t fit/);
    expect(problem('('.repeat(5000))).toMatch(/nested too deeply/);
    expect(problem('-'.repeat(5000))).toMatch(/nested too deeply/);
    expect(problem(Array(9000).fill('1').join('+'))).toMatch(/too long/);
  });

  it('keeps its fields when they are renamed', () => {
    const to = (n: string) => ({ Qty: 'Count', SU: 'x', Price: 'Unit ] price' })[n] ?? n;
    expect(renameIn({ expr: 'SUM(Qty, [Price]) * [Qty 2]' }, to)).toEqual({ expr: 'SUM([Count], [Unit \\] price]) * [Qty 2]' });
    expect(renameIn({ op: 'SUM', fields: ['Qty', 'B'] }, to)).toEqual({ op: 'SUM', fields: ['Count', 'B'] });
  });
});

describe('Lists of fields', () => {
  it('gives what AFSimple_Calculate gives, blanks counting as 0', () => {
    const v = { a: '0.1', b: '0.2', c: '', d: '12' };
    const list = (op: string, fields: string[]) => both({ op, fields } as Program, v);
    expect(list('SUM', ['a', 'b', 'c'])).toBe('0.3');
    expect(list('AVG', ['a', 'b', 'c', 'd'])).toBe('3.075');
    expect(list('PRD', ['a', 'd'])).toBe('1.2');
    expect(list('PRD', ['c', 'd'])).toBe('0');
    expect(list('MIN', ['a', 'd'])).toBe('0.1');
    expect(list('MAX', ['a', 'd'])).toBe('12');
    expect(both({ op: 'SUM', fields: ['Items'] }, { 'Items.1': '1', 'Items.2': '2', Itemsize: '50' })).toBe('3');
  });
});

describe('Acrobat’s calculate actions', () => {
  it('writes the calls Acrobat writes', () => {
    expect(calcScript({ op: 'SUM', fields: ['Amount 1', 'Größe'] })).toBe('AFSimple_Calculate("SUM", new Array("Amount 1", "Gr\\u00f6\\u00dfe"));');
    expect(calcScript(expr('[Qty 1] * [Price]'))).toBe('/** BVCALC Qty\\ 1 * Price EVCALC **/ event.value = AFMakeNumber(getField("Qty 1").value) * AFMakeNumber(getField("Price").value);');
    // A name can't end the comment early and put code into the script.
    const nasty = expr('[a*/ app.alert(1); /*] + 1');
    expect(calcScript(nasty)).toBe('event.value = AFMakeNumber(getField("a*/ app.alert(1); /*").value) + 1;');
    expect(inputsOf(readCalc(calcScript(nasty))!)).toEqual(['a*/ app.alert(1); /*']);
    const slash = expr('[a*/b] + 1');
    expect(calcScript(slash)).toMatch(/^\/\*\* BVCALC a\\\*\\\/b \+ 1 EVCALC \*\*\/ event/);
    expect(inputsOf(readCalc(calcScript(slash))!)).toEqual(['a*/b']);
    expect(inputsOf(readCalc(calcScript(expr(`["); app.alert("hi] + 1`)))!)).toEqual(['"); app.alert("hi']);
  });

  it('reads the arithmetic other programs write', () => {
    const v = { A: '6', B: '2', First: 'Ann', Last: 'Lee' };
    const cases: [string, string][] = [
      ['AFSimple_Calculate("SUM", "A, B");', '8'],
      ['event.value = this.getField("A").value * this.getField("B").value;', '12'],
      ['var a = this.getField("A");\nvar b = this.getField("B");\nevent.value = a.value - b.value', '4'],
      ['var a = getField("A").value, b = getField("B").value; event.value = Math.round((a / b) * 100) / 100;', '3'],
      ['// total\nevent.value = Number(getField("A").value) + Number(getField("B").value);', '8'],
      ['event.value = getField("First").value + " " + getField("Last").value;', 'Ann Lee'],
      ['event.value = Math.max(getField("A").value, 10) * 1.5e1;', '150'],
    ];
    for (const [js, result] of cases) {
      const p = readCalc(js);
      expect(p, js).not.toBeNull();
      expect(calculate(p!, of(v)), js).toBe(result);
    }
  });

  it('never runs a script: anything beyond arithmetic is turned down', () => {
    const g = globalThis as Record<string, unknown>;
    for (const js of [
      'globalThis.hacked = 1',
      'event.value = 1; globalThis.hacked = 1;',
      'event.value = (globalThis.hacked = 1);',
      'event.value = globalThis.hacked = 1;',
      'var getField = 1; event.value = 1;',
      'event.value = getField("A").constructor.constructor("globalThis.hacked = 1")();',
      'event.value = getField("A").value.constructor;',
      'event.value = getField("A").value["x"];',
      'event.value = getField("A" + "B").value;',
      'event.value = Math.constructor("globalThis.hacked = 1")();',
      'event.value = Math.random();',
      'if (getField("A").value > 1) event.value = 2;',
      'event.value += 1;',
      'event.value = 1\n(globalThis.hacked = 1)',
      'event.value = app.response("?");',
      'event.value = `${globalThis.hacked = 1}`;',
      'AFSimple_Calculate("SUM", [globalThis.hacked = 1]);',
      'AFSimple_Calculate("NOPE", ["A"]);',
      'event.value = 010;',
      'x = 1; event.value = x;',
      'event.value = __proto__;',
      'event.value = toString;',
      `event.value = ${'('.repeat(9000)}1${')'.repeat(9000)};`,
      `event.value = ${Array(8000).fill('1').join('+')};`,
      '',
    ]) {
      expect(readCalc(js), js.slice(0, 60)).toBeNull();
    }
    expect(g.hacked).toBeUndefined();
  });
});

describe('Setting a calculation up', () => {
  const known = new Set(['Qty', 'Price', 'Subtotal', 'Tax', 'Items.1']);
  const others = new Map([
    ['Subtotal', ['Qty', 'Price']],
    ['Tax', ['Subtotal']],
  ]);
  const check = (self: string, c: Calculation) => calcProblem(self, c, known, others);

  it('finds missing fields and circles', () => {
    expect(check('Total', { expr: 'Subtotal + Tax' })).toBeNull();
    expect(check('Total', { op: 'SUM', fields: ['Items'] })).toBeNull();
    expect(check('Total', { op: 'SUM', fields: [] })).toMatch(/Choose the fields/);
    expect(check('Total', { expr: 'Subtotal + Taxx' })).toMatch(/no field called “Taxx”/);
    expect(check('Total', { expr: 'Total + 1' })).toMatch(/its own calculation/);
    expect(check('Qty', { expr: 'Tax * 2' })).toBe('“Tax” is itself worked out from “Qty”.');
    expect(check('Total', { expr: '1 + 1' })).toMatch(/at least one field/);
  });

  it('puts them in the order they depend on each other', () => {
    const { order, circular } = calcOrder(new Map([['Total', ['Subtotal', 'Tax']], ['Tax', ['Subtotal']], ['Subtotal', ['Line']], ['Line.1', ['Qty']], ['a', ['b']], ['b', ['a']], ['me', ['me']]]));
    expect(order).toEqual(['Line.1', 'Subtotal', 'Tax', 'Total']);
    expect(circular).toEqual(['a', 'b', 'me']);
  });

  it('repeats a row’s calculation in the other rows that have the fields', () => {
    const names = ['Qty 1', 'Price 1', 'Amount 1', 'Qty 2', 'Price 2', 'Amount 2', 'Qty 10', 'Price 10', 'Amount 10', 'Amount 3', 'Qty 3', 'Rate'];
    expect(otherRows('Amount 1', { expr: '[Qty 1] * [Price 1] * [Rate]' }, names)).toEqual([
      { name: 'Amount 2', calc: { expr: '[Qty 2] * [Price 2] * [Rate]' } },
      { name: 'Amount 10', calc: { expr: '[Qty 10] * [Price 10] * [Rate]' } },
    ]);
    expect(otherRows('Amount 1', { op: 'PRD', fields: ['Qty 1', 'Price 1'] }, names)[0]).toEqual({ name: 'Amount 2', calc: { op: 'PRD', fields: ['Qty 2', 'Price 2'] } });
    expect(otherRows('Total', { op: 'SUM', fields: ['Amount 1'] }, names)).toEqual([]);
    expect(otherRows('Amount 1', { expr: '[Rate] * 2' }, names)).toEqual([]);
  });
});

describe('Calculated fields in a file', () => {
  /** An invoice whose total is designed before the lines it adds up. */
  async function invoice(more: Partial<FieldObj>[] = []) {
    const o = await open(await plain(2));
    const fields = [
      field(o, 'Total', { page: o.pages[1].id, format: money, calc: { expr: '[Subtotal] + [Tax]' } }),
      field(o, 'Tax', { y: 150, format: money, calc: { expr: 'ROUND([Subtotal] * [Rate], 2)' } }),
      field(o, 'Rate', { y: 180, format: { kind: 'percent', decimals: 2, sep: 0 }, value: '8.25' }),
      field(o, 'Subtotal', { y: 210, format: money, calc: { op: 'SUM', fields: ['Amount 1', 'Amount 2'] } }),
      field(o, 'Amount 1', { y: 240, format: money, calc: { expr: '[Qty 1] * [Price 1]' } }),
      field(o, 'Amount 2', { y: 270, format: money }),
      field(o, 'Qty 1', { y: 300 }),
      field(o, 'Price 1', { y: 330, format: money }),
    ];
    return save(o, fields.map((f, i) => ({ ...f, ...more[i] })));
  }
  const order = (doc: PDFDocument) => {
    const form = doc.getForm();
    const co = form.acroForm.dict.lookup(PDFName.of('CO'), PDFArray).asArray() as PDFRef[];
    return co.map((r) => form.getFields().find((f) => f.ref === r)?.getName());
  };
  const script = (doc: PDFDocument, name: string) => (doc.getForm().getField(name).acroField.dict.lookup(PDFName.of('AA'), PDFDict).lookup(PDFName.of('C'), PDFDict).lookup(PDFName.of('JS')) as PDFString | PDFHexString).decodeText();

  it('writes the actions, the calculation order and read-only fields', async () => {
    const { bytes, warnings } = await invoice();
    expect(warnings).toEqual([]);
    const doc = await PDFDocument.load(bytes);
    expect(order(doc)).toEqual(['Amount 1', 'Subtotal', 'Tax', 'Total']);
    expect(script(doc, 'Subtotal')).toBe('AFSimple_Calculate("SUM", new Array("Amount 1", "Amount 2"));');
    expect(doc.getForm().getField('Total').isReadOnly()).toBe(true);
    expect(doc.getForm().getField('Qty 1').isReadOnly()).toBe(false);
  });

  it('recalculates across pages as values change, and saves the results', async () => {
    const pdf = await pdfOf((await invoice()).bytes);
    const model = (await formModel(pdf)) as FormModel;
    expect(model.unfollowed).toEqual([]);
    const f = (n: string) => model.fields.get(n)!;
    const seen: string[][] = [];
    model.watch((c) => void seen.push([...c]));
    model.type(f('Qty 1'), '3');
    expect(seen).toEqual([['Qty 1', 'Amount 1', 'Subtotal', 'Tax', 'Total']]);
    model.type(f('Price 1'), '1,200.35');
    model.type(f('Amount 2'), '$10');
    expect(['Amount 1', 'Subtotal', 'Tax', 'Total'].map((n) => model.shown(f(n)))).toEqual(['$3,601.05', '$3,611.05', '$297.91', '$3,908.96']);
    // What isn't a number counts as nothing, and gives no NaN.
    model.type(f('Qty 1'), 'three');
    expect(model.shown(f('Total'))).toBe('$10.83');

    const back = await pdfOf(await pdf.saveDocument());
    const [total] = (await (await back.getPage(2)).getAnnotations()) as { fieldValue: string; textContent?: string[] }[];
    expect(total).toMatchObject({ fieldValue: '10.83', textContent: ['$10.83'] });
  });

  it('starts with the result of the default values', async () => {
    const { bytes } = await invoice([{}, {}, {}, {}, {}, { value: '$100' }]);
    const doc = await PDFDocument.load(bytes);
    expect(['Subtotal', 'Tax', 'Total', 'Amount 1'].map((n) => (doc.getForm().getField(n) as PDFTextField).getText())).toEqual(['100', '8.25', '108.25', undefined]);
  });

  it('keeps calculating after another save, and next to new fields', async () => {
    const o = await open((await invoice()).bytes);
    const { bytes } = await save(o, [field(o, 'Half', { y: 400, calc: { expr: '[Total] / 2' } })]);
    const doc = await PDFDocument.load(bytes);
    expect(order(doc)).toEqual(['Amount 1', 'Subtotal', 'Tax', 'Total', 'Half']);
    const model = (await formModel(await pdfOf(bytes))) as FormModel;
    model.type(model.fields.get('Amount 2')!, '100');
    expect(model.shown(model.fields.get('Half')!)).toBe('54.125');
    // With the page of the total gone, the rest goes on.
    const less = await save({ ...o, pages: o.pages.slice(0, 1) });
    expect(order(await PDFDocument.load(less.bytes))).toEqual(['Amount 1', 'Subtotal', 'Tax']);
  });

  it('repairs a form that lost its calculation order', async () => {
    const doc = await PDFDocument.load((await invoice()).bytes);
    doc.getForm().acroForm.dict.delete(PDFName.of('CO'));
    const again = await save(await open(await doc.save()));
    expect(order(await PDFDocument.load(again.bytes))).toEqual(['Amount 1', 'Subtotal', 'Tax', 'Total']);
  });

  it('follows a field that had to be renamed, and says when one is gone or circular', async () => {
    const first = await invoice();
    const o = await open(first.bytes);
    // "Rate" exists already: the new one becomes Rate_2, and the calculation means the new one.
    const { bytes, warnings } = await save(o, [field(o, 'Rate', { y: 400 }), field(o, 'Twice', { y: 430, calc: { expr: '[Rate] * 2' } }), field(o, 'Lost', { y: 460, calc: { expr: '[Gone] + 1' } }), field(o, 'X', { y: 490, calc: { expr: 'Y' } }), field(o, 'Y', { y: 520, calc: { expr: 'X' } })]);
    const doc = await PDFDocument.load(bytes);
    expect(script(doc, 'Twice')).toContain('getField("Rate_2")');
    expect(warnings.join('\n')).toMatch(/"Lost" uses fields that no longer exist \(Gone\)[\s\S]*"Lost" could not be set up[\s\S]*depend on each other can't be calculated \(X, Y\)/);
    expect(order(doc)).toEqual(['Amount 1', 'Subtotal', 'Tax', 'Total', 'Twice']);
  });

  it('leaves scripts it doesn’t know alone, and names their fields', async () => {
    const doc = await PDFDocument.load((await invoice()).bytes);
    const js = 'if (getField("Qty 1").value > 1) event.value = 5;';
    doc.getForm().getField('Total').acroField.dict.lookup(PDFName.of('AA'), PDFDict).lookup(PDFName.of('C'), PDFDict).set(PDFName.of('JS'), PDFHexString.fromText(js));
    const o = await open(await doc.save());
    const model = (await formModel(o.doc.pdf)) as FormModel;
    expect(model.unfollowed).toEqual(['Total']);
    model.type(model.fields.get('Amount 2')!, '100');
    expect([model.raw(model.fields.get('Tax')!), model.raw(model.fields.get('Total')!)]).toEqual(['8.25', '0']);
    expect(script(await PDFDocument.load((await save(o)).bytes), 'Total')).toBe(js);
  });
});

it('reads a dialog’s calculation', () => {
  expect(programOf({ expr: 'A +' })).toBeNull();
  expect(programOf({ op: 'SUM', fields: ['A'] })).toEqual({ op: 'SUM', fields: ['A'] });
});
