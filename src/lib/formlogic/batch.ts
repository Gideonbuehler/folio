/** One filled PDF for each row of a table, from a form used as the template. */
import { loadLib } from '../export';
import { docParams, pdfjs } from '../pdfjs';
import { fillRow, type Table } from './data';
import { formModel } from './model';

/**
 * Fills the template once per row; `fields` gives each column's field. The
 * template stays open in between, so a row costs one save. With `flatten` the
 * values become part of the page.
 */
export async function* fillForms(template: Uint8Array, table: Table, fields: (string | null)[], flatten: boolean): AsyncGenerator<Uint8Array> {
  const task = pdfjs.getDocument(docParams(template.slice()));
  try {
    const pdf = await task.promise;
    const model = await formModel(pdf);
    if (!model) throw new Error('the document has no form fields');
    for (const cells of table.rows) {
      model.reset();
      fillRow([model], cells, fields);
      const filled = pdf.annotationStorage.size ? await pdf.saveDocument() : template.slice();
      if (!flatten) yield filled;
      else {
        const lib = await loadLib(filled);
        lib.getForm().flatten();
        yield await lib.save();
      }
    }
  } finally {
    await task.destroy();
  }
}
