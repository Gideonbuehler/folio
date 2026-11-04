/**
 * Signature requests (src/lib/requests.ts): the sender keeps a fingerprint of
 * every page it sent, and a signed copy that comes back is merged into the
 * sender's master. Unchanged pages must not be flagged; changed ones must.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PDFDocument, PDFHexString, PDFName, PDFDict, PDFTextField, type PDFRef } from '@cantoo/pdf-lib';

const mem = vi.hoisted(() => new Map<string, unknown>());
vi.mock('../src/lib/idb', () => ({
  idb: {
    get: async (k: string) => mem.get(k),
    set: async (k: string, v: unknown) => void mem.set(k, v),
    del: async (k: string) => void mem.delete(k),
  },
}));
// The store drives the UI; the merge only needs these to exist.
vi.mock('../src/store', () => ({
  actions: { get: () => ({}), set() {} },
  envelopeOpened: new Set(),
  openDocuments: async () => null,
  patchTab() {},
  tabState: () => null,
  toast() {},
}));
// Browser file pickers and email; only finalizing and sending use them.
vi.mock('../src/lib/files', () => ({ saveBytes: async () => null }));
vi.mock('../src/lib/mail', () => ({ composeMail: async () => false }));

import { absorbCopy, mergeSigners, pageHashes, useRequests, type TrackedRequest } from '../src/lib/requests';
import { readEnvelope, sha256, STAMP_PREFIX, type Envelope } from '../src/lib/envelope';
import type { FieldObj, ImageObj } from '../src/types';
import { picture, plain } from './fixtures';
import { editParagraph, open, save, type Opened } from './helpers';

const signature = `data:image/png;base64,${Buffer.from(picture(120, 40)).toString('base64')}`;

function draft(): Envelope {
  return {
    v: 1,
    id: 'req-1',
    title: 'Contract',
    sender: { name: 'Sam Sender', email: 'sam@example.com' },
    signers: [
      { id: 's1', name: 'Alice Doe', email: 'alice@example.com', color: '#2f6fed' },
      { id: 's2', name: 'Bob Roe', email: 'bob@example.com', color: '#d9480f' },
    ],
    order: 'sequential',
    subject: 'Please sign: Contract',
    message: '',
    fields: [],
    events: [{ type: 'sent', at: 1_000 }],
    status: 'out',
  };
}

const field = (o: Opened, page: number, name: string, signer: string, kind: FieldObj['kind'], role: FieldObj['role'], y: number): FieldObj => ({
  id: `${name}-obj`,
  page: o.pages[page].id,
  created: 0,
  opacity: 1,
  type: 'field',
  kind,
  x: 300,
  y,
  w: 200,
  h: 40,
  name,
  fontSize: 0,
  signer,
  role,
  required: true,
});

/** Sends a two-page document with fields for both signers; returns what was sent and its record. */
async function send() {
  const o = await open(await plain(2));
  const res = await save(o, [field(o, 0, 'alice_sign', 's1', 'signature', 'signature', 400), field(o, 0, 'alice_date', 's1', 'text', 'date', 460), field(o, 1, 'bob_sign', 's2', 'signature', 'signature', 400)], {}, { envelope: draft() });
  const sent = res.bytes;
  const env = res.envelope!;
  const record: TrackedRequest = {
    id: env.id,
    title: env.title,
    sentAt: 1_000,
    updatedAt: 1_000,
    envelope: env,
    baseline: await pageHashes(await PDFDocument.load(sent, { updateMetadata: false })),
    sentHash: await sha256(sent),
    changes: {},
    merged: [],
  };
  mem.set(`request:${env.id}`, sent);
  useRequests.setState({ list: [record], loaded: true });
  return { sent, env };
}

/** The signer's side: opens the copy, signs their signature fields, finishes. */
async function sign(bytes: Uint8Array, signer: string, at: number, change?: (o: Opened) => Promise<import('../src/types').Obj[]>) {
  const o = await open(bytes);
  const env = readEnvelope(await PDFDocument.load(bytes, { updateMetadata: false }))!;
  const pdf = await PDFDocument.load(bytes);
  const stamps: ImageObj[] = [];
  for (const f of env.fields.filter((x) => x.signer === signer && x.role === 'signature')) {
    const w = pdf.getForm().getField(f.name).acroField.getWidgets()[0];
    const r = w.getRectangle();
    const index = pdf.getPages().findIndex((p) => p.node.Annots()?.asArray().some((a) => pdf.context.lookup(a) === w.dict));
    const h = o.pages[index].h;
    stamps.push({ id: `stamp-${f.name}`, page: o.pages[index].id, created: at, opacity: 1, type: 'image', x: r.x + 4, y: h - r.y - r.height + 4, w: r.width - 8, h: r.height - 8, src: signature, signature: true, stamp: { field: f.name, signer } });
  }
  const extra = change ? await change(o) : [];
  const signed: Envelope = { ...env, events: [...env.events, { type: 'signed', at, signer }] };
  return (await save(o, [...stamps, ...extra], {}, { envelope: signed })).bytes;
}

const stampsIn = (doc: PDFDocument) =>
  doc.getPages().flatMap((p) =>
    (p.node.Annots()?.asArray() ?? [])
      .map((a) => doc.context.lookup(a as PDFRef))
      .filter((d): d is PDFDict => d instanceof PDFDict)
      .map((d) => d.lookup(PDFName.of('NM')))
      .filter((nm): nm is PDFHexString => nm instanceof PDFHexString)
      .map((nm) => nm.decodeText())
      .filter((t) => t.startsWith(STAMP_PREFIX)),
  );

beforeEach(() => mem.clear());

describe('page fingerprints', () => {
  it('ignore the q/Q wrappers pdf-lib adds and notice real changes', async () => {
    const doc = await PDFDocument.load(await plain(2));
    const before = await pageHashes(doc);
    doc.getPage(0).node.wrapContentStreams(doc.context.getPushGraphicsStateContentStream(), doc.context.getPopGraphicsStateContentStream());
    expect(await pageHashes(doc)).toEqual(before);
    doc.getPage(1).drawText('extra');
    const after = await pageHashes(doc);
    expect(after[0]).toBe(before[0]);
    expect(after[1]).not.toBe(before[1]);
  });
});

describe('returned copies', () => {
  it('merges a signed copy without flagging unchanged pages', async () => {
    const { sent, env } = await send();
    expect(env.fields.map((f) => f.name).sort()).toEqual(['alice_date', 'alice_sign', 'bob_sign']);
    const returned = await sign(sent, 's1', 2_000);
    const report = await absorbCopy(env.id, null, returned);
    expect(report).toEqual({ request: env.id, newlySigned: ['s1'], changedPages: [] });

    const master = await PDFDocument.load(mem.get(`request:${env.id}`) as Uint8Array);
    expect(stampsIn(master)).toEqual([`${STAMP_PREFIX}alice_sign`]);
    const form = master.getForm();
    expect(form.getFieldMaybe('alice_sign')).toBeUndefined();
    expect(form.getFieldMaybe('bob_sign')).toBeDefined();
    const date = form.getField('alice_date') as PDFTextField;
    expect(date.getText()).toBeTruthy();
    expect(date.isReadOnly()).toBe(true);
    const record = useRequests.getState().list[0];
    expect(record.changes).toEqual({});
    expect(record.envelope.events.some((e) => e.type === 'signed' && e.signer === 's1')).toBe(true);
  });

  it('flags the pages a signer changed outside their fields', async () => {
    const { sent, env } = await send();
    const returned = await sign(sent, 's1', 2_000, async (o) => [await editParagraph(o, 1, 'Plain page 2', 'Quietly changed terms.')]);
    const report = await absorbCopy(env.id, null, returned);
    expect(report.newlySigned).toEqual(['s1']);
    expect(report.changedPages).toEqual([2]);
    expect(useRequests.getState().list[0].changes).toEqual({ s1: [2] });
  });

  it('collects signatures in turn: the second signer keeps the first one', async () => {
    const { sent, env } = await send();
    const first = await sign(sent, 's1', 2_000);
    await absorbCopy(env.id, null, first);
    // The second signer works on the copy the first one passed on.
    const second = await sign(first, 's2', 3_000);
    const report = await absorbCopy(env.id, null, second);
    expect(report).toEqual({ request: env.id, newlySigned: ['s2'], changedPages: [] });
    const master = await PDFDocument.load(mem.get(`request:${env.id}`) as Uint8Array);
    expect(stampsIn(master).sort()).toEqual([`${STAMP_PREFIX}alice_sign`, `${STAMP_PREFIX}bob_sign`]);
  });

  it('ignores a copy of another request and one with nothing new', async () => {
    const { sent, env } = await send();
    expect(await absorbCopy(env.id, null, sent)).toEqual({ request: env.id, newlySigned: [], changedPages: [] });
    const other = await sign(sent, 's1', 2_000);
    const doc = await PDFDocument.load(other);
    const e = readEnvelope(doc)!;
    expect(await absorbCopy(env.id, { ...e, id: 'someone-else' }, other)).toEqual({ request: env.id, newlySigned: [], changedPages: [] });
  });

  it('mergeSigners copies only the named signers', async () => {
    const { sent, env } = await send();
    const returned = await PDFDocument.load(await sign(sent, 's1', 2_000));
    const merged = await PDFDocument.load(await mergeSigners(sent, returned, env, new Set(['s2'])));
    expect(stampsIn(merged)).toEqual([]);
    expect(merged.getForm().getFieldMaybe('alice_sign')).toBeDefined();
  });
});
