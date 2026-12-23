/**
 * Excel export: every table found on a page becomes a sheet. Numbers,
 * percentages and amounts become real numbers with a matching format.
 * A document without tables gets one sheet per page with its lines.
 */
import writeExcelFile, { type CellObject, type Row, type Sheet } from 'write-excel-file/universal';
import { paraSpans, type PageModel, type Para, type TableBlock } from './layout';

const paraText = (p: Para) => (p.list ? `${p.list.marker} ` : '') + paraSpans(p).map((s) => s.text).join('');

/** A number in the text, with an Excel format that shows it the same way. */
export function parseNumber(text: string): { value: number; format?: string } | null {
  const t = text.trim();
  // Codes with leading zeros and long digit strings (IDs, phone numbers) stay text.
  if (/^0\d/.test(t) || t.replace(/\D/g, '').length > 15) return null;
  const m = t.match(/^(\()?([-+−])?\s*([$€£¥])?\s*(\d{1,3}(?:,\d{3})+|\d+)(\.\d+)?\s*(%)?(\))?$/);
  if (!m || !!m[1] !== !!m[7]) return null;
  let value = Number(m[4].replace(/,/g, '') + (m[5] ?? ''));
  if (!Number.isFinite(value)) return null;
  if (m[1] || m[2] === '-' || m[2] === '−') value = -value;
  const decimals = m[5] ? m[5].length - 1 : 0;
  const dec = decimals ? `.${'0'.repeat(decimals)}` : '';
  let format = (m[4].includes(',') ? '#,##0' : '0') + dec;
  if (m[6]) {
    value /= 100;
    format = `0${dec}%`;
  }
  if (m[3]) format = `"${m[3]}"${format}`;
  if (m[1]) format = `${format};(${format})`;
  return { value, format: format === '0' ? undefined : format };
}

function cellFor(t: TableBlock, r: number, c: number): CellObject {
  const cell = t.rows[r].cells[c];
  const text = cell.paras.map(paraText).join('\n');
  const first = cell.paras[0] ? paraSpans(cell.paras[0])[0] : undefined;
  const out: CellObject = {};
  const num = cell.paras.length === 1 ? parseNumber(text) : null;
  if (num) {
    out.value = num.value;
    out.type = Number;
    if (num.format) out.format = num.format;
  } else if (text) {
    out.value = text;
    out.type = String;
  }
  if (cell.paras.length && cell.paras.every((p) => p.bold)) out.fontWeight = 'bold';
  if (first?.italic) out.fontStyle = 'italic';
  if (first && first.color !== '000000') out.textColor = `#${first.color}`;
  if (cell.fill) out.backgroundColor = `#${cell.fill}`;
  if (cell.align !== 'left' || (num && t.rows[r].header)) out.align = cell.align;
  if (cell.paras.length > 1 || cell.paras.some((p) => p.lines.length > 1)) out.wrap = true;
  out.alignVertical = 'top';
  if (t.borders) {
    out.borderStyle = 'thin';
    out.borderColor = `#${t.borders}`;
  }
  return out;
}

function sheetFor(t: TableBlock): { data: Row[]; columns: { width: number }[]; header: boolean } {
  const data: Row[] = t.rows.map((_, r) => t.widths.map((__, c) => cellFor(t, r, c)));
  const columns = t.widths.map((w, c) => {
    const longest = Math.max(
      0,
      ...t.rows.map((r) =>
        Math.max(0, ...r.cells[c].paras.flatMap((p) => p.lines.map((l) => l.text.length))),
      ),
    );
    return { width: Math.round(Math.min(60, Math.max(6, w / 5.5, Math.min(longest + 2, 40)))) };
  });
  return { data, columns, header: t.rows[0]?.header ?? false };
}

function tablesOf(page: PageModel): TableBlock[] {
  return page.bands.flatMap((b) => b.columns.flatMap((c) => c.blocks.filter((bl): bl is TableBlock => bl.kind === 'table')));
}

/** Writes the workbook; `tables` is how many tables were found (0: text sheets were written instead). */
export async function writeXlsx(pages: PageModel[], font: { family: string; size: number }): Promise<{ blob: Blob; tables: number }> {
  const sheets: Sheet<Blob>[] = [];
  let tables = 0;
  pages.forEach((page, i) => {
    const found = tablesOf(page);
    found.forEach((t, k) => {
      tables++;
      const s = sheetFor(t);
      sheets.push({
        data: s.data,
        columns: s.columns,
        sheet: found.length > 1 ? `Page ${i + 1} (${k + 1})` : `Page ${i + 1}`,
        stickyRowsCount: s.header ? 1 : undefined,
      });
    });
  });
  if (!sheets.length) {
    // No tables anywhere: each page's text, a paragraph per row.
    pages.forEach((page, i) => {
      const rows: Row[] = [];
      for (const b of page.bands)
        for (const c of b.columns)
          for (const bl of c.blocks)
            if (bl.kind === 'para') {
              const text = paraText(bl);
              if (text.trim()) rows.push([{ value: text, type: String, fontWeight: bl.bold || bl.heading ? 'bold' : undefined, wrap: true }]);
            }
      sheets.push({ data: rows.length ? rows : [[null]], columns: [{ width: 100 }], sheet: `Page ${i + 1}` });
    });
  }
  const blob = await writeExcelFile(sheets, { fontFamily: font.family, fontSize: Math.round(font.size) }).toBlob();
  return { blob, tables };
}
