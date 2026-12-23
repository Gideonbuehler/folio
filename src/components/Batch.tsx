import { memo, useEffect, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowDownAZ,
  ArrowUp,
  Ban,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Circle,
  CircleMinus,
  FileImage,
  FileInput,
  FileOutput,
  FileSpreadsheet,
  Files,
  FileText,
  FolderPlus,
  Hash,
  ListOrdered,
  Loader2,
  Lock,
  Minimize2,
  Plus,
  Presentation,
  Save,
  ScanText,
  Stamp,
  Trash2,
  TriangleAlert,
  X,
} from 'lucide-react';
import { actions, toast } from '../store';
import { openFiles, openPaths } from '../lib/commands';
import { addFiles, backToSetup, closeBatch, convertFirst, needConverting, notReady, startBatch, stopBatch, useBatch } from '../lib/batch/job';
import { destinationName, pickDestination, pickFolderInputs, pickInputs, sortInputs, type BatchInput, type Saved } from '../lib/batch/files';
import { COMBINED, summary, type Row } from '../lib/batch/run';
import { addStep, canAdd, canMove, continueNumbers, deleteSet, describeStep, loadSets, missing, moveStep, newStep, savesPdf, saveSet, STEP_KINDS, STEP_LABEL, type Step, type StepKind } from '../lib/batch/steps';
import { isPathRef } from '../lib/files';
import { isDesktop, revealPath } from '../lib/native';
import type { OfficeFormat } from '../lib/office';
import { REDUCE_PRESETS } from '../lib/reduce';
import { officeApp, sourceKind } from '../lib/sources';
import { formatBytes } from '../lib/util';
import { ImagePageFields } from './CreatePdf';
import { BatesFields, PageNumberFields, PasswordFields, WatermarkFields } from './PageMarks';
import { Button, Field, IconButton, MenuButton, Modal, Segmented, Toggle, type MenuItem } from './ui';
import '../create.css';
import '../batch.css';

const { setState: set } = useBatch;

const STEP_ICON: Record<StepKind, typeof FileText> = {
  convert: FileInput,
  ocr: ScanText,
  watermark: Stamp,
  pageNumbers: Hash,
  bates: ListOrdered,
  reduce: Minimize2,
  combine: Files,
  export: FileOutput,
  password: Lock,
};

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

const failed = (what: string) => (e: unknown) => toast(`${what}: ${(e as Error)?.message ?? e}`, 'error');

export function BatchDialog() {
  const phase = useBatch((s) => s.phase);
  return phase === 'setup' ? <Setup /> : <Progress />;
}

/* ------------------------------------------------------------------ */
/* Files, steps and destination                                        */
/* ------------------------------------------------------------------ */

function Setup() {
  const s = useBatch();
  const why = notReady(s);
  const unconverted = needConverting(s);
  const chooseDest = () =>
    pickDestination()
      .then((dest) => dest && set({ dest }))
      .catch(failed('Couldn’t use that folder'));

  return (
    <Modal
      title={s.title}
      onClose={closeBatch}
      width={640}
      footer={
        <>
          <span className="muted small">{why ?? `${plural(s.files.length, 'file')}, ${plural(s.steps.length, 'step')}`}</span>
          <span className="spacer" />
          <Button onClick={closeBatch}>Cancel</Button>
          <Button variant="primary" disabled={!!why} onClick={() => void startBatch()}>
            {s.dest ? 'Run' : 'Choose folder and run…'}
          </Button>
        </>
      }
    >
      <FileList files={s.files} />
      {unconverted > 0 && s.steps.length > 0 && (
        <p className="create-note small batch-note">
          {unconverted === 1 ? 'One file isn’t a PDF and' : `${unconverted} files aren’t PDFs and`} will be left out.{' '}
          <button type="button" className="text-link" onClick={convertFirst}>
            Convert to PDF first
          </button>
        </p>
      )}
      <StepList steps={s.steps} />
      <section className="batch-section">
        <h3>Save to</h3>
        <div className="batch-dest">
          <span className={s.dest ? 'batch-dest-name' : 'batch-dest-name muted'} title={s.dest ? destinationName(s.dest) : undefined}>
            {s.dest ? destinationName(s.dest) : 'You choose a folder when the run starts'}
          </span>
          <Button onClick={() => void chooseDest()}>{s.dest ? 'Change…' : 'Choose…'}</Button>
        </div>
        <p className="field-hint">Your files are never changed or replaced. If a name is taken, the result gets a new one.</p>
      </section>
    </Modal>
  );
}

function fileIcon(f: BatchInput) {
  const kind = sourceKind({ name: f.name, type: '' });
  const app = officeApp(f.name);
  if (kind === 'image') return <FileImage size={18} />;
  if (app === 'excel') return <FileSpreadsheet size={18} />;
  if (app === 'powerpoint') return <Presentation size={18} />;
  return <FileText size={18} />;
}

function FileList({ files }: { files: BatchInput[] }) {
  const [subfolders, setSubfolders] = useState(false);
  const setFiles = (fn: (list: BatchInput[]) => BatchInput[]) => set((s) => ({ files: fn(s.files) }));
  const move = (k: number, d: -1 | 1) =>
    setFiles((list) => {
      const next = [...list];
      [next[k], next[k + d]] = [next[k + d], next[k]];
      return next;
    });
  const addFolder = async () => {
    const found = await pickFolderInputs(subfolders);
    if (found && !found.length) toast('Nothing in that folder can be used');
    else if (found) addFiles(found);
  };
  return (
    <section className="batch-section">
      <h3>Files</h3>
      {files.length > 0 && (
        <ol className="create-list batch-files">
          {files.map((f, k) => (
            <li key={f.id} className="create-item">
              {fileIcon(f)}
              <span className="create-text">
                <span className="create-name">{f.name}</span>
                {(f.dir || f.size !== null) && <span className="create-meta">{[f.dir, f.size !== null && formatBytes(f.size)].filter(Boolean).join(' · ')}</span>}
              </span>
              <IconButton tip="Move up" className="sm" disabled={k === 0} onClick={() => move(k, -1)}>
                <ArrowUp size={14} />
              </IconButton>
              <IconButton tip="Move down" className="sm" disabled={k === files.length - 1} onClick={() => move(k, 1)}>
                <ArrowDown size={14} />
              </IconButton>
              <IconButton tip="Remove" className="sm" onClick={() => setFiles((list) => list.filter((x) => x.id !== f.id))}>
                <X size={14} />
              </IconButton>
            </li>
          ))}
        </ol>
      )}
      <div className="batch-tools">
        <Button variant="ghost" onClick={() => void pickInputs().then(addFiles).catch(failed('Couldn’t add the files'))}>
          <Plus size={15} /> Add files
        </Button>
        <Button variant="ghost" onClick={() => void addFolder().catch(failed('Couldn’t read the folder'))}>
          <FolderPlus size={15} /> Add folder
        </Button>
        <Toggle checked={subfolders} onChange={setSubfolders} label="With its subfolders" />
        <span className="spacer" />
        {files.length > 2 && (
          <IconButton tip="Sort by name" className="sm" onClick={() => setFiles(sortInputs)}>
            <ArrowDownAZ size={16} />
          </IconButton>
        )}
        {files.length > 1 && (
          <IconButton tip="Remove all files" className="sm" onClick={() => set({ files: [] })}>
            <Trash2 size={15} />
          </IconButton>
        )}
      </div>
    </section>
  );
}

function StepList({ steps }: { steps: Step[] }) {
  // The step being set up; a new one opens by itself if there's something to choose.
  const [open, setOpen] = useState<string | null>(() => steps.find((s) => missing(s))?.id ?? null);
  const setSteps = (fn: (list: Step[]) => Step[]) => set((s) => ({ steps: fn(s.steps) }));
  const add = (kind: StepKind) => {
    const step = newStep(kind);
    setSteps((list) => addStep(list, step));
    if (kind !== 'ocr' && kind !== 'convert') setOpen(step.id);
  };
  const items = (): MenuItem[] =>
    STEP_KINDS.map((kind) => {
      const Icon = STEP_ICON[kind];
      return { label: STEP_LABEL[kind], icon: <Icon size={16} />, disabled: !canAdd(steps, kind), onClick: () => add(kind) };
    });
  return (
    <section className="batch-section">
      <h3>Steps</h3>
      {steps.length > 0 && (
        <ol className="create-list batch-steps">
          {steps.map((step, k) => {
            const Icon = STEP_ICON[step.kind];
            const isOpen = open === step.id;
            const lacks = missing(step);
            return (
              <li key={step.id} className={`batch-step${isOpen ? ' is-open' : ''}`}>
                <div className="create-item">
                  <Icon size={18} />
                  <button type="button" className="batch-step-head" aria-expanded={isOpen} onClick={() => setOpen(isOpen ? null : step.id)}>
                    <span className="create-text">
                      <span className="create-name">{STEP_LABEL[step.kind]}</span>
                      <span className={`create-meta${lacks && !isOpen ? ' error' : ''}`}>{describeStep(step)}</span>
                    </span>
                    {isOpen ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
                  </button>
                  <IconButton tip="Move up" className="sm" disabled={!canMove(steps, k, -1)} onClick={() => setSteps((list) => moveStep(list, k, -1))}>
                    <ArrowUp size={14} />
                  </IconButton>
                  <IconButton tip="Move down" className="sm" disabled={!canMove(steps, k, 1)} onClick={() => setSteps((list) => moveStep(list, k, 1))}>
                    <ArrowDown size={14} />
                  </IconButton>
                  <IconButton tip="Remove" className="sm" onClick={() => setSteps((list) => list.filter((x) => x.id !== step.id))}>
                    <X size={14} />
                  </IconButton>
                </div>
                {isOpen && (
                  <div className="batch-step-body">
                    <StepFields step={step} onChange={(next) => setSteps((list) => list.map((x) => (x.id === step.id ? next : x)))} />
                  </div>
                )}
              </li>
            );
          })}
        </ol>
      )}
      <div className="batch-tools">
        <MenuButton
          label="Add step"
          icon={<Plus size={15} />}
          items={items}
          className="ghost"
        />
        <SavedSets steps={steps} onLoad={() => setOpen(null)} />
      </div>
      {steps.length > 1 && !savesPdf(steps) && <p className="field-hint">Only the Office files are saved, since nothing comes after the export.</p>}
    </section>
  );
}

function StepFields({ step, onChange }: { step: Step; onChange: (s: Step) => void }) {
  switch (step.kind) {
    case 'convert':
      return (
        <>
          <ImagePageFields size={step.size} margin={step.margin} onChange={(patch) => onChange({ ...step, ...patch })} />
          <p className="field-hint">Text and Office files keep their own layout. Word, Excel and PowerPoint files need the desktop app with Microsoft Office or LibreOffice.</p>
        </>
      );
    case 'ocr':
      return <p className="field-hint">Scanned pages get an invisible text layer, so they can be searched and copied from. Pages that already have text stay as they are. Runs on this device.</p>;
    case 'watermark':
      return <WatermarkFields value={step.options} onChange={(options) => onChange({ ...step, options })} />;
    case 'pageNumbers':
      return (
        <>
          <PageNumberFields value={step.options} onChange={(options) => onChange({ ...step, options })} fileName="File name" />
          <Toggle checked={step.options.skipFirst} onChange={(skipFirst) => onChange({ ...step, options: { ...step.options, skipFirst } })} label="Skip the first page (cover)" />
          <p className="field-hint">Each file is numbered on its own. Combine first to number everything as one document.</p>
        </>
      );
    case 'bates':
      return (
        <>
          <BatesFields value={step.options} onChange={(options) => onChange({ ...step, options })} />
          <p className="field-hint">Every page gets the next number, counting on from file to file in the order above. Files that fail don’t use up numbers.</p>
        </>
      );
    case 'reduce':
      return (
        <>
          <Segmented value={step.preset} onChange={(preset) => onChange({ ...step, preset })} options={REDUCE_PRESETS.map((p) => ({ value: p.id, label: p.label, tip: p.hint }))} />
          <p className="field-hint">{REDUCE_PRESETS.find((p) => p.id === step.preset)!.hint}. A file that wouldn’t get smaller is copied as it is.</p>
        </>
      );
    case 'combine':
      return (
        <Field label="File name" hint="The files are joined in the order above. Steps before this one apply to each file, steps after it to the combined document.">
          <div className="input-suffix">
            <input className="input" value={step.name} onChange={(e) => onChange({ ...step, name: e.target.value })} />
            <span>.pdf</span>
          </div>
        </Field>
      );
    case 'export':
      return (
        <>
          <Segmented<OfficeFormat>
            value={step.format}
            onChange={(format) => onChange({ ...step, format })}
            options={[
              { value: 'docx', label: 'Word' },
              { value: 'xlsx', label: 'Excel' },
              { value: 'pptx', label: 'PowerPoint' },
            ]}
          />
          <Toggle checked={step.keepPdf} onChange={(keepPdf) => onChange({ ...step, keepPdf })} label="Save the PDF too" />
          <p className="field-hint">Scans come out as pictures unless Recognize text comes before this step.</p>
        </>
      );
    case 'password':
      return (
        <>
          <PasswordFields initial={step.password} onChange={(password) => onChange({ ...step, password })} />
          <p className="field-hint">Every PDF gets this password (AES-256); Office files don’t. It isn’t stored: saved steps ask for it again.</p>
        </>
      );
  }
}

function SavedSets({ steps, onLoad }: { steps: Step[]; onLoad: () => void }) {
  const [sets, setSets] = useState(loadSets);
  const [name, setName] = useState<string | null>(null);
  const save = () => {
    if (!name?.trim()) return;
    try {
      setSets(saveSet(name, steps));
      toast(`Saved the steps as “${name.trim()}”`, 'success');
    } catch (e) {
      failed('Couldn’t save the steps')(e);
    }
    setName(null);
  };
  if (name !== null) {
    const exists = sets.some((s) => s.name.toLowerCase() === name.trim().toLowerCase());
    return (
      <form
        className="batch-save-set"
        onSubmit={(e) => {
          e.preventDefault();
          save();
        }}
      >
        <input className="input" value={name} placeholder="Name for these steps" aria-label="Name for these steps" autoFocus maxLength={60} onChange={(e) => setName(e.target.value)} />
        <Button type="submit" disabled={!name.trim()}>
          {exists ? 'Replace' : 'Save'}
        </Button>
        <IconButton tip="Don’t save" className="sm" onClick={() => setName(null)}>
          <X size={14} />
        </IconButton>
      </form>
    );
  }
  const items = (): MenuItem[] => [
    { label: 'Save these steps…', icon: <Save size={16} />, disabled: !steps.length, onClick: () => setName('') },
    ...(sets.length
      ? [
          { separator: true } as MenuItem,
          { heading: 'Use saved steps' } as MenuItem,
          ...sets.map((s) => ({
            label: s.name,
            icon: <ListOrdered size={16} />,
            onClick: () => {
              // Fresh ids and no shared objects, so changing the steps doesn't change the saved set.
              set({ steps: continueNumbers(loadSets().find((x) => x.name === s.name)?.steps ?? []) });
              onLoad();
            },
          })),
          { separator: true } as MenuItem,
          { heading: 'Delete' } as MenuItem,
          ...sets.map((s) => ({ label: s.name, icon: <Trash2 size={16} />, onClick: () => setSets(deleteSet(s.name)) })),
        ]
      : []),
  ];
  return <MenuButton label="Saved steps" items={items} className="ghost" />;
}

/* ------------------------------------------------------------------ */
/* Progress and results                                                */
/* ------------------------------------------------------------------ */

const STATUS_ICON = {
  waiting: <Circle size={18} className="is-quiet" />,
  working: <Loader2 size={18} className="spin" />,
  done: <CheckCircle2 size={18} className="is-done" />,
  skipped: <CircleMinus size={18} className="is-quiet" />,
  failed: <TriangleAlert size={18} className="is-failed" />,
  cancelled: <Ban size={18} className="is-quiet" />,
};

async function openSaved({ name, ref }: Saved) {
  if (!ref) return;
  closeBatch();
  if (isPathRef(ref)) await openPaths([ref.path]);
  else await openFiles([{ file: await ref.getFile(), handle: ref }]);
  if (!actions.get().tabs.length) toast(`Couldn’t open ${name}`, 'error');
}

const ResultRow = memo(function ResultRow({ row, active }: { row: Row; active: boolean }) {
  const li = useRef<HTMLLIElement>(null);
  useEffect(() => {
    if (active) li.current?.scrollIntoView({ block: 'nearest' });
  }, [active]);
  const pdf = row.saved.find((s) => s.ref && /\.pdf$/i.test(s.name));
  return (
    <li ref={li} className={`create-item batch-row is-${row.status}`}>
      {STATUS_ICON[row.status]}
      <span className="create-text">
        <span className="create-name">{row.dir ? `${row.dir}/${row.name}` : row.name}</span>
        {row.detail && <span className={`create-meta${row.status === 'failed' ? ' error' : ''}`}>{row.detail}</span>}
        {row.notes.length > 0 && <span className="create-meta">{row.notes.join(' · ')}</span>}
        {row.status === 'working' && (
          <span className="batch-bar">
            <span style={{ width: `${Math.round(row.progress * 100)}%` }} />
          </span>
        )}
      </span>
      {pdf && row.status === 'done' && (
        <Button variant="ghost" onClick={() => void openSaved(pdf).catch(failed('Couldn’t open it'))}>
          Open
        </Button>
      )}
    </li>
  );
});

/** What needs a look comes first once the run is over. */
const RESULT_ORDER: Row['status'][] = ['failed', 'cancelled', 'skipped', 'working', 'waiting', 'done'];

function Progress() {
  const { phase, rows, stopping, title, dest } = useBatch();
  const running = phase === 'running';
  const finished = rows.filter((r) => r.status !== 'waiting' && r.status !== 'working').length;
  const overall = rows.length ? rows.reduce((n, r) => n + (r.status === 'waiting' ? 0 : r.status === 'working' ? r.progress : 1), 0) / rows.length : 0;
  const shown = running ? rows : [...rows].sort((a, b) => Number(b.id === COMBINED) - Number(a.id === COMBINED) || RESULT_ORDER.indexOf(a.status) - RESULT_ORDER.indexOf(b.status));
  const first = rows.flatMap((r) => r.saved).find((s) => isPathRef(s.ref))?.ref;
  return (
    <Modal
      title={title}
      onClose={closeBatch}
      width={640}
      footer={
        running ? (
          <>
            <span className="muted small">Files that are done stay saved if you cancel.</span>
            <span className="spacer" />
            <Button onClick={stopBatch} disabled={stopping}>
              {stopping ? 'Stopping…' : 'Cancel'}
            </Button>
          </>
        ) : (
          <>
            <Button variant="ghost" onClick={backToSetup}>
              Back to files and steps
            </Button>
            <span className="spacer" />
            {isDesktop && isPathRef(first) && <Button onClick={() => void revealPath(first.path).catch(failed('Couldn’t open the folder'))}>Show in folder</Button>}
            <Button variant="primary" onClick={closeBatch}>
              Close
            </Button>
          </>
        )
      }
    >
      <div className="batch-summary" role="status" aria-live="polite">
        <strong>{running ? `File ${Math.min(finished + 1, rows.length)} of ${rows.length}` : summary(rows)}</strong>
        {dest && rows.some((r) => r.saved.length) && <span className="muted small">{dest.kind === 'zip' ? 'In one ZIP' : `Saved in ${destinationName(dest)}`}</span>}
      </div>
      <div className="batch-bar is-overall">
        <span style={{ width: `${Math.round(overall * 100)}%` }} />
      </div>
      <ol className="create-list batch-results">
        {shown.map((r) => (
          <ResultRow key={r.id} row={r} active={r.status === 'working'} />
        ))}
      </ol>
    </Modal>
  );
}
