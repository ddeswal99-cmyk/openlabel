import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import {
  columnSpans, contextFor, effectiveObjects, isBuiltinObjectType, isObjectVisible, newId, MAX_DIMENSION_MM, rowSpans, toMm,
  type InterpolateContext, type LabelDocument, type LabelObject, type ShapeObject, type TableObject, type Unit,
} from '@openlabel/core';
import { useStore } from '../store';
import { ContextMenu, IconButton, type CtxMenuItem } from '../ui';
import { findTool, type ToolId } from './tools';
import { useRegistryVersion } from '../pluginHooks';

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
    // A plugin object may interpolate any of its string properties.
    (!isBuiltinObjectType(o.type) && Object.values(o).some(has)) ||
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
  | { kind: 'move'; pid: number; x0: number; y0: number; start: Record<string, { x: number; y: number; w: number; h: number }> }
  | { kind: 'resize'; pid: number; id: string; handle: Handle; x0: number; y0: number; box: { x: number; y: number; w: number; h: number } }
  | { kind: 'rotate'; pid: number; id: string; cx: number; cy: number; startAngle: number; startRot: number }
  | { kind: 'endpoint'; pid: number; id: string; which: 'start' | 'end'; cx: number; cy: number; rot: number }
  | { kind: 'marquee'; pid: number; x0: number; y0: number; x1: number; y1: number }
  | { kind: 'create'; pid: number; tool: ToolId; x0: number; y0: number; x1: number; y1: number }
  | { kind: 'pan'; pid: number; x0: number; y0: number; sl: number; st: number };

const norm360 = (deg: number) => ((Math.round(deg * 10) / 10) % 360 + 360) % 360;

/** A line's rendered endpoints in mm (absolute page coords), mirroring render.ts:
 *  explicit x2/y2 win; a thin box is a rule through its centre; otherwise box corners. */
function lineEndpointsMm(o: ShapeObject): { x1: number; y1: number; x2: number; y2: number } {
  const x = mmOf(o.x, o.unit), y = mmOf(o.y, o.unit);
  const w = mmOf(o.width, o.unit), h = mmOf(o.height, o.unit);
  let x1 = x, y1 = y;
  let x2 = o.x2 !== undefined ? mmOf(o.x2, o.unit) : x + w;
  let y2 = o.y2 !== undefined ? mmOf(o.y2, o.unit) : y + h;
  if (o.x2 === undefined && o.y2 === undefined) {
    const thin = Math.max((o.strokeWidth ?? 0.3) * 3, 1.5);
    if (h <= thin) { y1 = y2 = y + h / 2; }
    else if (w <= thin) { x1 = x2 = x + w / 2; }
  }
  return { x1, y1, x2, y2 };
}

/** Hit-layer box (mm) for an object: a line with explicit endpoints hits its endpoint
 *  bounding box (padded so a perfectly horizontal/vertical line stays grabbable). */
function displayBoxMm(o: LabelObject): { x: number; y: number; w: number; h: number } {
  if (o.type === 'shape' && o.shape === 'line' && (o.x2 !== undefined || o.y2 !== undefined)) {
    const ep = lineEndpointsMm(o);
    const pad = 1.5;
    const x = Math.min(ep.x1, ep.x2) - pad, y = Math.min(ep.y1, ep.y2) - pad;
    return { x, y, w: Math.abs(ep.x2 - ep.x1) + 2 * pad, h: Math.abs(ep.y2 - ep.y1) + 2 * pad };
  }
  return { x: mmOf(o.x, o.unit), y: mmOf(o.y, o.unit), w: mmOf(o.width, o.unit), h: mmOf(o.height, o.unit) };
}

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
  const selectedCell = useStore((s) => s.tableCell);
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
  /** Whether an animation frame already applied this drag (pointer-up must then land the final point even back at the origin). */
  const dragAppliedRef = useRef(false);
  const rafRef = useRef<number | undefined>(undefined);
  const [spaceHeld, setSpaceHeld] = useState(false);
  const spaceRef = useRef(false);
  const [guides, setGuides] = useState<{ x?: number; y?: number }>({});
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number; items: CtxMenuItem[] } | null>(null);
  const [quickEdit, setQuickEdit] = useState<{ id: string } | null>(null);
  const [quickText, setQuickText] = useState('');
  const quickCancelRef = useRef(false);
  const [cellEdit, setCellEdit] = useState<{ id: string; r: number; c: number } | null>(null);
  const [cellText, setCellText] = useState('');
  const cellCancelRef = useRef(false);
  /** Cell under the pointer when a table drag/click starts: a click (no drag) selects it. */
  const pendingCellRef = useRef<{ id: string; r: number; c: number } | null>(null);
  const clipLen = useStore((s) => s.clipboard.length);

  // Design surface = label cell. On single-label pages the margins are inside the page
  // size (sheetGrid semantics), so the surface is page minus margins; on multi-label
  // sheets the surface is the cell and margins are sheet edges (not shown here).
  const oneUp = (doc.page.columns ?? 1) <= 1 && (doc.page.rows ?? 1) <= 1;
  const mL = oneUp ? mmOf(doc.page.margin?.left ?? 0, doc.page.unit) : 0;
  const mR = oneUp ? mmOf(doc.page.margin?.right ?? 0, doc.page.unit) : 0;
  const mT = oneUp ? mmOf(doc.page.margin?.top ?? 0, doc.page.unit) : 0;
  const mB = oneUp ? mmOf(doc.page.margin?.bottom ?? 0, doc.page.unit) : 0;
  const pageW = Math.max(1, mmOf(doc.page.width, doc.page.unit) - mL - mR);
  const pageH = Math.max(1, mmOf(doc.page.height, doc.page.unit) - mT - mB);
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
  // The target printer dpi sizes stretched barcodes' whole-dot modules in the preview.
  const printDpi = doc.page.printer?.dpi;
  const markupDoc = useMemo(() => ({ page: { invert: pageInvert, printer: printDpi ? { dpi: printDpi } : undefined } }) as LabelDocument, [pageInvert, printDpi]);
  // A plugin's code arriving (or going) changes how its objects draw: part of every cache key.
  const regVersion = useRegistryVersion();
  const ctxSig = useMemo(() => {
    const uses = (o: LabelObject) => objectUsesContext(o);
    const parts = [pageInvert ? 'inv' : 'fwd', doc.locale ?? '', side, `r${regVersion}`, `d${printDpi ?? ''}`];
    // Variables/phrases are small; stringify once per change of either reference.
    parts.push(JSON.stringify(doc.variables ?? null), JSON.stringify(doc.phrases ?? null));
    return { parts, uses };
  }, [pageInvert, doc.locale, doc.variables, doc.phrases, side, regVersion, printDpi]);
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
    const padX = Math.min(160, area.width * 0.12), padY = Math.min(160, area.height * 0.12);
    st().set({ zoom: clampZoom(Math.min((area.width - padX) / w, (area.height - padY) / h)) });
  };
  const autoFitDone = useRef(false);
  useEffect(() => {
    if (autoFitDone.current) return;
    autoFitDone.current = true;
    const area = scrollRef.current?.parentElement?.getBoundingClientRect();
    if (area && pageW * PX_PER_MM > area.width) fit();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** Apply a move/resize drag step. Pointermove is coalesced to one store update per frame. */
  const applyDrag = (g: Gesture, p: Pt, mods: Mods) => {
    const s = st();
    if (g.kind === 'move') {
      const rawDx = p.x - g.x0, rawDy = p.y - g.y0;
      let dx = rawDx, dy = rawDy;
      let snapX = true, snapY = true;
      // Smart guides: snap the moving bounds' edges/centre to other objects' edges/centre
      // (and the page edges/centre) within a few screen pixels. A guide hit wins over grid snap.
      const starts = Object.values(g.start);
      const bx0 = Math.min(...starts.map((v) => v.x)), bx1 = Math.max(...starts.map((v) => v.x + v.w));
      const by0 = Math.min(...starts.map((v) => v.y)), by1 = Math.max(...starts.map((v) => v.y + v.h));
      const candX = [0, pageW / 2, pageW];
      const candY = [0, pageH / 2, pageH];
      for (const o of s.doc.objects) {
        if (g.start[o.id] || !onSide(o, s.doc, side)) continue;
        const ox = mmOf(o.x, o.unit), oy = mmOf(o.y, o.unit);
        candX.push(ox, ox + mmOf(o.width, o.unit) / 2, ox + mmOf(o.width, o.unit));
        candY.push(oy, oy + mmOf(o.height, o.unit) / 2, oy + mmOf(o.height, o.unit));
      }
      const thresh = 6 / k;
      let guideX: number | undefined, guideY: number | undefined;
      let bestX = thresh, bestY = thresh;
      // Smart guides are snapping too: the Snap toggle and Alt-drag (move without
      // snapping) must disable them, not just grid snapping.
      if (snap && !mods.altKey) {
        for (const anchor of [bx0 + rawDx, bx1 + rawDx, (bx0 + bx1) / 2 + rawDx]) {
          for (const line of candX) {
            const d = Math.abs(line - anchor);
            if (d <= bestX) { bestX = d; guideX = line; dx = rawDx + (line - anchor); }
          }
        }
        for (const anchor of [by0 + rawDy, by1 + rawDy, (by0 + by1) / 2 + rawDy]) {
          for (const line of candY) {
            const d = Math.abs(line - anchor);
            if (d <= bestY) { bestY = d; guideY = line; dy = rawDy + (line - anchor); }
          }
        }
      }
      if (guideX !== undefined) snapX = false;
      if (guideY !== undefined) snapY = false;
      setGuides({ x: guideX, y: guideY });
      const patches: Record<string, Partial<LabelObject>> = {};
      const entries = Object.entries(g.start).flatMap(([id, start]) => {
        const o = s.doc.objects.find((x) => x.id === id);
        return o ? [{ id, start, o }] : [];
      });
      // One common delta for the whole group: snap/clamp derived from a single anchor, so
      // relative offsets survive (per-object snapping would stack objects placed between grid lines).
      let dxCommon = dx, dyCommon = dy;
      if (entries.length) {
        const anchorX = entries.reduce((a, e) => (e.start.x < a.start.x ? e : a));
        const anchorY = entries.reduce((a, e) => (e.start.y < a.start.y ? e : a));
        if (snapX) dxCommon = snapV(anchorX.start.x + dx, mods) - anchorX.start.x;
        if (snapY) dyCommon = snapV(anchorY.start.y + dy, mods) - anchorY.start.y;
        // Keep the whole group on the page (creation clamps likewise): common-delta bounds
        // from the extreme objects, so relative offsets survive at the edges too.
        const dxLo = Math.max(...entries.map((e) => -e.start.x)), dxHi = Math.min(...entries.map((e) => pageW - e.start.w - e.start.x));
        dxCommon = dxLo <= dxHi ? Math.min(dxHi, Math.max(dxLo, dxCommon)) : dxLo;
        const dyLo = Math.max(...entries.map((e) => -e.start.y)), dyHi = Math.min(...entries.map((e) => pageH - e.start.h - e.start.y));
        dyCommon = dyLo <= dyHi ? Math.min(dyHi, Math.max(dyLo, dyCommon)) : dyLo;
      }
      for (const { id, start, o } of entries) {
        const cx = Math.round((start.x + dxCommon) * 100) / 100;
        const cy = Math.round((start.y + dyCommon) * 100) / 100;
        const patch: Partial<LabelObject> & { x2?: number; y2?: number } = { x: fromMm(cx, o.unit), y: fromMm(cy, o.unit) };
        // A line's endpoint is absolute page geometry: it moves with the box.
        if (o.type === 'shape' && o.shape === 'line') {
          if (o.x2 !== undefined) patch.x2 = +(o.x2 + (patch.x! - o.x)).toFixed(4);
          if (o.y2 !== undefined) patch.y2 = +(o.y2 + (patch.y! - o.y)).toFixed(4);
        }
        patches[id] = patch;
      }
      s.updateObjects(patches);
    } else if (g.kind === 'resize') {
      const o = s.doc.objects.find((x) => x.id === g.id);
      if (!o) return;
      const { box, handle } = g;
      const dxPage = p.x - g.x0, dyPage = p.y - g.y0;
      // Handles live in the object's rotated frame: convert the pointer delta into that
      // frame so dragging the visual "east" handle of a rotated object resizes along its width.
      const th = (((o.rotation ?? 0) % 360) * Math.PI) / 180;
      const cos = Math.cos(th), sin = Math.sin(th);
      const dx = dxPage * cos + dyPage * sin;
      const dy = -dxPage * sin + dyPage * cos;
      // Work on the LOCAL (unrotated) box edges, then place the result by its centre:
      // the centre moves by the rotated local shift, and the stored top-left is the new
      // centre minus the new half-size. At 0° this is exactly the old edge arithmetic.
      let lx = box.x, ly = box.y, lw = box.w, lh = box.h;
      if (handle.includes('e')) lw = snapV(box.x + box.w + dx, mods) - lx;
      if (handle.includes('s')) lh = snapV(box.y + box.h + dy, mods) - ly;
      if (handle.includes('w')) { lx = snapV(box.x + dx, mods); lw = box.x + box.w - lx; }
      if (handle.includes('n')) { ly = snapV(box.y + dy, mods); lh = box.y + box.h - ly; }
      // Shift keeps the aspect ratio (useful for 2D barcodes and images).
      if (mods.shiftKey && box.w > 0 && box.h > 0 && lw > 0 && lh > 0) {
        const ratio = box.w / box.h;
        if (Math.abs(lw / box.w) > Math.abs(lh / box.h)) lh = lw / ratio; else lw = lh * ratio;
        if (handle.includes('w')) lx = box.x + box.w - lw;
        if (handle.includes('n')) ly = box.y + box.h - lh;
      }
      const min = 0.5;
      // Clamp keeping the ANCHOR edge fixed in the local frame.
      if (handle.includes('w')) { lw = Math.max(min, lw); lx = box.x + box.w - lw; }
      else if (handle.includes('e')) lw = Math.max(min, lw);
      if (handle.includes('n')) { lh = Math.max(min, lh); ly = box.y + box.h - lh; }
      else if (handle.includes('s')) lh = Math.max(min, lh);
      if ((((o.rotation ?? 0) % 360) + 360) % 360 === 0) {
        if (handle.includes('w')) { lx = Math.max(0, lx); lw = box.x + box.w - lx; if (lw < min) { lw = min; lx = box.x + box.w - lw; } }
        if (handle.includes('n')) { ly = Math.max(0, ly); lh = box.y + box.h - ly; if (lh < min) { lh = min; ly = box.y + box.h - lh; } }
        lw = Math.min(lw, Math.max(min, pageW - lx));
        lh = Math.min(lh, Math.max(min, pageH - ly));
      }
      const dcx = (lx + lw / 2) - (box.x + box.w / 2);
      const dcy = (ly + lh / 2) - (box.y + box.h / 2);
      const ccx = box.x + box.w / 2 + (dcx * cos - dcy * sin);
      const ccy = box.y + box.h / 2 + (dcx * sin + dcy * cos);
      s.updateObject(o.id, {
        x: fromMm(ccx - lw / 2, o.unit), y: fromMm(ccy - lh / 2, o.unit),
        width: fromMm(Math.min(MAX_DIMENSION_MM, lw), o.unit),
        height: fromMm(Math.min(MAX_DIMENSION_MM, lh), o.unit),
      });
    } else if (g.kind === 'rotate') {
      const o = s.doc.objects.find((x) => x.id === g.id);
      if (!o) return;
      const ang = (Math.atan2(p.y - g.cy, p.x - g.cx) * 180) / Math.PI;
      let delta = ang - g.startAngle;
      delta = ((delta + 540) % 360) - 180;
      let rot = g.startRot + delta;
      if (mods.shiftKey) rot = Math.round(rot / 15) * 15; // Shift: 15° steps
      else if (!mods.altKey) {
        for (const c of [0, 90, 180, 270, 360]) if (Math.abs(rot - c) <= 2.5) { rot = c; break; }
      }
      s.updateObject(g.id, { rotation: norm360(rot) });
    } else if (g.kind === 'endpoint') {
      const o = s.doc.objects.find((x) => x.id === g.id);
      if (!o || o.type !== 'shape') return;
      // Pointer (page mm) -> the object's unrotated frame: inverse-rotate about its centre.
      let lx = p.x, ly = p.y;
      if (g.rot) {
        const th = (g.rot * Math.PI) / 180;
        const cos = Math.cos(th), sin = Math.sin(th);
        const dx = p.x - g.cx, dy = p.y - g.cy;
        lx = g.cx + dx * cos + dy * sin;
        ly = g.cy - dx * sin + dy * cos;
      }
      lx = Math.min(pageW, Math.max(0, lx));
      ly = Math.min(pageH, Math.max(0, ly));
      const ux = fromMm(lx, o.unit), uy = fromMm(ly, o.unit);
      const ex2 = o.x2 !== undefined ? o.x2 : o.x + o.width;
      const ey2 = o.y2 !== undefined ? o.y2 : o.y + o.height;
      if (g.which === 'start') {
        s.updateObject(o.id, { x: ux, y: uy, width: Math.abs(ex2 - ux), height: Math.abs(ey2 - uy) });
      } else {
        s.updateObject(o.id, { x2: ux, y2: uy, width: Math.abs(ux - o.x), height: Math.abs(uy - o.y) });
      }
    }
  };

  const flushPending = () => {
    rafRef.current = undefined;
    const pend = pendingRef.current;
    const g = gestureRef.current;
    pendingRef.current = null;
    if (pend && g && (g.kind === 'move' || g.kind === 'resize' || g.kind === 'rotate' || g.kind === 'endpoint')) { applyDrag(g, pend.p, pend.mods); dragAppliedRef.current = true; }
  };

  /** Capture can throw for a pointer the browser doesn't consider active (synthetic pens, some headless setups): the gesture must still start — events keep bubbling to the host. */
  const capturePointer = (e: PointerEvent) => {
    try { (e.currentTarget as Element).setPointerCapture(e.pointerId); } catch { /* fall back to bubbling */ }
  };

  const onObjectDown = (e: PointerEvent, o: LabelObject) => {
    if (gestureRef.current) return; // a second pointer must not hijack the running gesture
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
    capturePointer(e);
    dragAppliedRef.current = false;
    setGesture({ kind: 'move', pid: e.pointerId, x0: p.x, y0: p.y, start: Object.fromEntries(movable.map((m) => [m.id, { x: mmOf(m.x, m.unit), y: mmOf(m.y, m.unit), w: mmOf(m.width, m.unit), h: mmOf(m.height, m.unit) }])) });
  };

  const onHandleDown = (e: PointerEvent, o: LabelObject, handle: Handle) => {
    if (gestureRef.current) return; // a second pointer must not hijack the running gesture
    if (spaceRef.current) return; // pan instead
    // Like onObjectDown: only primary-button drags with the select tool resize;
    // anything else falls through (pan / object placement).
    if (e.button !== 0 || tool !== 'select') return;
    e.stopPropagation();
    const p = toPage(e);
    st().begin();
    capturePointer(e);
    dragAppliedRef.current = false;
    setGesture({ kind: 'resize', pid: e.pointerId, id: o.id, handle, x0: p.x, y0: p.y, box: { x: mmOf(o.x, o.unit), y: mmOf(o.y, o.unit), w: mmOf(o.width, o.unit), h: mmOf(o.height, o.unit) } });
  };

  const onRotateDown = (e: PointerEvent, o: LabelObject) => {
    if (gestureRef.current || spaceRef.current || e.button !== 0 || tool !== 'select') return;
    e.stopPropagation();
    const p = toPage(e);
    const cx = mmOf(o.x, o.unit) + mmOf(o.width, o.unit) / 2;
    const cy = mmOf(o.y, o.unit) + mmOf(o.height, o.unit) / 2;
    st().begin();
    capturePointer(e);
    dragAppliedRef.current = false;
    setGesture({ kind: 'rotate', pid: e.pointerId, id: o.id, cx, cy, startAngle: (Math.atan2(p.y - cy, p.x - cx) * 180) / Math.PI, startRot: o.rotation ?? 0 });
  };

  const onEndpointDown = (e: PointerEvent, o: ShapeObject, which: 'start' | 'end') => {
    if (gestureRef.current || spaceRef.current || e.button !== 0 || tool !== 'select') return;
    e.stopPropagation();
    const s = st();
    const cx = mmOf(o.x, o.unit) + mmOf(o.width, o.unit) / 2;
    const cy = mmOf(o.y, o.unit) + mmOf(o.height, o.unit) / 2;
    s.begin();
    capturePointer(e);
    dragAppliedRef.current = false;
    // A plain (box-corner) line materialises its rendered endpoints on first drag, so
    // endpoints are explicit absolute geometry from here on (undo restores the box form).
    if (o.x2 === undefined || o.y2 === undefined) {
      const ep = lineEndpointsMm(o);
      s.updateObject(o.id, {
        x: fromMm(ep.x1, o.unit), y: fromMm(ep.y1, o.unit),
        x2: fromMm(ep.x2, o.unit), y2: fromMm(ep.y2, o.unit),
        width: fromMm(Math.abs(ep.x2 - ep.x1), o.unit), height: fromMm(Math.abs(ep.y2 - ep.y1), o.unit),
      });
    }
    setGesture({ kind: 'endpoint', pid: e.pointerId, id: o.id, which, cx, cy, rot: o.rotation ?? 0 });
  };

  /** Rotate every selected (unlocked) object by `deg` (context menu / keyboard). */
  const rotateSelection = (deg: number) => {
    const s = st();
    const patches: Record<string, Partial<LabelObject>> = {};
    for (const o of s.doc.objects) {
      if (s.selected.includes(o.id) && !o.locked) patches[o.id] = { rotation: deg === 0 ? 0 : norm360((o.rotation ?? 0) + deg) };
    }
    s.updateObjects(patches);
  };

  // Double-clicking the hollow interior of a shape (click-through by design) still
  // opens its Properties: hit-test the point against hollow boxes (rotation-aware).
  const onPageDblClick = (e: MouseEvent) => {
    if ((e.target as HTMLElement | null)?.closest?.('.hit')) return;
    const p = toPage(e as unknown as PointerEvent);
    const s = st();
    for (const o of [...s.doc.objects].reverse()) {
      if (o.type !== 'shape' || o.shape === 'line' || !o.fill || o.fill === 'none' || o.locked) continue;
      if (!onSide(o, s.doc, side)) continue;
      const cx = mmOf(o.x, o.unit) + mmOf(o.width, o.unit) / 2;
      const cy = mmOf(o.y, o.unit) + mmOf(o.height, o.unit) / 2;
      const th = (((o.rotation ?? 0) % 360) * Math.PI) / 180;
      const rx = p.x - cx, ry = p.y - cy;
      const lx = rx * Math.cos(th) + ry * Math.sin(th);
      const ly = -rx * Math.sin(th) + ry * Math.cos(th);
      if (Math.abs(lx) <= mmOf(o.width, o.unit) / 2 && Math.abs(ly) <= mmOf(o.height, o.unit) / 2) {
        s.select(o.id);
        s.set({ editorFor: o.id });
        return;
      }
    }
  };

  const onBackgroundDown = (e: PointerEvent) => {
    if (gestureRef.current) return; // a second pointer must not hijack the running gesture
    if (spaceRef.current || e.button === 1) {
      const scroller = scrollRef.current;
      if (!scroller) return;
      e.preventDefault();
      capturePointer(e);
      setGesture({ kind: 'pan', pid: e.pointerId, x0: e.clientX, y0: e.clientY, sl: scroller.scrollLeft, st: scroller.scrollTop });
      return;
    }
    if (e.button !== 0) return;
    const p = toPage(e);
    capturePointer(e);
    if (tool !== 'select') { setGesture({ kind: 'create', pid: e.pointerId, tool, x0: p.x, y0: p.y, x1: p.x, y1: p.y }); return; }
    if (!e.shiftKey) { st().select(null); st().set({ tableCell: null }); }
    setGesture({ kind: 'marquee', pid: e.pointerId, x0: p.x, y0: p.y, x1: p.x, y1: p.y });
  };

  const onMove = (e: PointerEvent) => {
    const g = gestureRef.current;
    if (!g || e.pointerId !== g.pid) return;
    if (g.kind === 'pan') {
      const scroller = scrollRef.current;
      if (scroller) {
        scroller.scrollLeft = g.sl - (e.clientX - g.x0);
        scroller.scrollTop = g.st - (e.clientY - g.y0);
      }
      return;
    }
    const p = toPage(e);
    if (g.kind === 'move' || g.kind === 'resize' || g.kind === 'rotate' || g.kind === 'endpoint') {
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
    if (!g || e.pointerId !== g.pid) return;
    cancelPending();
    const s = st();
    const mods: Mods = { altKey: e.altKey, shiftKey: e.shiftKey };
    if (g.kind === 'move' || g.kind === 'resize' || g.kind === 'rotate' || g.kind === 'endpoint') {
      const end = toPage(e);
      // A plain click (no real movement) must not spend an undo step on identical geometry.
      // But if a frame already applied an intermediate offset, the final point must land
      // even when it is back at the origin — otherwise that offset is committed as-is.
      // (Rotate/endpoint gestures have no x0/y0: any applied frame means the drag happened.)
      const moved = (g.kind === 'move' || g.kind === 'resize')
        ? Math.abs(end.x - g.x0) > 0.001 || Math.abs(end.y - g.y0) > 0.001
        : dragAppliedRef.current;
      if (g.kind === 'endpoint' && !dragAppliedRef.current) {
        // Clicking an endpoint handle without dragging must not materialise explicit
        // endpoints as a phantom undo step: roll the transaction back.
        s.cancelTxn();
      } else {
        if (moved || dragAppliedRef.current) applyDrag(g, end, mods); // land exactly where the pointer was released
        s.commit();
      }
      setGuides({});
      // A click (no drag) on a table cell selects that cell for the inspector.
      if (g.kind === 'move' && !moved && !dragAppliedRef.current && pendingCellRef.current) {
        s.set({ tableCell: pendingCellRef.current });
      }
    }
    pendingCellRef.current = null;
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
      const def = findTool(g.tool);
      if (!def?.create) { setGesture(null); setTool('select'); return; }
      const endRaw = toPage(e);
      if (g.tool === 'line') {
        // Free-form line: from the drag start to the drag end, any angle and length.
        // Stored as a start point plus absolute end point (x2/y2); width/height follow.
        const clampPage = (v: number, max: number) => Math.min(max, Math.max(0, v));
        const sx = clampPage(snapV(g.x0, mods), pageW), sy = clampPage(snapV(g.y0, mods), pageH);
        const dragged = Math.abs(endRaw.x - g.x0) > 0.5 || Math.abs(endRaw.y - g.y0) > 0.5;
        const ex = dragged ? clampPage(snapV(Math.min(pageW, Math.max(0, endRaw.x)), mods), pageW) : Math.min(pageW, sx + 40);
        const ey = dragged ? clampPage(snapV(Math.min(pageH, Math.max(0, endRaw.y)), mods), pageH) : sy;
        const obj = def.create(newId());
        Object.assign(obj, {
          x: fromMm(sx, obj.unit), y: fromMm(sy, obj.unit),
          x2: fromMm(ex, obj.unit), y2: fromMm(ey, obj.unit),
          width: fromMm(Math.abs(ex - sx), obj.unit), height: fromMm(Math.abs(ey - sy), obj.unit),
        });
        if (doc.page.sides === 2 && side === 'back') (obj as LabelObject & { side?: string }).side = 'back';
        s.addObject(obj);
        setTool('select');
        dragAppliedRef.current = false;
        setGesture(null);
        return;
      }
      // Clamp to the label: a drag ending outside the page (pointer capture delivers it)
      // must not create an object hanging off the edge.
      const end = { x: Math.min(pageW, Math.max(0, endRaw.x)), y: Math.min(pageH, Math.max(0, endRaw.y)) };
      const dragX = Math.abs(end.x - g.x0) > 2, dragY = Math.abs(end.y - g.y0) > 2;
      const obj = def.create(newId());
      const x = snapV(Math.min(g.x0, end.x), mods), y = snapV(Math.min(g.y0, end.y), mods);
      // Snapping a short drag to a coarse grid must not give a zero-size (ungrabbable) object.
      // An axis that was not dragged keeps the tool's default size rather than collapsing.
      const size = (d: number) => Math.min(MAX_DIMENSION_MM, Math.max(snap && !mods.altKey ? grid : 0.5, snapV(d, mods)));
      Object.assign(obj, { x, y },
        dragX ? { width: size(Math.abs(end.x - g.x0)) } : {},
        dragY ? { height: size(Math.abs(end.y - g.y0)) } : {});
      // Click-to-create near an edge must keep the whole object on the label (like the
      // context-menu path), not hang a default-width object off the right/bottom edge.
      obj.x = fromMm(Math.min(Math.max(0, mmOf(obj.x, obj.unit)), Math.max(0, pageW - mmOf(obj.width, obj.unit))), obj.unit);
      obj.y = fromMm(Math.min(Math.max(0, mmOf(obj.y, obj.unit)), Math.max(0, pageH - mmOf(obj.height, obj.unit))), obj.unit);
      if (doc.page.sides === 2 && side === 'back') (obj as LabelObject & { side?: string }).side = 'back';
      s.addObject(obj);
      setTool('select');
    }
    dragAppliedRef.current = false;
    setGesture(null);
  };

  /** The browser took the pointer away (touch scroll, alt-tab): finish a drag so later edits stay undoable. */
  const onCancel = (e?: { pointerId?: number }) => {
    const g = gestureRef.current;
    if (!g || (e?.pointerId !== undefined && e.pointerId !== g.pid)) return;
    flushPending();
    cancelPending();
    setGuides({});
    if (g.kind === 'move' || g.kind === 'resize' || g.kind === 'rotate' || g.kind === 'endpoint') st().commit();
    pendingCellRef.current = null;
    setGesture(null);
  };

  useEffect(() => () => { cancelPending(); st().commit(); }, []);

  // Escape during a move/resize drag cancels the gesture (rolling back to the drag
  // start) instead of also clearing the selection in the global handler. Capture
  // phase so it is consumed before the designer's own Escape handling sees it.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      const g = gestureRef.current;
      if (!g) return;
      // Consume Escape for EVERY gesture kind: move/resize roll back the transaction;
      // create/marquee/pan simply end (nothing was committed yet — releasing the
      // pointer afterwards must not create/select).
      e.stopPropagation();
      e.preventDefault();
      cancelPending();
      setGuides({});
      if (g.kind === 'move' || g.kind === 'resize' || g.kind === 'rotate' || g.kind === 'endpoint') st().cancelTxn();
      pendingCellRef.current = null;
      dragAppliedRef.current = false;
      setGesture(null);
    };
    const onCancelEvent = () => {
      const g = gestureRef.current;
      if (!g || (g.kind !== 'move' && g.kind !== 'resize' && g.kind !== 'rotate' && g.kind !== 'endpoint')) return;
      cancelPending();
      setGuides({});
      st().cancelTxn();
      setGesture(null);
    };
    addEventListener('keydown', onKey, true);
    addEventListener('openlabel:cancel-gesture', onCancelEvent);
    return () => {
      removeEventListener('keydown', onKey, true);
      removeEventListener('openlabel:cancel-gesture', onCancelEvent);
    };
  }, []);

  // `autoFocus` maps to the HTML autofocus attribute, which browsers honour only once per
  // page: a popup opened later would not take the keyboard. Focus (and select) explicitly.
  useEffect(() => {
    if (!quickEdit) return;
    const el = document.querySelector<HTMLInputElement | HTMLTextAreaElement>('.quick-edit:not(.cell-edit) textarea, .quick-edit:not(.cell-edit) input');
    el?.focus(); el?.select();
  }, [quickEdit?.id]);
  useEffect(() => {
    if (!cellEdit) return;
    const el = document.querySelector<HTMLTextAreaElement>('.cell-edit textarea');
    el?.focus(); el?.select();
  }, [cellEdit?.id, cellEdit?.r, cellEdit?.c]);

  const openQuick = (o: LabelObject) => {
    if (o.type !== 'text' && o.type !== 'barcode') return;
    quickCancelRef.current = false;
    setQuickText(o.type === 'text' ? o.text : o.data);
    setQuickEdit({ id: o.id });
  };
  const commitQuick = () => {
    const id = quickEdit?.id;
    setQuickEdit(null);
    if (!id || quickCancelRef.current) return;
    const o = st().doc.objects.find((x) => x.id === id);
    if (o?.type === 'text') st().updateObject(id, { text: quickText });
    else if (o?.type === 'barcode') st().updateObject(id, { data: quickText });
  };
  const cancelQuick = () => { quickCancelRef.current = true; setQuickEdit(null); };

  const openCellEdit = (o: TableObject, r: number, c: number) => {
    cellCancelRef.current = false;
    st().set({ tableCell: { id: o.id, r, c } });
    setCellText(o.cells?.[r]?.[c] ?? '');
    setCellEdit({ id: o.id, r, c });
  };
  const commitCellEdit = () => {
    const ed = cellEdit;
    setCellEdit(null);
    if (!ed || cellCancelRef.current) return;
    const o = st().doc.objects.find((x) => x.id === ed.id);
    if (o?.type !== 'table') return;
    if ((o.cells?.[ed.r]?.[ed.c] ?? '') === cellText) return;
    const cells = (o.cells ?? []).map((row) => (Array.isArray(row) ? [...row] : []));
    const target = (cells[ed.r] ??= []);
    while (target.length < ed.c) target.push('');
    target[ed.c] = cellText;
    st().updateObject(o.id, { cells }, `cell:${o.id}:${ed.r}:${ed.c}`);
  };
  const cancelCellEdit = () => { cellCancelRef.current = true; setCellEdit(null); };

  /** The table cell under a screen point: the cell overlay there, else the table's own
   *  geometry (un-rotated about the box centre) when the overlay is not rendered. */
  const cellAtPoint = (o: TableObject, hitEl: HTMLElement, clientX: number, clientY: number): { r: number; c: number } | null => {
    for (const el of document.elementsFromPoint(clientX, clientY)) {
      const cellEl = (el as HTMLElement).closest?.('[data-cell]') as HTMLElement | null;
      if (cellEl && cellEl.closest('.hit') === hitEl) return { r: Number(cellEl.dataset.r), c: Number(cellEl.dataset.c) };
    }
    const box = hitEl.getBoundingClientRect();
    const w = mmOf(o.width, o.unit) * k, h = mmOf(o.height, o.unit) * k;
    if (!(w > 0) || !(h > 0)) return null;
    const th = (-(o.rotation ?? 0) * Math.PI) / 180;
    const dx = clientX - (box.left + box.width / 2), dy = clientY - (box.top + box.height / 2);
    const fx = (dx * Math.cos(th) - dy * Math.sin(th)) / w + 0.5;
    const fy = (dx * Math.sin(th) + dy * Math.cos(th)) / h + 0.5;
    if (fx < 0 || fx > 1 || fy < 0 || fy > 1) return null;
    const c = columnSpans(o).findIndex(([a, b]) => fx >= a && fx <= b);
    const r = rowSpans(o).findIndex(([a, b]) => fy >= a && fy <= b);
    return r >= 0 && c >= 0 ? { r, c } : null;
  };

  type CtxEv = { clientX: number; clientY: number; preventDefault: () => void; stopPropagation: () => void; target: EventTarget | null };
  const openObjectMenu = (e: CtxEv, o: LabelObject) => {
    e.preventDefault();
    e.stopPropagation();
    const s = st();
    if (!s.selected.includes(o.id)) s.select(o.id);
    const selIds = st().selected;
    const multi = selIds.length > 1;
    const selObjs = st().doc.objects.filter((x) => selIds.includes(x.id));
    const allLocked = selObjs.length > 0 && selObjs.every((x) => x.locked);
    const items: CtxMenuItem[] = [];
    if ((o.type === 'text' || o.type === 'barcode') && !o.locked) {
      items.push({ label: o.type === 'text' ? 'Edit text…' : 'Edit barcode data…', icon: o.type, onClick: () => openQuick(o) });
    }
    if (o.type === 'table' && !o.locked) {
      const hitEl = (e.target as HTMLElement | null)?.closest?.('.hit') as HTMLElement | null;
      const cell = hitEl ? cellAtPoint(o, hitEl, e.clientX, e.clientY) : null;
      if (cell) {
        items.push(
          { label: `Edit cell text (row ${cell.r + 1}, column ${cell.c + 1})…`, icon: 'text', onClick: () => openCellEdit(o, cell.r, cell.c) },
          { label: 'Format cell…', onClick: () => s.set({ tableCell: { id: o.id, r: cell.r, c: cell.c }, cellFormatOpen: true }) },
        );
      }
    }
    items.push(
      { label: 'Edit properties…', icon: 'design', onClick: () => s.set({ editorFor: o.id }) },
      { separator: true },
      { label: 'Duplicate', icon: 'copy', shortcut: 'Ctrl+D', disabled: !selIds.length, onClick: () => { s.select(selIds); s.duplicateSelected(); } },
      { label: 'Copy', shortcut: 'Ctrl+C', disabled: !selIds.length, onClick: () => { s.select(selIds); s.copy(); } },
      { separator: true },
      { label: 'Bring forward', icon: 'up', onClick: () => s.reorder(o.id, 'up') },
      { label: 'Send backward', icon: 'down', onClick: () => s.reorder(o.id, 'down') },
      { label: 'Bring to front', onClick: () => s.reorder(o.id, 'top') },
      { label: 'Send to back', onClick: () => s.reorder(o.id, 'bottom') },
    );
    if (multi) {
      items.push(
        { separator: true },
        { label: `Align ${selIds.length} objects: left`, onClick: () => { s.select(selIds); s.align('left'); } },
        { label: 'Align centre horizontally', onClick: () => { s.select(selIds); s.align('hcenter'); } },
        { label: 'Align right', onClick: () => { s.select(selIds); s.align('right'); } },
        { label: 'Align top', onClick: () => { s.select(selIds); s.align('top'); } },
        { label: 'Align centre vertically', onClick: () => { s.select(selIds); s.align('vcenter'); } },
        { label: 'Align bottom', onClick: () => { s.select(selIds); s.align('bottom'); } },
      );
    }
    items.push(
      { separator: true },
      { label: 'Rotate right 90°', icon: 'rotate', shortcut: ']', onClick: () => { s.select(selIds); rotateSelection(90); } },
      { label: 'Rotate left 90°', icon: 'rotate', shortcut: '[', onClick: () => { s.select(selIds); rotateSelection(-90); } },
      { label: 'Rotate right 15°', onClick: () => { s.select(selIds); rotateSelection(15); } },
      { label: 'Reset rotation', onClick: () => { s.select(selIds); rotateSelection(0); } },
      { separator: true },
      { label: o.locked ? 'Unlock' : 'Lock', icon: o.locked ? 'unlock' : 'lock', onClick: () => s.updateObject(o.id, { locked: !o.locked }) },
      {
        label: typeof o.visible === 'string' ? 'Visibility from “Show when” rule' : o.visible === false ? 'Show' : 'Hide',
        icon: o.visible === false ? 'eye' : 'eyeOff', disabled: typeof o.visible === 'string',
        onClick: () => s.updateObject(o.id, { visible: o.visible === false ? undefined : false }),
      },
      { separator: true },
      { label: multi ? `Delete ${selIds.length} objects` : 'Delete', icon: 'trash', shortcut: 'Del', danger: true, disabled: allLocked, onClick: () => { s.select(selIds); s.removeSelected(); } },
    );
    setCtxMenu({ x: e.clientX, y: e.clientY, items });
  };

  const zoomMenuItems = (): CtxMenuItem[] => [
    { label: 'Zoom in', shortcut: 'Ctrl+wheel', onClick: () => st().set({ zoom: clampZoom(zoom * 1.25) }) },
    { label: 'Zoom out', onClick: () => st().set({ zoom: clampZoom(zoom / 1.25) }) },
    { label: 'Actual size (100%)', onClick: () => st().set({ zoom: 1 }) },
    { label: 'Fit to window', icon: 'fit', onClick: fit },
  ];

  const addToolAt = (toolId: ToolId, p: Pt) => {
    const def = findTool(toolId);
    if (!def?.create) return;
    const obj = def.create(newId());
    const mods: Mods = { altKey: false, shiftKey: false };
    const wMm = mmOf(obj.width, obj.unit), hMm = mmOf(obj.height, obj.unit);
    const xMm = Math.min(Math.max(snapV(p.x, mods), 0), Math.max(0, pageW - wMm));
    const yMm = Math.min(Math.max(snapV(p.y, mods), 0), Math.max(0, pageH - hMm));
    Object.assign(obj, { x: fromMm(xMm, obj.unit), y: fromMm(yMm, obj.unit) });
    if (doc.page.sides === 2 && side === 'back') (obj as LabelObject & { side?: string }).side = 'back';
    st().addObject(obj);
    setTool('select');
  };

  const onPageContextMenu = (e: CtxEv) => {
    if ((e.target as HTMLElement | null)?.closest?.('.hit, .quick-edit')) return;
    e.preventDefault();
    const raw = toPage(e);
    const p = { x: Math.min(pageW, Math.max(0, raw.x)), y: Math.min(pageH, Math.max(0, raw.y)) };
    const s = st();
    setCtxMenu({
      x: e.clientX, y: e.clientY,
      items: [
        { label: 'Paste', shortcut: 'Ctrl+V', icon: 'copy', disabled: clipLen === 0, onClick: () => s.paste() },
        {
          label: 'Select all', shortcut: 'Ctrl+A',
          onClick: () => s.select(s.doc.objects.filter((o) => !o.locked && onSide(o, s.doc, side)).map((o) => o.id)),
        },
        { separator: true },
        { label: 'Add text here', icon: 'text', onClick: () => addToolAt('text', p) },
        { label: 'Add barcode here', icon: 'barcode', onClick: () => addToolAt('barcode', p) },
        { label: 'Add QR code here', icon: 'qr', onClick: () => addToolAt('qr', p) },
        { label: 'Add rectangle here', icon: 'rect', onClick: () => addToolAt('rect', p) },
        { label: 'Add image here', icon: 'image', onClick: () => addToolAt('image', p) },
        { label: 'Add table here', icon: 'table', onClick: () => addToolAt('table', p) },
        { separator: true },
        ...zoomMenuItems(),
      ],
    });
  };

  const rect = gesture && (gesture.kind === 'marquee' || gesture.kind === 'create') ? gesture : null;
  const single = selected.length === 1 ? doc.objects.find((o) => o.id === selected[0]) : undefined;
  // Compute each object's markup once per render and share it between the SVG and hit layers.
  const htmlById = new Map<string, string>();
  for (const o of drawn) htmlById.set(o.id, markupFor(o));
  const quickObj = quickEdit ? doc.objects.find((o) => o.id === quickEdit.id) : undefined;
  const quickW = quickObj ? Math.min(pageW * k, Math.max(252, mmOf(quickObj.width, quickObj.unit) * k)) : 0;
  const quickLeft = quickObj ? Math.min(Math.max(0, mmOf(quickObj.x, quickObj.unit) * k), Math.max(0, pageW * k - quickW)) : 0;
  // Place the popup just below the object (or above it near the bottom edge) instead of
  // exactly on its selection outline — on-outline reads as misaligned and the resize
  // handles/label poke out around the popup's edges.
  const quickTop = (() => {
    if (!quickObj) return 0;
    const objTop = mmOf(quickObj.y, quickObj.unit) * k;
    const objH = mmOf(quickObj.height, quickObj.unit) * k;
    const estH = 172;
    const pageHPx = pageH * k;
    if (objTop + objH + 8 + estH <= pageHPx + 8) return objTop + objH + 8;
    if (objTop - estH - 8 >= 0) return objTop - estH - 8;
    return Math.min(Math.max(0, objTop + 8), Math.max(0, pageHPx - estH));
  })();
  const cellObj = cellEdit ? doc.objects.find((o) => o.id === cellEdit.id) : undefined;
  const cellTop = (() => {
    if (!cellObj) return 0;
    const objTop = mmOf(cellObj.y, cellObj.unit) * k;
    const objH = mmOf(cellObj.height, cellObj.unit) * k;
    const estH = 150;
    const pageHPx = pageH * k;
    if (objTop + objH + 8 + estH <= pageHPx + 8) return objTop + objH + 8;
    if (objTop - estH - 8 >= 0) return objTop - estH - 8;
    return Math.min(Math.max(0, objTop + 8), Math.max(0, pageHPx - estH));
  })();
  const cellLeft = cellObj ? Math.min(Math.max(0, mmOf(cellObj.x, cellObj.unit) * k), Math.max(0, pageW * k - 272)) : 0;

  return (
    <>
      <div class={`canvas-scroll${spaceHeld ? ' space-pan' : ''}${gesture?.kind === 'pan' ? ' panning' : ''}`} ref={scrollRef}>
        <div class="canvas-stage" style={{ width: `${(pageW + mL + mR) * k + 120}px`, height: `${(pageH + mT + mB) * k + 120}px` }}>
          <div class="page-wrap">
            <Ruler length={pageW} k={k} axis="x" />
            <Ruler length={pageH} k={k} axis="y" />
            {/* Margin frame (single-label pages): the hatched strip around the design area is
                part of the page but unavailable for objects — placement clamps to the design area. */}
            {(mL > 0 || mR > 0 || mT > 0 || mB > 0) && (
              <>
                <div
                  class="page-margin-frame"
                  style={{ width: `${(pageW + mL + mR) * k}px`, height: `${(pageH + mT + mB) * k}px`, left: `${-mL * k}px`, top: `${-mT * k}px` }}
                  aria-hidden="true"
                />
                <div class="page-margin-caption" style={{ left: `${-mL * k}px`, top: `${(pageH + mB) * k + 3}px` }} aria-hidden="true">
                  ▨ margin — unavailable
                </div>
              </>
            )}
            <div
              ref={hostRef}
              class={`page${tool !== 'select' ? ' placing' : ''}`}
              style={{ width: `${pageW * k}px`, height: `${pageH * k}px`, '--grid': `${grid * k}px`, boxShadow: (mL > 0 || mR > 0 || mT > 0 || mB > 0) ? 'none' : undefined } as never}
              onPointerDown={onBackgroundDown as never}
              onDblClick={onPageDblClick as never}
              onPointerMove={onMove as never}
              onPointerUp={onUp as never}
              onPointerCancel={onCancel}
              onLostPointerCapture={onCancel}
              onContextMenu={onPageContextMenu as never}
            >
              <svg class="page-svg" viewBox={`0 0 ${pageW * PX_PER_MM} ${pageH * PX_PER_MM}`} width="100%" height="100%">
                <rect width="100%" height="100%" fill={bg} />
                {drawn.map((o) => <g key={o.id} dangerouslySetInnerHTML={{ __html: htmlById.get(o.id) ?? '' }} />)}
              </svg>
              {/* Corner arrow: this surface is the design area (page minus margins). */}
              <div class="page-origin-arrow" title="Design area — the page size minus its margins" aria-hidden="true" />
              {showGrid && grid * k >= 5 && <div class="grid-overlay" />}
              {drawn.filter((o) => own.has(o.id) && (markupFn ? (htmlById.get(o.id) ?? '') !== '' : isObjectVisible(o, ctx))).map((o) => {
                const sel = selectedSet.has(o.id);
                // Hollow shapes are only grabbable on their outline, so objects inside stay clickable.
                const hollow = o.type === 'shape' && (o.shape === 'line' || !o.fill || o.fill === 'none');
                const db = displayBoxMm(o);
                const isLine = o.type === 'shape' && o.shape === 'line';
                const ep = isLine ? lineEndpointsMm(o) : null;
                const colSpans = o.type === 'table' ? columnSpans(o) : null;
                const rowSpansT = o.type === 'table' ? rowSpans(o) : null;
                const activeCell = o.type === 'table' && selectedCell && selectedCell.id === o.id ? selectedCell : null;
                return (
                  <div
                    key={o.id}
                    class={`hit${sel ? ' selected' : ''}${o.locked ? ' locked' : ''}${hollow ? ' hollow' : ''}`}
                    style={{
                      left: `${db.x * k}px`, top: `${db.y * k}px`,
                      width: `${Math.max(1, db.w) * k}px`, height: `${Math.max(1, db.h) * k}px`,
                      transform: o.rotation ? `rotate(${o.rotation}deg)` : undefined,
                    }}
                    tabIndex={sel || (!selectedSet.size && o.id === drawn[0]?.id) ? 0 : -1}
                    role="button"
                    aria-label={`${o.name ?? o.type}${sel ? ', selected' : ''}${o.locked ? ', locked' : ''}`}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); st().select(o.id); }
                      else if (e.key === 'F10' && e.shiftKey) {
                        e.preventDefault(); e.stopPropagation();
                        const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
                        openObjectMenu({ clientX: r.left + r.width / 2, clientY: r.bottom, preventDefault: () => {}, stopPropagation: () => {}, target: e.currentTarget }, o);
                      }
                    }}
                    onPointerDown={(e) => onObjectDown(e as unknown as PointerEvent, o)}
                    onContextMenu={(e) => openObjectMenu(e as never, o)}
                    onDblClick={(e) => {
                      e.stopPropagation();
                      if (o.type === 'table' && !o.locked) {
                        // The press captured the pointer on this hit box (for a possible drag),
                        // so the browser retargets the dblclick to it, never to the cell overlay
                        // under the cursor: find the cell from the pointer position instead.
                        const cell = cellAtPoint(o, e.currentTarget as HTMLElement, e.clientX, e.clientY);
                        if (cell) { openCellEdit(o, cell.r, cell.c); return; }
                      }
                      if ((o.type === 'text' || o.type === 'barcode') && !o.locked) openQuick(o);
                      else st().set({ editorFor: o.id });
                    }}
                    onClick={(e) => e.stopPropagation()}
                    title={o.name ?? o.type}
                  >
                    {hollow && <><span class="edge e-t" /><span class="edge e-b" /><span class="edge e-l" /><span class="edge e-r" /></>}
                    {o.type === 'table' && sel && colSpans && rowSpansT && rowSpansT.map(([ry0, ry1], r) => colSpans.map(([cx0, cx1], c) => (
                      <span
                        key={`${r}-${c}`} data-cell="1" data-r={r} data-c={c}
                        class={`cell-hit${activeCell?.r === r && activeCell?.c === c ? ' active' : ''}`}
                        style={{ left: `${cx0 * 100}%`, top: `${ry0 * 100}%`, width: `${(cx1 - cx0) * 100}%`, height: `${(ry1 - ry0) * 100}%` }}
                        onPointerDown={() => { pendingCellRef.current = { id: o.id, r, c }; }}
                      />
                    )))}
                    {sel && quickEdit?.id !== o.id && <span class="hit-label">{o.name ?? o.type}</span>}
                    {sel && single?.id === o.id && !o.locked && ep && ((
                      <>
                        <span
                          class="handle endpoint-handle start" title="Drag to move the line start"
                          style={{ left: `${db.w > 0 ? ((ep.x1 - db.x) / db.w) * 100 : 50}%`, top: `${db.h > 0 ? ((ep.y1 - db.y) / db.h) * 100 : 50}%` }}
                          onPointerDown={(e) => onEndpointDown(e as unknown as PointerEvent, o as ShapeObject, 'start')}
                        />
                        <span
                          class="handle endpoint-handle end" title="Drag to move the line end"
                          style={{ left: `${db.w > 0 ? ((ep.x2 - db.x) / db.w) * 100 : 50}%`, top: `${db.h > 0 ? ((ep.y2 - db.y) / db.h) * 100 : 50}%` }}
                          onPointerDown={(e) => onEndpointDown(e as unknown as PointerEvent, o as ShapeObject, 'end')}
                        />
                      </>
                    ))}
                    {sel && quickEdit?.id !== o.id && single?.id === o.id && !o.locked && !isLine && (['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'] as Handle[]).map((h) => (
                      <span key={h} class={`handle h-${h}`} onPointerDown={(e) => onHandleDown(e as unknown as PointerEvent, o, h)} />
                    ))}
                    {sel && single?.id === o.id && !o.locked && (
                      <span class="rotate-handle" title="Drag to rotate (Shift: 15° steps)" onPointerDown={(e) => onRotateDown(e as unknown as PointerEvent, o)}>↻</span>
                    )}
                  </div>
                );
              })}
              {rect && rect.kind === 'create' && rect.tool === 'line' && (
                <svg class="line-preview" viewBox={`0 0 ${pageW * PX_PER_MM} ${pageH * PX_PER_MM}`} preserveAspectRatio="none" aria-hidden="true">
                  <line x1={rect.x0 * PX_PER_MM} y1={rect.y0 * PX_PER_MM} x2={rect.x1 * PX_PER_MM} y2={rect.y1 * PX_PER_MM} stroke="#4f46e5" stroke-width={Math.max(1.5, 4 / zoom)} stroke-dasharray="6 4" />
                </svg>
              )}
              {rect && !(rect.kind === 'create' && rect.tool === 'line') && (
                <div class={rect.kind === 'create' ? 'marquee create' : 'marquee'} style={{
                  left: `${Math.min(rect.x0, rect.x1) * k}px`, top: `${Math.min(rect.y0, rect.y1) * k}px`,
                  width: `${Math.abs(rect.x1 - rect.x0) * k}px`, height: `${Math.abs(rect.y1 - rect.y0) * k}px`,
                }} />
              )}
              {guides.x !== undefined && <div class="guide guide-x" style={{ left: `${guides.x * k}px` }} aria-hidden="true" />}
              {guides.y !== undefined && <div class="guide guide-y" style={{ top: `${guides.y * k}px` }} aria-hidden="true" />}
              {quickObj && (quickObj.type === 'text' || quickObj.type === 'barcode') && (
                <div
                  class="quick-edit" style={{ left: `${quickLeft}px`, top: `${quickTop}px`, width: `${quickW}px` }}
                  onPointerDown={(e) => e.stopPropagation()} onDblClick={(e) => e.stopPropagation()}
                >
                  <span class="quick-edit-label">{quickObj.name ?? quickObj.type}</span>
                  {quickObj.type === 'text' ? (
                    <textarea
                      rows={3} value={quickText} aria-label="Text content" autoFocus
                      onFocus={(e) => (e.currentTarget as HTMLTextAreaElement).select()}
                      onInput={(e) => setQuickText((e.target as HTMLTextAreaElement).value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Escape') cancelQuick();
                        else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) commitQuick();
                      }}
                      onBlur={commitQuick}
                    />
                  ) : (
                    <input
                      value={quickText} aria-label="Barcode data" spellcheck={false} autoFocus
                      onFocus={(e) => (e.currentTarget as HTMLInputElement).select()}
                      onInput={(e) => setQuickText((e.target as HTMLInputElement).value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Escape') cancelQuick();
                        else if (e.key === 'Enter') commitQuick();
                      }}
                      onBlur={commitQuick}
                    />
                  )}
                  <span class="quick-edit-hint">{quickObj.type === 'text' ? 'Ctrl+Enter commits · Esc cancels' : 'Enter commits · Esc cancels'}</span>
                  <div class="quick-edit-actions">
                    <button type="button" class="btn small" onMouseDown={(e) => e.preventDefault()} onClick={cancelQuick}>Cancel</button>
                    <button type="button" class="btn small" onMouseDown={(e) => e.preventDefault()} onClick={() => { const id = quickObj.id; commitQuick(); st().set({ editorFor: id }); }}>Properties…</button>
                    <button type="button" class="btn small primary" onMouseDown={(e) => e.preventDefault()} onClick={commitQuick}>Done</button>
                  </div>
                </div>
              )}
            </div>
              {cellObj && cellObj.type === 'table' && cellEdit && (
                <div
                  class="quick-edit cell-edit" style={{ left: `${cellLeft}px`, top: `${cellTop}px`, width: `min(272px, ${Math.max(180, pageW * k)}px)` }}
                  onPointerDown={(e) => e.stopPropagation()} onDblClick={(e) => e.stopPropagation()}
                >
                  <span class="quick-edit-label">{cellObj.name ?? 'Table'} — row {cellEdit.r + 1}, column {cellEdit.c + 1}</span>
                  <textarea
                    rows={2} value={cellText} aria-label="Cell text" autoFocus
                    onFocus={(e) => (e.currentTarget as HTMLTextAreaElement).select()}
                    onInput={(e) => setCellText((e.target as HTMLTextAreaElement).value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Escape') cancelCellEdit();
                      else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) commitCellEdit();
                    }}
                    onBlur={commitCellEdit}
                  />
                  <span class="quick-edit-hint">Ctrl+Enter commits · Esc cancels</span>
                  <div class="quick-edit-actions">
                    <button type="button" class="btn small" onMouseDown={(e) => e.preventDefault()} onClick={cancelCellEdit}>Cancel</button>
                    <button type="button" class="btn small" onMouseDown={(e) => e.preventDefault()} onClick={() => { commitCellEdit(); st().set({ cellFormatOpen: true }); }}>Format cell…</button>
                    <button type="button" class="btn small primary" onMouseDown={(e) => e.preventDefault()} onClick={commitCellEdit}>Done</button>
                  </div>
                </div>
              )}
          </div>
        </div>
      </div>
      {doc.objects.length === 0 && (
        <div class="canvas-hint" aria-hidden="true">Pick a tool on the left, then click or drag on the label to place it.</div>
      )}
      <div
        class="zoom-pill" aria-label="Zoom"
        onContextMenu={(e) => { e.preventDefault(); setCtxMenu({ x: e.clientX, y: e.clientY, items: zoomMenuItems() }); }}
      >
        <IconButton icon="minus" label="Zoom out" onClick={() => st().set({ zoom: clampZoom(zoom / 1.25) })} />
        <button class="zoom-label" onClick={() => st().set({ zoom: 1 })} title="Actual size">{Math.round(zoom * 100)}%</button>
        <IconButton icon="plus" label="Zoom in" onClick={() => st().set({ zoom: clampZoom(zoom * 1.25) })} />
        <IconButton icon="fit" label="Fit to window" onClick={fit} />
      </div>
      {ctxMenu && <ContextMenu x={ctxMenu.x} y={ctxMenu.y} items={ctxMenu.items} onClose={() => setCtxMenu(null)} />}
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
