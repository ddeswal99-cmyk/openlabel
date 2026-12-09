import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import {
  contextFor, effectiveObjects, isObjectVisible, newId, MAX_DIMENSION_MM, toMm,
  type InterpolateContext, type LabelDocument, type LabelObject, type Unit,
} from '@openlabel/core';
import { useStore } from '../store';
import { IconButton } from '../ui';
import { tools, type ToolId } from './tools';

const PX_PER_MM = 96 / 25.4;
const mmOf = (v: number, unit: Unit) => toMm(v, unit);
const fromMm = (mm: number, unit: Unit) => mm / toMm(1, unit);
const clampZoom = (z: number) => Math.min(12, Math.max(0.25, z));

/**
 * Markup cache keyed by object identity. Store updates are immutable (an edited object is a
 * new reference, untouched ones keep theirs), so a WeakMap hit means "nothing about this
 * object changed". The context signature then decides whether a record/data change matters
 * for this object: objects without template tokens never re-encode when the record changes,
 * which keeps dragging/typing from re-running the barcode engine over the whole label.
 */
const htmlCache = new WeakMap<LabelObject, { sig: string; html: string }>();
/**
 * Fallback cache for template objects: effectiveObjects clones them on every doc change,
 * so identity-keyed hits never happen for them and a barcode template object would
 * re-encode on every drag frame. Keyed by content instead (bounded, cleared when full).
 */
const htmlByContent = new Map<string, string>();
const usesCache = new WeakMap<LabelObject, boolean>();

/** Box outline shown while the (heavy) barcode renderer chunk is still loading. */
function placeholderMarkup(o: LabelObject): string {
  const x = mmOf(o.x, o.unit) * PX_PER_MM, y = mmOf(o.y, o.unit) * PX_PER_MM;
  const w = Math.max(1, mmOf(o.width, o.unit) * PX_PER_MM), h = Math.max(1, mmOf(o.height, o.unit) * PX_PER_MM);
  const rot = o.rotation ? ` transform="rotate(${o.rotation} ${x + w / 2} ${y + h / 2})"` : '';
  const label = String(o.name ?? o.type).replace(/[<>&"]/g, '');
  return `<g${rot}><rect x="${x}" y="${y}" width="${w}" height="${h}" fill="none" stroke="#4f46e5" stroke-dasharray="5 4"/><text x="${x + 4}" y="${y + 14}" font-size="11" fill="#4f46e5">${label}</text></g>`;
}
type MarkupFn = (doc: LabelDocument, o: LabelObject, ctx: InterpolateContext, dpi?: number, placeholders?: boolean) => string;

function objectUsesContext(o: LabelObject): boolean {
  const cached = usesCache.get(o);
  if (cached !== undefined) return cached;
  const has = (v: unknown): boolean => typeof v === 'string' && v.length < 10_000 && v.includes('{');
  const result =
    (o.type === 'text' && has(o.text)) ||
    (o.type === 'barcode' && has(o.data)) ||
    (o.type === 'image' && has(o.src)) ||
    (o.type === 'table' && (o.cells?.some((row) => row?.some(has)) || o.repeat === 'records')) ||
    has(o.name) ||
    // Conditions/rules can reference record fields without braces ("qty > 100"), so any
    // rule or string condition makes the markup record-dependent.
    (typeof o.visible === 'string' && o.visible.length > 0) ||
    !!o.rules?.length ||
    !!o.hideIfEmpty;
  usesCache.set(o, result);
  return result;
}

type Handle = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw';
type Gesture =
  | { kind: 'move'; x0: number; y0: number; start: Record<string, { x: number; y: number }> }
  | { kind: 'resize'; id: string; handle: Handle; x0: number; y0: number; box: { x: number; y: number; w: number; h: number } }
  | { kind: 'marquee'; x0: number; y0: number; x1: number; y1: number }
  | { kind: 'create'; tool: ToolId; x0: number; y0: number; x1: number; y1: number }
  | { kind: 'pan'; x0: number; y0: number; sl: number; st: number };

interface Mods { altKey: boolean; shiftKey: boolean }
interface Pt { x: number; y: number }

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
  // The barcode engine (bwip-js, ~940 kB) loads as its own chunk in the background: the
  // designer shell paints and is interactive first, objects pop in when it arrives.
  const [markupFn, setMarkupFn] = useState<MarkupFn | null>(null);
  useEffect(() => {
    let live = true;
    import('../../../core/dist/index.js').then((m) => { if (live) setMarkupFn(() => m.renderObjectMarkup); })
      .catch(() => { if (live) st().toast('The label renderer failed to load — check the connection and reload.', 'error'); });
    return () => { live = false; };
  }, []);
  const gestureRef = useRef<Gesture | null>(null);
  gestureRef.current = gesture;
  const pendingRef = useRef<{ p: Pt; mods: Mods } | null>(null);
  const rafRef = useRef<number | undefined>(undefined);
  const [spaceHeld, setSpaceHeld] = useState(false);
  const spaceRef = useRef(false);

  const pageW = mmOf(doc.page.width, doc.page.unit);
  const pageH = mmOf(doc.page.height, doc.page.unit);
  const k = zoom * PX_PER_MM; // screen px per mm
  const pageInvert = !!doc.page.invert;

  const mergedRecord = useMemo(() => ({ ...(doc.defaults ?? {}), ...(record ?? {}) }), [doc.defaults, record]);
  const hasRepeatTable = useMemo(
    () => doc.objects.some((o) => o.type === 'table' && o.repeat === 'records') || (doc.templates?.length ?? 0) > 0,
    [doc.objects, doc.templates],
  );
  const recordsMerged = useMemo(
    () => (hasRepeatTable ? records.map((r) => ({ ...(doc.defaults ?? {}), ...r })) : undefined),
    [hasRepeatTable, records, doc.defaults],
  );
  const ctx = useMemo(
    () => contextFor(doc, { record: mergedRecord, records: recordsMerged, side }),
    // contextFor reads defaults/variables/phrases/locale from the doc; recordsMerged/record
    // are memoised above so this only rebuilds when the data actually changed.
    [doc.defaults, doc.variables, doc.phrases, doc.locale, mergedRecord, recordsMerged, side],
  );
  const drawn = useMemo(() => effectiveObjects(doc, ctx, doc.page.sides === 2 ? side : undefined), [doc, ctx, side]);
  const own = useMemo(() => new Set(doc.objects.map((o) => o.id)), [doc.objects]);
  const selectedSet = useMemo(() => new Set(selected), [selected]);
  const bg = doc.page.invert ? (doc.page.background && doc.page.background !== '#ffffff' ? doc.page.background : '#000') : doc.page.background ?? '#fff';

  // Stable shim: renderObjectMarkup only reads doc.page.invert. Passing the whole doc made
  // every object re-render on every edit; this object only changes when the invert flips.
  const markupDoc = useMemo(() => ({ page: { invert: pageInvert } }) as LabelDocument, [pageInvert]);
  const ctxSig = useMemo(() => {
    const uses = (o: LabelObject) => objectUsesContext(o);
    const parts = [pageInvert ? 'inv' : 'fwd', doc.locale ?? '', side];
    // Variables/phrases are small; stringify once per change of either reference.
    parts.push(JSON.stringify(doc.variables ?? null), JSON.stringify(doc.phrases ?? null));
    return { parts, uses };
  }, [pageInvert, doc.locale, doc.variables, doc.phrases, side]);
  const recordSig = useMemo(() => JSON.stringify(mergedRecord), [mergedRecord]);
  const recordsSig = useMemo(() => (hasRepeatTable ? JSON.stringify(recordsMerged) : ''), [hasRepeatTable, recordsMerged]);
  const sigPrefix = useMemo(() => ctxSig.parts.join('\0'), [ctxSig]);

  // Space (or middle-mouse) held down pans the canvas instead of editing.
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      if (e.code !== 'Space') return;
      const t = e.target as HTMLElement | null;
      if (t && typeof t.closest === 'function' && t.closest('input, textarea, select, button, a, [contenteditable]')) return;
      e.preventDefault();
      spaceRef.current = true;
      setSpaceHeld(true);
    };
    // Release ALWAYS clears, whatever has focus by then — otherwise releasing Space over a
    // button would leave pan mode stuck on and every click would pan instead of editing.
    const off = (e: KeyboardEvent) => {
      if (e.code !== 'Space') return;
      spaceRef.current = false;
      setSpaceHeld(false);
    };
    const blur = () => { spaceRef.current = false; setSpaceHeld(false); };
    addEventListener('keydown', on);
    addEventListener('keyup', off);
    addEventListener('blur', blur);
    return () => { removeEventListener('keydown', on); removeEventListener('keyup', off); removeEventListener('blur', blur); };
  }, []);

  const markupFor = (o: LabelObject): string => {
    if (!markupFn) return placeholderMarkup(o);
    const sig = `${sigPrefix}\0${ctxSig.uses(o) ? recordSig : ''}\0${o.type === 'table' && o.repeat === 'records' ? recordsSig : ''}`;
    const hit = htmlCache.get(o);
    if (hit && hit.sig === sig) return hit.html;
    // Content fallback (template clones): skip objects carrying huge embedding strings,
    // whose serialisation would cost more than it saves.
    const huge = o.type === 'image' && (o.src?.length ?? 0) > 10_000;
    const contentKey = huge ? null : `${sig}\0${o.id}\0${JSON.stringify(o)}`;
    if (contentKey) {
      const byContent = htmlByContent.get(contentKey);
      if (byContent !== undefined) { htmlCache.set(o, { sig, html: byContent }); return byContent; }
    }
    const html = markupFn(markupDoc, o, ctx, 96);
    htmlCache.set(o, { sig, html });
    if (contentKey) {
      if (htmlByContent.size > 1000) htmlByContent.clear();
      htmlByContent.set(contentKey, html);
    }
    return html;
  };

  const toPage = (e: { clientX: number; clientY: number }): Pt => {
    const r = hostRef.current!.getBoundingClientRect();
    return { x: (e.clientX - r.left) / k, y: (e.clientY - r.top) / k };
  };
  const snapV = (v: number, mods: Mods) => (snap && !mods.altKey ? Math.round(v / grid) * grid : Math.round(v * 100) / 100);

  // Ctrl/⌘ + wheel zooms around the pointer (pinch gestures arrive as ctrl+wheel):
  // remember the page point under the cursor, zoom, then shift the scroll so the same
  // point stays under the cursor once the new layout has landed.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      const host = hostRef.current;
      if (!host) return;
      const before = host.getBoundingClientRect();
      const cur = st().zoom;
      const pagePt = { x: (e.clientX - before.left) / (cur * PX_PER_MM), y: (e.clientY - before.top) / (cur * PX_PER_MM) };
      const factor = Math.min(1.25, Math.max(0.8, Math.exp(-e.deltaY * 0.0015)));
      st().set({ zoom: clampZoom(cur * factor) });
      requestAnimationFrame(() => requestAnimationFrame(() => {
        const now = host.getBoundingClientRect();
        const nk = st().zoom * PX_PER_MM;
        el.scrollLeft += pagePt.x * nk - (e.clientX - now.left);
        el.scrollTop += pagePt.y * nk - (e.clientY - now.top);
      }));
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, []);

  const fit = () => {
    const area = scrollRef.current?.parentElement?.getBoundingClientRect();
    if (!area) return;
    const w = pageW * PX_PER_MM, h = pageH * PX_PER_MM;
    st().set({ zoom: clampZoom(Math.min((area.width - 160) / w, (area.height - 160) / h)) });
  };

  /** Apply a move/resize drag step. Pointermove is coalesced to one store update per frame. */
  const applyDrag = (g: Gesture, p: Pt, mods: Mods) => {
    const s = st();
    if (g.kind === 'move') {
      const dx = p.x - g.x0, dy = p.y - g.y0;
      const patches: Record<string, Partial<LabelObject>> = {};
      for (const [id, start] of Object.entries(g.start)) {
        const o = s.doc.objects.find((x) => x.id === id);
        if (!o) continue;
        patches[id] = { x: fromMm(snapV(start.x + dx, mods), o.unit), y: fromMm(snapV(start.y + dy, mods), o.unit) };
      }
      s.updateObjects(patches);
    } else if (g.kind === 'resize') {
      const o = s.doc.objects.find((x) => x.id === g.id);
      if (!o) return;
      const { box, handle } = g;
      let { x, y, w, h } = box;
      const dxPage = p.x - g.x0, dyPage = p.y - g.y0;
      // Handles live in the object's rotated frame: convert the pointer delta into that
      // frame so dragging the visual "east" handle of a 90° object resizes along its width.
      const th = (((o.rotation ?? 0) % 360) * Math.PI) / 180;
      const cos = Math.cos(th), sin = Math.sin(th);
      const dx = dxPage * cos + dyPage * sin;
      const dy = -dxPage * sin + dyPage * cos;
      if (handle.includes('e')) w = snapV(box.x + box.w + dx, mods) - x;
      if (handle.includes('s')) h = snapV(box.y + box.h + dy, mods) - y;
      if (handle.includes('w')) { x = snapV(box.x + dx, mods); w = box.x + box.w - x; }
      if (handle.includes('n')) { y = snapV(box.y + dy, mods); h = box.y + box.h - y; }
      // Shift keeps the aspect ratio (useful for 2D barcodes and images).
      if (mods.shiftKey && box.w > 0 && box.h > 0 && w > 0 && h > 0) {
        const ratio = box.w / box.h;
        if (Math.abs(w / box.w) > Math.abs(h / box.h)) h = w / ratio; else w = h * ratio;
      }
      const min = 0.5;
      s.updateObject(o.id, {
        x: fromMm(Math.min(x, x + w - min), o.unit), y: fromMm(Math.min(y, y + h - min), o.unit),
        width: fromMm(Math.min(MAX_DIMENSION_MM, Math.max(min, w)), o.unit),
        height: fromMm(Math.min(MAX_DIMENSION_MM, Math.max(min, h)), o.unit),
      });
    }
  };

  const flushPending = () => {
    rafRef.current = undefined;
    const pend = pendingRef.current;
    const g = gestureRef.current;
    pendingRef.current = null;
    if (pend && g && (g.kind === 'move' || g.kind === 'resize')) applyDrag(g, pend.p, pend.mods);
  };

  const onObjectDown = (e: PointerEvent, o: LabelObject) => {
    if (spaceRef.current || tool !== 'select' || e.button !== 0) return; // let pan see it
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
    if (spaceRef.current) return; // pan instead
    e.stopPropagation();
    const p = toPage(e);
    st().begin();
    (e.currentTarget as Element).setPointerCapture(e.pointerId);
    setGesture({ kind: 'resize', id: o.id, handle, x0: p.x, y0: p.y, box: { x: mmOf(o.x, o.unit), y: mmOf(o.y, o.unit), w: mmOf(o.width, o.unit), h: mmOf(o.height, o.unit) } });
  };

  const onBackgroundDown = (e: PointerEvent) => {
    if (spaceRef.current || e.button === 1) {
      const scroller = scrollRef.current;
      if (!scroller) return;
      e.preventDefault();
      (e.currentTarget as Element).setPointerCapture(e.pointerId);
      setGesture({ kind: 'pan', x0: e.clientX, y0: e.clientY, sl: scroller.scrollLeft, st: scroller.scrollTop });
      return;
    }
    if (e.button !== 0) return;
    const p = toPage(e);
    (e.currentTarget as Element).setPointerCapture(e.pointerId);
    if (tool !== 'select') { setGesture({ kind: 'create', tool, x0: p.x, y0: p.y, x1: p.x, y1: p.y }); return; }
    if (!e.shiftKey) st().select(null);
    setGesture({ kind: 'marquee', x0: p.x, y0: p.y, x1: p.x, y1: p.y });
  };

  const onMove = (e: PointerEvent) => {
    const g = gestureRef.current;
    if (!g) return;
    if (g.kind === 'pan') {
      const scroller = scrollRef.current;
      if (scroller) {
        scroller.scrollLeft = g.sl - (e.clientX - g.x0);
        scroller.scrollTop = g.st - (e.clientY - g.y0);
      }
      return;
    }
    const p = toPage(e);
    if (g.kind === 'move' || g.kind === 'resize') {
      // Coalesce to animation frames: pointermove can fire far faster than the frame rate,
      // and each step re-renders the canvas. The final position is flushed on pointer-up.
      pendingRef.current = { p, mods: { altKey: e.altKey, shiftKey: e.shiftKey } };
      if (rafRef.current === undefined) rafRef.current = requestAnimationFrame(flushPending);
    } else {
      setGesture({ ...g, x1: p.x, y1: p.y });
    }
  };

  const cancelPending = () => {
    if (rafRef.current !== undefined) cancelAnimationFrame(rafRef.current);
    rafRef.current = undefined;
    pendingRef.current = null;
  };

  const onUp = (e: PointerEvent) => {
    const g = gestureRef.current;
    if (!g) return;
    cancelPending();
    const s = st();
    const mods: Mods = { altKey: e.altKey, shiftKey: e.shiftKey };
    if (g.kind === 'move' || g.kind === 'resize') {
      applyDrag(g, toPage(e), mods); // land exactly where the pointer was released
      s.commit();
    }
    if (g.kind === 'marquee') {
      // Use the release point itself: the last pointermove may not have re-rendered yet.
      const end = toPage(e);
      const [x0, x1] = [Math.min(g.x0, end.x), Math.max(g.x0, end.x)];
      const [y0, y1] = [Math.min(g.y0, end.y), Math.max(g.y0, end.y)];
      if (x1 - x0 > 0.5 || y1 - y0 > 0.5) {
        const hit = s.doc.objects.filter((o) => {
          const ox = mmOf(o.x, o.unit), oy = mmOf(o.y, o.unit);
          // Only what is drawn: the other side of a two-sided label is not on screen.
          return onSide(o, s.doc, side) && !o.locked && isObjectVisible(o, ctx) && ox < x1 && ox + mmOf(o.width, o.unit) > x0 && oy < y1 && oy + mmOf(o.height, o.unit) > y0;
        }).map((o) => o.id);
        // Shift+drag ADDS to the selection; a plain drag replaces it. (The store's additive
        // select toggles, which is right for shift-click but wrong for a marquee union.)
        if (e.shiftKey) s.select([...new Set([...s.selected, ...hit])]);
        else s.select(hit);
      }
    }
    if (g.kind === 'create') {
      const def = tools.find((t) => t.id === g.tool)!;
      const endRaw = toPage(e);
      // Clamp to the label: a drag ending outside the page (pointer capture delivers it)
      // must not create an object hanging off the edge.
      const end = { x: Math.min(pageW, Math.max(0, endRaw.x)), y: Math.min(pageH, Math.max(0, endRaw.y)) };
      const dragged = Math.abs(end.x - g.x0) > 2 && Math.abs(end.y - g.y0) > 2;
      const obj = def.create!(newId());
      const x = snapV(Math.min(g.x0, end.x), mods), y = snapV(Math.min(g.y0, end.y), mods);
      // Snapping a short drag to a coarse grid must not give a zero-size (ungrabbable) object.
      const size = (d: number) => Math.min(MAX_DIMENSION_MM, Math.max(snap && !mods.altKey ? grid : 0.5, snapV(d, mods)));
      Object.assign(obj, { x, y }, dragged ? { width: size(Math.abs(end.x - g.x0)), height: size(Math.abs(end.y - g.y0)) } : {});
      if (doc.page.sides === 2 && side === 'back') (obj as LabelObject & { side?: string }).side = 'back';
      s.addObject(obj);
      setTool('select');
    }
    setGesture(null);
  };

  /** The browser took the pointer away (touch scroll, alt-tab): finish a drag so later edits stay undoable. */
  const onCancel = () => {
    const g = gestureRef.current;
    if (!g) return;
    flushPending();
    cancelPending();
    if (g.kind === 'move' || g.kind === 'resize') st().commit();
    setGesture(null);
  };

  useEffect(() => () => { cancelPending(); st().commit(); }, []);

  const rect = gesture && (gesture.kind === 'marquee' || gesture.kind === 'create') ? gesture : null;
  const single = selected.length === 1 ? doc.objects.find((o) => o.id === selected[0]) : undefined;
  // Compute each object's markup once per render and share it between the SVG and hit layers.
  const htmlById = new Map<string, string>();
  for (const o of drawn) htmlById.set(o.id, markupFor(o));

  return (
    <>
      <div class={`canvas-scroll${spaceHeld ? ' space-pan' : ''}${gesture?.kind === 'pan' ? ' panning' : ''}`} ref={scrollRef}>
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
                {drawn.map((o) => <g key={o.id} dangerouslySetInnerHTML={{ __html: htmlById.get(o.id) ?? '' }} />)}
              </svg>
              {showGrid && grid * k >= 5 && <div class="grid-overlay" />}
              {drawn.filter((o) => own.has(o.id) && (markupFn ? (htmlById.get(o.id) ?? '') !== '' : isObjectVisible(o, ctx))).map((o) => {
                const sel = selectedSet.has(o.id);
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
      {doc.objects.length === 0 && (
        <div class="canvas-hint" aria-hidden="true">Pick a tool on the left, then click or drag on the label to place it.</div>
      )}
      <div class="zoom-pill" aria-label="Zoom">
        <IconButton icon="minus" label="Zoom out" onClick={() => st().set({ zoom: clampZoom(zoom / 1.25) })} />
        <button class="zoom-label" onClick={() => st().set({ zoom: 1 })} title="Actual size">{Math.round(zoom * 100)}%</button>
        <IconButton icon="plus" label="Zoom in" onClick={() => st().set({ zoom: clampZoom(zoom * 1.25) })} />
        <IconButton icon="fit" label="Fit to window" onClick={fit} />
      </div>
    </>
  );
}

/** Whether an object is shown on the side being edited (single-sided labels show everything). */
export function onSide(o: LabelObject, doc: LabelDocument, side: 'front' | 'back'): boolean {
  return doc.page.sides !== 2 || (o.side ?? 'front') === side;
}

function Ruler({ length, k, axis }: { length: number; k: number; axis: 'x' | 'y' }) {
  const ticks = useMemo(() => {
    const base = k >= 6 ? 1 : k >= 2 ? 5 : 10;
    // Cap the tick count: a 2000 mm label at 1 mm steps would render 2000 SVG groups.
    const step = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000].find((s) => s >= base && length / s <= 240) ?? 1000;
    const out = [];
    for (let mm = 0; mm <= length + 0.001; mm += step) {
      const major = Math.round(mm) % 10 === 0;
      const pos = mm * k;
      out.push(axis === 'x'
        ? <g key={mm}><line x1={pos} x2={pos} y1={major ? 4 : 12} y2={18} />{major && <text x={pos + 2} y={10}>{Math.round(mm)}</text>}</g>
        : <g key={mm}><line y1={pos} y2={pos} x1={major ? 4 : 12} x2={18} />{major && <text x={2} y={pos - 2}>{Math.round(mm)}</text>}</g>);
    }
    return out;
  }, [length, k, axis]);
  return (
    <svg class={`ruler ruler-${axis}`} width={axis === 'x' ? length * k + 1 : 18} height={axis === 'x' ? 18 : length * k + 1} aria-hidden="true">
      {ticks}
    </svg>
  );
}
