import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Bold, Bookmark as BookmarkIcon, BookmarkPlus, ChevronDown, ChevronRight, CornerDownRight, Crosshair, IndentDecrease, IndentIncrease, Italic, Pencil, Trash2 } from 'lucide-react';
import type { Bookmark, LinkTarget, PageItem } from '../types';
import { actions, currentView, scrollToPage, setOutline, useStore } from '../store';
import {
  canIndent,
  canOutdent,
  findBookmark,
  indentBookmark,
  insertBookmark,
  moveBookmark,
  newBookmark,
  outdentBookmark,
  outlineSource,
  removeBookmark,
  sourceOutline,
  updateBookmark,
  type Place,
} from '../lib/bookmarks';
import { displayToPage } from '../lib/geometry';
import { openExternal } from '../lib/native';
import { ContextMenu, IconButton, type MenuItem } from './ui';

const { get } = actions;

/** The bookmarks shown: the edited outline, or the source file's own (resolved here until the first edit). */
function useOutline() {
  const edited = useStore((s) => s.outline);
  const pages = useStore((s) => s.pages);
  const docs = useStore((s) => s.docs);
  const primary = outlineSource(pages, docs);
  const [source, setSource] = useState<Bookmark[] | undefined>(undefined);
  useEffect(() => {
    if (edited) return;
    let alive = true;
    sourceOutline(primary, pages)
      .then((t) => alive && setSource(t))
      .catch(() => alive && setSource([]));
    return () => {
      alive = false;
    };
  }, [edited, primary, pages]);
  return edited ?? source;
}

/** Goes to where a bookmark points. */
function go(t: LinkTarget | null) {
  if (!t) return;
  if ('url' in t) {
    void openExternal(t.url);
    return;
  }
  const pages = get().pages;
  const i = pages.findIndex((p) => p.id === t.page);
  if (i < 0) return;
  scrollToPage(i, t.y === undefined || pages[i].rotation ? undefined : Math.max(0, t.y - 12));
}

/** The page and spot of the text selected on a page, if any, with the text. */
function selectedText(): { text: string; target: LinkTarget } | null {
  const sel = window.getSelection();
  const text = sel?.toString().replace(/\s+/g, ' ').trim();
  if (!sel || !text || !sel.rangeCount) return null;
  const range = sel.getRangeAt(0);
  const node = range.startContainer instanceof Element ? range.startContainer : range.startContainer.parentElement;
  const layer = node?.closest('.textLayer');
  const pageEl = layer?.closest<HTMLElement>('[data-page-id]');
  const page = get().pages.find((p) => p.id === pageEl?.dataset.pageId);
  if (!layer?.parentElement || !page) return null;
  const box = layer.parentElement.getBoundingClientRect();
  const r = range.getClientRects()[0] ?? range.getBoundingClientRect();
  const at = displayToPage(page, get().zoom, { x: r.left - box.left, y: r.top - box.top });
  return { text: text.length > 120 ? `${text.slice(0, 117)}…` : text, target: { page: page.id, y: Math.max(0, at.y) } };
}

/** Where the view is now, as a bookmark target. */
function viewTarget(): LinkTarget | null {
  const s = get();
  const v = currentView();
  const page = s.pages[v?.page ?? s.currentPage];
  if (!page) return null;
  return v && v.y > 1 && !page.rotation ? { page: page.id, y: v.y } : { page: page.id };
}

function describe(t: LinkTarget | null, pages: PageItem[]) {
  if (!t) return 'No destination';
  if ('url' in t) return t.url;
  const i = pages.findIndex((p) => p.id === t.page);
  return i >= 0 ? `Page ${i + 1}` : 'Its page was removed';
}

export function BookmarksPanel({ head }: { head: (actions: ReactNode) => ReactNode }) {
  const tree = useOutline();
  const pages = useStore((s) => s.pages);
  const [selected, setSelected] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [menu, setMenu] = useState<{ at: { x: number; y: number }; id: string } | null>(null);
  const [drop, setDrop] = useState<Place | null>(null);
  const dragging = useRef<string | null>(null);
  /** Text selected on the page when the New bookmark button was pressed. */
  const pendingText = useRef<ReturnType<typeof selectedText>>(null);

  // Top-level entries start open, as before.
  const seeded = useRef(false);
  useEffect(() => {
    if (!tree || seeded.current) return;
    seeded.current = true;
    setOpen(new Set(tree.filter((b) => b.items.length).map((b) => b.id)));
  }, [tree]);

  const edit = (fn: (t: Bookmark[]) => Bookmark[]) => {
    if (!tree) return;
    const next = fn(tree);
    if (next !== tree) setOutline(next);
  };

  const add = (place?: Place, from = pendingText.current) => {
    pendingText.current = null;
    const b = newBookmark(from?.text ?? 'Untitled', from?.target ?? viewTarget());
    edit((t) => insertBookmark(t, b, place ?? (selected && findBookmark(t, selected) ? { id: selected, where: 'after' } : { id: null, where: 'end' })));
    setSelected(b.id);
    if (place?.where === 'inside') setOpen((o) => new Set(o).add(place.id));
    if (!from) setRenaming(b.id);
  };

  const remove = (id: string) => {
    edit((t) => removeBookmark(t, id));
    if (selected === id) setSelected(null);
  };

  const rename = (id: string, title: string) => {
    setRenaming(null);
    const b = tree && findBookmark(tree, id);
    const clean = title.replace(/\s+/g, ' ').trim();
    if (b && clean && clean !== b.title) edit((t) => updateBookmark(t, id, { title: clean }));
  };

  const toggle = (id: string) =>
    setOpen((o) => {
      const n = new Set(o);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });

  const onKey = (e: React.KeyboardEvent) => {
    if (!selected || renaming || (e.target as HTMLElement).tagName === 'INPUT') return;
    if (e.key === 'Delete' || e.key === 'Backspace') {
      e.preventDefault();
      e.stopPropagation();
      remove(selected);
    } else if (e.key === 'F2') {
      e.preventDefault();
      setRenaming(selected);
    }
  };

  const menuItems = (id: string): MenuItem[] => {
    const b = tree && findBookmark(tree, id);
    if (!b || !tree) return [];
    return [
      { label: 'Rename', icon: <Pencil size={15} />, shortcut: 'F2', onClick: () => setRenaming(id) },
      { label: 'Set to current view', icon: <Crosshair size={15} />, onClick: () => edit((t) => updateBookmark(t, id, { target: viewTarget() })) },
      { separator: true },
      { label: 'Add bookmark below', icon: <BookmarkPlus size={15} />, onClick: () => add({ id, where: 'after' }, null) },
      { label: 'Add bookmark inside', icon: <CornerDownRight size={15} />, onClick: () => add({ id, where: 'inside' }, null) },
      { label: 'Move in', icon: <IndentIncrease size={15} />, disabled: !canIndent(tree, id), onClick: () => edit((t) => indentBookmark(t, id)) },
      { label: 'Move out', icon: <IndentDecrease size={15} />, disabled: !canOutdent(tree, id), onClick: () => edit((t) => outdentBookmark(t, id)) },
      { separator: true },
      { label: 'Bold', icon: <Bold size={15} />, checked: !!b.bold, onClick: () => edit((t) => updateBookmark(t, id, { bold: !b.bold || undefined })) },
      { label: 'Italic', icon: <Italic size={15} />, checked: !!b.italic, onClick: () => edit((t) => updateBookmark(t, id, { italic: !b.italic || undefined })) },
      { separator: true },
      { label: 'Delete', icon: <Trash2 size={15} />, shortcut: 'Del', danger: true, onClick: () => remove(id) },
    ];
  };

  /* Dragging: the top quarter of a row drops before it, the bottom quarter after it, the middle inside it. */
  const placeAt = (e: React.DragEvent, id: string): Place => {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const f = (e.clientY - r.top) / r.height;
    return { id, where: f < 0.28 ? 'before' : f > 0.72 ? 'after' : 'inside' };
  };

  const rows = useMemo(() => tree ?? [], [tree]);

  const renderItem = (b: Bookmark, depth: number): ReactNode => {
    const kids = b.items.length > 0;
    const isOpen = open.has(b.id);
    const gone = !!b.target && 'page' in b.target && !pages.some((p) => p.id === (b.target as { page: string }).page);
    const dropHere = drop && drop.id === b.id ? drop.where : null;
    return (
      <li key={b.id}>
        <div
          className={`tree-row bm-row ${selected === b.id ? 'selected' : ''} ${dropHere ? `drop-${dropHere}` : ''} ${gone ? 'gone' : ''}`}
          style={{ paddingLeft: 6 + depth * 14 }}
          draggable={renaming !== b.id}
          onDragStart={(e) => {
            dragging.current = b.id;
            e.dataTransfer.effectAllowed = 'move';
            e.dataTransfer.setData('text/plain', b.title);
          }}
          onDragEnd={() => {
            dragging.current = null;
            setDrop(null);
          }}
          onDragOver={(e) => {
            const id = dragging.current;
            if (!id || id === b.id || findBookmark(tree ? (findBookmark(tree, id)?.items ?? []) : [], b.id)) return;
            e.preventDefault();
            const p = placeAt(e, b.id);
            if (!drop || drop.id !== p.id || drop.where !== p.where) setDrop(p);
          }}
          onDragLeave={(e) => {
            if (!(e.currentTarget as HTMLElement).contains(e.relatedTarget as Node)) setDrop((d) => (d && d.id === b.id ? null : d));
          }}
          onDrop={(e) => {
            e.preventDefault();
            const id = dragging.current;
            const p = placeAt(e, b.id);
            setDrop(null);
            dragging.current = null;
            if (!id) return;
            edit((t) => moveBookmark(t, id, p));
            if (p.where === 'inside') setOpen((o) => new Set(o).add(b.id));
          }}
          onContextMenu={(e) => {
            e.preventDefault();
            setSelected(b.id);
            setMenu({ at: { x: e.clientX, y: e.clientY }, id: b.id });
          }}
        >
          {kids ? (
            <button type="button" className="tree-toggle" onClick={() => toggle(b.id)} aria-label={isOpen ? 'Collapse' : 'Expand'}>
              {isOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
            </button>
          ) : (
            <span className="tree-toggle" />
          )}
          {renaming === b.id ? (
            <input
              className="input bm-rename"
              defaultValue={b.title}
              autoFocus
              onFocus={(e) => e.currentTarget.select()}
              onBlur={(e) => rename(b.id, e.currentTarget.value)}
              onKeyDown={(e) => {
                e.stopPropagation();
                if (e.key === 'Enter') rename(b.id, e.currentTarget.value);
                if (e.key === 'Escape') setRenaming(null);
              }}
            />
          ) : (
            <button
              type="button"
              className="tree-label"
              style={{ fontWeight: b.bold ? 600 : undefined, fontStyle: b.italic ? 'italic' : undefined }}
              onClick={() => {
                setSelected(b.id);
                go(b.target);
              }}
              onDoubleClick={() => setRenaming(b.id)}
              title={`${b.title} · ${describe(b.target, pages)}`}
            >
              {b.title}
            </button>
          )}
        </div>
        {kids && isOpen && <ul>{b.items.map((c) => renderItem(c, depth + 1))}</ul>}
      </li>
    );
  };

  return (
    <>
      {head(
        <>
          <IconButton
            tip="New bookmark"
            className="sm"
            disabled={!tree}
            onPointerDown={() => {
              // Read the page selection before the click moves focus.
              pendingText.current = selectedText();
            }}
            onClick={() => add()}
          >
            <BookmarkPlus size={16} />
          </IconButton>
          <IconButton tip="Delete bookmark" shortcut="Del" className="sm" disabled={!selected || !tree || !findBookmark(tree, selected)} onClick={() => selected && remove(selected)}>
            <Trash2 size={16} />
          </IconButton>
        </>,
      )}
      <div className="panel-body bm-body" tabIndex={-1} onKeyDown={onKey}>
        {tree === undefined ? (
          <p className="empty">Loading…</p>
        ) : !rows.length ? (
          <div className="empty-state">
            <BookmarkIcon size={28} />
            <p>This document has no bookmarks.</p>
            <p className="empty-hint">Select text on a page and press + to make one from it, or press + to bookmark the current view.</p>
          </div>
        ) : (
          <ul
            className="tree"
            onDragOver={(e) => {
              // Below the last entry: move to the end.
              if (e.target === e.currentTarget && dragging.current) {
                e.preventDefault();
                setDrop({ id: null, where: 'end' });
              }
            }}
            onDrop={(e) => {
              if (e.target !== e.currentTarget || !dragging.current) return;
              e.preventDefault();
              const id = dragging.current;
              dragging.current = null;
              setDrop(null);
              edit((t) => moveBookmark(t, id, { id: null, where: 'end' }));
            }}
          >
            {rows.map((b) => renderItem(b, 0))}
          </ul>
        )}
      </div>
      <ContextMenu at={menu?.at ?? null} items={menu ? menuItems(menu.id) : []} onClose={() => setMenu(null)} />
    </>
  );
}
