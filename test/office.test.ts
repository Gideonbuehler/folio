/** Export to Word, Excel and PowerPoint: what ends up in the files, read back from their XML. */
import { describe, expect, it } from 'vitest';
import { strFromU8, unzipSync } from 'fflate';
import { concatTransformationMatrix, degrees, fill, PDFDocument, popGraphicsState, pushGraphicsState, rectangle, rgb, setFillingRgbColor, StandardFonts, type PDFPage } from '@cantoo/pdf-lib';
import { convertPdf, type OfficeFormat } from '../src/lib/office';
import { parseNumber } from '../src/lib/office/xlsx';
import { picture, plain, wordReport } from './fixtures';
import { editParagraph, META, open, save } from './helpers';

async function convert(bytes: Uint8Array, format: OfficeFormat = 'docx') {
  const res = await convertPdf(bytes, { format, meta: META });
  const files = unzipSync(new Uint8Array(await res.blob.arrayBuffer()));
  const xml = (name: string) => strFromU8(files[name]);
  return { ...res, files, xml };
}

const unescape = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
const textOf = (xml: string) => unescape([...xml.matchAll(/<w:t(?: [^>]*)?>([^<]*)<\/w:t>|<w:tab\/>/g)].map((m) => m[1] ?? '\t').join(''));
/** Paragraphs outside tables, as { text, xml }. */
const paragraphsOf = (doc: string) =>
  [...doc.replace(/<w:tbl>[\s\S]*?<\/w:tbl>/g, '').matchAll(/<w:p>[\s\S]*?<\/w:p>|<w:p [\s\S]*?<\/w:p>/g)].map((m) => ({ text: textOf(m[0]), xml: m[0] }));
const tablesOf = (doc: string) =>
  [...doc.matchAll(/<w:tbl>[\s\S]*?<\/w:tbl>/g)].map((t) => [...t[0].matchAll(/<w:tr>[\s\S]*?<\/w:tr>|<w:tr [\s\S]*?<\/w:tr>/g)].map((r) => [...r[0].matchAll(/<w:tc>[\s\S]*?<\/w:tc>/g)].map((c) => textOf(c[0]))));

async function doc(draw: (page: PDFPage, d: PDFDocument) => Promise<void> | void, size: [number, number] = [612, 792]) {
  const d = await PDFDocument.create();
  await draw(d.addPage(size), d);
  return d.save();
}
const LINE = 'The quarterly review covers renewals, new business and support load across every region.';

describe('Export to Word', () => {
  it('writes the document as edited, with real paragraphs', async () => {
    const o = await open(await wordReport());
    const t = await editParagraph(o, 0, 'Folio sets', 'Edited wording for the export.');
    const { xml } = await convert((await save(o, [t])).bytes);
    const all = paragraphsOf(xml('word/document.xml')).map((p) => p.text);
    expect(all.join('\n')).toContain('Edited wording for the export.');
    expect(all.join('\n')).not.toContain('Folio sets');
  });

  it('keeps one section start per page', async () => {
    const { xml } = await convert(await plain(3));
    expect([...xml('word/document.xml').matchAll(/<w:type w:val="nextPage"\/>/g)]).toHaveLength(3);
  });

  it('keeps a color and an underline in the middle of a line', async () => {
    const { xml } = await convert(
      await doc(async (p, d) => {
        const font = await d.embedFont(StandardFonts.Helvetica);
        let x = 72;
        for (const [s, color] of [['This word is ', rgb(0, 0, 0)], ['red', rgb(0.75, 0, 0)], [' and this is a ', rgb(0, 0, 0)], ['link', rgb(0, 0, 1)], [' here.', rgb(0, 0, 0)]] as const) {
          const w = font.widthOfTextAtSize(s, 11);
          p.drawText(s, { x, y: 700, size: 11, font, color });
          if (s === 'link') p.drawRectangle({ x, y: 698.4, width: w, height: 0.6, color });
          x += w;
        }
      }),
    );
    const [para] = paragraphsOf(xml('word/document.xml')).filter((p) => p.text.includes('red'));
    expect(para.text).toBe('This word is red and this is a link here.');
    const run = (s: string) => para.xml.match(new RegExp(`<w:r>(?:(?!</w:r>)[\\s\\S])*>${s}\\s*<[\\s\\S]*?</w:r>`))![0];
    expect(run('red')).toMatch(/w:color w:val="BF0000"/i);
    expect(run('link')).toMatch(/<w:u /);
    expect(run('red')).not.toMatch(/<w:u /);
  });

  it('makes lists of separately painted markers, not tables', async () => {
    const { xml } = await convert(
      await doc(async (p, d) => {
        const font = await d.embedFont(StandardFonts.Helvetica);
        ['Finalize the contract', 'Confirm the date', 'Send the agreement'].forEach((s, i) => {
          p.drawText(`${i + 1}.`, { x: 90, y: 700 - i * 18, size: 11, font });
          p.drawText(s, { x: 108, y: 700 - i * 18, size: 11, font });
        });
        ['Renewals grew', 'Support load fell'].forEach((s, i) => {
          p.drawText('•', { x: 90, y: 620 - i * 18, size: 11, font });
          p.drawText(s, { x: 108, y: 620 - i * 18, size: 11, font });
        });
      }),
    );
    const body = xml('word/document.xml');
    expect(tablesOf(body)).toHaveLength(0);
    const items = paragraphsOf(body).filter((p) => p.xml.includes('<w:numPr>'));
    expect(items.map((p) => p.text)).toEqual(['Finalize the contract', 'Confirm the date', 'Send the agreement', 'Renewals grew', 'Support load fell']);
    expect(xml('word/numbering.xml')).toContain('w:val="decimal"');
  });

  it('keeps wrapped text in its table cell when borders are drawn cell by cell', async () => {
    const rows = [['Region', 'Q1', 'Q2'], ['Europe', '980', '1,012'], ['Asia Pacific with a|long name', '745', '901'], ['Total', '1,725', '1,913']];
    const { xml } = await convert(
      await doc(async (p, d) => {
        const font = await d.embedFont(StandardFonts.Helvetica);
        const cols = [72, 252, 342, 432];
        let y = 700;
        for (const r of rows) {
          const h = r[0].includes('|') ? 32 : 20;
          for (let c = 0; c < 3; c++) {
            for (const yy of [y, y - h]) p.drawRectangle({ x: cols[c], y: yy, width: cols[c + 1] - cols[c], height: 0.5, color: rgb(0.6, 0.6, 0.6) });
            for (const xx of [cols[c], cols[c + 1]]) p.drawRectangle({ x: xx, y: y - h, width: 0.5, height: h, color: rgb(0.6, 0.6, 0.6) });
            r[c].split('|').forEach((s, i) => p.drawText(s, { x: c ? cols[c + 1] - 5 - font.widthOfTextAtSize(s, 10) : cols[c] + 5, y: y - 14 - i * 12, size: 10, font }));
          }
          y -= h;
        }
      }),
    );
    const [table, ...others] = tablesOf(xml('word/document.xml'));
    expect(others).toHaveLength(0);
    expect(table).toEqual(rows.map((r) => r.map((c) => c.replace('|', ' '))));
  });

  it('centers a picture that sits between flows of text', async () => {
    const { xml } = await convert(
      await doc(async (p, d) => {
        const font = await d.embedFont(StandardFonts.Helvetica);
        p.drawText('Commentary', { x: 72, y: 720, size: 18, font });
        p.drawImage(await d.embedPng(picture(40, 40)), { x: 256, y: 600, width: 100, height: 100 });
        p.drawText(LINE, { x: 72, y: 570, size: 11, font });
      }),
    );
    const pic = paragraphsOf(xml('word/document.xml')).find((p) => p.xml.includes('<w:drawing>'))!;
    expect(pic.xml).toContain('<w:jc w:val="center"/>');
  });

  it('turns a chart into one picture, labels included, and leaves the text around it', async () => {
    const res = await convert(
      await doc(async (p, d) => {
        const font = await d.embedFont(StandardFonts.Helvetica);
        p.drawText(LINE, { x: 72, y: 720, size: 11, font });
        p.drawRectangle({ x: 72, y: 480, width: 300, height: 200, borderWidth: 0.75, borderColor: rgb(0.5, 0.5, 0.5) });
        p.drawText('Units sold', { x: 190, y: 655, size: 14, font });
        for (let i = 0; i < 6; i++) {
          p.drawLine({ start: { x: 110, y: 510 + i * 25 }, end: { x: 350, y: 510 + i * 25 }, thickness: 0.5, color: rgb(0.7, 0.7, 0.7) });
          p.drawText(String(i * 50), { x: 88, y: 507 + i * 25, size: 8, font });
        }
        // Every bar in one path, the way Excel writes them.
        p.pushOperators(pushGraphicsState(), setFillingRgbColor(0.1, 0.4, 0.5), ...[60, 90, 75, 120].map((h, i) => rectangle(130 + i * 58, 510, 24, h)), fill(), popGraphicsState());
        ['Q1', 'Q2', 'Q3', 'Q4'].forEach((s, i) => p.drawText(s, { x: 136 + i * 58, y: 497, size: 8, font }));
        p.drawText('Figures are unaudited.', { x: 72, y: 450, size: 11, font });
      }),
    );
    const body = res.xml('word/document.xml');
    expect([...body.matchAll(/<w:drawing>/g)]).toHaveLength(1);
    expect(paragraphsOf(body).map((p) => p.text).filter(Boolean)).toEqual([LINE, 'Figures are unaudited.']);
  });

  it('turns pages whose text runs sideways', async () => {
    const res = await convert(
      await doc(async (p, d) => {
        const font = await d.embedFont(StandardFonts.Helvetica);
        p.drawText(LINE, { x: 100, y: 72, size: 11, font, rotate: degrees(90) });
      }),
    );
    expect(paragraphsOf(res.xml('word/document.xml')).map((p) => p.text)).toContain(LINE);
    expect(res.xml('word/document.xml')).toContain('w:orient="landscape"');
    expect(res.notes).toEqual([]);
  });

  it('says when text at an angle is left out', async () => {
    const res = await convert(
      await doc(async (p, d) => {
        const font = await d.embedFont(StandardFonts.Helvetica);
        p.drawText(LINE, { x: 72, y: 700, size: 11, font });
        p.drawText('DRAFT', { x: 200, y: 300, size: 60, font, rotate: degrees(45) });
      }),
    );
    expect(res.notes.join()).toContain('page 1');
  });

  it('keeps light text readable: on its own box, or dark when its background is gone', async () => {
    const { xml } = await convert(
      await doc(async (p, d) => {
        const font = await d.embedFont(StandardFonts.Helvetica);
        p.drawRectangle({ x: 66, y: 694, width: 90, height: 20, color: rgb(0.1, 0.3, 0.7) });
        p.drawText('ACME Corp', { x: 72, y: 700, size: 12, font, color: rgb(1, 1, 1) });
        p.drawText('White on nothing', { x: 72, y: 600, size: 12, font, color: rgb(1, 1, 1) });
      }),
    );
    const ps = paragraphsOf(xml('word/document.xml'));
    expect(ps.find((p) => p.text === 'ACME Corp')!.xml).toMatch(/w:fill="1a4[cd]b[23]"/i);
    expect(ps.find((p) => p.text === 'White on nothing')!.xml).toContain('w:color w:val="000000"');
  });

  it('leaves out what a crop hides', async () => {
    const { xml } = await convert(
      await doc(async (p, d) => {
        const font = await d.embedFont(StandardFonts.Helvetica);
        p.drawText('Kept inside the crop', { x: 120, y: 500, size: 12, font });
        p.drawText('Hidden by the crop', { x: 120, y: 760, size: 12, font });
        p.setCropBox(72, 72, 468, 600);
      }),
    );
    const text = textOf(xml('word/document.xml'));
    expect(text).toContain('Kept inside the crop');
    expect(text).not.toContain('Hidden');
  });
});

describe('Export to Excel', () => {
  it('splits numbers printed close together into cells with real values', async () => {
    const data = [['Quarter', 'Units', 'Revenue'], ['Q1', '120', '$24,500.50'], ['Q2', '180', '$36,120.00'], ['Q3', '150', '$30,900.25']];
    const { xml, notes } = await convert(
      await doc(async (p, d) => {
        const font = await d.embedFont(StandardFonts.Helvetica);
        const rightOf = [0, 190, 246];
        data.forEach((r, i) =>
          r.forEach((s, c) => p.drawText(s, { x: c ? rightOf[c] - font.widthOfTextAtSize(s, 10) : 72, y: 700 - i * 14, size: 10, font })),
        );
      }),
      'xlsx',
    );
    expect(notes).toEqual([]);
    const sheet = xml('xl/worksheets/sheet1.xml');
    const values = [...sheet.matchAll(/<c r="([A-Z]\d+)"[^>]*?>(?:<v>([^<]*)<\/v>)/g)].map((m) => [m[1], m[2]]);
    expect(Object.fromEntries(values)).toMatchObject({ B2: '120', C2: '24500.5', B3: '180', C3: '36120', B4: '150', C4: '30900.25' });
  });

  it('reads amounts, percentages and negatives, and leaves codes as text', () => {
    expect(parseNumber('1,204')).toEqual({ value: 1204, format: '#,##0' });
    expect(parseNumber('+15.3%')!.value).toBeCloseTo(0.153);
    expect(parseNumber('($1,250.00)')!.value).toBe(-1250);
    for (const s of ['00412', '12/03/2026', 'Q1', '1.2.3', '4417123456781234']) expect(parseNumber(s)).toBeNull();
  });
});

describe('Export to PowerPoint', () => {
  it('makes a slide per page with its text as text', async () => {
    const { files, xml } = await convert(await plain(2), 'pptx');
    expect(Object.keys(files).filter((f) => /^ppt\/slides\/slide\d+\.xml$/.test(f))).toHaveLength(2);
    expect(xml('ppt/slides/slide1.xml')).toMatch(/<a:t>[^<]{5,}<\/a:t>/);
  });

  it('keeps sideways text in the slide picture instead of dropping it', async () => {
    const bytes = await doc(async (p, d) => {
      const font = await d.embedFont(StandardFonts.Helvetica);
      p.drawText(LINE, { x: 72, y: 700, size: 11, font });
      p.pushOperators(pushGraphicsState(), concatTransformationMatrix(1, 0, 0, 1, 0, 0), popGraphicsState());
      p.drawText('SIDE LABEL', { x: 560, y: 200, size: 30, font, rotate: degrees(90) });
    });
    const { files } = await convert(bytes, 'pptx');
    const media = Object.keys(files).filter((f) => /^ppt\/media\/.*\.(png|jpe?g)$/.test(f));
    expect(media.length).toBeGreaterThan(0);
  });
});
