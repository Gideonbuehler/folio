/** The Comments panel: every comment in the document, whoever made it and wherever, as threads. */
import { useEffect, useMemo, useRef, useState } from 'react';
import { MessageSquareText, Trash2 } from 'lucide-react';
import { actions, scrollToPage, useStore } from '../store';
import { removeThread, useCommentView, useThreads } from '../lib/comments';
import { byPlace, isComment, objectThread, type Thread } from '../lib/threads';
import { ThreadBody, timeAgo } from './Comments';
import { KIND_LABEL } from './labels';
import { IconButton } from './ui';

const { get, set } = actions;

/** Shows a comment on its page: Folio's own get selected, the file's outlined. */
function show(t: Thread) {
  set({ selection: t.file ? [] : [t.id], editing: null, openNote: null });
  useCommentView.setState({ focus: t.id });
  const page = get().pages[t.index];
  scrollToPage(t.index, page?.rotation === 0 ? Math.max(0, t.box.y - 60) : undefined);
}

export function CommentsPanel() {
  const threads = useThreads();
  const pages = useStore((s) => s.pages);
  const objects = useStore((s) => s.objects);
  const [filter, setFilter] = useState<'all' | 'comments'>('all');

  const list = useMemo(() => {
    if (filter === 'comments') return threads;
    const at = new Map(pages.map((p, i) => [p.id, i]));
    const edits = objects.flatMap((o) => (o.type !== 'link' && o.type !== 'existing' && !isComment(o) && at.has(o.page) ? [objectThread(o, at.get(o.page)!)] : []));
    return [...threads, ...edits].sort(byPlace);
  }, [threads, pages, objects, filter]);

  let lastPage = -1;
  return (
    <>
      <div className="panel-head">
        <h3>Comments</h3>
        <div className="panel-actions">
          <select className="select sm" value={filter} onChange={(e) => setFilter(e.target.value as 'all' | 'comments')} aria-label="Filter">
            <option value="all">All edits</option>
            <option value="comments">Comments</option>
          </select>
        </div>
      </div>
      <div className="panel-body comments">
        {!list.length && (
          <div className="empty-state">
            <MessageSquareText size={28} />
            <p>No {filter === 'all' ? 'edits' : 'comments'} yet.</p>
            <p className="muted">Select text to highlight it, or use the Sticky note tool to leave a comment.</p>
          </div>
        )}
        {list.map((t) => {
          const head = t.index !== lastPage ? <div className="comment-page">Page {t.index + 1}</div> : null;
          lastPage = t.index;
          return (
            <div key={t.id}>
              {head}
              <ThreadCard t={t} />
            </div>
          );
        })}
      </div>
    </>
  );
}

function ThreadCard({ t }: { t: Thread }) {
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
          {[t.author, timeAgo(t.created)].filter(Boolean).join(' · ')}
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
