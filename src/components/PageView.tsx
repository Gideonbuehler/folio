import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { AnnotationLayer, AnnotationMode, TextLayer, type PDFPageProxy, type RenderTask } from 'pdfjs-dist';
import { Trash2, X } from 'lucide-react';
import type { Obj, PageItem } from '../types';
import { actions, deleteObjects, refreshSearchPage, searchIsStale, toast, updateObjects, useStore } from '../store';
import { displaySize, objBounds, pageFrame, pageToDisplay } from '../lib/geometry';
import { measureText } from '../lib/fonts';
import { IMAGE_RESOURCES, pageMeasured, viewportFor } from '../lib/pdfjs';
import { pageText, pageTextKey } from '../lib/pagetext';
import { linkServiceFor } from '../lib/links';
import { attachForm } from '../lib/formlogic/fill';
import { formModel } from '../lib/formlogic/model';
import { getLive, pageLiveKeys, type LiveRender } from '../lib/live';
import { ocrKey } from '../lib/ocrModel';
import { Overlay } from './Overlay';
import { ScanNotice } from './Ocr';
import { OBJ_LABEL } from './labels';
import { SignSpots } from './SigningBar';
import { useFormsVersion } from '../lib/signing';

const MAX_CANVAS_PIXELS = 16_777_216;

/** Which edits the canvas currently reflects (from the last live render drawn). */
export interface Shown {
  keys: Map<string, string>;
  native: Set<string>;
}
/** Canvases pdf.js draws form fields on, by annotation id. */
type AnnotCanvases = Map<string, HTMLCanvasElement>;
/** Folio never runs a PDF's own scripts, so what they would have worked out stays as it is. */
const sayUnfollowed = (names: string[]) => {
  const list = names.length > 3 ? `${names.slice(0, 3).join(', ')} and ${names.length - 3} more` : names.join(', ');
  toast(`This form works out ${list} with a script that Folio doesn’t run. Check ${names.length === 1 ? 'that field' : 'those fields'} yourself.`, 'error');
};

const NOTHING_SHOWN: Shown = { keys: new Map(), native: new Set() };

interface Props {
  page: PageItem;
  index: number;
  zoom: number;
  top: number;
  left: number;
  objects: Obj[];
}

export const PageView = memo(function PageView({ page, index, zoom, top, left, objects }: Props) {
  const doc = useStore((s) => s.docs[page.src]);
  const ocr = useStore((s) => s.ocr[ocrKey(page)]);
  // Bumped when Folio fills in form fields itself (signature requests), so the form layer shows them.
  const formsVersion = useFormsVersion();
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const textRef = useRef<HTMLDivElement>(null);
  const annotRef = useRef<HTMLDivElement>(null);
  const pageRef = useRef<HTMLDivElement>(null);
  const [pdfPage, setPdfPage] = useState<PDFPageProxy | null>(null);
  const [rendered, setRendered] = useState(false);
  const [textLayer, setTextLayer] = useState<TextLayer | null>(null);
  const firstRender = useRef(true);
  const { w, h } = displaySize(page, zoom);

  useEffect(() => {
    let alive = true;
    doc?.pdf.getPage(page.index + 1).then((p) => {
      pageMeasured(doc, page.index, p);
      if (alive) setPdfPage(p);
    });
    return () => {
      alive = false;
    };
  }, [doc, page.index]);

  /* Edit-mode changes are shown by rendering the page with them applied. */
  const allHoles = useStore((s) => s.liveHoles);
  const holes = useMemo(() => new Set(allHoles.filter((id) => objects.some((o) => o.id === id))), [allHoles, objects]);
  const wanted = useMemo(() => pageLiveKeys(objects, holes).key, [objects, holes]);
  const [live, setLive] = useState<LiveRender | null>(null);
  const [liveFailed, setLiveFailed] = useState(false);
  useEffect(() => {
    if (!doc || !wanted) {
      setLive(null);
      return;
    }
    if (live?.key === wanted) return;
    let alive = true;
    const t = setTimeout(() => {
      getLive(doc, page, objects, holes)
        .then((l) => {
          if (!alive) return;
          setLiveFailed(false);
          setLive(l);
        })
        .catch((e) => {
          console.warn('Live render failed; showing covers instead', e);
          if (alive) setLiveFailed(true);
        });
    }, 30);
    return () => {
      alive = false;
      clearTimeout(t);
    };
    // Rebuild only when the content edits change, not on every object tweak.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wanted, doc, page.index]);

  /** What the canvas currently shows, so the overlay knows which edits are already visible. */
  const [shown, setShown] = useState<Shown>(NOTHING_SHOWN);
  /** Bumped whenever the canvas is redrawn, for previews sampled from it. */
  const [canvasVersion, setCanvasVersion] = useState(0);
  // Until the newest live render is ready, keep showing the previous one.
  const sourceLive = wanted && live ? live : null;
  const source = sourceLive?.page ?? pdfPage;
  const lastZoom = useRef(zoom);
  /** The form fields' canvases from the last render, and the layer showing them (which empties its map). */
  const fieldCanvases = useRef<{ of: PDFPageProxy; map: AnnotCanvases } | null>(null);
  const annotLayer = useRef<{ of: PDFPageProxy; map: AnnotCanvases; layer: AnnotationLayer } | null>(null);

  /* Canvas: rendered off-screen and swapped in, so zooming never flashes blank. */
  useEffect(() => {
    if (!source) return;
    let task: RenderTask | null = null;
    let cancelled = false;
    const zoomed = lastZoom.current !== zoom;
    lastZoom.current = zoom;
    const delay = firstRender.current || !zoomed ? 0 : 140;
    const timer = setTimeout(async () => {
      const dpr = window.devicePixelRatio || 1;
      const unit = viewportFor(source, page, 1);
      let scale = zoom * dpr;
      if (unit.width * unit.height * scale * scale > MAX_CANVAS_PIXELS) scale = Math.sqrt(MAX_CANVAS_PIXELS / (unit.width * unit.height));
      const vp = viewportFor(source, page, scale);
      const off = document.createElement('canvas');
      off.width = Math.floor(vp.width);
      off.height = Math.floor(vp.height);
      // Check boxes and read-only fields come on canvases of their own, which the
      // annotation layer shows according to their state.
      const drawn: AnnotCanvases = new Map();
      task = source.render({ canvas: off, viewport: vp, annotationMode: AnnotationMode.ENABLE_FORMS, annotationCanvasMap: drawn });
      try {
        await task.promise;
      } catch {
        off.width = off.height = 0;
        return;
      }
      const c = canvasRef.current;
      if (cancelled || !c) return;
      c.width = off.width;
      c.height = off.height;
      c.getContext('2d')!.drawImage(off, 0, 0);
      off.width = off.height = 0;
      // A live render is another document with other ids: the fields keep what they show.
      if (source === pdfPage) {
        fieldCanvases.current = { of: source, map: drawn };
        const layer = annotLayer.current;
        if (layer?.of === source) {
          for (const [id, canvas] of drawn) layer.map.set(id, canvas);
          layer.layer.refreshCanvases();
        }
      }
      firstRender.current = false;
      setRendered(true);
      setShown(sourceLive ? { keys: sourceLive.keys, native: sourceLive.native } : NOTHING_SHOWN);
      setCanvasVersion((v) => v + 1);
    }, delay);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      task?.cancel();
    };
    // `page` identity changes on rotation; zoom changes re-render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [source, page, zoom]);

  /*
   * Text layer: what the page shows now, so selecting, copying and searching
   * use rewritten paragraphs and text boxes instead of the original wording.
   * Rebuilt when that text changes; zoom is handled by CSS variables.
   */
  const textKey = useMemo(() => pageTextKey(objects, ocr), [objects, ocr]);
  const [layerKey, setLayerKey] = useState<string | null>(null);
  useEffect(() => {
    const div = textRef.current;
    if (!pdfPage || !div || !doc) return;
    let alive = true;
    let layer: TextLayer | null = null;
    // Typing and dragging change the text often; wait for a pause.
    const t = setTimeout(
      () => {
        pageText(doc, page, objects, ocr).then(async ({ key, content }) => {
          if (!alive) return;
          div.replaceChildren();
          layer = new TextLayer({ textContentSource: content, container: div, viewport: viewportFor(pdfPage, page, actions.get().zoom) });
          try {
            await layer.render();
          } catch {
            return;
          }
          if (!alive) return;
          const end = document.createElement('div');
          end.className = 'endOfContent';
          div.append(end);
          setTextLayer(layer);
          setLayerKey(key);
          if (searchIsStale(page.id, key)) void refreshSearchPage(page.id);
        });
      },
      textKey ? 250 : 0,
    );
    return () => {
      alive = false;
      clearTimeout(t);
      layer?.cancel();
    };
    // The page's objects matter only through textKey.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pdfPage, doc, page.index, page.rotation, page.m, textKey, ocr]);

  useEffect(() => {
    if (!textLayer || !pdfPage) return;
    const t = setTimeout(() => textLayer.update({ viewport: viewportFor(pdfPage, page, zoom) }), 160);
    return () => clearTimeout(t);
  }, [textLayer, pdfPage, page, zoom]);

  /* Links edited with the link tool are shown by the overlay instead of pdf.js. */
  const [annotsDrawn, setAnnotsDrawn] = useState(0);
  // A link whose action Folio keeps (target null) stays clickable through pdf.js until it's deleted.
  const edited = useMemo(() => objects.flatMap((o) => (o.type === 'link' && o.orig && (o.removed || o.target) ? [o.orig] : [])).join(' '), [objects]);
  useEffect(() => {
    const ids = new Set(edited.split(' '));
    annotRef.current?.querySelectorAll<HTMLElement>('section[data-annotation-id]').forEach((el) => {
      el.style.display = ids.has(el.dataset.annotationId ?? '') ? 'none' : '';
    });
  }, [edited, annotsDrawn]);

  /* Annotation layer: links and fillable form fields. */
  useEffect(() => {
    const div = annotRef.current;
    if (!pdfPage || !div || !doc) return;
    div.replaceChildren();
    let alive = true;
    let detach: (() => void) | null = null;
    (async () => {
      const annotations = await pdfPage.getAnnotations({ intent: 'display' });
      if (!alive || !annotations.length) return;
      const viewport = viewportFor(pdfPage, page, actions.get().zoom).clone({ dontFlip: true });
      const linkService = linkServiceFor(doc);
      const map: AnnotCanvases = new Map(fieldCanvases.current?.of === pdfPage ? fieldCanvases.current.map : []);
      const layer = new AnnotationLayer({
        div,
        page: pdfPage,
        viewport,
        accessibilityManager: null,
        annotationCanvasMap: map,
        annotationEditorUIManager: null,
        structTreeLayer: null,
        commentManager: null,
        linkService,
        annotationStorage: doc.pdf.annotationStorage,
      });
      await layer.render({
        annotations,
        viewport,
        div,
        page: pdfPage,
        linkService: linkService as never,
        annotationStorage: doc.pdf.annotationStorage,
        imageResourcesPath: IMAGE_RESOURCES,
        renderForms: true,
        enableScripting: false,
        hasJSActions: false,
        fieldObjects: null,
      });
      // Typing in a form field is a change worth saving.
      div.addEventListener('input', () => actions.set({ dirty: true }));
      div.addEventListener('change', () => actions.set({ dirty: true }));
      if (!alive) return;
      annotLayer.current = { of: pdfPage, map, layer };
      if (fieldCanvases.current?.of === pdfPage) {
        for (const [id, canvas] of fieldCanvases.current.map) map.set(id, canvas);
        layer.refreshCanvases();
      }
      setAnnotsDrawn((n) => n + 1);
      const model = await formModel(doc.pdf);
      if (alive && model) detach = attachForm(div, model, sayUnfollowed);
    })().catch((e) => console.warn('Annotation layer failed', e));
    return () => {
      alive = false;
      detach?.();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pdfPage, doc, page.index, page.rotation, formsVersion]);

  // A cropped page shows its crop box; while cropping, the whole page.
  const cropping = useStore((s) => s.tool === 'crop');
  const frame = pageFrame(page, zoom, cropping);
  const cut = Math.abs(frame.w - w) > 0.5 || Math.abs(frame.h - h) > 0.5;
  const style = {
    top,
    left,
    width: frame.w,
    height: frame.h,
    '--scale-factor': zoom,
    '--total-scale-factor': zoom,
    '--user-unit': 1,
    '--scale-round-x': '1px',
    '--scale-round-y': '1px',
  } as CSSProperties;

  return (
    <div className={`page ${rendered ? 'rendered' : ''} ${cut ? 'cropped' : ''}`} style={style} data-page-id={page.id} data-page-index={index}>
      <div ref={pageRef} className="page-inner" style={cut ? { left: -frame.dx, top: -frame.dy, width: w, height: h } : undefined}>
      <canvas ref={canvasRef} className="page-canvas" />
      <div ref={textRef} className="textLayer" />
      <SearchHits page={page} zoom={zoom} textLayer={textLayer} layerKey={layerKey} pageRef={pageRef} />
      <div ref={annotRef} className="annotationLayer" />
      <Overlay page={page} zoom={zoom} objects={objects} pdfPage={pdfPage} canvasRef={canvasRef} shown={shown} holes={holes} liveFailed={liveFailed} canvasVersion={canvasVersion} />
      <SignSpots page={page} zoom={zoom} />
      <CommentPopup page={page} zoom={zoom} objects={objects} />
      <ScanNotice page={page} doc={doc} recognized={!!ocr} />
      {!rendered && <div className="page-loading" />}
      </div>
    </div>
  );
});

/* ------------------------------------------------------------------ */

function SearchHits({
  page,
  zoom,
  textLayer,
  layerKey,
  pageRef,
}: {
  page: PageItem;
  zoom: number;
  textLayer: TextLayer | null;
  /** Which text the layer shows; hits found in other text would land on the wrong words. */
  layerKey: string | null;
  pageRef: React.RefObject<HTMLDivElement | null>;
}) {
  const hits = useStore((s) => s.search.hits);
  const active = useStore((s) => s.search.active);
  const scrollReq = useStore((s) => s.scrollReq);
  const [rects, setRects] = useState<{ x: number; y: number; w: number; h: number; active: boolean }[]>([]);
  const activeRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    if (!textLayer || !pageRef.current || layerKey === null || searchIsStale(page.id, layerKey)) {
      setRects([]);
      return;
    }
    const mine = hits.map((h, i) => ({ h, i })).filter(({ h }) => h.page === page.id);
    if (!mine.length) {
      setRects([]);
      return;
    }
    const compute = () => {
      const base = pageRef.current!.getBoundingClientRect();
      const divs = textLayer.textDivs;
      const out: typeof rects = [];
      const range = document.createRange();
      for (const { h, i } of mine) {
        for (const part of h.parts) {
          const node = divs[part.item]?.firstChild;
          if (!node || node.nodeType !== Node.TEXT_NODE) continue;
          const len = node.textContent?.length ?? 0;
          range.setStart(node, Math.min(part.start, len));
          range.setEnd(node, Math.min(part.end, len));
          for (const r of range.getClientRects()) {
            out.push({ x: r.left - base.left, y: r.top - base.top, w: r.width, h: r.height, active: i === active });
          }
        }
      }
      setRects(out);
    };
    // Wait for the text layer to pick up the new zoom.
    const t = setTimeout(compute, 200);
    return () => clearTimeout(t);
  }, [hits, active, textLayer, layerKey, page.id, zoom, pageRef]);

  useEffect(() => {
    if (scrollReq?.y === -1 && activeRef.current) activeRef.current.scrollIntoView({ block: 'center', inline: 'nearest' });
  }, [rects, scrollReq]);

  if (!rects.length) return null;
  let first = true;
  return (
    <div className="search-hits">
      {rects.map((r, i) => {
        const isFirstActive = r.active && first;
        if (isFirstActive) first = false;
        return (
          <div
            key={i}
            ref={isFirstActive ? activeRef : undefined}
            className={`search-hit ${r.active ? 'active' : ''}`}
            style={{ left: r.x - 1, top: r.y - 1, width: r.w + 2, height: r.h + 2 }}
          />
        );
      })}
    </div>
  );
}

/* ------------------------------------------------------------------ */

function CommentPopup({ page, zoom, objects }: { page: PageItem; zoom: number; objects: Obj[] }) {
  const openNote = useStore((s) => s.openNote);
  const o = objects.find((x) => x.id === openNote);
  const [text, setText] = useState('');
  const ref = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    setText(o?.comment ?? '');
    if (o) setTimeout(() => ref.current?.focus({ preventScroll: true }), 0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [o?.id]);

  if (!o) return null;
  const b = objBounds(o, measureText);
  const a = pageToDisplay(page, zoom, { x: b.x, y: b.y });
  const c = pageToDisplay(page, zoom, { x: b.x + b.w, y: b.y + b.h });
  const right = Math.max(a.x, c.x);
  const topY = Math.min(a.y, c.y);
  const { w } = displaySize(page, zoom);
  const placeLeft = right + 280 > w + 140;
  const save = () => {
    if ((o.comment ?? '') !== text) updateObjects([o.id], { comment: text });
  };
  const close = () => {
    save();
    actions.set({ openNote: null });
  };
  return (
    <div
      className="note-popup"
      style={{ left: placeLeft ? Math.min(a.x, c.x) - 268 : right + 10, top: Math.max(0, topY) }}
      onPointerDown={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
    >
      <div className="note-popup-head">
        <span className="note-dot" style={{ background: 'color' in o ? o.color : 'var(--accent)' }} />
        <div className="note-meta">
          <strong>{o.author || 'Me'}</strong>
          <span>
            {OBJ_LABEL[o.type]} · {new Date(o.created).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}
          </span>
        </div>
        <button
          type="button"
          className="icon-btn sm"
          aria-label="Delete"
          data-tip="Delete"
          onClick={() => {
            actions.set({ openNote: null });
            deleteObjects([o.id]);
          }}
        >
          <Trash2 size={15} />
        </button>
        <button type="button" className="icon-btn sm" aria-label="Close" data-tip="Close" onClick={close}>
          <X size={15} />
        </button>
      </div>
      <textarea
        ref={ref}
        value={text}
        placeholder="Add a comment…"
        onChange={(e) => setText(e.target.value)}
        onBlur={save}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === 'Escape' || (e.key === 'Enter' && (e.ctrlKey || e.metaKey))) close();
        }}
      />
    </div>
  );
}
