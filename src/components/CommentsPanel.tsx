/** The Comments panel: every comment in the document, whoever made it and wherever, as threads. */
import { useEffect, useMemo, useRef } from 'react';
import { ArrowDownUp, ClipboardList, MessageSquareText, Trash2 } from 'lucide-react';
import type { ReviewState } from '../types';
import { actions, scrollToPage, useStore } from '../store';
import { NO_FILTER, removeThread, useCommentView, useThreads } from '../lib/comments';
import { filterChoices, filterThreads, isComment, objectThread, sortThreads, type Thread, type ThreadFilter, type ThreadKind } from '../lib/threads';
import { STATUSES, ThreadBody, timeAgo } from './Comments';
import { KIND_LABEL } from './labels';
import { IconButton, MenuButton } from './ui';

const { get, set } = actions;

/** Shows a comment on its page: Folio's own get selected, the file's outlined. */
function show(t: Thread) {
  set({ selection: t.file ? [] : [t.id], editing: null, openNote: null });
  useCommentView.setState({ focus: t.id });
  const page = get().pages[t.index];
  scrollToPage(t.index, page?.rotation === 0 ? Math.max(0, t.box.y - 60) : undefined);
}

/** Makes the comment summary (the PDF writer loads when it's first needed). */
export const summarize = () => void import('../lib/summary').then((m) => m.openSummary());

/** The day a comment was made, for the headings when sorted by date. */
function dayOf(t: number) {
  if (!t) return 'No date';
  const day = new Date(t).toDateString();
  if (day === new Date().toDateString()) return 'Today';
  if (day === new Date(Date.now() - 86_400_000).toDateString()) return 'Yesterday';
  return new Date(t).toLocaleDateString(undefined, { dateStyle: 'medium' });
}

/** Objects that aren't comments, listed as if they were so one can be added. */
function useEdits(on: boolean) {
  const pages = useStore((s) => s.pages);
  const objects = useStore((s) => s.objects);
  return useMemo(() => {
    if (!on) return [];
    const at = new Map(pages.map((p, i) => [p.id, i]));
    return objects.flatMap((o) => (o.type !== 'link' && o.type !== 'existing' && !isComment(o) && at.has(o.page) ? [objectThread(o, at.get(o.page)!)] : []));
  }, [on, pages, objects]);
}

export function CommentsPanel() {
  const threads = useThreads();
  const { edits, filter, sort } = useCommentView();
  const other = useEdits(edits);
  const hasEdits = useStore((s) => s.objects.some((o) => o.type !== 'link' && o.type !== 'existing' && !isComment(o)));
  const from = edits ? other : threads;
  const list = useMemo(() => sortThreads(filterThreads(from, filter), sort), [from, filter, sort]);
  const filtered = !!(filter.kind || filter.author !== null || filter.status);

  let last = '';
  return (
    <>
      <div className="panel-head">
        <h3>Comments</h3>
        <div className="panel-actions">
          <IconButton className="sm" tip="Summary as a PDF" disabled={!threads.length} onClick={summarize}>
            <ClipboardList size={16} />
          </IconButton>
          <MenuButton
            className="sort-btn"
            icon={<ArrowDownUp size={14} />}
            label={sort === 'page' ? 'Page' : 'Date'}
            tip="Sort by"
            align="end"
            items={(['page', 'date'] as const).map((s) => ({ label: s === 'page' ? 'Page order' : 'Newest first', checked: sort === s, onClick: () => useCommentView.setState({ sort: s }) }))}
          />
        </div>
      </div>
      {(threads.length > 0 || hasEdits || edits) && <Filters threads={from} edits={edits} hasEdits={hasEdits} filter={filter} />}
      {filtered && (
        <div className="filter-note">
          {list.length} of {from.length} {edits ? 'edits' : 'comments'}
          <button type="button" className="link-btn" onClick={() => useCommentView.setState({ filter: NO_FILTER })}>
            Clear filters
          </button>
        </div>
      )}
      <div className="panel-body comments">
        {!list.length && (
          <div className="empty-state">
            <MessageSquareText size={28} />
            {from.length ? (
              <p>Nothing matches these filters.</p>
            ) : (
              <>
                <p>No {edits ? 'page edits' : 'comments'} yet.</p>
                {!edits && <p className="muted">Select text to highlight it, or use the Sticky note tool to leave a comment.</p>}
              </>
            )}
          </div>
        )}
        {list.map((t) => {
          const title = sort === 'page' ? `Page ${t.index + 1}` : dayOf(t.created);
          const head = title !== last ? <div className="comment-page">{title}</div> : null;
          last = title;
          return (
            <div key={t.id}>
              {head}
              <ThreadCard t={t} showPage={sort === 'date'} />
            </div>
          );
        })}
      </div>
    </>
  );
}

const EDITS = 'edits';

/** What to list: a kind of comment (or the page's edits), a person, a status. */
function Filters({ threads, edits, hasEdits, filter }: { threads: Thread[]; edits: boolean; hasEdits: boolean; filter: ThreadFilter }) {
  const { kinds, authors, statuses } = useMemo(() => filterChoices(threads), [threads]);
  const change = (patch: Partial<ThreadFilter>) => useCommentView.setState((s) => ({ filter: { ...s.filter, ...patch } }));
  return (
    <div className="comment-filters">
      <select
        className={`select sm ${filter.kind || edits ? 'on' : ''}`}
        aria-label="Type"
        value={filter.kind ?? (edits ? EDITS : '')}
        onChange={(e) => {
          const v = e.target.value;
          if (v === EDITS || v === '') useCommentView.setState({ edits: v === EDITS, filter: NO_FILTER });
          else change({ kind: v as ThreadKind });
        }}
      >
        <option value="">Type</option>
        {/* The kinds are of whichever list is showing. */}
        {kinds.map(([k, n]) => (
          <option key={k} value={k}>
            {KIND_LABEL[k]} ({n})
          </option>
        ))}
        {filter.kind && !kinds.some(([k]) => k === filter.kind) && <option value={filter.kind}>{KIND_LABEL[filter.kind]} (0)</option>}
        {(hasEdits || edits) && <option value={EDITS}>Page edits</option>}
      </select>
      <select className={`select sm ${filter.author !== null ? 'on' : ''}`} aria-label="Author" value={filter.author ?? ''} onChange={(e) => change({ author: e.target.value || null })}>
        <option value="">Author</option>
        {[...new Set([...authors, ...(filter.author ? [filter.author] : [])])].map((a) => (
          <option key={a}>{a}</option>
        ))}
      </select>
      <select disabled={edits} className={`select sm ${filter.status ? 'on' : ''}`} aria-label="Status" value={filter.status ?? ''} onChange={(e) => change({ status: (e.target.value || null) as ReviewState | null })}>
        <option value="">Status</option>
        {STATUSES.map((s) => (
          <option key={s} value={s}>
            {s === 'None' ? 'No status' : s} ({statuses.find(([x]) => x === s)?.[1] ?? 0})
          </option>
        ))}
      </select>
    </div>
  );
}

function ThreadCard({ t, showPage }: { t: Thread; showPage: boolean }) {
  const open = useStore((s) => s.openNote === t.id);
  const selected = useStore((s) => s.selection.includes(t.id));
  const focused = useCommentView((s) => s.focus === t.id);
  const on = open || selected || focused;
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (on) ref.current?.scrollIntoView({ block: 'nearest' });
  }, [on]);
  const quote = t.quote && (t.quote.length > 160 ? `${t.quote.slice(0, 160)}…` : t.quote);
  return (
    <div ref={ref} className={`comment-card ${on ? 'active' : ''}`} onClick={() => show(t)}>
      <div className="comment-head">
        <span className="comment-dot" style={{ background: t.color ?? 'var(--text-3)' }} />
        <strong>{KIND_LABEL[t.kind]}</strong>
        <span className="muted" title={t.created ? new Date(t.created).toLocaleString() : undefined}>
          {[t.author, showPage ? `p. ${t.index + 1}` : timeAgo(t.created)].filter(Boolean).join(' · ')}
        </span>
      </div>
      {quote && <blockquote>{quote}</blockquote>}
      <ThreadBody
        t={t}
        // While its popup is open, that's where to answer.
        brief={open || !on}
        foot={
          <IconButton className="xs" tip="Delete comment" onClick={() => removeThread(t)}>
            <Trash2 size={14} />
          </IconButton>
        }
      />
    </div>
  );
}
