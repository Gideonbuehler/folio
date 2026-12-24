import type { DocMeta, PageItem, SourceDoc } from '../types';
import { envelopeFromInfo, type Envelope } from './envelope';

/** One document made of loaded files: their pages in order, with the first file's properties. */
export async function assemble(loaded: { doc: SourceDoc; pages: PageItem[] }[]): Promise<{
  docs: Record<string, SourceDoc>;
  pages: PageItem[];
  meta: DocMeta;
  envelope: Envelope | null;
}> {
  const info = (await loaded[0].doc.pdf.getMetadata().catch(() => null))?.info as Record<string, unknown> | undefined;
  const str = (v: unknown) => (typeof v === 'string' ? v : '');
  return {
    docs: Object.fromEntries(loaded.map((l) => [l.doc.id, l.doc])),
    pages: loaded.flatMap((l) => l.pages),
    meta: {
      title: str(info?.Title),
      author: str(info?.Author),
      subject: str(info?.Subject),
      keywords: str(info?.Keywords),
    },
    // A signature request belongs to its one file; combining files starts over.
    envelope: loaded.length === 1 ? envelopeFromInfo(info) : null,
  };
}
