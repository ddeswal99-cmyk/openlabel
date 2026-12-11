import bwipjs from 'bwip-js';
import type {
  BarcodeFit, BarcodeObject, ImageObject, LabelDocument, LabelObject,
  RenderOptions, ShapeObject, SymbolObject, TableObject, TextObject,
} from './types.js';
import { SHAPE_PRESETS, getSymbol } from './shapes.js';
import { interpolate, titleCase, type InterpolateContext } from './interpolate.js';
import { mmToPx, normalizeDpi, sheetGrid, toMm } from './units.js';
import { isbnToEan13, resolveSymbology } from './symbologies.js';
import { applyInvert, parseColor } from './colors.js';
import { contextFor, effectiveObjects, expandBarcodeCaption, isObjectVisible } from './templates.js';
import { getObjectType, loadedPluginVersion, pluginIdOf, type ObjectRenderEnv } from './registry.js';
import { columnSpans, resolveTableCell, rowSpans } from './table.js';
import { canvasFontFamily } from './printer-fonts.js';

// Strip XML-1.0-invalid characters (controls except tab/LF/CR, U+FFFE/U+FFFF, lone
// surrogates): one in a record value would make the whole SVG unparseable downstream
// (resvg refuses PNG/PDF rasterisation). Printer languages hex-escape controls
// faithfully instead — this stripping is SVG-only, on purpose.
const esc = (s: string): string => String(s ?? '')
  .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&apos;');

/** Emoji families named explicitly so colour-emoji glyphs fall back to a colour font
 * where the renderer supports one (browsers do; server resvg/CBDT may still drop them). */
const EMOJI_FONT_FALLBACK = `, 'Noto Color Emoji', 'Apple Color Emoji', 'Segoe UI Emoji', sans-serif`;

const num = (n: number): string => String(Math.round(n * 1000) / 1000);

interface Box { x: number; y: number; w: number; h: number }

/** Render scale helpers: lengths in mm or points to output pixels. */
interface Scale { dpi: number; mm: (v: number) => number; pt: (v: number) => number }

function scale(dpi: number): Scale {
  const d = normalizeDpi(dpi);
  return { dpi: d, mm: (v) => (v * d) / 25.4, pt: (v) => (v * d) / 72 };
}

function box(o: LabelObject, dpi: number): Box {
  return {
    x: mmToPx(toMm(o.x, o.unit), dpi),
    y: mmToPx(toMm(o.y, o.unit), dpi),
    w: Math.max(0, mmToPx(toMm(o.width, o.unit), dpi)),
    h: Math.max(0, mmToPx(toMm(o.height, o.unit), dpi)),
  };
}

const graphemeSegmenter = typeof Intl !== 'undefined' && 'Segmenter' in Intl ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : undefined;
export const graphemeCount = (s: string): number => (graphemeSegmenter ? [...graphemeSegmenter.segment(s)].length : [...s].length);

function rotation(o: LabelObject, b: Box): string {
  const deg = o.rotation ?? 0;
  if (!deg) return '';
  return ` transform="rotate(${num(deg)} ${num(b.x + b.w / 2)} ${num(b.y + b.h / 2)})"`;
}

function transformText(s: string, mode: TextObject['transform']): string {
  switch (mode) {
    case 'upper': return s.toUpperCase();
    case 'lower': return s.toLowerCase();
    case 'title': return titleCase(s);
    case 'sentence': return s.charAt(0).toUpperCase() + s.slice(1).toLowerCase();
    default: return s;
  }
}

/** Approximate glyph advance for sans fonts (0.55 em average). */
const GLYPH = 0.55;

function wrapLines(text: string, maxWidthPx: number, fontSizePx: number, charSpacingPx = 0): string[] {
  const out: string[] = [];
  const advance = Math.max(1, fontSizePx * GLYPH + charSpacingPx);
  const maxChars = Math.max(1, Math.floor(maxWidthPx / advance));
  for (const paragraph of text.split(/\r\n|\r|\n/)) {
    if (paragraph === '') { out.push(''); continue; }
    let line = '';
    for (const word of paragraph.split(/\s+/)) {
      const candidate = line ? `${line} ${word}` : word;
      if (graphemeCount(candidate) > maxChars && line) { out.push(line); line = word; }
      else line = candidate;
    }
    out.push(line);
  }
  return out;
}

function fitsBox(lines: string[], sizePx: number, lineHeight: number, b: Box, charSpacingPx = 0): boolean {
  const maxLen = Math.max(1, ...lines.map((l) => graphemeCount(l)));
  return maxLen * (sizePx * GLYPH + charSpacingPx) <= b.w + 0.5 && lines.length * sizePx * lineHeight <= b.h + 0.5;
}

function textNode(o: TextObject, b: Box, s: Scale, ctx: InterpolateContext, pageInvert: boolean): string {
  const raw = transformText(interpolate(o.text ?? '', ctx), o.transform);
  const align = o.align ?? 'left';
  const anchor = align === 'center' ? 'middle' : align === 'right' ? 'end' : 'start';
  const x = anchor === 'start' ? b.x : anchor === 'end' ? b.x + b.w : b.x + b.w / 2;
  const fill = applyInvert(o.color, pageInvert !== !!o.invert);
  const lineHeight = o.lineHeight ?? 1.2;
  const charPx = s.pt(Math.max(0, Number.isFinite(o.charSpacing) ? (o.charSpacing as number) : 0));
  const split = (size: number) => (o.wrap ? wrapLines(raw, b.w, size, charPx) : raw.split(/\r\n|\r|\n/));

  let sizePx = Math.max(0.01, s.pt(Number.isFinite(o.fontSize) ? (o.fontSize as number) : 10));
  let lines = split(sizePx);
  if (o.shrinkToFit && !fitsBox(lines, sizePx, lineHeight, b, charPx)) {
    // Binary search the largest size that fits: ~8 iterations instead of up to 200.
    // (lo is clamped to hi: a minFontSize above fontSize must not grow the text.)
    let lo = Math.min(s.pt(o.minFontSize ?? 4), sizePx), hi = sizePx;
    for (let i = 0; i < 10 && hi - lo > 0.25; i++) {
      const mid = (lo + hi) / 2;
      if (fitsBox(split(mid), mid, lineHeight, b, charPx)) lo = mid; else hi = mid;
    }
    sizePx = lo;
    lines = split(sizePx);
  }

  const lh = sizePx * lineHeight;
  const span = (lines.length - 1) * lh;
  const va = o.verticalAlign ?? 'middle';
  const y0 = va === 'top' ? b.y + sizePx * 0.8
    : va === 'bottom' ? b.y + b.h - sizePx * 0.2 - span
      : b.y + b.h / 2 + sizePx * 0.35 - span / 2;
  const spans = lines.map((line, i) =>
    `<tspan x="${num(x)}" y="${num(y0 + i * lh)}">${esc(line)}</tspan>`).join('');
  const attrs = [
    `fill="${fill}"`, `font-family="${esc(o.fontFamily ? canvasFontFamily(o.fontFamily) + EMOJI_FONT_FALLBACK : `Arial, Helvetica${EMOJI_FONT_FALLBACK}`)}"`,
    `font-size="${num(sizePx)}"`, `font-weight="${o.bold ? 700 : 400}"`,
    o.italic ? 'font-style="italic"' : '', `text-anchor="${anchor}"`,
    o.underline ? 'text-decoration="underline"' : '',
    o.charSpacing ? `letter-spacing="${num(s.pt(o.charSpacing))}"` : '',
  ].filter(Boolean).join(' ');
  return `<text ${attrs}>${spans}</text>`;
}

// --- barcode cache -------------------------------------------------------------
interface CachedBarcode { viewBox: string; inner: string }
const BARCODE_CACHE = new Map<string, CachedBarcode | Error>();
const BARCODE_CACHE_LIMIT = 512;

function encodeBarcode(opts: Record<string, unknown>): CachedBarcode {
  const key = JSON.stringify(opts);
  const hit = BARCODE_CACHE.get(key);
  if (hit) {
    BARCODE_CACHE.delete(key);
    BARCODE_CACHE.set(key, hit); // refresh LRU position
    if (hit instanceof Error) throw hit;
    return hit;
  }
  let value: CachedBarcode | Error;
  try {
    const svg = bwipjs.toSVG(opts as never);
    value = {
      viewBox: /viewBox="([^"]+)"/.exec(svg)?.[1] ?? '0 0 100 100',
      inner: svg.replace(/^<svg[^>]*>/, '').replace(/<\/svg>\s*$/, ''),
    };
  } catch (e) {
    value = e instanceof Error ? e : new Error(String(e));
  }
  BARCODE_CACHE.set(key, value);
  if (BARCODE_CACHE.size > BARCODE_CACHE_LIMIT) BARCODE_CACHE.delete(BARCODE_CACHE.keys().next().value!);
  if (value instanceof Error) throw value;
  return value;
}

export function clearBarcodeCache(): void { BARCODE_CACHE.clear(); }

/**
 * The module grid of a 2D symbol exactly as the canvas encodes it (same bwip options),
 * row-major, 1 = dark — for printing a symbol as a whole-dot bitmap when the printer's
 * native magnification cannot reach the designed size. Undefined for linear symbols or
 * unencodable data.
 */
export function barcodeMatrix(o: BarcodeObject, data: string): { cols: number; rows: number; cells: Uint8Array } | undefined {
  if (resolveSymbology(o.symbology).family !== '2d') return undefined;
  try {
    const raw = (bwipjs as unknown as { raw(opts: Record<string, unknown>): Array<{ pixs?: number[]; pixx?: number; pixy?: number }> }).raw(barcodeOptions(o, data));
    const r = raw?.[0];
    if (!r?.pixs || !r.pixx || !r.pixy || r.pixs.length !== r.pixx * r.pixy) return undefined;
    return { cols: r.pixx, rows: r.pixy, cells: Uint8Array.from(r.pixs, (v) => (v ? 1 : 0)) };
  } catch {
    return undefined;
  }
}

function barcodeOptions(o: BarcodeObject, data: string): Record<string, unknown> {
  const sym = resolveSymbology(o.symbology);
  // bwip rejects textsize >= 25 even when the human-readable text is off, which would
  // break the canvas (and block printing) for a perfectly valid barcode.
  const fontSize = Number.isFinite(o.fontSize) ? Math.min(24, Math.max(1, o.fontSize as number)) : 8;
  let bcid = sym.bwip;
  let text = data;
  if (sym.bwip === 'isbn') {
    // bwip's isbn needs dashes; undashed scanner/database values are normal.
    const ean = isbnToEan13(data);
    if (ean) { bcid = 'ean13'; text = ean; }
  }
  const opts: Record<string, unknown> = {
    bcid,
    text,
    scale: sym.family === '2d' ? 4 : 2,
    includetext: !!o.humanReadable,
    textsize: fontSize,
    textfont: o.fontFamily ?? 'Helvetica',
  };
  if (sym.family === 'linear') opts.height = 10;
  if (o.errorCorrection && sym.family === '2d') opts.eclevel = o.errorCorrection;
  return opts;
}

/**
 * Visible barcodes whose data cannot be encoded (empty data is not an error: it prints nothing).
 * Print paths use this to fail the job instead of shipping a label with a red error box.
 */
export function barcodeErrors(doc: LabelDocument, options: RenderOptions = {}): string[] {
  const ctx = contextFor(doc, options);
  const errors: string[] = [];
  for (const o of effectiveObjects(doc, ctx, options.side)) {
    if (o.type !== 'barcode' || !isObjectVisible(o, ctx)) continue;
    const data = interpolate(o.data, ctx);
    if (!data) continue;
    if (!data.trim()) { errors.push(`Barcode '${o.name ?? o.id}' data is blank`); continue; }
    try { encodeBarcode(barcodeOptions(o, data)); }
    catch (e) { errors.push(`Barcode '${o.name ?? o.id}' cannot encode "${data}": ${e instanceof Error ? e.message : e}`); }
  }
  return errors;
}

const viewBoxSize = (vb: string): [number, number] => {
  const [, , w, h] = vb.split(/[\s,]+/).map(Number);
  return [w ?? 0, h ?? 0];
};

/**
 * Geometry of each visible linear barcode as the designer draws it, keyed by object id,
 * for the printer-language generators (`RenderOptions.barcodeFits`): they scale native
 * barcodes like the canvas does ("meet" fit inside the object box) instead of using a fixed
 * module width and the full box height.
 */
/** bwip symbologies whose modules are 2*scale viewBox units wide (all others: 1*scale). */
const BWIP_PITCH2 = new Set(['qrcode', 'microqrcode', 'gs1qrcode', 'swissqrcode', 'datamatrix', 'datamatrixrectangular', 'azteccode']);

export function barcodeFits(doc: LabelDocument, options: RenderOptions = {}): Record<string, BarcodeFit> {
  const ctx = contextFor(doc, options);
  const out: Record<string, BarcodeFit> = {};
  for (const o of effectiveObjects(doc, ctx, options.side)) {
    if (o.type !== 'barcode' || !isObjectVisible(o, ctx)) continue;
    // Linear fits drive native module sizing; 2D fits (qr/datamatrix/aztec) drive module magnification.
    const family = resolveSymbology(o.symbology).family;
    if (family !== 'linear' && family !== '2d') continue;
    const data = interpolate(o.data, ctx);
    if (!data.trim()) continue;
    try {
      const opts = barcodeOptions(o, data);
      const [viewWidth, viewHeight] = viewBoxSize(encodeBarcode(opts).viewBox);
      const [barsWidth, barsHeight] = viewBoxSize(encodeBarcode({ ...opts, includetext: false }).viewBox);
      const scale = Number(opts.scale) || 1;
      if (viewWidth > 0 && viewHeight > 0 && barsWidth > 0 && barsHeight > 0) {
        // bwip renders QR-family/Data Matrix/Aztec modules at 2*scale viewBox units (measured
        // pitch: scale 4 -> 8 units/module), while PDF417/Code39/etc. use 1*scale. Dividing by
        // `scale` alone doubles the module count for those, which halved every native 2D
        // magnification (printed QR/DM/Aztec at half the canvas size).
        const sym = resolveSymbology(o.symbology);
        const pitchFactor = sym.family === '2d' && BWIP_PITCH2.has(sym.bwip) ? 2 : 1;
        const matrix = sym.family === '2d' ? barcodeMatrix(o, data) : undefined;
        // The encoded grid is ground truth for the module count (covers GS1/HIBC variants too).
        const modules = matrix ? matrix.cols : Math.round(barsWidth / (scale * pitchFactor));
        out[o.id] = { modules, viewWidth, viewHeight, barsWidth, barsHeight, ...(matrix ? { matrix } : {}) };
      }
    } catch { /* unencodable: barcodeErrors refuses the job */ }
  }
  return out;
}

function barcodeNode(o: BarcodeObject, b: Box, ctx: InterpolateContext, pageInvert: boolean, placeholders = false, printDpi = 203): string {
  const data = interpolate(o.data, ctx);
  const sym = resolveSymbology(o.symbology);
  if (!data.trim()) {
    // No data yet: a quiet placeholder while designing, nothing at all when printing/exporting.
    if (!placeholders) return '';
    const fs = Math.max(8, Math.min(14, b.h / 4));
    return `<rect x="${num(b.x)}" y="${num(b.y)}" width="${num(b.w)}" height="${num(b.h)}" fill="none" stroke="#8a93a3" stroke-width="1" stroke-dasharray="4 3"/>`
      + `<text x="${num(b.x + b.w / 2)}" y="${num(b.y + b.h / 2 + fs * 0.35)}" font-size="${num(fs)}" font-family="sans-serif" fill="#8a93a3" text-anchor="middle">${esc(sym.label)}: ${esc(o.data || 'no data')}</text>`;
  }
  const color = applyInvert(o.color, pageInvert !== !!o.invert);
  let code: CachedBarcode;
  try {
    const opts = barcodeOptions(o, data);
    code = encodeBarcode(opts);
  } catch (e) {
    const msg = esc(String(e instanceof Error ? e.message : e));
    return `<rect x="${num(b.x)}" y="${num(b.y)}" width="${num(b.w)}" height="${num(b.h)}" fill="none" stroke="#e5484d"/><text x="${num(b.x + 2)}" y="${num(b.y + 12)}" fill="#e5484d" font-size="10">${msg}</text>`;
  }
  const body = color !== '#000000' ? code.inner.replace(/#000000/gi, color) : code.inner;
  const bg = o.backgroundColor && o.backgroundColor !== 'transparent'
    ? `<rect x="${num(b.x)}" y="${num(b.y)}" width="${num(b.w)}" height="${num(b.h)}" fill="${esc(o.backgroundColor)}"/>` : '';
  if (o.stretch && sym.family === 'linear') {
    const stretched = stretchedLinearNode(o, b, data, color, printDpi);
    if (stretched) return bg + stretched;
  }
  // quietZone (mm): expand the viewBox by the margin (in viewBox units) so the bars
  // keep a clear zone inside the object box instead of touching its edges.
  let viewBox = code.viewBox;
  if (o.quietZone && o.quietZone > 0) {
    const [vx, vy, vw, vh] = code.viewBox.split(/[\s,]+/).map(Number) as [number, number, number, number];
    const boxMm = Math.max(0.01, toMm(o.width, o.unit));
    const q = (o.quietZone / boxMm) * (vw || 100);
    viewBox = `${num((vx || 0) - q)} ${num((vy || 0) - q)} ${num((vw || 100) + 2 * q)} ${num((vh || 100) + 2 * q)}`;
  }
  return `${bg}<svg x="${num(b.x)}" y="${num(b.y)}" width="${num(b.w)}" height="${num(b.h)}" viewBox="${viewBox}" preserveAspectRatio="xMidYMid meet">${body}</svg>`;
}

/**
 * A stretched linear barcode, previewed exactly as the printers produce it: the X dimension
 * is the widest whole number of printer dots (at the page's target dpi) whose bars fit the
 * box width, so widening the box widens bars and spaces together in dot steps; the bars
 * take the full height above an optional human-readable line drawn at the object's font
 * size (it is not stretched). Mirrors printer-languages linearPlacement's stretch branch.
 */
function stretchedLinearNode(o: BarcodeObject, b: Box, data: string, color: string, printDpi: number): string | undefined {
  let bars: CachedBarcode;
  try { bars = encodeBarcode({ ...barcodeOptions(o, data), includetext: false }); } catch { return undefined; }
  const [vx, vy, vw, vh] = bars.viewBox.split(/[\s,]+/).map(Number) as [number, number, number, number];
  const scaleOpt = 2; // barcodeOptions' linear scale: one module = 2 viewBox units
  const modules = Math.round((vw || 0) / scaleOpt);
  const boxMm = toMm(o.width, o.unit);
  if (!(modules > 0) || !(boxMm > 0)) return undefined;
  const pxPerMm = b.w / boxMm;
  const dpi = normalizeDpi(printDpi, 203);
  const qMm = o.quietZone && o.quietZone > 0 ? o.quietZone : 0;
  const availDots = Math.max(0, Math.round(((boxMm - 2 * qMm) / 25.4) * dpi));
  const module = Math.max(1, Math.min(10, Math.floor(availDots / modules)));
  const barsW = ((modules * module) / dpi) * 25.4 * pxPerMm;
  const fontPx = (((o.fontSize ?? 8) * 25.4) / 72) * pxPerMm;
  const band = o.humanReadable ? fontPx * 1.25 : 0;
  const barsH = Math.max(1, b.h - band);
  const bx = b.x + (b.w - barsW) / 2;
  const body = color !== '#000000' ? bars.inner.replace(/#000000/gi, color) : bars.inner;
  const svg = `<svg x="${num(bx)}" y="${num(b.y)}" width="${num(barsW)}" height="${num(barsH)}" viewBox="${num(vx || 0)} ${num(vy || 0)} ${num(vw)} ${num(vh)}" preserveAspectRatio="none">${body}</svg>`;
  if (!o.humanReadable) return svg;
  const family = esc(canvasFontFamily(o.fontFamily ?? 'Arial'));
  return svg + `<text x="${num(b.x + b.w / 2)}" y="${num(b.y + b.h - fontPx * 0.18)}" font-size="${num(fontPx)}" font-family="${family}" fill="${esc(color)}" text-anchor="middle">${esc(data)}</text>`;
}

function dash(style: ShapeObject['lineStyle'], sw: number): string {
  const u = Math.max(sw, 1);
  if (style === 'dash') return ` stroke-dasharray="${num(u * 4)} ${num(u * 3)}"`;
  if (style === 'dot') return ` stroke-dasharray="${num(u)} ${num(u * 2)}"`;
  if (style === 'dashdot') return ` stroke-dasharray="${num(u * 5)} ${num(u * 2)} ${num(u)} ${num(u * 2)}"`;
  return '';
}

function shapeNode(o: ShapeObject, b: Box, s: Scale, pageInvert: boolean): string {
  const invert = pageInvert !== !!o.invert;
  const fill = o.fill === undefined || o.fill === 'none' ? 'none' : applyInvert(o.fill, invert, '#ffffff');
  const stroke = o.stroke === 'none' ? 'none' : applyInvert(o.stroke, invert);
  // strokeWidth and radius are millimetres, consistent with ZPL and the inspector.
  const sw = s.mm(o.strokeWidth ?? 0.3);
  const extra = `${dash(o.lineStyle, sw)}${o.lineCap ? ` stroke-linecap="${esc(o.lineCap)}"` : ''}${o.opacity !== undefined ? ` opacity="${num(o.opacity)}"` : ''}`;
  const paint = `fill="${fill}" stroke="${stroke}" stroke-width="${num(sw)}"${extra}`;
  switch (o.shape) {
    case 'rect':
      return `<rect x="${num(b.x)}" y="${num(b.y)}" width="${num(b.w)}" height="${num(b.h)}" rx="${num(Math.max(0, s.mm(o.radius ?? 0)))}" ${paint}/>`;
    case 'ellipse':
      return `<ellipse cx="${num(b.x + b.w / 2)}" cy="${num(b.y + b.h / 2)}" rx="${num(b.w / 2)}" ry="${num(b.h / 2)}" ${paint}/>`;
    case 'triangle':
      return `<polygon points="${num(b.x + b.w / 2)},${num(b.y)} ${num(b.x + b.w)},${num(b.y + b.h)} ${num(b.x)},${num(b.y + b.h)}" ${paint}/>`;
    case 'polygon': {
      const pts = (o.points ?? [[0, 0], [1, 0], [1, 1], [0, 1]])
        .map(([px, py]) => `${num(b.x + px * b.w)},${num(b.y + py * b.h)}`).join(' ');
      return `<polygon points="${pts}" ${paint}/>`;
    }
    case 'line': {
      let x1 = b.x, y1 = b.y;
      let x2 = o.x2 !== undefined ? mmToPx(toMm(o.x2, o.unit), s.dpi) : b.x + b.w;
      let y2 = o.y2 !== undefined ? mmToPx(toMm(o.y2, o.unit), s.dpi) : b.y + b.h;
      // A thin box is a straight horizontal/vertical rule through its centre.
      if (o.x2 === undefined && o.y2 === undefined) {
        const thin = Math.max(sw * 3, s.mm(1.5));
        if (b.h <= thin) { y1 = y2 = b.y + b.h / 2; }
        else if (b.w <= thin) { x1 = x2 = b.x + b.w / 2; }
      }
      return `<line x1="${num(x1)}" y1="${num(y1)}" x2="${num(x2)}" y2="${num(y2)}" stroke="${stroke}" stroke-width="${num(sw)}"${extra}/>`;
    }
    default: {
      const preset = SHAPE_PRESETS[o.shape];
      if (!preset) return '';
      const pts = preset.map(([px, py]) => `${num(b.x + px * b.w)},${num(b.y + py * b.h)}`).join(' ');
      return `<polygon points="${pts}" ${paint}/>`;
    }
  }
}

function symbolNode(o: SymbolObject, b: Box, s: Scale, pageInvert: boolean, ctx?: InterpolateContext): string {
  const def = getSymbol(ctx ? interpolate(o.symbol ?? '', ctx) : o.symbol);
  if (!def) return `<rect x="${num(b.x)}" y="${num(b.y)}" width="${num(b.w)}" height="${num(b.h)}" fill="none" stroke="#e5484d" stroke-dasharray="3 2"/>`;
  const ink = applyInvert(o.color, pageInvert !== !!o.invert);
  const paint = o.fill ?? def.solid
    ? `fill="${ink}" stroke="${ink}" stroke-width="0.6"`
    : `fill="none" stroke="${ink}" stroke-width="${num(((o.strokeWidth ?? 0.4) * 24) / Math.max(1, Math.min(b.w, b.h) / s.mm(1)))}"`;
  return `<svg x="${num(b.x)}" y="${num(b.y)}" width="${num(b.w)}" height="${num(b.h)}" viewBox="0 0 24 24" preserveAspectRatio="xMidYMid meet"><path d="${def.d}" ${paint} stroke-linecap="round" stroke-linejoin="round"/></svg>`;
}

function imageFilterDef(o: ImageObject, id: string): { def: string; ref: string } {
  const f = o.filters;
  if (!f) return { def: '', ref: '' };
  const prims: string[] = [];
  if (f.brightness !== undefined || f.contrast !== undefined) {
    // out = c*in + b + 0.5*(1-c): contrast pivots around mid-grey, brightness offsets.
    const c = f.contrast ?? 1;
    const icept = ((f.brightness ?? 0) + 0.5 * (1 - c)).toFixed(4);
    const fn = (ch: string) => `<feFunc${ch} type="linear" slope="${num(c)}" intercept="${icept}"/>`;
    prims.push(`<feComponentTransfer>${fn('R')}${fn('G')}${fn('B')}</feComponentTransfer>`);
  }
  if (f.saturation !== undefined) prims.push(`<feColorMatrix type="saturate" values="${num(f.saturation)}"/>`);
  if (f.hue) prims.push(`<feColorMatrix type="hueRotate" values="${num(f.hue)}"/>`);
  if (f.grayscale) prims.push('<feColorMatrix type="saturate" values="0"/>');
  if (f.blur) prims.push(`<feGaussianBlur stdDeviation="${num(f.blur)}"/>`);
  if (!prims.length) return { def: '', ref: '' };
  return { def: `<filter id="${id}" x="-5%" y="-5%" width="110%" height="110%">${prims.join('')}</filter>`, ref: ` filter="url(#${id})"` };
}

function imageNode(o: ImageObject, b: Box, ctx: InterpolateContext, defs: string[]): string {
  const src = interpolate(o.src, ctx);
  if (!src) return '';
  const fit = o.fit ?? 'contain';
  const f = imageFilterDef(o, `f-${o.id.replace(/[^\w-]/g, '')}`);
  if (f.def) defs.push(f.def);
  const par = fit === 'fill' ? 'none' : fit === 'cover' ? 'xMidYMid slice' : 'xMidYMid meet';
  return `<image href="${esc(src)}" x="${num(b.x)}" y="${num(b.y)}" width="${num(b.w)}" height="${num(b.h)}" preserveAspectRatio="${par}"${o.opacity !== undefined ? ` opacity="${num(o.opacity)}"` : ''}${f.ref}/>`;
}

/** Black or white, whichever reads better on the given background. */
function contrastText(bg: string): string {
  const c = parseColor(bg, { r: 255, g: 255, b: 255 });
  return 0.299 * c.r + 0.587 * c.g + 0.114 * c.b > 140 ? '#000000' : '#ffffff';
}

function tableNode(o: TableObject, b: Box, s: Scale, ctx: InterpolateContext, pageInvert: boolean): string {
  // Column widths / row heights are relative weights (see table.ts); repeated rows keep the
  // last template row's height and continue below the box, as before.
  const cols = columnSpans(o);
  const rows = rowSpans(o);
  const templateRow = o.rows - 1;
  // A repeating table draws the last template row once per record.
  const repeat = o.repeat === 'records' && ctx.records?.length ? ctx.records.slice(0, o.maxRows ?? 200) : null;
  const totalRows = repeat ? templateRow + repeat.length : o.rows;
  const lastRowH = rows[templateRow] ? (rows[templateRow]![1] - rows[templateRow]![0]) * b.h : b.h / Math.max(1, o.rows);
  const invert = pageInvert !== !!o.invert;
  const border = applyInvert(o.border, invert);
  const bw = s.mm(o.borderWidth ?? 0.2);
  const out: string[] = [];
  const rowY = (r: number): [number, number] => {
    if (r < rows.length) return [b.y + rows[r]![0] * b.h, (rows[r]![1] - rows[r]![0]) * b.h];
    const y = b.y + b.h + (r - rows.length) * lastRowH;
    return [y, lastRowH];
  };
  for (let r = 0; r < totalRows; r++) {
    const rowCtx: InterpolateContext = repeat && r >= templateRow
      ? { ...ctx, record: { ...(ctx.defaults ?? {}), ...repeat[r - templateRow]! }, index: r - templateRow }
      : ctx;
    const source = repeat && r >= templateRow ? templateRow : r;
    const [y, ch] = rowY(r);
    for (let c = 0; c < o.columns; c++) {
      const cell = resolveTableCell(o, source, c);
      const x = b.x + cols[c]![0] * b.w;
      const cw = (cols[c]![1] - cols[c]![0]) * b.w;
      const fill = cell.fill ? applyInvert(cell.fill, invert) : 'none';
      out.push(`<rect x="${num(x)}" y="${num(y)}" width="${num(cw)}" height="${num(ch)}" fill="${fill}" stroke="${border}" stroke-width="${num(bw)}"/>`);
      const value = interpolate(o.cells?.[source]?.[c] ?? '', rowCtx);
      if (!value) continue;
      const fs = s.pt(cell.fontSize);
      const pad = s.mm(cell.padding ?? o.padding ?? 1);
      const textColor = cell.color ? applyInvert(cell.color, invert)
        : fill !== 'none' ? contrastText(fill) : applyInvert(o.color, invert);
      const anchor = cell.align === 'center' ? 'middle' : cell.align === 'right' ? 'end' : 'start';
      const tx = anchor === 'middle' ? x + cw / 2 : anchor === 'end' ? x + cw - pad : x + pad;
      const lines = value.split(/\r\n|\r|\n/);
      const lh = fs * 1.2;
      const span = (lines.length - 1) * lh;
      const ty = cell.verticalAlign === 'top' ? y + pad + fs * 0.8
        : cell.verticalAlign === 'bottom' ? y + ch - pad - span
          : y + ch / 2 + fs * 0.35 - span / 2;
      const tspans = lines.map((line, i) => `<tspan x="${num(tx)}" y="${num(ty + i * lh)}">${esc(line)}</tspan>`).join('');
      out.push(`<text font-size="${num(fs)}" font-family="${esc(canvasFontFamily(cell.fontFamily) + EMOJI_FONT_FALLBACK)}" fill="${textColor}" font-weight="${cell.bold ? 700 : 400}"${cell.italic ? ' font-style="italic"' : ''} text-anchor="${anchor}">${tspans}</text>`);
    }
  }
  return out.join('');
}

/** Dashed outline with a short caption (one or two lines): a plugin object this runtime cannot draw. */
function placeholderNode(b: Box, s: Scale, caption: string | [string, string], error = false): string {
  const lines = (Array.isArray(caption) ? caption : [caption]).filter(Boolean);
  const longest = Math.max(8, ...lines.map((l) => l.length));
  // Fit the longest line to the box (≈0.55 em per glyph), between 5 px and 9 pt.
  const fs = Math.max(5, Math.min(s.pt(9), (b.h * 0.8) / (lines.length * 1.25), (b.w * 0.92) / (longest * 0.55)));
  const color = error ? '#e5484d' : '#6f7180';
  const top = b.y + b.h / 2 - ((lines.length - 1) * fs * 1.25) / 2 + fs * 0.35;
  return `<rect x="${num(b.x)}" y="${num(b.y)}" width="${num(b.w)}" height="${num(b.h)}" fill="${error ? 'rgb(229 72 77 / 6%)' : 'rgb(139 141 152 / 8%)'}" stroke="${color}" stroke-width="${num(Math.max(1, s.mm(0.2)))}" stroke-dasharray="4 3"/>`
    + lines.map((l, i) => `<text x="${num(b.x + b.w / 2)}" y="${num(top + i * fs * 1.25)}" font-size="${num(fs)}" font-family="Arial" text-anchor="middle" fill="${color}"${i === 0 && lines.length > 1 ? ' font-weight="700"' : ''}>${esc(l)}</text>`).join('');
}

/** A plugin object: its registered renderer, or a placeholder when the plugin is missing or fails. */
function pluginNode(o: LabelObject, b: Box, s: Scale, ctx: InterpolateContext, pageInvert: boolean, placeholders: boolean): string {
  const t = getObjectType(o.type);
  if (!t?.renderer) {
    // Not drawable here: the designer shows what is missing; printing refuses it (unknownObjectTypes).
    if (!placeholders) return '';
    const plugin = pluginIdOf(o.type);
    const caption: [string, string] = plugin
      ? (loadedPluginVersion(plugin) ? [t?.label ?? o.type, 'plugin code not loaded'] : ['Needs plugin', plugin])
      : ['Unknown object type', o.type];
    return placeholderNode(b, s, caption);
  }
  const invert = pageInvert !== !!o.invert;
  const env: ObjectRenderEnv = {
    box: { ...b }, dpi: s.dpi, mm: s.mm, pt: s.pt, num, esc: (v) => esc(String(v ?? '')),
    text: (v) => interpolate(typeof v === 'string' ? v : String(v ?? ''), ctx),
    ink: (color, fallback) => applyInvert(color, invert, fallback),
  };
  try {
    const out = t.renderer.render(o as LabelObject & Record<string, unknown>, env);
    return typeof out === 'string' ? out : '';
  } catch (e) {
    // A failing plugin must not break the whole label; the error shows on the object.
    return placeholderNode(b, s, [`${t.label}: render failed`, String((e as Error)?.message ?? '').slice(0, 60)], true);
  }
}

function objectNode(o: LabelObject, s: Scale, ctx: InterpolateContext, pageInvert: boolean, defs: string[], placeholders = false, printDpi = 203): string {
  const b = box(o, s.dpi);
  let body: string;
  switch (o.type) {
    case 'text': body = textNode(o, b, s, ctx, pageInvert); break;
    case 'barcode': body = barcodeNode(o, b, ctx, pageInvert, placeholders, printDpi); break;
    case 'shape': body = shapeNode(o, b, s, pageInvert); break;
    case 'image': body = imageNode(o, b, ctx, defs); break;
    case 'table': body = tableNode(o, b, s, ctx, pageInvert); break;
    case 'symbol': body = symbolNode(o, b, s, pageInvert, ctx); break;
    default: body = pluginNode(o, b, s, ctx, pageInvert, placeholders);
  }
  return `<g id="${esc(o.id)}"${rotation(o, b)}>${body}</g>`;
}

/**
 * Markup for a single object (defs inlined), or '' when hidden for this record.
 * Lets interactive editors re-render only the objects that changed.
 */
export function renderObjectMarkup(doc: LabelDocument, o: LabelObject, ctx: InterpolateContext, dpi = 96, placeholders = true): string {
  if (!isObjectVisible(o, ctx)) return '';
  const defs: string[] = [];
  // A 2D code's human-readable caption draws as its own text object (see effectiveObjects).
  const g = expandBarcodeCaption(o).map((part) => objectNode(part, scale(dpi), ctx, !!doc.page.invert, defs, placeholders, doc.page.printer?.dpi)).join('');
  return defs.length ? `<defs>${defs.join('')}</defs>${g}` : g;
}

/** Markup of one label cell, objects only (no background). */
export function renderLabelContent(doc: LabelDocument, options: RenderOptions = {}): { defs: string; body: string } {
  const s = scale(options.dpi ?? 96);
  const ctx = contextFor(doc, options);
  const pageInvert = !!doc.page.invert;
  const defs: string[] = [];
  const body = effectiveObjects(doc, ctx, options.side)
    .filter((o) => isObjectVisible(o, ctx))
    .map((o) => objectNode(o, s, ctx, pageInvert, defs, false, doc.page.printer?.dpi))
    .join('\n');
  return { defs: defs.join(''), body };
}

export function renderSVG(doc: LabelDocument, options: RenderOptions = {}): string {
  const dpi = normalizeDpi(options.dpi, 96);
  const g = sheetGrid(doc.page, options.single);
  const px = (mm: number) => mmToPx(mm, dpi);
  const cellW = px(g.cellW), cellH = px(g.cellH), cols = g.cols, rows = g.rows;
  const gapX = px(g.gapX), gapY = px(g.gapY), mL = px(g.left), mT = px(g.top);
  const width = px(g.width);
  const height = px(g.height);
  const pageBg = doc.page.background ?? '#ffffff';
  const parsedBg = parseColor(pageBg);
  const bgIsWhite = (parsedBg.r === 255 && parsedBg.g === 255 && parsedBg.b === 255) || pageBg.trim().toLowerCase() === 'white';
  const bg = doc.page.invert
    ? (pageBg && !bgIsWhite ? esc(pageBg) : '#000000')
    : esc(pageBg);

  const { defs, body } = renderLabelContent(doc, options);
  let content: string;
  if (cols * rows === 1) {
    content = `${defs ? `<defs>${defs}</defs>` : ''}${mL || mT ? `<g transform="translate(${num(mL)} ${num(mT)})">${body}</g>` : body}`;
  } else {
    // Encode the label once and stamp it into every cell.
    const uses: string[] = [];
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) uses.push(`<use href="#ol-cell" x="${num(mL + c * (cellW + gapX))}" y="${num(mT + r * (cellH + gapY))}"/>`);
    }
    content = `<defs>${defs}<g id="ol-cell">${body}</g></defs>${uses.join('')}`;
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${num(width)}" height="${num(height)}" viewBox="0 0 ${num(width)} ${num(height)}"><rect width="100%" height="100%" fill="${bg}"/>${content}</svg>`;
}

/** Physical size (mm) of the whole sheet including columns, rows and gaps. */
export function sheetSizeMM(doc: LabelDocument, single = false): { width: number; height: number } {
  const g = sheetGrid(doc.page, single);
  return { width: g.width, height: g.height };
}
