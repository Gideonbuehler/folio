import { useState } from 'react';
import { Trash2 } from 'lucide-react';
import type { LinkObj, LinkTarget, Rect } from '../types';
import { actions, addObject, deleteObjects, updateObjects, useStore } from '../store';
import { normalizeUrl } from '../lib/linkedit';
import { uid } from '../lib/util';
import { Button, Field, Modal, Segmented } from './ui';

const close = () => actions.set({ dialog: null });

type Kind = 'url' | 'page' | 'keep';

/** Where a link goes: set when a link area is drawn, or for an existing link (double-click). */
export function LinkDialog({ id, draft }: { id?: string; draft?: { page: string; rect: Rect } }) {
  const pages = useStore((s) => s.pages);
  const existing = useStore((s) => s.objects.find((o): o is LinkObj => o.id === id && o.type === 'link'));
  const start = existing?.target ?? null;
  const startPage = start && 'page' in start ? pages.findIndex((p) => p.id === start.page) : -1;
  const [kind, setKind] = useState<Kind>(start ? ('url' in start ? 'url' : 'page') : existing ? 'keep' : 'url');
  const [url, setUrl] = useState(start && 'url' in start ? start.url : '');
  const fallbackPage = Math.min(pages.length, actions.get().currentPage + 2);
  const [pageNum, setPageNum] = useState(String(startPage >= 0 ? startPage + 1 : fallbackPage));

  if (id && !existing) return null;
  const n = Number(pageNum);
  const pageOk = Number.isInteger(n) && n >= 1 && n <= pages.length;
  const valid = kind === 'url' ? !!normalizeUrl(url) : kind === 'page' ? pageOk : true;

  const target = (): LinkTarget | null => {
    if (kind === 'url') return { url: normalizeUrl(url) };
    if (kind === 'page') {
      const page = pages[n - 1];
      // The same page keeps the spot it pointed at.
      return start && 'page' in start && start.page === page.id ? start : { page: page.id };
    }
    return null;
  };

  const ok = () => {
    if (!valid) return;
    const t = target();
    if (draft) {
      const o: LinkObj = { id: uid(), page: draft.page, created: Date.now(), author: actions.get().userName, opacity: 1, type: 'link', ...draft.rect, target: t };
      addObject(o);
    } else if (existing && JSON.stringify(existing.target) !== JSON.stringify(t)) updateObjects([existing.id], { target: t } as Partial<LinkObj>);
    close();
  };

  const options: { value: Kind; label: string }[] = [
    { value: 'url', label: 'Web address' },
    { value: 'page', label: 'Page in this document' },
  ];
  if (existing?.orig && !existing.base?.target) options.push({ value: 'keep', label: 'Keep original' });

  return (
    <Modal
      title={draft ? 'New link' : 'Edit link'}
      onClose={close}
      width={460}
      footer={
        <>
          {existing && (
            <Button
              variant="danger"
              onClick={() => {
                deleteObjects([existing.id]);
                close();
              }}
            >
              <Trash2 size={15} /> Delete link
            </Button>
          )}
          <span className="spacer" />
          <Button onClick={close}>Cancel</Button>
          <Button variant="primary" disabled={!valid} onClick={ok}>
            {draft ? 'Add link' : 'Save'}
          </Button>
        </>
      }
    >
      <Field label="Link to">
        <Segmented value={kind} onChange={setKind} options={options} />
      </Field>
      {kind === 'url' && (
        <Field label="Address" hint="A web page (https://…) or an email address.">
          <input
            className="input"
            autoFocus
            placeholder="https://example.com"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && ok()}
          />
        </Field>
      )}
      {kind === 'page' && (
        <Field label="Page" hint={`1 to ${pages.length}`}>
          <input
            className="input link-page-input"
            type="number"
            min={1}
            max={pages.length}
            autoFocus
            value={pageNum}
            onChange={(e) => setPageNum(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && ok()}
          />
        </Field>
      )}
      {kind === 'keep' && <p className="field-hint">This link runs an action Folio doesn't edit (such as a named action or another file). It's kept as it is.</p>}
    </Modal>
  );
}
