import { memo } from 'preact/compat';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import {
  contextFor, effectiveObjects, isObjectVisible, newId, MAX_DIMENSION_MM, renderObjectMarkup, toMm,
  type InterpolateContext, type LabelDocument, type LabelObject, type Unit,
} from '@openlabel/core';
import { useStore } from '../store';
import { tools, type ToolId } from './tools';

const PX_PER_MM = 96 / 25.4;
const mmOf = (v: number, unit: Unit) => toMm(v, unit);
const fromMm = (mm: number, unit: Unit) => mm / toMm(1, unit);

/** One object's SVG, recomputed only when that object or the record context changes. */
const ObjectView = memo(function ObjectView({ doc, o, ctx }: { doc: LabelDocument; o: LabelObject; ctx: InterpolateContext }) {
  const html = useMemo(() => renderObjectMarkup(doc, o, ctx, 96), [o, ctx, doc.page.invert]);
  return <g dangerouslySetInnerHTML={{ __html: html }} />;
});

type Handle = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw';
type Gesture =
  | { kind: 'move'; x0: number; y0: number; start: Record<string, { x: number; y: number }> }
  | { kind: 'resize'; id: string; handle: Handle; x0: number; y0: number; box: { x: number; y: number; w: number; h: number } }
  | { kind: 'marquee'; x0: number; y0: number; x1: number; y1: number }
  | { kind: 'create'; tool: ToolId; x0: number; y0: number; x1: number; y1: number };

export function Canvas({ tool, setTool }: { tool: ToolId; setTool: (t: ToolId) => void }) {
  const doc = useStore((s) => s.doc);
  const selected = useStore((s) => s.selected);
  const zoom = useStore((s) => s.zoom);
  const grid = useStore((s) => s.grid);
  const snap = useStore((s) => s.snap);
  const showGrid = useStore((s) => s.showGrid);
  const side = useStore((s) => s.side);
  const record = useStore((s) => s.records[s.activeRecord]);
  const records = useStore((s) => s.records);
  const st = useStore.getState;

  const hostRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const [gesture, setGesture] = useState<Gesture | null>(null);

  const pageW = mmOf(doc.page.width, doc.page.unit);
  const pageH = mmOf(doc.page.height, doc.page.unit);
  const k = zoom * PX_PER_MM; // screen px per mm

  const ctx = useMemo(() => contextFor(doc, { record: { ...(doc.defaults ?? {}), ...(record ?? {}) }, records: records.map((r) => ({ ...(doc.defaults ?? {}), ...r })), side }),
    [record, records, doc.defaults, doc.variables, doc.phrases, doc.locale, side]);
  const drawn = useMemo(() => effectiveObjects(doc, ctx, doc.page.sides === 2 ? side : undefined), [doc, ctx, side]);
  const own = useMemo(() => new Set(doc.objects.map((o) => o.id)), [doc.objects]);
  const bg = doc.page.invert ? (doc.page.background && doc.page.background !== '#ffffff' ? doc.page.background : '#000') : doc.page.background ?? '#fff';

  const toPage = (e: PointerEvent | WheelEvent) => {
    const r = hostRef.current!.getBoundingClientRect();
    return { x: (e.clientX - r.left) / k, y: (e.clientY - r.top) / k };
  };
  const snapV = (v: number, e: PointerEvent) => (snap && !e.altKey ? Math.round(v / grid) * grid : Math.round(v * 100) / 100);

  // Ctrl/⌘ + wheel zooms around the pointer; plain wheel scrolls.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      const z = st().zoom;
      st().set({ zoom: Math.min(12, Math.max(0.25, z * (e.deltaY < 0 ? 1.1 : 1 / 1.1))) });
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, []);

  const onObjectDown = (e: PointerEvent, o: LabelObject) => {
    if (tool !== 'select' || e.button !== 0) return;
    e.stopPropagation();
    const s = st();
    const additive = e.shiftKey || e.metaKey || e.ctrlKey;
    if (additive) { s.select(o.id, true); return; }
    const ids = s.selected.includes(o.id) ? s.selected : [o.id];
    if (!s.selected.includes(o.id)) s.select(o.id);
    const movable = s.doc.objects.filter((x) => ids.includes(x.id) && !x.locked);
    if (!movable.length) return;
    const p = toPage(e);
    s.begin();
    (e.currentTarget as Element).setPointerCapture(e.pointerId);
    setGesture({ kind: 'move', x0: p.x, y0: p.y, start: Object.fromEntries(movable.map((m) => [m.id, { x: mmOf(m.x, m.unit), y: mmOf(m.y, m.unit) }])) });
  };

  const onHandleDown = (e: PointerEvent, o: LabelObject, handle: Handle) => {
    e.stopPropagation();
    const p = toPage(e);
    st().begin();
    (e.currentTarget as Element).setPointerCapture(e.pointerId);
    setGesture({ kind: 'resize', id: o.id, handle, x0: p.x, y0: p.y, box: { x: mmOf(o.x, o.unit), y: mmOf(o.y, o.unit), w: mmOf(o.width, o.unit), h: mmOf(o.height, o.unit) } });
  };

  const onBackgroundDown = (e: PointerEvent) => {
    if (e.button !== 0) return;
    const p = toPage(e);
    (e.currentTarget as Element).setPointerCapture(e.pointerId);
    if (tool !== 'select') { setGesture({ kind: 'create', tool, x0: p.x, y0: p.y, x1: p.x, y1: p.y }); return; }
    if (!e.shiftKey) st().select(null);
    setGesture({ kind: 'marquee', x0: p.x, y0: p.y, x1: p.x, y1: p.y });
  };

  const onMove = (e: PointerEvent) => {
    if (!gesture) return;
    const p = toPage(e);
    const s = st();
    if (gesture.kind === 'move') {
      const dx = p.x - gesture.x0, dy = p.y - gesture.y0;
      const patches: Record<string, Partial<LabelObject>> = {};
      for (const [id, start] of Object.entries(gesture.start)) {
        const o = s.doc.objects.find((x) => x.id === id);
        if (!o) continue;
        patches[id] = { x: fromMm(snapV(start.x + dx, e), o.unit), y: fromMm(snapV(start.y + dy, e), o.unit) };
      }
      s.updateObjects(patches);
    } else if (gesture.kind === 'resize') {
      const o = s.doc.objects.find((x) => x.id === gesture.id);
      if (!o) return;
      const { box, handle } = gesture;
      let { x, y, w, h } = box;
      const dx = p.x - gesture.x0, dy = p.y - gesture.y0;
      if (handle.includes('e')) w = snapV(box.x + box.w + dx, e) - x;
      if (handle.includes('s')) h = snapV(box.y + box.h + dy, e) - y;
      if (handle.includes('w')) { x = snapV(box.x + dx, e); w = box.x + box.w - x; }
      if (handle.includes('n')) { y = snapV(box.y + dy, e); h = box.y + box.h - y; }
      // Shift keeps the aspect ratio (useful for 2D barcodes and images).
      if (e.shiftKey && box.w > 0 && box.h > 0) {
        const ratio = box.w / box.h;
        if (Math.abs(w / box.w) > Math.abs(h / box.h)) h = w / ratio; else w = h * ratio;
      }
      const min = 0.5;
      s.updateObject(o.id, {
        x: fromMm(Math.min(x, x + w - min), o.unit), y: fromMm(Math.min(y, y + h - min), o.unit),
        width: fromMm(Math.min(MAX_DIMENSION_MM, Math.max(min, w)), o.unit),
        height: fromMm(Math.min(MAX_DIMENSION_MM, Math.max(min, h)), o.unit),
      });
    } else {
      setGesture({ ...gesture, x1: p.x, y1: p.y });
    }
  };

  const onUp = (e: PointerEvent) => {
    if (!gesture) return;
    const s = st();
    if (gesture.kind === 'move' || gesture.kind === 'resize') s.commit();
    if (gesture.kind === 'marquee') {
      const [x0, x1] = [Math.min(gesture.x0, gesture.x1), Math.max(gesture.x0, gesture.x1)];
      const [y0, y1] = [Math.min(gesture.y0, gesture.y1), Math.max(gesture.y0, gesture.y1)];
      if (x1 - x0 > 0.5 || y1 - y0 > 0.5) {
        const hit = s.doc.objects.filter((o) => {
          const ox = mmOf(o.x, o.unit), oy = mmOf(o.y, o.unit);
          // Only what is drawn: the other side of a two-sided label is not on screen.
          return onSide(o, s.doc, side) && !o.locked && isObjectVisible(o, ctx) && ox < x1 && ox + mmOf(o.width, o.unit) > x0 && oy < y1 && oy + mmOf(o.height, o.unit) > y0;
        }).map((o) => o.id);
        s.select(hit, e.shiftKey);
      }
    }
    if (gesture.kind === 'create') {
      const def = tools.find((t) => t.id === gesture.tool)!;
      const dragged = Math.abs(gesture.x1 - gesture.x0) > 2 && Math.abs(gesture.y1 - gesture.y0) > 2;
      const obj = def.create!(newId());
      const x = snapV(Math.min(gesture.x0, gesture.x1), e), y = snapV(Math.min(gesture.y0, gesture.y1), e);
      // Snapping a short drag to a coarse grid must not give a zero-size (ungrabbable) object.
      const size = (d: number) => Math.min(MAX_DIMENSION_MM, Math.max(snap && !e.altKey ? grid : 0.5, snapV(d, e)));
      Object.assign(obj, { x, y }, dragged ? { width: size(Math.abs(gesture.x1 - gesture.x0)), height: size(Math.abs(gesture.y1 - gesture.y0)) } : {});
      if (doc.page.sides === 2 && side === 'back') obj.side = 'back';
      s.addObject(obj);
      setTool('select');
    }
    setGesture(null);
  };

  /** The browser took the pointer away (touch scroll, alt-tab): finish a drag so later edits stay undoable. */
  const onCancel = () => {
    if (!gesture) return;
    if (gesture.kind === 'move' || gesture.kind === 'resize') st().commit();
    setGesture(null);
  };

  const rect = gesture && (gesture.kind === 'marquee' || gesture.kind === 'create') ? gesture : null;
  const single = selected.length === 1 ? doc.objects.find((o) => o.id === selected[0]) : undefined;

  return (
    <div class="canvas-scroll" ref={scrollRef}>
      <div class="canvas-stage" style={{ width: `${pageW * k + 120}px`, height: `${pageH * k + 120}px` }}>
        <div class="page-wrap">
        <Ruler length={pageW} k={k} axis="x" />
        <Ruler length={pageH} k={k} axis="y" />
        <div
          ref={hostRef}
          class={`page${tool !== 'select' ? ' placing' : ''}`}
          style={{ width: `${pageW * k}px`, height: `${pageH * k}px`, '--grid': `${grid * k}px` } as never}
          onPointerDown={onBackgroundDown as never}
          onPointerMove={onMove as never}
          onPointerUp={onUp as never}
          onPointerCancel={onCancel}
          onLostPointerCapture={onCancel}
        >
          <svg class="page-svg" viewBox={`0 0 ${pageW * PX_PER_MM} ${pageH * PX_PER_MM}`} width="100%" height="100%">
            <rect width="100%" height="100%" fill={bg} />
            {drawn.map((o) => <ObjectView key={o.id} doc={doc} o={o} ctx={ctx} />)}
          </svg>
          {showGrid && grid * k >= 5 && <div class="grid-overlay" />}
          {drawn.filter((o) => own.has(o.id) && isObjectVisible(o, ctx)).map((o) => {
            const sel = selected.includes(o.id);
            // Hollow shapes are only grabbable on their outline, so objects inside stay clickable.
            const hollow = o.type === 'shape' && (o.shape === 'line' || !o.fill || o.fill === 'none');
            return (
              <div
                key={o.id}
                class={`hit${sel ? ' selected' : ''}${o.locked ? ' locked' : ''}${hollow ? ' hollow' : ''}`}
                style={{
                  left: `${mmOf(o.x, o.unit) * k}px`, top: `${mmOf(o.y, o.unit) * k}px`,
                  width: `${mmOf(o.width, o.unit) * k}px`, height: `${mmOf(o.height, o.unit) * k}px`,
                  transform: o.rotation ? `rotate(${o.rotation}deg)` : undefined,
                }}
                onPointerDown={(e) => onObjectDown(e as unknown as PointerEvent, o)}
                onClick={(e) => e.stopPropagation()}
                title={o.name ?? o.type}
              >
                {hollow && <><span class="edge e-t" /><span class="edge e-b" /><span class="edge e-l" /><span class="edge e-r" /></>}
                {sel && <span class="hit-label">{o.name ?? o.type}</span>}
                {sel && single?.id === o.id && !o.locked && (['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'] as Handle[]).map((h) => (
                  <span key={h} class={`handle h-${h}`} onPointerDown={(e) => onHandleDown(e as unknown as PointerEvent, o, h)} />
                ))}
              </div>
            );
          })}
          {rect && (
            <div class={rect.kind === 'create' ? 'marquee create' : 'marquee'} style={{
              left: `${Math.min(rect.x0, rect.x1) * k}px`, top: `${Math.min(rect.y0, rect.y1) * k}px`,
              width: `${Math.abs(rect.x1 - rect.x0) * k}px`, height: `${Math.abs(rect.y1 - rect.y0) * k}px`,
            }} />
          )}
        </div>
        </div>
      </div>
    </div>
  );
}

/** Whether an object is shown on the side being edited (single-sided labels show everything). */
export function onSide(o: LabelObject, doc: LabelDocument, side: 'front' | 'back'): boolean {
  return doc.page.sides !== 2 || (o.side ?? 'front') === side;
}

function Ruler({ length, k, axis }: { length: number; k: number; axis: 'x' | 'y' }) {
  const step = k >= 6 ? 1 : k >= 2 ? 5 : 10;
  const ticks = [];
  for (let mm = 0; mm <= length + 0.001; mm += step) {
    const major = Math.round(mm) % 10 === 0;
    const pos = mm * k;
    ticks.push(axis === 'x'
      ? <g key={mm}><line x1={pos} x2={pos} y1={major ? 4 : 12} y2={18} />{major && <text x={pos + 2} y={10}>{Math.round(mm)}</text>}</g>
      : <g key={mm}><line y1={pos} y2={pos} x1={major ? 4 : 12} x2={18} />{major && <text x={2} y={pos - 2}>{Math.round(mm)}</text>}</g>);
  }
  return (
    <svg class={`ruler ruler-${axis}`} width={axis === 'x' ? length * k + 1 : 18} height={axis === 'x' ? 18 : length * k + 1} aria-hidden="true">
      {ticks}
    </svg>
  );
}
