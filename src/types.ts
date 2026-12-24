import type { PDFDocumentProxy } from 'pdfjs-dist';
import type { SignRole } from './lib/envelope';
import type { Calculation } from './lib/formlogic/calc';
import type { Table } from './lib/formlogic/data';
import type { FieldFormat } from './lib/formlogic/format';

/** Affine matrix [a, b, c, d, e, f] in the PDF convention. */
export type Matrix = [number, number, number, number, number, number];

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface Point {
  x: number;
  y: number;
}

export type Rotation = 0 | 90 | 180 | 270;

/** A PDF that pages were taken from. Immutable once loaded. */
export interface SourceDoc {
  id: string;
  name: string;
  /** Untouched bytes as read from disk; pdf.js gets its own copy. */
  bytes: Uint8Array;
  pdf: PDFDocumentProxy;
  password?: string;
}

/**
 * A page in the working document. Geometry is expressed in "page space":
 * points, origin top-left, y down, as the page appears with its own /Rotate
 * applied. Objects drawn on the page live in this space, so they follow the
 * page through user rotation and reordering.
 */
export interface PageItem {
  id: string;
  src: string;
  index: number;
  /** Rotation the user added on top of the page's own /Rotate. */
  rotation: Rotation;
  w: number;
  h: number;
  baseRotate: number;
  /** PDF user space -> page space. */
  m: Matrix;
  /** Visible part of the page, page space; saved as the CropBox. */
  crop?: CropBox;
}

export interface CropBox extends Rect {
  /** Delete the content outside the box from the file when saving, not just hide it. */
  remove?: boolean;
}

/** Bundled font families (see lib/fontdb.ts). */
export type FontFamily = 'sans' | 'serif' | 'mono' | 'carlito' | 'caladea' | 'noto';

/** An answer in a comment's thread, written in Folio. */
export interface Reply {
  id: string;
  author: string;
  created: number;
  text: string;
  /** The reply this one answers (its id, or pdf.js's id for one in the file); the comment itself when absent. */
  to?: string;
}

/** The PDF standard's review states. */
export type ReviewState = 'None' | 'Accepted' | 'Rejected' | 'Cancelled' | 'Completed';

/** What someone decided about a comment. Each person has one; the newest shows. */
export interface StatusMark {
  id: string;
  author: string;
  created: number;
  state: ReviewState;
}

interface Base {
  id: string;
  page: string;
  created: number;
  author?: string;
  /** Free-form comment shown in the Comments panel. */
  comment?: string;
  /** The comment's thread: answers to it, and its status. */
  replies?: Reply[];
  statuses?: StatusMark[];
  opacity: number;
}

export interface BoxObj extends Base {
  type: 'rect' | 'ellipse';
  x: number;
  y: number;
  w: number;
  h: number;
  stroke: string | null;
  fill: string | null;
  width: number;
}

export interface LineObj extends Base {
  type: 'line' | 'arrow';
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  stroke: string;
  width: number;
}

export interface InkObj extends Base {
  type: 'ink';
  /** Each stroke is a flat list [x0, y0, x1, y1, ...]. */
  strokes: number[][];
  stroke: string;
  width: number;
}

export interface TextObj extends Base {
  type: 'text';
  x: number;
  y: number;
  text: string;
  font: FontFamily;
  /** Font embedded in the source PDF, used instead of `font` while it can draw the text. */
  embedded?: string;
  size: number;
  bold: boolean;
  italic: boolean;
  color: string;
  /** Clockwise degrees around the box center (watermarks). */
  rotate?: number;
  /** Wrap width in points; without it the box grows to fit each line. */
  width?: number;
  /** Line spacing as a multiple of the font size (default 1.2). */
  lineHeight?: number;
  /** Horizontal glyph scaling, used to match the width of replaced text. */
  hscale?: number;
  /** Area of original page text this object replaces. */
  cover?: Rect & { color: string };
}

export interface MarkupObj extends Base {
  type: 'highlight' | 'underline' | 'strike';
  rects: Rect[];
  color: string;
  /** The page text the markup covers, for the Comments panel. */
  text?: string;
}

export interface NoteObj extends Base {
  type: 'note';
  x: number;
  y: number;
  color: string;
}

export interface ImageObj extends Base {
  type: 'image';
  x: number;
  y: number;
  w: number;
  h: number;
  src: string;
  signature?: boolean;
  /** Where the original page image was, for images lifted in Edit mode. */
  orig?: Rect;
  /** Visible part of the image as fractions of its box (the PDF clips the rest). */
  crop?: { l: number; t: number; r: number; b: number };
  /** Background painted over the original image's spot in the editor. */
  cover?: Rect & { color: string };
  /** A signer's signature or initials in a signature request's field (saved as a locked stamp). */
  stamp?: { field: string; signer: string };
}

/** A rubber stamp; saved as a standard Stamp annotation (see lib/stamps.ts). */
export interface StampObj extends Base {
  type: 'stamp';
  x: number;
  y: number;
  w: number;
  h: number;
  /** The annotation's /Name: one of the PDF standard's stamp names, or Folio's own. */
  name: string;
  /** What the stamp says; a custom stamp may have several lines. */
  label: string;
  /** Second line of a dynamic stamp: who placed it, and when. */
  detail?: string;
  color: string;
  /** A picture stamp's image (data URL), shown instead of the text. */
  src?: string;
  /** Clockwise turn within the box, so a stamp stands upright on a page rotated in Folio. */
  turn?: Rotation;
}

export interface FillObj extends Base {
  type: 'whiteout' | 'redact';
  x: number;
  y: number;
  w: number;
  h: number;
  color: string;
  /** Original page content under this whiteout is deleted from the file on save. */
  erase?: 'text' | 'image';
  /** Redactions only: fill with the surrounding background instead of `color`. */
  match?: boolean;
}

export type FieldKind = 'text' | 'multiline' | 'checkbox' | 'radio' | 'dropdown' | 'signature';

/** A form field being designed; saved as a real AcroForm field. */
export interface FieldObj extends Base {
  type: 'field';
  kind: FieldKind;
  x: number;
  y: number;
  w: number;
  h: number;
  /** Field name. Radio buttons sharing a name form one group; other fields sharing one stay in sync. */
  name: string;
  tooltip?: string;
  required?: boolean;
  /** Text and dropdown fields: the value it starts with. */
  value?: string;
  /** Check boxes and radio buttons: on to start with. */
  checked?: boolean;
  /** Radio buttons: the value the group takes when this button is chosen. */
  choice?: string;
  /** Dropdown choices. */
  options?: string[];
  /** Text size in points; 0 fits the text to the field. */
  fontSize: number;
  /** No border or background of its own: the page already has a line or box there. */
  bare?: boolean;
  /** Text fields: the most characters they take. */
  maxLength?: number;
  /** Text fields with a maximum length: one evenly wide place per character. */
  comb?: boolean;
  /** Text fields: what they accept and how they show it. */
  format?: FieldFormat;
  /** Text fields worked out from other fields. */
  calc?: Calculation;
  /** Signature requests: the signer who fills this field in, and what it's for. */
  signer?: string;
  role?: SignRole;
}

/** Where a link goes: a web address, or a page of this document (and how far down, in page space). */
export type LinkTarget = { url: string } | { page: string; y?: number };

/**
 * A link area. Links drawn in Folio have no `orig`; editing a link the PDF
 * already has creates one with `orig` (pdf.js's id for it), and saving
 * changes that annotation in place.
 */
export interface LinkObj extends Base {
  type: 'link';
  x: number;
  y: number;
  w: number;
  h: number;
  /** Null for an original link whose action Folio doesn't edit (named actions, scripts, other files): it's kept. */
  target: LinkTarget | null;
  orig?: string;
  /** The original link's box and target when it was picked up, to tell whether it changed. */
  base?: { x: number; y: number; w: number; h: number; target: LinkTarget | null };
  /** An original link that was deleted. */
  removed?: boolean;
}

/**
 * What changed about a comment the PDF already has (`orig` is pdf.js's id for
 * it). Only made once something changes; it draws nothing, and saving applies
 * it to that annotation. Its id is `existingId(page, orig)`, so each comment
 * has at most one. `comment` is new wording.
 */
export interface ExistingObj extends Base {
  type: 'existing';
  x: number;
  y: number;
  w: number;
  h: number;
  orig: string;
  /** The comment and its thread were deleted. */
  removed?: boolean;
  /** Answers already in the file that were deleted. */
  removedReplies?: string[];
}

/** An entry of the document outline (bookmarks panel). */
export interface Bookmark {
  id: string;
  title: string;
  /** A page of the document (and the spot on it), a web address, or nothing (a heading only). */
  target: LinkTarget | null;
  items: Bookmark[];
  bold?: boolean;
  italic?: boolean;
}

export type Obj = BoxObj | LineObj | InkObj | TextObj | MarkupObj | NoteObj | ImageObj | StampObj | FillObj | FieldObj | LinkObj | ExistingObj;
export type ObjType = Obj['type'];

export type Tool =
  | 'select'
  | 'hand'
  | 'editText'
  | 'text'
  | 'highlight'
  | 'underline'
  | 'strike'
  | 'ink'
  | 'rect'
  | 'ellipse'
  | 'line'
  | 'arrow'
  | 'note'
  | 'stamp'
  | 'whiteout'
  | 'redact'
  /** Drawing the box for a certificate signature. */
  | 'certSign'
  /** Drawing and editing link areas. */
  | 'link'
  /** Drawing a crop box on a page. */
  | 'crop'
  | FieldTool;

export const FIELD_TOOLS = {
  fieldText: 'text',
  fieldMultiline: 'multiline',
  fieldCheckbox: 'checkbox',
  fieldRadio: 'radio',
  fieldDropdown: 'dropdown',
  fieldSignature: 'signature',
} as const satisfies Record<string, FieldKind>;

export type FieldTool = keyof typeof FIELD_TOOLS;

export interface DocMeta {
  title: string;
  author: string;
  subject: string;
  keywords: string;
}

/** Style the next object of each kind is created with. */
export interface ToolStyle {
  stroke: string;
  fill: string | null;
  width: number;
  opacity: number;
  highlight: string;
  underline: string;
  strike: string;
  inkColor: string;
  inkWidth: number;
  textColor: string;
  font: FontFamily;
  size: number;
  bold: boolean;
  italic: boolean;
  noteColor: string;
  redactColor: string;
  redactMatch: boolean;
}

export type Dialog =
  | { kind: 'signature'; target?: StampTarget }
  | { kind: 'watermark' }
  | { kind: 'pageNumbers' }
  | { kind: 'bates' }
  /** Work on many files at once; its files, steps and progress are in lib/batch/job. */
  | { kind: 'batch' }
  | { kind: 'properties' }
  | { kind: 'save'; saveAs: boolean; reduce?: boolean }
  | { kind: 'password'; name: string; retry: boolean; resolve: (pw: string | null) => void }
  | { kind: 'exportImages' }
  | { kind: 'createPdf'; files: File[] }
  | { kind: 'exportOffice'; format: 'docx' | 'xlsx' | 'pptx' }
  | { kind: 'field'; id: string }
  /** Values from a CSV or JSON file, to go into the form's fields. */
  | { kind: 'formData'; name: string; table: Table }
  /** A link's target: an existing link object, or a new link area on a page. */
  | { kind: 'link'; id?: string; draft?: { page: string; rect: Rect } }
  /** Crop pages, starting from a box on one page (a drawn box, or the page's crop). */
  | { kind: 'crop'; page: string; rect?: Rect }
  | { kind: 'split' }
  /** Making a custom stamp. */
  | { kind: 'stamp' }
  | { kind: 'certSign' }
  | { kind: 'signatures' }
  | { kind: 'shortcuts' }
  | { kind: 'unsaved'; name: string; resolve: (choice: 'save' | 'discard' | 'cancel') => void }
  | { kind: 'sendRequest' }
  | { kind: 'requests' }
  | { kind: 'decline' }
  | { kind: 'services'; back?: boolean }
  | { kind: 'update' }
  | { kind: 'about' };

/** A signature request field being signed: where the signature or initials go. */
export interface StampTarget {
  field: string;
  signer: string;
  page: string;
  rect: Rect;
  initials: boolean;
}
