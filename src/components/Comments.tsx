/**
 * A comment's thread, wherever it shows: the popup on the page and the cards
 * of the Comments panel. Works the same for comments made in Folio and ones
 * the file already had, whoever wrote them.
 */
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { Ban, CheckCheck, CircleCheck, CircleDashed, CircleX, MessageSquareText, Pencil, Reply as ReplyIcon, Trash2, X } from 'lucide-react';
import type { PageItem, ReviewState } from '../types';
import { actions, useStore } from '../store';
import { addReply, editReply, removeReply, removeThread, setCommentText, setStatus, useCommentView, useThreads } from '../lib/comments';
import { displaySize, pageToDisplay } from '../lib/geometry';
import { objectThread, pageRect, type Thread, type ThreadReply } from '../lib/threads';
import { MOD } from '../lib/util';
import { KIND_LABEL } from './labels';
import { IconButton, MenuButton } from './ui';

export const STATUS_ICON: Record<ReviewState, ReactNode> = {
  Accepted: <CircleCheck size={14} />,
  Rejected: <CircleX size={14} />,
  Completed: <CheckCheck size={14} />,
  Cancelled: <Ban size={14} />,
  None: <CircleDashed size={14} />,
};
export const STATUSES: ReviewState[] = ['Accepted', 'Rejected', 'Completed', 'Cancelled', 'None'];

/** How long ago, or the date once that's clearer. */
export function timeAgo(t: number) {
  if (!t) return '';
  const s = (Date.now() - t) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return new Date(t).toLocaleDateString();
}
const fullDate = (t: number) => (t ? new Date(t).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : '');

/**
 * Text being typed: saved when the field loses focus, and also when it goes
 * away first (clicking the page closes the popup before the field blurs).
 */
function useDraft(value: string, save: (text: string) => void) {
  const [text, setText] = useState(value);
  const now = useRef({ text, value, save });
  now.current.text = text;
  now.current.save = save;
  const flush = () => {
    const { text: t, value: v, save: s } = now.current;
    if (t === v) return;
    now.current.value = t;
    s(t);
  };
  useEffect(() => {
    now.current.value = value;
    setText(value);
  }, [value]);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => flush, []);
  return { text, setText, flush };
}

function CommentText({ t, focus, onDone }: { t: Thread; focus?: boolean; onDone?: () => void }) {
  const { text, setText, flush } = useDraft(t.text, (v) => setCommentText(t, v));
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (focus) setTimeout(() => ref.current?.focus({ preventScroll: true }), 0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [t.id]);
  return (
    <textarea
      ref={ref}
      className="comment-input"
      rows={text ? Math.min(6, text.split('\n').length + 1) : 1}
      aria-label={`Comment on ${KIND_LABEL[t.kind].toLowerCase()}`}
      placeholder="Add a comment…"
      value={text}
      onClick={(e) => e.stopPropagation()}
      onChange={(e) => setText(e.target.value)}
      onBlur={flush}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (onDone && (e.key === 'Escape' || (e.key === 'Enter' && (e.ctrlKey || e.metaKey)))) {
          flush();
          onDone();
        }
      }}
    />
  );
}

/** Answers not sent yet, kept while the popup or panel is closed. */
const unsent = new Map<string, string>();

function ReplyBox({ t, to, focus, onDone }: { t: Thread; to?: ThreadReply; focus?: boolean; onDone: () => void }) {
  const [text, setText] = useState(unsent.get(t.id) ?? '');
  const ref = useRef<HTMLTextAreaElement>(null);
  const change = (v: string) => {
    setText(v);
    if (v.trim()) unsent.set(t.id, v);
    else unsent.delete(t.id);
  };
  const send = () => {
    if (!text.trim()) return;
    addReply(t, text, to?.id);
    change('');
    onDone();
  };
  useEffect(() => {
    if (to || focus) ref.current?.focus({ preventScroll: true });
  }, [to, focus]);
  return (
    <div className="reply-box" onClick={(e) => e.stopPropagation()}>
      {to && (
        <div className="reply-to">
          Replying to {to.author || 'Unknown'}
          <button type="button" className="link-btn" onClick={onDone}>
            Reply to the comment instead
          </button>
        </div>
      )}
      <textarea
        ref={ref}
        className="comment-input"
        rows={text ? Math.min(6, text.split('\n').length + 1) : 1}
        aria-label="Reply"
        placeholder="Reply…"
        value={text}
        onChange={(e) => change(e.target.value)}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) send();
          if (e.key === 'Escape') (e.target as HTMLTextAreaElement).blur();
        }}
      />
      {!!text.trim() && (
        <button type="button" className="btn btn-primary btn-sm" onClick={send} data-tip={`${MOD}+Enter`}>
          Reply
        </button>
      )}
    </div>
  );
}

function ReplyRow({ t, r, onReply }: { t: Thread; r: ThreadReply; onReply: () => void }) {
  const [editing, setEditing] = useState(false);
  const { text, setText, flush } = useDraft(r.text, (v) => editReply(t, r.id, v));
  return (
    <li className="reply" style={{ '--depth': Math.min(r.depth, 3) } as CSSProperties}>
      <div className="reply-head">
        <strong>{r.author || 'Unknown'}</strong>
        <span className="muted" title={fullDate(r.created)}>
          {timeAgo(r.created)}
        </span>
        <span className="reply-actions">
          <IconButton className="xs" tip={`Reply to ${r.author || 'this'}`} onClick={onReply}>
            <ReplyIcon size={13} />
          </IconButton>
          {r.own && (
            <IconButton className="xs" tip="Edit reply" onClick={() => setEditing(true)}>
              <Pencil size={13} />
            </IconButton>
          )}
          <IconButton className="xs" tip="Delete reply" onClick={() => removeReply(t, r.id)}>
            <Trash2 size={13} />
          </IconButton>
        </span>
      </div>
      {editing ? (
        <textarea
          className="comment-input"
          autoFocus
          rows={Math.min(6, text.split('\n').length + 1)}
          aria-label="Edit reply"
          value={text}
          onChange={(e) => setText(e.target.value)}
          onBlur={() => {
            if (text.trim()) flush();
            else setText(r.text);
            setEditing(false);
          }}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === 'Escape' || (e.key === 'Enter' && (e.ctrlKey || e.metaKey))) (e.target as HTMLTextAreaElement).blur();
          }}
        />
      ) : (
        <p>{r.text}</p>
      )}
    </li>
  );
}

export function StatusMenu({ t }: { t: Thread }) {
  const s = t.status;
  const others = t.statuses.filter((x) => x.state !== 'None' && x !== s);
  return (
    <MenuButton
      className={`status-btn ${s ? `status-${s.state.toLowerCase()}` : ''}`}
      icon={s ? STATUS_ICON[s.state] : STATUS_ICON.None}
      label={s?.state ?? 'Status'}
      tip={s ? [`${s.state} by ${s.author || 'Unknown'}${s.created ? `, ${fullDate(s.created)}` : ''}`, ...others.map((x) => `${x.state} by ${x.author || 'Unknown'}`)].join('  ·  ') : 'Accept, reject or complete this comment'}
      caret={!s}
      items={STATUSES.map((state) => ({ label: state, icon: STATUS_ICON[state], checked: (s?.state ?? 'None') === state, onClick: () => setStatus(t, state) }))}
    />
  );
}

/** Whether there's something to answer yet: a note just placed only needs its text. */
const canAnswer = (t: Thread) => !!t.file || !!t.text.trim() || !!t.replies.length || !!t.statuses.length;

/** The comment's text, its answers and what can be done about it. */
export function ThreadBody({ t, focus, onDone, foot, brief }: { t: Thread; focus?: boolean; onDone?: () => void; foot?: ReactNode; /** Without the reply field until it's asked for. */ brief?: boolean }) {
  const [to, setTo] = useState<ThreadReply | undefined>();
  const [asked, setAsked] = useState(false);
  const target = to && t.replies.find((r) => r.id === to.id);
  const showBox = !brief || asked || !!target || unsent.has(t.id);
  return (
    <>
      {t.editable ? <CommentText key={t.id} t={t} focus={focus} onDone={onDone} /> : t.text ? <p className="comment-text">{t.text}</p> : null}
      {!!t.replies.length && (
        <ul className="replies" onClick={(e) => e.stopPropagation()}>
          {t.replies.map((r) => (
            <ReplyRow key={r.id} t={t} r={r} onReply={() => setTo(r)} />
          ))}
        </ul>
      )}
      {canAnswer(t) && (
        <>
          {showBox && (
            <ReplyBox
              key={`${t.id}-reply`}
              t={t}
              to={target}
              focus={asked}
              onDone={() => {
                setTo(undefined);
                setAsked(false);
              }}
            />
          )}
          <div className="thread-foot" onClick={(e) => e.stopPropagation()}>
            <StatusMenu t={t} />
            <span className="thread-actions">
              {!showBox && (
                <IconButton className="xs" tip="Reply" onClick={() => setAsked(true)}>
                  <ReplyIcon size={14} />
                </IconButton>
              )}
              {foot}
            </span>
          </div>
        </>
      )}
    </>
  );
}

/* ------------------------------------------------------------------ */
/* On the page                                                          */
/* ------------------------------------------------------------------ */

/** The open comment, next to its spot on the page. */
export function CommentPopup({ page, zoom }: { page: PageItem; zoom: number }) {
  const id = useStore((s) => s.openNote);
  const here = useStore((s) => !!s.openNote && (s.openNote.startsWith(`${page.id}:`) || s.objects.some((o) => o.id === s.openNote && o.page === page.id)));
  return id && here ? <OpenThread key={id} id={id} page={page} zoom={zoom} /> : null;
}

function OpenThread({ id, page, zoom }: { id: string; page: PageItem; zoom: number }) {
  const comment = useThreads().find((x) => x.id === id);
  const o = useStore((s) => (comment ? undefined : s.objects.find((x) => x.id === id)));
  // An edit of the page opens empty, for its first comment.
  const t = comment ?? (o && o.type !== 'link' && o.type !== 'existing' ? objectThread(o, 0) : undefined);
  if (!t) return null;
  const a = pageToDisplay(page, zoom, { x: t.box.x, y: t.box.y });
  const c = pageToDisplay(page, zoom, { x: t.box.x + t.box.w, y: t.box.y + t.box.h });
  const right = Math.max(a.x, c.x);
  const { w } = displaySize(page, zoom);
  const placeLeft = right + 300 > w + 140;
  const close = () => actions.set({ openNote: null });
  return (
    <div
      className="note-popup"
      role="dialog"
      aria-label="Comment"
      style={{ left: placeLeft ? Math.min(a.x, c.x) - 288 : right + 10, top: Math.max(0, Math.min(a.y, c.y)) }}
      onPointerDown={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
    >
      <div className="note-popup-head">
        <span className="note-dot" style={{ background: t.color ?? 'var(--accent)' }} />
        <div className="note-meta">
          <strong>{t.author}</strong>
          <span>{[KIND_LABEL[t.kind], fullDate(t.created)].filter(Boolean).join(' · ')}</span>
        </div>
        <IconButton className="sm" tip="Delete" onClick={() => removeThread(t)}>
          <Trash2 size={15} />
        </IconButton>
        <IconButton className="sm" tip="Close" onClick={close}>
          <X size={15} />
        </IconButton>
      </div>
      <div className="note-popup-body">
        <ThreadBody t={t} focus={t.editable && !t.file} onDone={close} />
      </div>
    </div>
  );
}

/** Clickable spots for the comments the file already has; sticky notes also get their icon, which nothing in the file draws. */
export function FileCommentSpots({ page, zoom, live }: { page: PageItem; zoom: number; live: boolean }) {
  const threads = useThreads();
  const open = useStore((s) => s.openNote);
  const focus = useCommentView((s) => s.focus);
  const down = useRef<{ x: number; y: number } | null>(null);
  // Small ones on top, so a frame around a passage doesn't block the marks in it.
  const mine = threads.filter((t) => t.file && t.page === page.id).sort((a, b) => b.box.w * b.box.h - a.box.w * a.box.h);
  return mine.flatMap((t) =>
    t.file!.rects.map((r, i) => {
      const b = pageRect(page.m, r);
      const on = open === t.id || focus === t.id;
      const icon = t.file!.icon && i === 0;
      if (!live && !icon && !on) return null;
      return (
        <div
          key={`${t.id}-${i}`}
          className={`${icon ? 'note-icon' : 'comment-spot'} ${on ? 'active' : ''} ${live ? '' : 'still'}`}
          data-comment={t.id}
          title={live && t.text ? `${t.author}: ${t.text.length > 120 ? `${t.text.slice(0, 120)}…` : t.text}` : undefined}
          style={{ left: b.x * zoom, top: b.y * zoom, width: b.w * zoom, height: b.h * zoom, ...(icon ? { '--note': t.color ?? '#fcc419' } : {}) } as CSSProperties}
          onPointerDown={(e) => {
            down.current = { x: e.clientX, y: e.clientY };
            // The Hand tool still pans from here.
            if (actions.get().tool !== 'hand') e.stopPropagation();
          }}
          onClick={(e) => {
            const from = down.current;
            if (from && Math.hypot(e.clientX - from.x, e.clientY - from.y) > 4) return;
            actions.set({ openNote: t.id, selection: [], editing: null });
          }}
        >
          {icon && <MessageSquareText size={b.h * zoom * 0.68} strokeWidth={2.2} />}
        </div>
      );
    }),
  );
}
