/** End to end: open a Word-style file, edit a paragraph in Edit mode, save, read it back. */
import { describe, expect, it } from 'vitest';
import { wordReport, WORD } from './fixtures';
import { drawnPages, editParagraph, open, pageTexts, save } from './helpers';

describe('Edit mode save', () => {
  it('rewrites a Word paragraph in its own font and leaves the other page alone', async () => {
    const bytes = await wordReport();
    const o = await open(bytes);
    const t = await editParagraph(o, 0, 'Folio sets', 'Brand new wording goes here.');
    expect(t.embedded).toBeDefined();
    const res = await save(o, [t]);
    const texts = await pageTexts(res.bytes);
    expect(texts[0]).toContain('Brand new wording goes here.');
    expect(texts[0]).not.toContain(WORD.para1[0]);
    expect(texts[0]).toContain(WORD.account);
    expect((await drawnPages(res.bytes))[1]).toBe((await drawnPages(bytes))[1]);
  });
});
