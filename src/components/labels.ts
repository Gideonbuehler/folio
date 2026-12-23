import type { FieldKind, ObjType } from '../types';
import type { ThreadKind } from '../lib/threads';

export const OBJ_LABEL: Record<ObjType, string> = {
  rect: 'Rectangle',
  ellipse: 'Ellipse',
  line: 'Line',
  arrow: 'Arrow',
  ink: 'Drawing',
  text: 'Text',
  highlight: 'Highlight',
  underline: 'Underline',
  strike: 'Strikethrough',
  note: 'Note',
  stamp: 'Stamp',
  image: 'Image',
  whiteout: 'Whiteout',
  redact: 'Redaction',
  field: 'Form field',
  link: 'Link',
  existing: 'Comment',
};

/** Comments, including kinds only other apps make. */
export const KIND_LABEL: Record<ThreadKind, string> = {
  ...OBJ_LABEL,
  text: 'Text box',
  shape: 'Shape',
  insertion: 'Insertion',
  replacement: 'Replacement',
  attachment: 'Attachment',
};

export const FIELD_LABEL: Record<FieldKind, string> = {
  text: 'Text field',
  multiline: 'Multi-line text field',
  checkbox: 'Check box',
  radio: 'Radio button',
  dropdown: 'Dropdown',
  signature: 'Signature field',
};
