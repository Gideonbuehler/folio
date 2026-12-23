/**
 * What kind of file something is, for opening and for Create PDF: a PDF, an
 * image, plain text or Markdown, or a Word, Excel or PowerPoint document.
 */

export type SourceKind = 'pdf' | 'image' | 'text' | 'markdown' | 'office';

/** Page size for images: the image's own size, or paper. */
export type PageSize = 'fit' | 'letter' | 'a4';

export const PAPER: Record<Exclude<PageSize, 'fit'>, [number, number]> = { letter: [612, 792], a4: [595.28, 841.89] };

/** The Office program a document opens in. */
export type OfficeApp = 'word' | 'excel' | 'powerpoint';

const IMAGE_EXT = ['png', 'jpg', 'jpeg', 'jpe', 'jfif', 'webp', 'gif', 'bmp', 'tif', 'tiff', 'heic', 'heif', 'avif'];
const TEXT_EXT = ['txt', 'text', 'log'];
const MARKDOWN_EXT = ['md', 'markdown', 'mdown', 'mkd'];
const OFFICE_EXT: Record<string, OfficeApp> = {
  doc: 'word',
  docx: 'word',
  docm: 'word',
  dot: 'word',
  dotx: 'word',
  rtf: 'word',
  odt: 'word',
  xls: 'excel',
  xlsx: 'excel',
  xlsm: 'excel',
  xlsb: 'excel',
  ods: 'excel',
  csv: 'excel',
  ppt: 'powerpoint',
  pptx: 'powerpoint',
  pptm: 'powerpoint',
  pps: 'powerpoint',
  ppsx: 'powerpoint',
  odp: 'powerpoint',
};

/** Every extension Folio can open or turn into a PDF. */
export const SOURCE_EXT = { pdf: ['pdf'], image: IMAGE_EXT, text: [...TEXT_EXT, ...MARKDOWN_EXT], office: Object.keys(OFFICE_EXT) };

export const extOf = (name: string) => (/\.([^./\\]+)$/.exec(name)?.[1] ?? '').toLowerCase();

export function sourceKind(file: { name: string; type: string }): SourceKind | null {
  const ext = extOf(file.name);
  const type = file.type.toLowerCase();
  if (ext === 'pdf' || type === 'application/pdf') return 'pdf';
  if (IMAGE_EXT.includes(ext)) return 'image';
  if (MARKDOWN_EXT.includes(ext) || type === 'text/markdown') return 'markdown';
  if (TEXT_EXT.includes(ext)) return 'text';
  if (ext in OFFICE_EXT) return 'office';
  if (type.startsWith('image/')) return 'image';
  if (type === 'text/plain') return 'text';
  return null;
}

export const officeApp = (name: string): OfficeApp | null => OFFICE_EXT[extOf(name)] ?? null;

export const OFFICE_NAME: Record<OfficeApp, string> = { word: 'Word', excel: 'Excel', powerpoint: 'PowerPoint' };

/** Image types the browser draws, so they can be placed on a page as they are. */
export const isPlaceableImage = (type: string) => /^image\/(png|jpeg|webp|gif|svg\+xml|bmp|avif)$/i.test(type);

export const isPdfFile = (f: { name: string; type: string }) => sourceKind(f) === 'pdf';

/** The `accept` list for a file input that takes everything Create PDF can read. */
export const ACCEPT_ALL = ['application/pdf', 'image/*', 'text/plain', 'text/markdown', ...Object.values(SOURCE_EXT).flat().map((e) => `.${e}`)].join(',');
