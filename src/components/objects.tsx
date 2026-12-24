import type { CSSProperties } from 'react';
import { MessageSquareText } from 'lucide-react';
import type { FieldObj, Obj, PageItem, StampObj, TextObj } from '../types';
import { shownAs } from '../lib/formlogic/format';
import { arrowHead, cropRect, markupQuads, NOTE_SIZE, rotationMatrix } from '../lib/geometry';
import { layoutText, LINE_HEIGHT, measureText, TEXT_PAD, useFontsVersion } from '../lib/fonts';
import { fontStack } from '../lib/fontdb';
import { ROLE_LABEL } from '../lib/envelope';
import { layoutStamp, stampFont, stampInner, stampMatrix, STAMP_TINT } from '../lib/stamps';
import { useStore } from '../store';

export function inkPath(s: number[]) {
  const n = s.length / 2;
  if (n === 1) return `M${s[0]} ${s[1]}l0.01 0`;
  let d = `M${s[0]} ${s[1]}`;
  for (let i = 1; i < n - 1; i++) {
    const mx = (s[i * 2] + s[i * 2 + 2]) / 2;
    const my = (s[i * 2 + 1] + s[i * 2 + 3]) / 2;
    d += `Q${s[i * 2]} ${s[i * 2 + 1]} ${mx} ${my}`;
  }
  return `${d}L${s[(n - 1) * 2]} ${s[(n - 1) * 2 + 1]}`;
}

export const svgTransform = (p: PageItem) => `matrix(${rotationMatrix(p).join(' ')})`;

export function cssTransform(p: PageItem, zoom: number) {
  const [a, b, c, d, e, f] = rotationMatrix(p);
  return `matrix(${a}, ${b}, ${c}, ${d}, ${e * zoom}, ${f * zoom})`;
}

/** Vector objects painted below text: whiteouts, covers, shapes, ink, images. */
export function BaseShape({ o }: { o: Obj }) {
  // A signature in a request field isn't moved around; clicking its field signs again.
  const common = { 'data-id': o.type === 'image' && o.stamp ? undefined : o.id, opacity: o.opacity < 1 ? o.opacity : undefined };
  switch (o.type) {
    case 'whiteout':
      return <rect {...common} className="hit-fill" x={o.x} y={o.y} width={o.w} height={o.h} fill={o.color} />;
    case 'rect':
    case 'ellipse': {
      const shape = (p: { fill: string; stroke: string; strokeWidth: number }) =>
        o.type === 'rect' ? (
          <rect x={o.x} y={o.y} width={o.w} height={o.h} {...p} />
        ) : (
          <ellipse cx={o.x + o.w / 2} cy={o.y + o.h / 2} rx={Math.abs(o.w / 2)} ry={Math.abs(o.h / 2)} {...p} />
        );
      return (
        <g {...common} className="hit-fill">
          {!o.fill && shape({ fill: 'none', stroke: 'transparent', strokeWidth: Math.max(o.width, 10) })}
          {shape({ fill: o.fill ?? 'none', stroke: o.stroke ?? 'none', strokeWidth: o.width })}
        </g>
      );
    }
    case 'line':
      return (
        <g {...common} className="hit-stroke">
          <line x1={o.x1} y1={o.y1} x2={o.x2} y2={o.y2} stroke="transparent" strokeWidth={Math.max(o.width, 10)} strokeLinecap="round" />
          <line x1={o.x1} y1={o.y1} x2={o.x2} y2={o.y2} stroke={o.stroke} strokeWidth={o.width} strokeLinecap="round" />
        </g>
      );
    case 'arrow': {
      const h = arrowHead(o.x1, o.y1, o.x2, o.y2, o.width);
      return (
        <g {...common} className="hit-stroke">
          <line x1={o.x1} y1={o.y1} x2={o.x2} y2={o.y2} stroke="transparent" strokeWidth={Math.max(o.width, 10)} />
          <line x1={o.x1} y1={o.y1} x2={h.base.x} y2={h.base.y} stroke={o.stroke} strokeWidth={o.width} strokeLinecap="round" />
          <polygon points={`${o.x2},${o.y2} ${h.l.x},${h.l.y} ${h.r.x},${h.r.y}`} fill={o.stroke} />
        </g>
      );
    }
    case 'ink':
      return (
        <g {...common} className="hit-stroke" fill="none" strokeLinecap="round" strokeLinejoin="round">
          {o.strokes.map((s, i) => (
            <path key={`h${i}`} d={inkPath(s)} stroke="transparent" strokeWidth={Math.max(o.width, 10)} />
          ))}
          {o.strokes.map((s, i) => (
            <path key={i} d={inkPath(s)} stroke={o.stroke} strokeWidth={o.width} />
          ))}
        </g>
      );
    case 'image': {
      const img = <image {...common} className="hit-fill" href={o.src} x={o.x} y={o.y} width={o.w} height={o.h} preserveAspectRatio="none" />;
      if (!o.crop) return img;
      // A nested viewport clips the image to the part the PDF shows.
      const v = cropRect(o, o.crop);
      return (
        <svg x={v.x} y={v.y} width={v.w} height={v.h} viewBox={`${v.x} ${v.y} ${v.w} ${v.h}`} overflow="hidden">
          {img}
        </svg>
      );
    }
    case 'field':
      return <FieldShape o={o} />;
    default:
      return null;
  }
}

/** A form field as it will look once saved, with its name shown while it's empty. */
function FieldShape({ o }: { o: FieldObj }) {
  const signer = useStore((s) => (o.signer ? s.envelope?.signers.find((x) => x.id === o.signer) : undefined));
  if (signer) return <RequestFieldShape o={o} color={signer.color} who={signer.name.trim() || signer.email || 'Signer'} />;
  const size = o.fontSize || Math.max(5, Math.min(12, (o.kind === 'multiline' ? 12 : o.h * 0.62)));
  const pad = 2;
  const text = o.kind === 'dropdown' || o.kind === 'multiline' ? o.value || '' : o.kind === 'text' ? shownAs(o.format, o.value || '') : '';
  const label = o.kind === 'radio' ? `${o.name}: ${o.choice ?? ''}` : o.calc ? `ƒ ${o.name}` : o.name;
  const small = Math.min(7, Math.max(4, o.h * 0.4));
  const round = o.kind === 'radio';
  const r = Math.min(o.w, o.h) / 2;
  return (
    <g data-id={o.id} className="hit-fill form-field">
      <title>{label}</title>
      {o.bare ? null : round ? (
        <ellipse cx={o.x + o.w / 2} cy={o.y + o.h / 2} rx={o.w / 2 - 0.5} ry={o.h / 2 - 0.5} fill="#fff" stroke="#8c94a1" strokeWidth={1} />
      ) : (
        <rect x={o.x + 0.5} y={o.y + 0.5} width={Math.max(0, o.w - 1)} height={Math.max(0, o.h - 1)} fill="#fff" stroke="#8c94a1" strokeWidth={1} />
      )}
      <rect className="field-tint" x={o.x} y={o.y} width={o.w} height={o.h} rx={round ? r : 0} />
      <svg x={o.x} y={o.y} width={o.w} height={o.h} viewBox={`0 0 ${o.w} ${o.h}`} overflow="hidden">
        {o.kind === 'checkbox' && o.checked && (
          <path
            d={`M${o.w * 0.2} ${o.h * 0.52} L${o.w * 0.42} ${o.h * 0.75} L${o.w * 0.8} ${o.h * 0.25}`}
            fill="none"
            stroke="#000"
            strokeWidth={Math.max(1, Math.min(o.w, o.h) * 0.12)}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        )}
        {o.kind === 'radio' && o.checked && <ellipse cx={o.w / 2} cy={o.h / 2} rx={o.w * 0.25} ry={o.h * 0.25} fill="#000" />}
        {text &&
          (o.kind === 'multiline' ? text.split('\n') : [text]).map((line, i) => (
            <text key={i} x={pad} y={o.kind === 'multiline' ? pad + size * (i + 0.85) : o.h / 2 + size * 0.35} fontSize={size} fontFamily="Helvetica, Arial, sans-serif" fill="#000">
              {line}
            </text>
          ))}
        {!text && o.kind !== 'checkbox' && o.kind !== 'radio' && (
          <text className="field-label" x={pad} y={o.kind === 'multiline' || o.kind === 'signature' ? pad + small : o.h / 2 + small * 0.35} style={{ fontSize: small }}>
            {o.kind === 'signature' ? `✎ ${label}` : label}
          </text>
        )}
        {o.kind === 'dropdown' && <path d={`M${o.w - 11} ${o.h / 2 - 2} l4 4 l4 -4`} fill="none" stroke="#555" strokeWidth={1.2} />}
        {o.required && (
          <text className="field-required" x={o.w - 1.5} y={Math.min(7, o.h * 0.6)} fontSize={Math.min(9, Math.max(5, o.h * 0.5))} textAnchor="end">
            *
          </text>
        )}
      </svg>
      {/* On a box the form prints itself, the form prints its label too. */}
      {(o.kind === 'checkbox' || o.kind === 'radio') && !o.bare && (
        <text className="field-label outside" x={o.x + o.w + 3} y={o.y + o.h / 2 + 2.4} style={{ fontSize: 6.5 }}>
          {label}
        </text>
      )}
    </g>
  );
}

/** Hides original page content that an edited object replaces. */
export function CoverShape({ o }: { o: Obj }) {
  if ((o.type !== 'text' && o.type !== 'image') || !o.cover) return null;
  const c = o.cover;
  return <rect x={c.x} y={c.y} width={c.w} height={c.h} fill={c.color} />;
}

/** Highlights; drawn in a multiply-blended layer so text stays legible. */
export function HighlightShape({ o }: { o: Obj }) {
  if (o.type !== 'highlight') return null;
  return (
    <g data-id={o.id} className="hit-fill" fill={o.color} opacity={o.opacity}>
      {o.rects.map((r, i) => (
        <rect key={i} x={r.x} y={r.y} width={r.w} height={r.h} />
      ))}
    </g>
  );
}

/** A stamp as it's saved: framed text, or a picture. */
export function StampShape({ o }: { o: StampObj }) {
  const box = stampInner(o);
  const common = { 'data-id': o.id, className: 'hit-fill stamp', opacity: o.opacity < 1 ? o.opacity : undefined, transform: `matrix(${stampMatrix(o).join(' ')})` };
  if (o.src) {
    return (
      <g {...common}>
        <image href={o.src} width={box.w} height={box.h} preserveAspectRatio="none" />
      </g>
    );
  }
  const l = layoutStamp(o);
  return (
    <g {...common}>
      <rect
        x={l.stroke / 2}
        y={l.stroke / 2}
        width={Math.max(0, box.w - l.stroke)}
        height={Math.max(0, box.h - l.stroke)}
        rx={l.radius}
        fill={o.color}
        fillOpacity={STAMP_TINT}
        stroke={o.color}
        strokeWidth={l.stroke}
      />
      {l.lines.map((t, i) => (
        <text key={i} x={t.x} y={t.y} fontSize={t.size} fontFamily={stampFont(t)} fontWeight={t.style.bold ? 700 : 400} fill={o.color}>
          {t.text}
        </text>
      ))}
    </g>
  );
}

/** Underline, strikethrough, stamps and pending redactions sit above everything. */
export function TopShape({ o, preview, patch }: { o: Obj; preview?: boolean; patch?: string | null }) {
  if (o.type === 'underline' || o.type === 'strike') {
    return (
      <g data-id={o.id} className="hit-fill" opacity={o.opacity}>
        {o.rects.map((r, i) => (
          <rect key={`h${i}`} x={r.x} y={r.y} width={r.w} height={r.h} fill="transparent" />
        ))}
        {markupQuads(o).map((q, i) => (
          <rect key={i} x={q.x} y={q.y} width={q.w} height={q.h} fill={o.color} />
        ))}
      </g>
    );
  }
  if (o.type === 'stamp') return <StampShape o={o} />;
  if (o.type === 'redact') {
    // Shown as it will look once saved; a dashed outline marks it as a redaction.
    const fillEl =
      o.match && patch ? (
        <image href={patch} x={o.x} y={o.y} width={o.w} height={o.h} preserveAspectRatio="none" />
      ) : (
        <rect x={o.x} y={o.y} width={o.w} height={o.h} fill={o.color} />
      );
    if (preview) return fillEl;
    return (
      <g data-id={o.id} className="hit-fill redact-mark">
        <g className="redact-fill">{fillEl}</g>
        <rect className="redact-outline" x={o.x} y={o.y} width={o.w} height={o.h} />
      </g>
    );
  }
  return null;
}

export function textStyle(o: TextObj, zoom: number): CSSProperties {
  const box = measureText(o);
  const hs = o.hscale ?? 1;
  const transform = [o.rotate ? `rotate(${o.rotate}deg)` : '', hs !== 1 ? `scaleX(${hs})` : ''].join(' ').trim();
  return {
    left: o.x * zoom,
    top: o.y * zoom,
    // Laid out unscaled, then squeezed to the box width.
    width: (box.w / hs) * zoom,
    height: box.h * zoom,
    padding: `${TEXT_PAD * zoom}px ${(TEXT_PAD * zoom) / hs}px`,
    fontFamily: fontStack(o),
    fontSize: o.size * zoom,
    fontWeight: o.bold ? 700 : 400,
    fontStyle: o.italic ? 'italic' : 'normal',
    lineHeight: o.lineHeight ?? LINE_HEIGHT,
    color: o.color,
    opacity: o.opacity < 1 ? o.opacity : undefined,
    transform: transform || undefined,
    transformOrigin: o.rotate ? 'center' : '0 0',
  };
}

export function TextView({ o, zoom }: { o: TextObj; zoom: number }) {
  return (
    <div className="tobj" data-id={o.id} style={textStyle(o, zoom)}>
      {layoutText(o)
        .map((l) => l.text)
        .join('\n') || '​'}
    </div>
  );
}

export function NoteView({ o, zoom, active }: { o: Obj & { type: 'note' }; zoom: number; active?: boolean }) {
  const s = NOTE_SIZE * zoom;
  return (
    <div
      className={`note-icon ${active ? 'active' : ''}`}
      data-id={o.id}
      style={{ left: o.x * zoom, top: o.y * zoom, width: s, height: s, '--note': o.color } as CSSProperties}
    >
      <MessageSquareText size={s * 0.68} strokeWidth={2.2} />
    </div>
  );
}

/** Non-interactive rendering of a page's objects (thumbnails, organizer). */
export function StaticObjects({ page, objects, zoom, native }: { page: PageItem; objects: Obj[]; zoom: number; native?: Set<string> }) {
  useFontsVersion();
  if (!objects.length) return null;
  const view = page.rotation % 180 ? `0 0 ${page.h} ${page.w}` : `0 0 ${page.w} ${page.h}`;
  const tx = svgTransform(page);
  // Edits already applied to the rendered page content need no patch or copy.
  const inPage = (o: Obj) => !!native?.has(o.id);
  return (
    <div className="static-objects">
      <svg viewBox={view} preserveAspectRatio="none">
        <g transform={tx}>
          {objects.map((o) =>
            inPage(o) ? null : o.type === 'whiteout' ? <BaseShape key={o.id} o={o} /> : <CoverShape key={o.id} o={o} />,
          )}
          {objects.map((o) => (o.type !== 'whiteout' && !(o.type === 'image' && inPage(o)) ? <BaseShape key={o.id} o={o} /> : null))}
        </g>
      </svg>
      <div className="ov-html" style={{ transform: cssTransform(page, zoom), width: page.w * zoom, height: page.h * zoom }}>
        {objects.map((o) =>
          o.type === 'text' ? <TextView key={o.id} o={o} zoom={zoom} /> : o.type === 'note' ? <NoteView key={o.id} o={o} zoom={zoom} /> : null,
        )}
      </div>
      <svg viewBox={view} preserveAspectRatio="none" className="blend">
        <g transform={tx}>
          {objects.map((o) => (
            <HighlightShape key={o.id} o={o} />
          ))}
        </g>
      </svg>
      <svg viewBox={view} preserveAspectRatio="none">
        <g transform={tx}>
          {objects.map((o) => (
            <TopShape key={o.id} o={o} preview />
          ))}
        </g>
      </svg>
    </div>
  );
}

/** A field placed for a signer of a signature request: tinted in their color and labeled with what it's for. */
function RequestFieldShape({ o, color, who }: { o: FieldObj; color: string; who: string }) {
  const small = Math.min(9, Math.max(4, o.h * 0.36));
  const role = o.role ?? (o.kind === 'signature' ? 'signature' : o.kind === 'checkbox' ? 'checkbox' : 'text');
  const label = o.kind === 'checkbox' ? '' : `${ROLE_LABEL[role]} · ${who}`;
  return (
    <g data-id={o.id} className="hit-fill form-field request-field">
      <rect x={o.x + 0.5} y={o.y + 0.5} width={Math.max(0, o.w - 1)} height={Math.max(0, o.h - 1)} fill={color} fillOpacity={0.1} stroke={color} strokeWidth={1} />
      <svg x={o.x} y={o.y} width={o.w} height={o.h} viewBox={`0 0 ${o.w} ${o.h}`} overflow="hidden">
        {label && (
          <text x={3} y={o.kind === 'signature' ? 3 + small : o.h / 2 + small * 0.35} fontSize={small} fill={color} fontFamily="Helvetica, Arial, sans-serif">
            {o.kind === 'signature' ? `✎ ${label}` : label}
          </text>
        )}
        {o.required && (
          <text x={o.w - 1.5} y={Math.min(7, o.h * 0.6)} fontSize={Math.min(9, Math.max(5, o.h * 0.5))} textAnchor="end" fill={color}>
            *
          </text>
        )}
      </svg>
    </g>
  );
}
