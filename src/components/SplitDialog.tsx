import { useEffect, useState } from 'react';
import { actions, useStore } from '../store';
import { planParts, splitDocument, type Part, type SplitMethod } from '../lib/split';
import { isDesktop } from '../lib/native';
import { Button, Field, Modal, Segmented } from './ui';

const close = () => actions.set({ dialog: null });

type Kind = SplitMethod['kind'];

const pagesLabel = (p: Part) => (p.from === p.to ? `page ${p.from + 1}` : `pages ${p.from + 1}–${p.to + 1}`);

/** Split document: every N pages, page ranges, top-level bookmarks or file size. */
export function SplitDialog() {
  const pages = useStore((s) => s.pages);
  const busy = useStore((s) => s.busy);
  const [kind, setKind] = useState<Kind>('every');
  const [n, setN] = useState('1');
  const [ranges, setRanges] = useState('');
  const [mb, setMb] = useState('2');
  const [plan, setPlan] = useState<Part[] | string | null>(null);

  const method: SplitMethod =
    kind === 'every' ? { kind, n: Number(n) } : kind === 'ranges' ? { kind, text: ranges } : kind === 'bookmarks' ? { kind } : { kind, mb: Number(mb.replace(',', '.')) };

  // What the split will make, before anything is built (file size can't know).
  const key = JSON.stringify(method);
  useEffect(() => {
    if (method.kind === 'size') {
      setPlan(null);
      return;
    }
    let alive = true;
    planParts(method).then((p) => alive && setPlan(p));
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, pages]);

  const ready = method.kind === 'size' ? method.mb > 0 : Array.isArray(plan) && plan.length > 0;
  const run = async () => {
    if (!ready) return;
    close();
    await splitDocument(method);
  };

  return (
    <Modal
      title="Split document"
      onClose={close}
      width={500}
      footer={
        <>
          <span className="spacer" />
          <Button onClick={close}>Cancel</Button>
          <Button variant="primary" disabled={!ready || !!busy} onClick={() => void run()}>
            {isDesktop ? 'Split and choose folder…' : 'Split and save…'}
          </Button>
        </>
      }
    >
      <Field label="Split">
        <Segmented
          value={kind}
          onChange={setKind}
          options={[
            { value: 'every', label: 'Every N pages' },
            { value: 'ranges', label: 'Page ranges' },
            { value: 'bookmarks', label: 'Bookmarks' },
            { value: 'size', label: 'File size' },
          ]}
        />
      </Field>
      {kind === 'every' && (
        <Field label="Pages per file">
          <input className="input split-number" type="number" min={1} max={pages.length} value={n} onChange={(e) => setN(e.target.value)} autoFocus />
        </Field>
      )}
      {kind === 'ranges' && (
        <Field label="Ranges, one per file" hint={`Separate files with commas, such as 1-3, 4-6, 7- (pages 1 to ${pages.length}).`}>
          <input className="input" placeholder="1-3, 4-6, 7-" value={ranges} onChange={(e) => setRanges(e.target.value)} autoFocus />
        </Field>
      )}
      {kind === 'bookmarks' && <p className="field-hint">A new file starts at each top-level bookmark, named after it; pages before the first one go with it.</p>}
      {kind === 'size' && (
        <Field label="Largest file size (MB)" hint="Each file takes as many pages as fit. Finding that means saving trial versions, so a long document takes a while.">
          <input className="input split-number" inputMode="decimal" value={mb} onChange={(e) => setMb(e.target.value)} autoFocus />
        </Field>
      )}
      {typeof plan === 'string' && <p className="field-hint split-error">{plan}</p>}
      {Array.isArray(plan) && plan.length > 0 && (
        <div className="split-preview">
          <span className="field-label">
            {plan.length} file{plan.length === 1 ? '' : 's'}
          </span>
          <ul>
            {plan.slice(0, 6).map((p) => (
              <li key={p.name}>
                <span className="split-name">{p.name}</span> <span className="split-pages">{pagesLabel(p)}</span>
              </li>
            ))}
            {plan.length > 6 && <li className="split-pages">and {plan.length - 6} more</li>}
          </ul>
        </div>
      )}
    </Modal>
  );
}
