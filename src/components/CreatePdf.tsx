import { useEffect, useMemo, useState } from 'react';
import { ArrowDown, ArrowDownAZ, ArrowUp, FileImage, FileSpreadsheet, FileText, Plus, Presentation, TriangleAlert, X } from 'lucide-react';
import { actions, useStore } from '../store';
import { createPdf, DEFAULT_OPTIONS, officeAvailability, plan, type CreateOptions, type Planned } from '../lib/create';
import { pickFiles } from '../lib/files';
import { isDesktop, type OfficeStatus } from '../lib/native';
import { officeApp, sourceKind, type PageSize } from '../lib/sources';
import { formatBytes } from '../lib/util';
import { Button, Field, IconButton, Modal, Segmented, Toggle } from './ui';
import '../create.css';

const close = () => actions.set({ dialog: null });

const KIND_LABEL = { pdf: 'PDF', image: 'Image', text: 'Text', markdown: 'Markdown', office: 'Document' };

function icon(p: Planned) {
  const app = p.kind === 'office' ? officeApp(p.file.name) : null;
  if (p.error) return <TriangleAlert size={18} className="create-warn" />;
  if (p.kind === 'image') return <FileImage size={18} />;
  if (app === 'excel') return <FileSpreadsheet size={18} />;
  if (app === 'powerpoint') return <Presentation size={18} />;
  return <FileText size={18} />;
}

function describe(p: Planned) {
  if (p.error) return p.error;
  const app = p.kind === 'office' ? officeApp(p.file.name) : null;
  const what = app ? { word: 'Word document', excel: 'Excel workbook', powerpoint: 'PowerPoint presentation' }[app] : KIND_LABEL[p.kind];
  return [what, formatBytes(p.file.size), p.by && (p.by === 'as text' ? 'laid out as text' : `with ${p.by}`)].filter(Boolean).join(' · ');
}

/** Saved choices for image pages, so the next scan batch starts the same way. */
function savedOptions(): CreateOptions {
  try {
    return { ...DEFAULT_OPTIONS, ...JSON.parse(localStorage.getItem('folio.createPdf') ?? '{}') };
  } catch {
    return DEFAULT_OPTIONS;
  }
}

/** The page size and margins for images. */
export function ImagePageFields({ size, margin, onChange }: { size: PageSize; margin: number; onChange: (patch: { size?: PageSize; margin?: number }) => void }) {
  return (
    <>
      <Field label="Image pages">
        <Segmented<PageSize>
          value={size}
          onChange={(v) => onChange({ size: v })}
          options={[
            { value: 'fit', label: 'Fit to image', tip: 'Each page is the size of its image' },
            { value: 'letter', label: 'Letter' },
            { value: 'a4', label: 'A4' },
          ]}
        />
      </Field>
      {size !== 'fit' && (
        <Field label="Margins">
          <Segmented
            value={String(margin)}
            onChange={(m) => onChange({ margin: Number(m) })}
            options={[
              { value: '0', label: 'None' },
              { value: '18', label: 'Narrow' },
              { value: '36', label: 'Normal' },
              { value: '72', label: 'Wide' },
            ]}
          />
        </Field>
      )}
    </>
  );
}

export function CreatePdfDialog({ files: initial }: { files: File[] }) {
  const [files, setFiles] = useState(initial);
  const [opts, setOpts] = useState<CreateOptions>(savedOptions);
  const [office, setOffice] = useState<OfficeStatus | null | undefined>(isDesktop ? undefined : null);
  const busy = useStore((s) => !!s.busy);

  const needsOffice = files.some((f) => sourceKind(f) === 'office');
  useEffect(() => {
    if (needsOffice && office === undefined) void officeAvailability().then(setOffice);
  }, [needsOffice, office]);

  const planned = useMemo(() => plan(files, office ?? null), [files, office]);
  const usable = planned.filter((p) => !p.error).length;
  const hasImages = planned.some((p) => p.kind === 'image');
  const checking = needsOffice && office === undefined;

  const move = (k: number, d: -1 | 1) =>
    setFiles((list) => {
      const next = [...list];
      [next[k], next[k + d]] = [next[k + d], next[k]];
      return next;
    });
  const remove = (k: number) => setFiles((list) => list.filter((_, i) => i !== k));
  const add = async () => {
    const picked = await pickFiles({ multiple: true, accept: 'any' });
    if (picked.length) setFiles((list) => [...list, ...picked.map((p) => p.file)]);
  };
  const sortByName = () => setFiles((list) => [...list].sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' })));
  const update = (patch: Partial<CreateOptions>) => setOpts((o) => ({ ...o, ...patch }));

  const go = () => {
    localStorage.setItem('folio.createPdf', JSON.stringify(opts));
    close();
    void createPdf(files, opts);
  };

  const missing = planned.filter((p) => p.kind === 'office' && p.error);
  return (
    <Modal
      title="Create PDF"
      onClose={close}
      width={560}
      footer={
        <>
          <span className="spacer" />
          <Button onClick={close}>Cancel</Button>
          <Button variant="primary" onClick={go} disabled={!usable || checking || busy}>
            Create PDF
          </Button>
        </>
      }
    >
      <p className="muted small create-lede">{files.length > 1 ? 'The files become one document, in this order.' : 'The file becomes a new document.'}</p>
      <ol className="create-list">
        {planned.map((p, k) => (
          <li key={`${p.file.name}-${k}`} className={`create-item${p.error ? ' is-off' : ''}`}>
            {icon(p)}
            <span className="create-text">
              <span className="create-name">{p.file.name}</span>
              <span className={`create-meta${p.error ? ' error' : ''}`}>{describe(p)}</span>
            </span>
            <IconButton tip="Move up" className="sm" disabled={k === 0} onClick={() => move(k, -1)}>
              <ArrowUp size={14} />
            </IconButton>
            <IconButton tip="Move down" className="sm" disabled={k === files.length - 1} onClick={() => move(k, 1)}>
              <ArrowDown size={14} />
            </IconButton>
            <IconButton tip="Remove" className="sm" onClick={() => remove(k)}>
              <X size={14} />
            </IconButton>
          </li>
        ))}
      </ol>
      <div className="create-tools">
        <Button variant="ghost" onClick={add}>
          <Plus size={15} /> Add files
        </Button>
        {files.length > 2 && (
          <Button variant="ghost" onClick={sortByName}>
            <ArrowDownAZ size={15} /> Sort by name
          </Button>
        )}
      </div>

      {hasImages && (
        <>
          <ImagePageFields size={opts.size} margin={opts.margin} onChange={update} />
          <Toggle checked={opts.ocr} onChange={(ocr) => update({ ocr })} label="Recognize text in scanned pages" />
          <p className="muted small create-hint">Makes scans searchable and lets you select their text. Runs on this device.</p>
        </>
      )}

      {needsOffice && <OfficeNote status={office} missing={missing.length} />}
    </Modal>
  );
}

function OfficeNote({ status, missing }: { status: OfficeStatus | null | undefined; missing: number }) {
  if (status === undefined) return <p className="muted small">Checking for Microsoft Office and LibreOffice…</p>;
  if (status === null)
    return (
      <p className="create-note small">
        Word, Excel and PowerPoint files can be converted in the Folio desktop app, which uses Microsoft Office or LibreOffice when one is installed. Here in the browser,
        save them as PDF from the program that made them.
      </p>
    );
  if (missing && !status.word && !status.excel && !status.powerpoint && !status.libreoffice)
    return (
      <p className="create-note small">
        Neither Microsoft Office nor LibreOffice is installed on this computer, so Word, Excel and PowerPoint files can&rsquo;t be converted. Install one of them (LibreOffice is
        free), or save the file as PDF from the program that made it.
      </p>
    );
  if (missing) return <p className="create-note small">Some files need an Office program that isn&rsquo;t installed. They will be left out.</p>;
  return <p className="muted small">Office documents are converted on this computer; nothing is uploaded.</p>;
}
