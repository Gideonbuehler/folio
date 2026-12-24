import { useEffect, useState } from 'react';
import { Lock } from 'lucide-react';
import type { DocMeta, PageItem } from '../types';
import { actions, commit, savePref, setMeta, setUserName, useStore } from '../store';
import { currentSize, exportImages, exportOffice, saveDocument } from '../lib/commands';
import { isScanned } from '../lib/ocr';
import { ocrKey } from '../lib/ocrModel';
import type { OfficeFormat } from '../lib/office';
import { REDUCE_PRESETS, type ReducePreset } from '../lib/reduce';
import { settleGeometry } from '../lib/pdfjs';
import { batesObjects, batesRange, PAGE_NUMBERS, pageNumberObjects, saveBates, savedBates, WATERMARK, watermarkObjects } from '../lib/pagemarks';
import { baseName, formatBytes, MOD } from '../lib/util';
import { Button, Field, Modal, Segmented, Toggle } from './ui';
import { BatesFields, PageNumberFields, PasswordFields, WatermarkFields } from './PageMarks';
import { SignatureDialog } from './SignatureDialog';
import { FieldDialog } from './FieldDialog';
import { CertSignDialog, SignaturesDialog } from './CertSign';
import { UnsavedDialog } from './SessionDialogs';
import { RequestsDialog, SendRequestDialog } from './RequestPanel';
import { DeclineDialog } from './SigningBar';
import { ServicesDialog } from './ServicesDialog';
import { AboutDialog, UpdateDialog } from './UpdateDialogs';
import { CreatePdfDialog } from './CreatePdf';
import { LinkDialog } from './LinkDialog';
import { CropDialog } from './CropDialog';
import { FormDataDialog } from './FormDataDialog';
import { SplitDialog } from './SplitDialog';
import { StampDialog } from './Stamps';
import { BatchDialog } from './Batch';
import { parseRange } from '../lib/pageranges';

const close = () => actions.set({ dialog: null });

/** Page sizes are needed to place objects on every page; a large document may still be measuring some. */
const allMeasured = () => settleGeometry(actions.get().pages, actions.get().docs);

export function DialogHost() {
  const dialog = useStore((s) => s.dialog);
  if (!dialog) return null;
  switch (dialog.kind) {
    case 'signature':
      return <SignatureDialog key={dialog.target?.field ?? ''} target={dialog.target} />;
    case 'watermark':
      return <WatermarkDialog />;
    case 'pageNumbers':
      return <PageNumbersDialog />;
    case 'bates':
      return <BatesDialog />;
    case 'batch':
      return <BatchDialog />;
    case 'properties':
      return <PropertiesDialog />;
    case 'save':
      return <SaveDialog reduce={!!dialog.reduce} />;
    case 'password':
      return <PasswordDialog name={dialog.name} retry={dialog.retry} resolve={dialog.resolve} />;
    case 'exportImages':
      return <ExportImagesDialog />;
    case 'createPdf':
      return <CreatePdfDialog files={dialog.files} />;
    case 'exportOffice':
      return <ExportOfficeDialog initial={dialog.format} />;
    case 'shortcuts':
      return <ShortcutsDialog />;
    case 'field':
      return <FieldDialog id={dialog.id} />;
    case 'formData':
      return <FormDataDialog name={dialog.name} table={dialog.table} />;
    case 'certSign':
      return <CertSignDialog />;
    case 'signatures':
      return <SignaturesDialog />;
    case 'unsaved':
      return <UnsavedDialog name={dialog.name} resolve={dialog.resolve} />;
    case 'sendRequest':
      return <SendRequestDialog />;
    case 'requests':
      return <RequestsDialog />;
    case 'decline':
      return <DeclineDialog />;
    case 'services':
      return <ServicesDialog back={dialog.back} />;
    case 'update':
      return <UpdateDialog />;
    case 'about':
      return <AboutDialog />;
    case 'link':
      return <LinkDialog id={dialog.id} draft={dialog.draft} />;
    case 'crop':
      return <CropDialog key={`${dialog.page}:${JSON.stringify(dialog.rect ?? null)}`} page={dialog.page} rect={dialog.rect} />;
    case 'split':
      return <SplitDialog />;
    case 'stamp':
      return <StampDialog />;
  }
}

/* ------------------------------------------------------------------ */
/* Page ranges                                                          */
/* ------------------------------------------------------------------ */

type Scope = 'all' | 'current' | 'range';

function scopePages(scope: Scope, range: string): PageItem[] {
  const s = actions.get();
  if (scope === 'current') return [s.pages[s.currentPage]];
  if (scope === 'range') return parseRange(range, s.pages.length).map((i) => s.pages[i]);
  return s.pages;
}

function ScopePicker({ scope, setScope, range, setRange }: { scope: Scope; setScope: (s: Scope) => void; range: string; setRange: (r: string) => void }) {
  return (
    <Field label="Pages">
      <div className="row">
        <Segmented
          value={scope}
          onChange={setScope}
          options={[
            { value: 'all', label: 'All' },
            { value: 'current', label: 'Current' },
            { value: 'range', label: 'Range' },
          ]}
        />
        {scope === 'range' && <input className="input" placeholder="e.g. 1-3, 5" value={range} onChange={(e) => setRange(e.target.value)} />}
      </div>
    </Field>
  );
}

/* ------------------------------------------------------------------ */
/* Watermark                                                            */
/* ------------------------------------------------------------------ */

function WatermarkDialog() {
  const [opts, setOpts] = useState(WATERMARK);
  const [scope, setScope] = useState<Scope>('all');
  const [range, setRange] = useState('');

  const apply = async () => {
    await allMeasured();
    const objs = await watermarkObjects(scopePages(scope, range), opts, actions.get().userName);
    if (!objs.length) return;
    commit((s) => ({ objects: [...s.objects, ...objs] }));
    close();
  };

  return (
    <Modal
      title="Add watermark"
      onClose={close}
      footer={
        <>
          <span className="muted small">Watermarks stay editable until you save.</span>
          <span className="spacer" />
          <Button onClick={close}>Cancel</Button>
          <Button variant="primary" onClick={apply}>
            Add watermark
          </Button>
        </>
      }
    >
      <WatermarkFields value={opts} onChange={setOpts} />
      <ScopePicker scope={scope} setScope={setScope} range={range} setRange={setRange} />
    </Modal>
  );
}

/* ------------------------------------------------------------------ */
/* Page numbers, headers and footers                                     */
/* ------------------------------------------------------------------ */

function PageNumbersDialog() {
  const fileName = useStore((s) => s.fileName);
  const [opts, setOpts] = useState(PAGE_NUMBERS);
  const [scope, setScope] = useState<Scope>('all');
  const [range, setRange] = useState('');

  const apply = async () => {
    await allMeasured();
    const objs = await pageNumberObjects(actions.get().pages, scopePages(scope, range), opts, fileName, actions.get().userName);
    if (!objs.length) return;
    commit((s) => ({ objects: [...s.objects, ...objs] }));
    close();
  };

  return (
    <Modal
      title="Page numbers & header/footer"
      onClose={close}
      width={500}
      footer={
        <>
          <span className="spacer" />
          <Button onClick={close}>Cancel</Button>
          <Button variant="primary" onClick={apply}>
            Add to pages
          </Button>
        </>
      }
    >
      <PageNumberFields value={opts} onChange={setOpts} fileName={fileName} />
      <ScopePicker scope={scope} setScope={setScope} range={range} setRange={setRange} />
      <Toggle checked={opts.skipFirst} onChange={(skipFirst) => setOpts({ ...opts, skipFirst })} label="Skip the first page (cover)" />
    </Modal>
  );
}

/* ------------------------------------------------------------------ */
/* Bates numbering                                                      */
/* ------------------------------------------------------------------ */

function BatesDialog() {
  const count = useStore((s) => s.pages.length);
  const current = useStore((s) => s.currentPage);
  const [opts, setOpts] = useState(savedBates);
  const [scope, setScope] = useState<Scope>('all');
  const [range, setRange] = useState('');
  const pages = scope === 'all' ? count : scope === 'current' ? Number(current < count) : parseRange(range, count).length;

  const apply = async () => {
    await allMeasured();
    const objs = await batesObjects(scopePages(scope, range), opts, opts.start, actions.get().userName);
    if (!objs.length) return;
    commit((s) => ({ objects: [...s.objects, ...objs] }));
    // The next document continues where this one ended.
    saveBates(opts, opts.start + objs.length);
    close();
  };

  return (
    <Modal
      title="Bates numbering"
      onClose={close}
      width={500}
      footer={
        <>
          <span className="muted small">{pages > 0 && batesRange(opts, opts.start, pages)}</span>
          <span className="spacer" />
          <Button onClick={close}>Cancel</Button>
          <Button variant="primary" onClick={apply} disabled={!pages}>
            Add numbers
          </Button>
        </>
      }
    >
      <BatesFields value={opts} onChange={setOpts} />
      <ScopePicker scope={scope} setScope={setScope} range={range} setRange={setRange} />
      <p className="muted small">Every page gets the next number, and the next document you number continues from there. To number many files in one go, use Batch actions.</p>
    </Modal>
  );
}

/* ------------------------------------------------------------------ */
/* Properties                                                           */
/* ------------------------------------------------------------------ */

function PropertiesDialog() {
  const s = useStore();
  const [meta, setLocal] = useState<DocMeta>(s.meta);
  const [user, setUser] = useState(s.userName);
  const [info, setInfo] = useState<Record<string, unknown> | null>(null);
  const page = s.pages[s.currentPage];
  const primary = s.pages[0] ? s.docs[s.pages[0].src] : undefined;

  useEffect(() => {
    primary?.pdf
      .getMetadata()
      .then((m) => setInfo(m.info as Record<string, unknown>))
      .catch(() => setInfo(null));
  }, [primary]);

  const pw = page ? (page.rotation % 180 ? page.h : page.w) : 0;
  const ph = page ? (page.rotation % 180 ? page.w : page.h) : 0;
  const save = () => {
    const changed = (Object.keys(meta) as (keyof DocMeta)[]).some((k) => meta[k] !== s.meta[k]);
    if (changed) setMeta(meta);
    if (user.trim() && user !== s.userName) setUserName(user.trim());
    close();
  };
  const field = (k: keyof DocMeta, label: string) => (
    <Field label={label}>
      <input className="input" value={meta[k]} onChange={(e) => setLocal({ ...meta, [k]: e.target.value })} />
    </Field>
  );
  return (
    <Modal
      title="Document properties"
      onClose={close}
      width={520}
      footer={
        <>
          <span className="spacer" />
          <Button onClick={close}>Cancel</Button>
          <Button variant="primary" onClick={save}>
            Save properties
          </Button>
        </>
      }
    >
      <dl className="facts">
        <dt>File</dt>
        <dd>{s.fileName}</dd>
        <dt>Pages</dt>
        <dd>{s.pages.length}</dd>
        <dt>Page size</dt>
        <dd>
          {(pw / 72).toFixed(2)} × {(ph / 72).toFixed(2)} in ({Math.round((pw / 72) * 25.4)} × {Math.round((ph / 72) * 25.4)} mm)
        </dd>
        {primary && (
          <>
            <dt>Original size</dt>
            <dd>{formatBytes(primary.bytes.length)}</dd>
          </>
        )}
        {typeof info?.PDFFormatVersion === 'string' && (
          <>
            <dt>PDF version</dt>
            <dd>{info.PDFFormatVersion}</dd>
          </>
        )}
        {typeof info?.Producer === 'string' && info.Producer && (
          <>
            <dt>Producer</dt>
            <dd>{info.Producer}</dd>
          </>
        )}
        {primary?.password !== undefined && (
          <>
            <dt>Security</dt>
            <dd>
              <Lock size={12} /> Password protected
            </dd>
          </>
        )}
      </dl>
      {field('title', 'Title')}
      {field('author', 'Author')}
      {field('subject', 'Subject')}
      {field('keywords', 'Keywords')}
      <Field label="Your name" hint="Shown as the author of comments you add.">
        <input className="input" value={user} onChange={(e) => setUser(e.target.value)} />
      </Field>
    </Modal>
  );
}

/* ------------------------------------------------------------------ */
/* Save with options                                                    */
/* ------------------------------------------------------------------ */

function SaveDialog({ reduce: reduceFirst }: { reduce: boolean }) {
  const fileName = useStore((s) => s.fileName);
  const [name, setName] = useState(baseName(fileName) || 'Document');
  const [flattenForms, setFlattenForms] = useState(false);
  const [flattenComments, setFlattenComments] = useState(false);
  const [reduce, setReduce] = useState(reduceFirst);
  const [preset, setPreset] = useState<ReducePreset>(() => {
    try {
      const v = localStorage.getItem('folio.reducePreset');
      return REDUCE_PRESETS.some((p) => p.id === v) ? (v as ReducePreset) : 'balanced';
    } catch {
      return 'balanced';
    }
  });
  const [protect, setProtect] = useState(false);
  const [pw, setPw] = useState('');
  const valid = !protect || pw.length >= 4;

  const chosen = REDUCE_PRESETS.find((p) => p.id === preset)!;
  const go = () => {
    if (!valid) return;
    close();
    if (reduce) savePref('reducePreset', preset);
    void saveDocument({
      saveAs: true,
      copy: protect,
      name: `${name}.pdf`,
      flattenForms,
      flattenComments,
      reduce: reduce ? { dpi: chosen.dpi, quality: chosen.quality } : undefined,
      userPassword: protect ? pw : undefined,
    });
  };

  return (
    <Modal
      title={reduceFirst ? 'Reduce file size' : 'Save with options'}
      onClose={close}
      footer={
        <>
          <span className="spacer" />
          <Button onClick={close}>Cancel</Button>
          <Button variant="primary" onClick={go} disabled={!valid}>
            {protect ? 'Save protected copy' : 'Save'}
          </Button>
        </>
      }
    >
      <Field label="File name">
        <div className="input-suffix">
          <input className="input" value={name} onChange={(e) => setName(e.target.value)} />
          <span>.pdf</span>
        </div>
      </Field>
      <Toggle checked={flattenForms} onChange={setFlattenForms} label="Flatten form fields (no longer fillable)" />
      <Toggle checked={flattenComments} onChange={setFlattenComments} label="Flatten comments into the page" />
      <Toggle checked={reduce} onChange={setReduce} label="Reduce file size" />
      {reduce && (
        <div className="reduce-options">
          <Segmented value={preset} onChange={setPreset} options={REDUCE_PRESETS.map((p) => ({ value: p.id, label: p.label, tip: p.hint }))} />
          <p className="muted small">
            {chosen.hint}. Larger photos are stored as JPEG, duplicate images and fonts are stored once, and unused data is removed. Now{' '}
            {formatBytes(currentSize())}.
          </p>
        </div>
      )}
      <Toggle checked={protect} onChange={setProtect} label="Require a password to open" />
      {protect && <PasswordFields onChange={setPw} />}
      {protect && <p className="muted small">Encrypted with AES-256. Without the password the file can't be opened, so keep it somewhere safe.</p>}
    </Modal>
  );
}

/* ------------------------------------------------------------------ */
/* Password prompt for encrypted files                                  */
/* ------------------------------------------------------------------ */

function PasswordDialog({ name, retry, resolve }: { name: string; retry: boolean; resolve: (pw: string | null) => void }) {
  const [pw, setPw] = useState('');
  return (
    <Modal
      title="Password required"
      onClose={() => resolve(null)}
      width={400}
      footer={
        <>
          <span className="spacer" />
          <Button onClick={() => resolve(null)}>Cancel</Button>
          <Button variant="primary" onClick={() => resolve(pw)}>
            Open
          </Button>
        </>
      }
    >
      <p>
        <strong>{name}</strong> is protected. Enter its password to open it.
      </p>
      <Field label="Password" hint={retry ? <span className="error">That password is incorrect. Try again.</span> : undefined}>
        <input className="input" type="password" value={pw} autoFocus onChange={(e) => setPw(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && resolve(pw)} />
      </Field>
    </Modal>
  );
}

/* ------------------------------------------------------------------ */
/* Export images                                                        */
/* ------------------------------------------------------------------ */

function ExportImagesDialog() {
  const pageSel = useStore((s) => s.pageSelection);
  const [format, setFormat] = useState<'png' | 'jpeg'>('png');
  const [dpi, setDpi] = useState('150');
  const [scope, setScope] = useState<'all' | 'current' | 'selected'>(pageSel.length > 1 ? 'selected' : 'all');
  const go = () => {
    const s = actions.get();
    const ids = scope === 'current' ? [s.pages[s.currentPage].id] : scope === 'selected' ? s.pages.filter((p) => pageSel.includes(p.id)).map((p) => p.id) : undefined;
    close();
    void exportImages({ format, dpi: Number(dpi), pageIds: ids });
  };
  return (
    <Modal
      title="Export pages as images"
      onClose={close}
      width={420}
      footer={
        <>
          <span className="spacer" />
          <Button onClick={close}>Cancel</Button>
          <Button variant="primary" onClick={go}>
            Export
          </Button>
        </>
      }
    >
      <Field label="Format">
        <Segmented value={format} onChange={setFormat} options={[{ value: 'png', label: 'PNG' }, { value: 'jpeg', label: 'JPEG' }]} />
      </Field>
      <Field label="Resolution">
        <Segmented
          value={dpi}
          onChange={setDpi}
          options={[
            { value: '72', label: '72 dpi' },
            { value: '150', label: '150 dpi' },
            { value: '300', label: '300 dpi' },
          ]}
        />
      </Field>
      <Field label="Pages">
        <Segmented
          value={scope}
          onChange={setScope}
          options={[
            { value: 'all', label: 'All' },
            { value: 'current', label: 'Current' },
            ...(pageSel.length ? [{ value: 'selected' as const, label: `Selected (${pageSel.length})` }] : []),
          ]}
        />
      </Field>
      <p className="muted small">Several pages download as a ZIP archive.</p>
    </Modal>
  );
}

/* ------------------------------------------------------------------ */
/* Export to Word, Excel, PowerPoint                                    */
/* ------------------------------------------------------------------ */

const OFFICE_HINT: Record<OfficeFormat, string> = {
  docx: 'Text flows and stays editable: paragraphs, headings, lists, columns, tables and pictures.',
  xlsx: 'Each table found on a page becomes a sheet.',
  pptx: 'One slide per page: the page as the background, with its text in editable text boxes.',
};

/** Scanned pages among `ids` (or the whole document) whose text isn't recognized yet; checks at most 300. */
function useUnrecognizedScans(ids: string[] | undefined) {
  const [count, setCount] = useState(0);
  const key = ids?.join(',') ?? '';
  useEffect(() => {
    let live = true;
    const s = actions.get();
    const want = ids ? new Set(ids) : null;
    const pages = s.pages.filter((p) => (!want || want.has(p.id)) && !s.ocr[ocrKey(p)]).slice(0, 300);
    void Promise.all(pages.map((p) => (s.docs[p.src] ? isScanned(s.docs[p.src], p) : false))).then((r) => live && setCount(r.filter(Boolean).length));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return count;
}

function ExportOfficeDialog({ initial }: { initial: OfficeFormat }) {
  const pageSel = useStore((s) => s.pageSelection);
  const [format, setFormat] = useState<OfficeFormat>(initial);
  const [scope, setScope] = useState<'all' | 'current' | 'selected'>(pageSel.length > 1 ? 'selected' : 'all');
  const [recognize, setRecognize] = useState(true);
  const s = actions.get();
  const ids =
    scope === 'current' ? [s.pages[s.currentPage].id] : scope === 'selected' ? s.pages.filter((p) => pageSel.includes(p.id)).map((p) => p.id) : undefined;
  const scans = useUnrecognizedScans(ids);
  const go = () => {
    close();
    void exportOffice({ format, pageIds: ids, recognize: scans > 0 && recognize });
  };
  return (
    <Modal
      title="Export to Office"
      onClose={close}
      width={460}
      footer={
        <>
          <span className="spacer" />
          <Button onClick={close}>Cancel</Button>
          <Button variant="primary" onClick={go}>
            Export
          </Button>
        </>
      }
    >
      <Field label="Format">
        <Segmented
          value={format}
          onChange={setFormat}
          options={[
            { value: 'docx', label: 'Word' },
            { value: 'xlsx', label: 'Excel' },
            { value: 'pptx', label: 'PowerPoint' },
          ]}
        />
      </Field>
      <p className="muted small">{OFFICE_HINT[format]}</p>
      <Field label="Pages">
        <Segmented
          value={scope}
          onChange={setScope}
          options={[
            { value: 'all', label: 'All' },
            { value: 'current', label: 'Current' },
            ...(pageSel.length ? [{ value: 'selected' as const, label: `Selected (${pageSel.length})` }] : []),
          ]}
        />
      </Field>
      {scans > 0 && (
        <Toggle
          checked={recognize}
          onChange={setRecognize}
          label={`Recognize text on ${scans === 1 ? 'the scanned page' : `${scans} scanned pages`} first`}
        />
      )}
      <p className="muted small">The conversion runs on this device; your document isn’t uploaded.</p>
    </Modal>
  );
}

/* ------------------------------------------------------------------ */
/* Shortcuts                                                            */
/* ------------------------------------------------------------------ */

const SHORTCUTS: [string, string][] = [
  ['Select / Hand', 'V / H'],
  ['Edit text / Add text', 'E / T'],
  ['Highlight / Sticky note / Stamp', 'U / N / P'],
  ['Draw / Rectangle / Ellipse', 'D / R / O'],
  ['Line / Arrow', 'L / A'],
  ['Insert image / Fill & sign', 'I / S'],
  ['Whiteout / Redact', 'W / X'],
  ['Text form field', 'F'],
  ['Link', 'K'],
  ['Crop pages', 'C'],
  ['Open', `${MOD}+O`],
  ['Next / previous tab', `${MOD}+Tab / ${MOD}+Shift+Tab`],
  ['Close tab', `${MOD}+W`],
  ['Save / Save as', `${MOD}+S / ${MOD}+Shift+S`],
  ['Print', `${MOD}+P`],
  ['Undo / Redo', `${MOD}+Z / ${MOD}+Shift+Z`],
  ['Find', `${MOD}+F`],
  ['Find and replace', `${MOD}+H`],
  ['Zoom in / out / 100%', `${MOD}+= / ${MOD}+− / ${MOD}+0`],
  ['Fit width / Fit page', `${MOD}+1 / ${MOD}+2`],
  ['Copy / Paste / Duplicate', `${MOD}+C / ${MOD}+V / ${MOD}+D`],
  ['Delete selection', 'Delete'],
  ['Nudge selection', 'Arrows (Shift = 10pt)'],
  ['Next / previous page', 'PgDn / PgUp'],
  ['Pan while held', 'Space + drag'],
  ['Cancel / back to Select', 'Esc'],
];

function ShortcutsDialog() {
  return (
    <Modal title="Keyboard shortcuts" onClose={close} width={480}>
      <table className="shortcuts">
        <tbody>
          {SHORTCUTS.map(([a, b]) => (
            <tr key={a}>
              <td>{a}</td>
              <td>
                {b.split(' / ').map((k, i) => (
                  <span key={i}>
                    {i > 0 && <span className="muted"> / </span>}
                    <kbd>{k}</kbd>
                  </span>
                ))}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </Modal>
  );
}
