/**
 * Native printer-language generators. Command references:
 *   ZPL II  — Zebra Programming Guide (^BC, ^BQ, ^BX, ^B7, ^BR, ^FB, ^FH, ^PQ, ^LR)
 *   EPL2    — Zebra EPL2 Programming Guide (A, B, b, X, LO, P, R)
 *   TSPL/2  — TSC TSPL/TSPL2 Programming Manual (TEXT, BARCODE, QRCODE, DMATRIX, BOX, BAR, REVERSE,
 *             CODABLOCK); `tspl2` is the modern variant (Code 39 "39S"/"39" split, native CODABLOCK F)
 *
 * Multi-up sheets and page margins are laid out exactly like the SVG/PDF renderer: one label
 * cell is stamped once per column/row at its sheet position, and the media is the whole sheet.
 * Tables are drawn natively in all three languages. Images, symbols and shapes a language
 * cannot draw are rasterised by the caller into `options.bitmaps` (`^GFA` for ZPL, `GW` for
 * EPL, `BITMAP` for TSPL). EPL/TSPL strings are byte-strings: text is UTF-8 byte-encoded and
 * bitmap payloads are raw bytes mapped to latin1 code points — send them with `printerBytes`.
 */
import type { BarcodeObject, LabelDocument, LabelObject, RenderOptions } from './types.js';
import { interpolate, type InterpolateContext } from './interpolate.js';
import { mediaSensing, normalizeCopies, normalizeDpi, sheetGrid, toMm } from './units.js';
import { isKnownSymbology, resolveSymbology } from './symbologies.js';
import { getAi } from './gs1.js';
import { getObjectType, isBuiltinObjectType, isKnownObjectType, loadedPluginVersion, missingPlugins, pluginIdOf, pluginName } from './registry.js';
import { getSymbol } from './shapes.js';
import { contextFor, effectiveObjects, isObjectVisible } from './templates.js';
import { bitmapToEplGW, bitmapToTsplBitmap, bitmapToZplGF } from './encoders.js';

/** Objects no printer language can draw natively; rasterised to bitmaps by the caller. */
export function needsBitmap(o: LabelObject): boolean {
  if (o.type === 'image' || o.type === 'symbol') return true;
  if (o.type === 'shape') return !['rect', 'ellipse', 'line'].includes(o.shape);
  return false;
}

/**
 * Whether `format` needs object `o` rasterised: on top of the universally-bitmapped objects,
 * EPL has no ellipse or rounded-rectangle command, and TSPL's ELLIPSE draws an outline only.
 */
export function needsBitmapFor(o: LabelObject, format: 'zpl' | 'epl' | 'tspl' | 'tspl2'): boolean {
  if (needsBitmap(o)) return true;
  // Plugin objects print as bitmaps only where the plugin says so; elsewhere they are refused.
  if (!isBuiltinObjectType(o.type)) return getObjectType(o.type)?.print[format] === 'bitmap';
  // A rotated table cannot be drawn cell-by-cell rotated; rasterise it like other rotated graphics.
  if (o.type === 'table' && ((o.rotation ?? 0) % 360 + 360) % 360 !== 0) return true;
  // TSPL/TSPL2 has no native command that encodes bracketed GS1 AI data with the required
  // FNC1 separators: BARCODE "EAN128" would encode the "(...)" literally. Rasterise GS1-128
  // and SSCC-18 (the documented native path needs `!` control codes, which collide with data).
  if (o.type === 'barcode' && (format === 'tspl' || format === 'tspl2')) {
    const bwip = resolveSymbology(o.symbology).bwip;
    if (bwip === 'gs1-128' || bwip === 'sscc18') return true;
  }
  if (o.type !== 'shape') return false;
  if (format === 'epl') return o.shape === 'ellipse' || (o.shape === 'rect' && (o.radius ?? 0) > 0);
  if (format === 'tspl' || format === 'tspl2') return o.shape === 'ellipse' && !!o.fill && o.fill !== 'none';
  return false;
}

/**
 * Cache key for rasterising `o` once and reusing its bitmap across records of a batch
 * (server `buildBitmaps`, browser exporter), or undefined when the bitmap can depend on
 * the record: any `{…}` interpolation in a string value (data/text/rules/visibility), or a
 * table repeating rows per record. The key fingerprints the whole object (id + dpi +
 * format + content hash), so same-id objects with different content never collide.
 */
export function bitmapCacheKey(o: LabelObject, dpi: number, format: 'zpl' | 'epl' | 'tspl' | 'tspl2'): string | undefined {
  // A plugin renderer may read record fields through env.text() in ways the object
  // itself does not show, so its bitmaps are never shared across records.
  if (pluginIdOf(o.type)) return undefined;
  if (o.type === 'table' && o.repeat === 'records') return undefined;
  const hasInterpolation = (v: unknown): boolean =>
    typeof v === 'string' ? /\{[^{}\n]+\}/.test(v)
      : Array.isArray(v) ? v.some(hasInterpolation)
        : !!v && typeof v === 'object' ? Object.values(v).some(hasInterpolation) : false;
  if (hasInterpolation(o)) return undefined;
  const s = JSON.stringify(o);
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = (((h << 5) + h) + s.charCodeAt(i)) >>> 0;
  return `${o.id}@${dpi}:${format}#${s.length}.${h.toString(36)}`;
}

/**
 * Visible objects a printer language cannot reproduce faithfully (they would be dropped or drawn
 * differently). `bitmapsSupported` means the caller rasterises the objects `needsBitmapFor`
 * flags for this format (the Node layer in `render`/`renderBatch`, the browser exporter) — the
 * default, since both pipelines now do.
 */
export const OBJECT_TYPES = ['text', 'barcode', 'shape', 'image', 'table', 'symbol'];

/**
 * Why this runtime cannot draw object `o`, or undefined when it can. Plugin objects and plugin
 * symbols whose plugin is not loaded name the plugin (and the version range the document
 * recorded in `requires`).
 */
export function undrawableReason(o: LabelObject, doc?: LabelDocument): string | undefined {
  const name = o.name ?? o.id;
  const needs = (id: string, what: string) => {
    const range = doc?.requires?.[id];
    const v = loadedPluginVersion(id);
    if (v) return `${name} (${what}) is not available: plugin ${pluginName(id)} ${v} is loaded but did not provide it`;
    return `${name} (${what}) needs plugin ${id}${range && range !== '*' ? ` ${range}` : ''}, which is not installed or enabled`;
  };
  if (!isKnownObjectType(o.type)) {
    const plugin = pluginIdOf(o.type);
    return plugin ? needs(plugin, `object type '${o.type}'`) : `${name} (unknown object type '${o.type}')`;
  }
  if (o.type === 'symbol') {
    const symbolId = (o as { symbol?: unknown }).symbol;
    if (typeof symbolId === 'string' && symbolId && !getSymbol(symbolId)) {
      const plugin = pluginIdOf(symbolId);
      return plugin ? needs(plugin, `symbol '${symbolId}'`) : `${name} (unknown symbol '${symbolId}')`;
    }
  }
  return undefined;
}

/** Document-level plugin problems (missing or wrong version) not already named per-object. */
function missingPluginReasons(doc: LabelDocument, already: string[]): string[] {
  return missingPlugins(doc).filter((m) => !already.some((r) => r.includes(m.id))).map((m) => m.reason);
}

/**
 * Visible plugin objects/symbols this runtime cannot draw because their plugin is missing.
 * Exports refuse these (a built-in unknown type keeps its old behaviour: drawn blank, lint warns).
 */
export function missingPluginObjects(doc: LabelDocument, options: RenderOptions = {}): string[] {
  const reasons = prepare(doc, options).objects
    .filter((o) => pluginIdOf(o.type) || (o.type === 'symbol' && pluginIdOf(o.symbol)))
    .map((o) => undrawableReason(o, doc)).filter((r): r is string => !!r);
  return [...reasons, ...missingPluginReasons(doc, reasons)];
}

/** Visible objects this app cannot draw (unknown types, or plugin content whose plugin is missing). */
export function unknownObjectTypes(doc: LabelDocument, options: RenderOptions = {}): string[] {
  const reasons = prepare(doc, options).objects.map((o) => undrawableReason(o, doc)).filter((r): r is string => !!r);
  return [...reasons, ...missingPluginReasons(doc, reasons)];
}

/** BWIPP symbologies with no native command in each printer language (they must never fall back to Code 128). */
const UNSUPPORTED_SYMBOLOGIES: Record<'zpl' | 'epl' | 'tspl' | 'tspl2', Set<string>> = {
  zpl: new Set(['code32', 'issn', 'matrix2of5', 'telepen', 'pharmacode', 'pzn', 'hibccode128', 'pdf417compact', 'microqrcode', 'gs1qrcode', 'swissqrcode', 'hibcdatamatrix', 'codeone', 'dotcode', 'hanxin', 'ultracode', 'royalmail', 'kix', 'japanpost', 'postnet', 'onecode', 'auspost']),
  epl: new Set(['code32', 'code11', 'ean14', 'isbn', 'issn', 'sscc18', 'industrial2of5', 'matrix2of5', 'plessey', 'telepen', 'pharmacode', 'pzn', 'hibccode128', 'databaromni', 'databarlimited', 'databarexpanded', 'databarstacked', 'pdf417compact', 'micropdf417', 'code49', 'codablockf', 'microqrcode', 'gs1qrcode', 'swissqrcode', 'datamatrixrectangular', 'gs1datamatrix', 'hibcdatamatrix', 'codeone', 'dotcode', 'hanxin', 'ultracode', 'royalmail', 'kix', 'japanpost', 'postnet', 'onecode', 'auspost']),
  tspl: new Set(['code32', 'isbn', 'issn', 'matrix2of5', 'pharmacode', 'pzn', 'hibccode128', 'databaromni', 'databarlimited', 'databarexpanded', 'databarstacked', 'pdf417compact', 'micropdf417', 'codablockf', 'microqrcode', 'gs1qrcode', 'swissqrcode', 'hibcdatamatrix', 'codeone', 'dotcode', 'hanxin', 'ultracode', 'royalmail', 'kix', 'japanpost', 'onecode', 'auspost']),
  // TSPL2 = the TSPL set plus the modern commands the current manual documents for TSPL2
  // firmware (V6.89 EZ+): CODABLOCK F is native. GS1 DataBar stays refused in both: the
  // manual's RSS command takes a composite `primary|additional` payload whose exact form
  // for a plain GTIN is not documented well enough to emit unverified.
  tspl2: new Set(['code32', 'isbn', 'issn', 'matrix2of5', 'pharmacode', 'pzn', 'hibccode128', 'databaromni', 'databarlimited', 'databarexpanded', 'databarstacked', 'pdf417compact', 'micropdf417', 'microqrcode', 'gs1qrcode', 'swissqrcode', 'hibcdatamatrix', 'codeone', 'dotcode', 'hanxin', 'ultracode', 'royalmail', 'kix', 'japanpost', 'onecode', 'auspost']),
};

/** Standard Code 39 data charset: digits, capitals, space and - . $ / + % (anything else needs full ASCII). */
const CODE39_STANDARD_DATA = /^[0-9A-Z .$\/+%-]*$/;

export function printerLanguageGaps(doc: LabelDocument, format: 'zpl' | 'epl' | 'tspl' | 'tspl2', options: RenderOptions & { bitmaps?: unknown } = {}, bitmapsSupported = true): string[] {
  const { ctx, objects } = prepare(doc, options);
  const gaps: string[] = [];
  for (const o of objects) {
    const name = `'${o.name ?? o.id}'`;
    if (!isKnownObjectType(o.type)) gaps.push(`${name} has unknown object type '${o.type}' and is not drawn`);
    else if (!isBuiltinObjectType(o.type)) {
      const t = getObjectType(o.type)!;
      const mode = t.print[format] ?? 'refuse';
      if (mode === 'refuse') gaps.push(`${name} (${t.label} from ${t.pluginName}) cannot be printed as ${format.toUpperCase()}; the plugin does not support it`);
      else if (mode === 'native') gaps.push(`${name} (${t.label}) asks for native ${format.toUpperCase()} output, which this OpenLabel does not support for plugin objects yet; the plugin can use bitmap`);
    }
    if (o.type === 'barcode') {
      const s = resolveSymbology(o.symbology);
      const rot = ((o.rotation ?? 0) % 360 + 360) % 360;
      if (!isKnownSymbology(o.symbology)) {
        // Otherwise the generators silently fall back to Code 128 for a symbology that does not exist.
        gaps.push(`${name} has unknown symbology '${o.symbology}'`);
      } else if (UNSUPPORTED_SYMBOLOGIES[format].has(s.bwip) || (format === 'zpl' && s.bwip === 'isbn' && interpolate(o.data, ctx).replace(/\D/g, '').length !== 13)) {
        gaps.push(`${name} (${s.label}) has no native ${format.toUpperCase()} command`);
      } else if ((format === 'tspl' || format === 'tspl2') && s.bwip === 'code39' && !CODE39_STANDARD_DATA.test(interpolate(o.data, ctx))) {
        gaps.push(`${name} (${s.label}) data has characters outside standard Code 39, which ${format.toUpperCase()} cannot encode`);
      } else if (format === 'tspl' && s.bwip === 'code39ext' && !CODE39_STANDARD_DATA.test(interpolate(o.data, ctx))) {
        // Manual: TSPL BARCODE "39" is standard Code 39 only; full ASCII is TSPL2's "39".
        gaps.push(`${name} (${s.label}) full-ASCII data has no native TSPL command ("39" is standard Code 39; use TSPL2)`);
      } else if (s.gs1 && format === 'zpl' && interpolate(o.data, ctx).includes('>8')) {
        gaps.push(`${name} data contains ">8", which ZPL reads as a GS1 separator — the element string would be corrupted`);
      } else if (s.gs1 && (format === 'tspl' || format === 'tspl2') && interpolate(o.data, ctx).includes('~1')) {
        gaps.push(`${name} data contains "~1", which ${format.toUpperCase()} reads as a GS1 separator — the element string would be corrupted`);
      } else if (rot !== 0 && format === 'epl' && ['qrcode', 'datamatrix', 'pdf417', 'azteccode', 'maxicode'].includes(s.bwip)) {
        gaps.push(`${name} (${s.label}) rotation is not supported by EPL 2D barcode commands`);
      } else if (rot !== 0 && (format === 'tspl' || format === 'tspl2') && s.bwip === 'maxicode') {
        gaps.push(`${name} (${s.label}) rotation is not supported by ${format.toUpperCase()} MAXICODE`);
      }
    }
    if (o.type === 'text' && format === 'epl') {
      // EPL's A command anchors text at its top-left; there is no justification or
      // word-wrap command, so aligned/wrapped text would print in the wrong place.
      if ((o.align ?? 'left') !== 'left') gaps.push(`${name} (text alignment) cannot be reproduced by EPL; use PDF or PNG`);
      else if (o.wrap) gaps.push(`${name} (wrapped text) cannot be reproduced by EPL; use PDF or PNG`);
    }
    if (o.type === 'shape' && o.shape === 'line') {
      const r = ((o.rotation ?? 0) % 360 + 360) % 360;
      if ((r === 90 || r === 270) && Math.min(o.width, o.height) > (o.strokeWidth ?? 0.3)) {
        gaps.push(`${name} (rotated diagonal line) cannot be drawn in ${format.toUpperCase()}`);
      }
    }
    if (needsBitmapFor(o, format) && !bitmapsSupported) gaps.push(`${name} (${o.type}${o.type === 'shape' ? ` ${o.shape}` : ''}) needs a bitmap, which ${format.toUpperCase()} output does not include`);
    if (typeof o.rotation === 'number' && o.rotation % 90 !== 0) gaps.push(`${name} has rotation ${o.rotation}°; ${format.toUpperCase()} supports only multiples of 90°`);
  }
  return gaps;
}

const dots = (mm: number, dpi: number) => Math.max(0, Math.round((mm / 25.4) * dpi));
/** Box after a cardinal rotation about its centre: 90°/270° swap width and height. */
function rotBox(o: LabelObject, x: number, y: number, w: number, h: number): [number, number, number, number] {
  const r = ((o.rotation ?? 0) % 360 + 360) % 360;
  return r === 90 || r === 270 ? [x + Math.round((w - h) / 2), y + Math.round((h - w) / 2), h, w] : [x, y, w, h];
}

const geo = (o: LabelObject, dpi: number) => ({
  x: dots(toMm(o.x, o.unit), dpi), y: dots(toMm(o.y, o.unit), dpi),
  w: dots(toMm(o.width, o.unit), dpi), h: dots(toMm(o.height, o.unit), dpi),
});

/**
 * Native linear-barcode placement matching the designer: the canvas scales the encoded
 * barcode to fit the object box with its aspect kept ("meet", centred), so the native
 * module width follows the box width and the bar height follows the fitted drawing — not
 * the full box height. The module is a whole number of dots and never makes the bars
 * wider than the box. Without a fit (direct generator calls) the old fixed sizing is kept.
 * Offsets apply at 0° only; rotated barcodes keep their anchor.
 */
function linearPlacement(
  o: BarcodeObject, options: RenderOptions, x: number, y: number, w: number, h: number,
  fallbackModule: number, textH: number, maxModule = 10,
): { x: number; y: number; module: number; barH: number } {
  const fit = options.barcodeFits?.[o.id];
  if (!fit || fit.modules <= 0) return { x, y, module: fallbackModule, barH: Math.max(10, h - textH) };
  const k = Math.min(w / fit.viewWidth, h / fit.viewHeight); // dots per viewBox unit
  const ideal = (k * fit.barsWidth) / fit.modules;
  const module = Math.max(1, Math.min(maxModule, Math.round(ideal), Math.floor(w / fit.modules)));
  const barH = Math.max(10, Math.round(fit.barsHeight * k));
  const rot = ((o.rotation ?? 0) % 360 + 360) % 360;
  if (rot !== 0) return { x, y, module, barH };
  return {
    x: x + Math.max(0, Math.round((w - fit.modules * module) / 2)),
    y: y + Math.max(0, Math.round((h - fit.viewHeight * k) / 2)),
    module, barH,
  };
}

/** Top-left for a rasterised object: cardinal rotations keep the box centre, swapping w/h at 90°/270°. */
function bitmapAt(o: LabelObject, x: number, y: number, w: number, h: number): [number, number] {
  const [bx, by] = rotBox(o, x, y, w, h);
  return [bx, by];
}

/** Control characters have no portable representation on a label printer and can be read as commands. */
const stripControl = (s: string) => s.replace(/\t/g, ' ').replace(/[\x00-\x1f\x7f]/g, '');

interface SheetLayout {
  /** Top-left corner of each label cell in dots (margins included). */
  offsets: { dx: number; dy: number }[];
  width: number;
  height: number;
  cols: number;
  rows: number;
}

/** Sheet geometry, matching renderSVG/sheetSizeMM. `single` prints one label cell only. */
function layout(doc: LabelDocument, dpi: number, single?: boolean): SheetLayout {
  const g = sheetGrid(doc.page, single);
  const cellW = dots(g.cellW, dpi), cellH = dots(g.cellH, dpi);
  const { cols, rows } = g;
  const gapX = dots(g.gapX, dpi), gapY = dots(g.gapY, dpi);
  const mL = dots(g.left, dpi), mT = dots(g.top, dpi), mR = dots(g.right, dpi), mB = dots(g.bottom, dpi);
  const offsets: { dx: number; dy: number }[] = [];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) offsets.push({ dx: mL + c * (cellW + gapX), dy: mT + r * (cellH + gapY) });
  }
  return { offsets, width: mL + mR + cols * cellW + (cols - 1) * gapX, height: mT + mB + rows * cellH + (rows - 1) * gapY, cols, rows };
}

function prepare(doc: LabelDocument, options: RenderOptions): { ctx: InterpolateContext; objects: LabelObject[]; sheet: SheetLayout } {
  const ctx = contextFor(doc, options);
  return {
    ctx,
    objects: effectiveObjects(doc, ctx, options.side).filter((o) => isObjectVisible(o, ctx)),
    sheet: layout(doc, normalizeDpi(options.dpi, 203), options.single),
  };
}

/** GS1 "(01)123(10)ABC" → AI/value pairs without brackets. */
function gs1Parts(data: string): string[] {
  return [...data.matchAll(/\((\d{2,4})\)([^(]*)/g)].map((m) => `${m[1]}${m[2]}`);
}

/**
 * EPL "1E" (UCC/EAN-128) payload: the AI brackets are dropped and the manual's ASCII 06
 * delimiter is inserted after each variable-length element string that is followed by
 * another element string (per GS1, and "Use ASCII 06 to delimit variable length fields").
 */
function gs1EplPayload(data: string): string {
  const parts = [...data.matchAll(/\((\d{2,4})\)([^(]*)/g)];
  if (!parts.length) return data;
  return parts.map((m, i) => {
    const def = getAi(m[1]!)?.length;
    const variable = def === undefined; // unknown AIs are treated as variable (a spare separator is harmless)
    const last = i === parts.length - 1;
    return `${m[1]}${m[2]}${variable && !last ? '\x06' : ''}`;
  }).join('');
}

// ---------------------------------------------------------------- ZPL ----------

/** ^FH hex-escape: keeps ^ ~ _ \ and control bytes from breaking the field or the stream. */
const zplText = (s: string, ind = '_') => s.replace(/[\^~_\\\x00-\x1f\x7f]/g, (c) => `${ind}${c.charCodeAt(0).toString(16).padStart(2, '0')}`);
const zplRot = (deg = 0) => ({ 90: 'R', 180: 'I', 270: 'B' } as Record<number, string>)[((deg % 360) + 360) % 360] ?? 'N';

function zplBarcode(o: BarcodeObject, x: number, y: number, w: number, h: number, data: string, module: number, barHeight?: number): string[] {
  const s = resolveSymbology(o.symbology);
  const r = zplRot(o.rotation);
  const hr = o.humanReadable ? 'Y' : 'N';
  const textH = o.humanReadable ? 30 : 0;
  const barH = barHeight ?? Math.max(10, h - textH);
  // Field data always goes through ^FH so record data cannot close the field (^FS) or start a command.
  const fd = (v: string) => `^FH^FD${zplText(v)}`;
  switch (s.bwip) {
    case 'gs1-128': case 'ean14': case 'sscc18':
      // Mode D inserts FNC1 automatically; AIs without brackets, separated by >8.
      return [`^FO${x},${y}^BC${r},${barH},${hr},N,N,D^FH^FD${gs1Parts(data).map((p) => zplText(p)).join('>8')}^FS`];
    case 'code39': case 'code39ext': return [`^FO${x},${y}^B3${r},N,${barH},${hr},N${fd(data)}^FS`];
    case 'code93': return [`^FO${x},${y}^BA${r},${barH},${hr},N,N${fd(data)}^FS`];
    case 'rationalizedCodabar': {
      const ss = (c: string | undefined, d: string) => (c && /^[A-D]$/i.test(c) ? c.toUpperCase() : d);
      return [`^FO${x},${y}^BK${r},N,${barH},${hr},N,${ss(data[0], 'A')},${ss(data.at(-1), 'B')}${fd(data.slice(1, -1))}^FS`];
    }
    case 'ean13': return [`^FO${x},${y}^BE${r},${barH},${hr},N${fd(data)}^FS`];
    case 'ean8': return [`^FO${x},${y}^B8${r},${barH},${hr},N${fd(data)}^FS`];
    case 'upca': return [`^FO${x},${y}^BU${r},${barH},${hr},N,Y${fd(data)}^FS`];
    case 'upce': return [`^FO${x},${y}^B9${r},${barH},${hr},N,Y${fd(data)}^FS`];
    case 'interleaved2of5': case 'itf14': return [`^FO${x},${y}^B2${r},${barH},${hr},N,N${fd(data)}^FS`];
    case 'msi': return [`^FO${x},${y}^BM${r},B,${barH},${hr},N${fd(data)}^FS`];
    case 'qrcode': {
      const mag = Math.min(10, Math.max(1, Math.round(h / 60)));
      const ec = /^[LMQH]$/.test(o.errorCorrection ?? '') ? o.errorCorrection! : 'M';
      return [`^FO${x},${y}^BQ${r},2,${mag},${ec}^FH^FD${ec}A,${zplText(data)}^FS`];
    }
    case 'datamatrix': case 'datamatrixrectangular': {
      const mod = Math.max(2, Math.round(h / 24));
      // ^BXo,h,s,c,r,f,g,a — rectangular symbols pass aspect a=2 (g is the escape char).
      return [`^FO${x},${y}^BX${r},${mod},200${s.bwip === 'datamatrixrectangular' ? ',,,,_,2' : ''}${fd(data)}^FS`];
    }
    case 'gs1datamatrix': {
      // '_' is the ^BX escape (_1 = FNC1), so ^FH uses '\\' as its hex indicator here.
      const module = Math.max(2, Math.round(h / 24));
      return [`^FO${x},${y}^BX${r},${module},200,,,,_^FH\\^FD_1${gs1Parts(data).map((p) => zplText(p, '\\')).join('_1')}^FS`];
    }
    case 'pdf417': {
      const sec = /^[0-8]$/.test(o.errorCorrection ?? '') ? o.errorCorrection! : '5';
      // Each PDF417 column is 17 modules wide plus 69 fixed modules (start/indicators/stop).
      const cols = Math.max(1, Math.min(30, Math.round(((w / Math.max(1, module)) - 69) / 17) || 1));
      return [`^FO${x},${y}^B7${r},${Math.max(2, Math.round(h / 20))},${sec},${cols},,N${fd(data)}^FS`];
    }
    case 'code11': return [`^FO${x},${y}^B1${r},N,${barH},${hr},N${fd(data)}^FS`];
    case 'plessey': return [`^FO${x},${y}^BP${r},${barH},${hr},N,N${fd(data)}^FS`];
    case 'industrial2of5': return [`^FO${x},${y}^BI${r},${barH},${hr},N${fd(data)}^FS`];
    case 'micropdf417': return [`^FO${x},${y}^BF${r},${Math.max(1, Math.round(h / 20))},0${fd(data)}^FS`];
    case 'code49': return [`^FO${x},${y}^B4${r},${barH},${hr},0${fd(data)}^FS`];
    case 'codablockf': return [`^FO${x},${y}^BB${r},${Math.max(2, Math.round(h / 20))},Y,,,F${fd(data)}^FS`];
    case 'isbn': {
      const digits = data.replace(/\D/g, '');
      if (digits.length === 13) return [`^FO${x},${y}^BE${r},${barH},${hr},N${fd(digits)}^FS`];
      return [`^FO${x},${y}^BC${r},${barH},${hr},N,N${fd(data)}^FS`];
    }
    case 'databaromni': case 'databarlimited': case 'databarstacked': case 'databarexpanded': {
      // ^BRa,b,c,d,e,f — b: 1 omni, 3 stacked, 5 limited, 6 expanded; c magnification, d separator, e height.
      const variant = { databaromni: 1, databarstacked: 3, databarlimited: 5, databarexpanded: 6 }[s.bwip]!;
      const mag = Math.max(1, Math.min(10, module));
      if (s.bwip === 'databarexpanded') {
        return [`^FO${x},${y}^BR${r},6,${mag},1,${h},22${fd(data.replace(/\((\d{2,4})\)/g, '[$1]'))}^FS`];
      }
      let digits = gs1Parts(data).join('') || data.replace(/\D/g, '');
      if (digits.startsWith('01')) digits = digits.slice(2);
      if (digits.length === 14) digits = digits.slice(1);
      return [`^FO${x},${y}^BR${r},${variant},${mag},1,${h}${fd(digits)}^FS`];
    }
    case 'azteccode': return [`^FO${x},${y}^B0${r},${Math.max(1, Math.round(h / 30))},N,0${fd(data)}^FS`];
    case 'maxicode': return [`^FO${x},${y}^BD2${fd(data)}^FS`];
    default: return [`^FO${x},${y}^BC${r},${barH},${hr},N,N${fd(data)}^FS`];
  }
}

/** Zebra Programming Language. */
export function toZPL(doc: LabelDocument, options: RenderOptions = {}): string {
  const dpi = normalizeDpi(options.dpi, 203);
  const { ctx, objects, sheet } = prepare(doc, options);
  const out = ['^XA', '^CI28', `^PW${sheet.width}`, `^LL${sheet.height}`, '^LH0,0'];
  // ^MN media tracking: Y = web/gap sensing, M = black mark (b = mark offset in dots), N = continuous.
  const media = mediaSensing(doc.page);
  if (media.type === 'gap') out.push('^MNY');
  else if (media.type === 'mark') out.push(media.offsetMm > 0 ? `^MNM,${dots(media.offsetMm, dpi)}` : '^MNM');
  else if (media.type === 'continuous') out.push('^MNN');
  // Optional printer setup (page.printer), sent only when set — unset keeps the printer's
  // own setting, like BarTender's driver settings. ~SD darkness 00-30, ^PR speed ips, ^MM mode.
  const po = doc.page.printer;
  if (po?.darkness !== undefined && Number.isFinite(po.darkness)) out.push(`~SD${String(Math.min(30, Math.max(0, Math.round(po.darkness)))).padStart(2, '0')}`);
  if (po?.speed !== undefined && Number.isFinite(po.speed)) out.push(`^PR${Math.min(14, Math.max(1, Math.round(po.speed)))}`);
  if (po?.peel === true) out.push('^MMP');
  else if (po?.cutter === true || po?.partialCut === true) out.push('^MMC');
  else if (po?.tear === true) out.push('^MMT');
  if (doc.page.invert) out.push('^LRY');
  for (const { dx, dy } of sheet.offsets) {
    for (const o of objects) {
      const g = geo(o, dpi);
      const x = g.x + dx, y = g.y + dy, w = g.w, h = g.h;
      const reverse = o.invert ? '^FR' : '';
      const bm = options.bitmaps?.[o.id];
      if (bm) { const [bx, by] = bitmapAt(o, x, y, w, h); out.push(`^FO${bx},${by}${reverse}${bitmapToZplGF(bm)}^FS`); continue; }
      switch (o.type) {
        case 'text': {
          const text = interpolate(o.text, ctx);
          const fh = dots(((o.fontSize ?? 10) * 25.4) / 72, dpi);
          const textLines = text.split(/\r?\n/);
          const lines = Math.max(1, textLines.length);
          const just = o.align === 'center' ? 'C' : o.align === 'right' ? 'R' : o.align === 'justify' ? 'J' : 'L';
          const lh = o.lineHeight ?? 1.2;
          // ^FB wraps at the box width, so a single left-aligned unwrapped line is sent plain
          // (it overflows the box like the SVG renderer instead of wrapping mid-word).
          if (o.wrap || just !== 'L' || lines > 1) {
            const maxLines = o.wrap ? Math.max(lines, Math.floor(h / Math.max(1, Math.round(fh * lh)))) : lines;
            const lineSpace = Math.round(fh * (lh - 1));
            out.push(`^FO${x},${y}${reverse}^A0${zplRot(o.rotation)},${fh},${fh}^FB${w},${maxLines},${lineSpace},${just},0^FH^FD${textLines.map((l) => zplText(l)).join('\\&')}^FS`);
          } else {
            out.push(`^FO${x},${y}${reverse}^A0${zplRot(o.rotation)},${fh},${fh}^FH^FD${zplText(textLines[0] ?? '')}^FS`);
          }
          break;
        }
        case 'barcode': {
          const data = stripControl(interpolate(o.data, ctx));
          const fallback = Math.max(1, Math.min(10, Math.round(dpi / 100)));
          const p = options.barcodeFits?.[o.id] ? linearPlacement(o, options, x, y, w, h, fallback, o.humanReadable ? 30 : 0) : undefined;
          const module = p?.module ?? fallback;
          out.push(`^BY${module},3,${p?.barH ?? h}`, ...zplBarcode(o, p?.x ?? x, p?.y ?? y, w, h, data, module, p?.barH).map((l) => l.replace('^FD', `${reverse}^FD`)));
          break;
        }
        case 'shape': {
          const t = Math.max(1, dots(o.strokeWidth ?? 0.3, dpi));
          const fillAll = o.fill && o.fill !== 'none';
          const [rx, ry, rw, rh] = rotBox(o, x, y, w, h);
          if (o.shape === 'rect') out.push(`^FO${rx},${ry}${reverse}^GB${rw},${rh},${fillAll ? Math.min(rw, rh) : t},B,${Math.min(8, Math.round((o.radius ?? 0) * 2))}^FS`);
          else if (o.shape === 'ellipse') out.push(`^FO${rx},${ry}${reverse}^GE${rw},${rh},${fillAll ? Math.min(rw, rh) : t},B^FS`);
          else if (o.shape === 'line') {
            if (rw <= t) out.push(`^FO${rx},${ry}^GB${t},${Math.max(t, rh)},${t}^FS`);
            else if (rh <= t) out.push(`^FO${rx},${ry}^GB${Math.max(t, rw)},${t},${t}^FS`);
            else out.push(`^FO${rx},${ry}^GD${rw},${rh},${t},B,L^FS`);
          } else out.push(`^FO${rx},${ry}^GB${rw},${rh},${t}^FS`);
          break;
        }
        case 'table': {
          const t = Math.max(1, dots(o.borderWidth ?? 0.2, dpi));
          const cw = Math.floor(w / o.columns), ch = Math.floor(h / o.rows);
          const fh = dots(((o.fontSize ?? 8) * 25.4) / 72, dpi);
          const repeat = o.repeat === 'records' && ctx.records?.length ? ctx.records.slice(0, o.maxRows ?? 200) : null;
          const tpl = o.rows - 1;
          for (let r = 0; r < (repeat ? tpl + repeat.length : o.rows); r++) {
            const inRepeat = !!repeat && r >= tpl;
            const rowCtx = inRepeat ? { ...ctx, record: { ...(ctx.defaults ?? {}), ...repeat![r - tpl]! }, index: r - tpl } : ctx;
            for (let c = 0; c < o.columns; c++) {
              out.push(`^FO${x + c * cw},${y + r * ch}^GB${cw + t},${ch + t},${t}^FS`);
              const v = interpolate(o.cells?.[inRepeat ? tpl : r]?.[c] ?? '', rowCtx);
              if (v) out.push(`^FO${x + c * cw + 4},${y + r * ch + Math.max(0, Math.round((ch - fh) / 2))}^A0N,${fh},${fh}^FH^FD${zplText(v)}^FS`);
            }
          }
          break;
        }
        default: break;
      }
    }
  }
  const copies = normalizeCopies(options.copies);
  if (copies > 1) out.push(`^PQ${copies}`);
  out.push('^XZ');
  return out.join('\n');
}

// ---------------------------------------------------------------- EPL ----------

const eplRot = (deg = 0) => ({ 90: 1, 180: 2, 270: 3 } as Record<number, number>)[((deg % 360) + 360) % 360] ?? 0;

/** UTF-8 encode to a latin1 byte-string, so `printerBytes(output)` is the exact wire bytes. */
const utf8ByteString = (s: string): string => {
  let out = '';
  for (const b of new TextEncoder().encode(s)) out += String.fromCharCode(b);
  return out;
};
const eplQuote = (s: string) => utf8ByteString(`"${stripControl(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`);
/** GS1 variant that keeps the raw ASCII 06 field delimiter `gs1EplPayload` inserts. */
const eplQuoteGs1 = (s: string) => utf8ByteString(`"${s.split('\x06').map((p) => stripControl(p).replace(/\\/g, '\\\\').replace(/"/g, '\\"')).join('\x06')}"`);

/** EPL resident fonts 1–5 at 203 dpi are 12, 16, 20, 24, 48 dots tall; pick by wanted height. */
const eplFont = (fontSizePt: number, dpi: number): number => {
  const want = dots(((fontSizePt * 25.4) / 72), dpi);
  return want >= 40 ? 5 : want >= 23 ? 4 : want >= 19 ? 3 : want >= 15 ? 2 : 1;
};

/**
 * EPL2 (Eltron Programming Language). White-on-black is applied to text (EPL has no area reverse).
 * Bitmap objects go out as `GW` raw graphics; tables as `X` boxes + `A` text.
 */
export function toEPL(doc: LabelDocument, options: RenderOptions = {}): string {
  const dpi = normalizeDpi(options.dpi, 203);
  const { ctx, objects, sheet } = prepare(doc, options);
  // Q p1,p2[,±p3]: p2 = gap dots, "B"+dots = black mark, 0 = continuous (EPL2 manual).
  const media = mediaSensing(doc.page);
  const offset = media.offsetMm > 0 ? `,+${dots(media.offsetMm, dpi)}` : '';
  const q = media.type === 'gap' ? `Q${sheet.height},${dots(media.gapMm, dpi)}${offset}`
    : media.type === 'mark' ? `Q${sheet.height},B${dots(media.gapMm, dpi)}${offset}`
      : media.type === 'continuous' ? `Q${sheet.height},0` : undefined;
  const out = ['', 'N', `q${sheet.width}`, ...(q ? [q] : [])];
  const narrow = Math.max(1, Math.round(dpi / 100));
  const pageInvert = !!doc.page.invert;
  for (const { dx, dy } of sheet.offsets) {
    for (const o of objects) {
      const g = geo(o, dpi);
      const x = g.x + dx, y = g.y + dy, w = g.w, h = g.h;
      const r = eplRot(o.rotation);
      const bm = options.bitmaps?.[o.id];
      if (bm) { const [bx, by] = bitmapAt(o, x, y, w, h); out.push(bitmapToEplGW(bm, bx, by, pageInvert !== !!o.invert)); continue; }
      if (o.type === 'text') {
        // White-on-black = reverse flag.
        const want = dots(((o.fontSize ?? 10) * 25.4) / 72, dpi);
        const font = eplFont(o.fontSize ?? 10, dpi);
        const reverse = (pageInvert !== !!o.invert) ? 'R' : 'N';
        interpolate(o.text, ctx).split(/\r?\n/).forEach((line, i) => {
          out.push(`A${x},${y + i * Math.round(want * (o.lineHeight ?? 1.2))},${r},${font},1,1,${reverse},${eplQuote(line)}`);
        });
      } else if (o.type === 'barcode') {
        const data = interpolate(o.data, ctx);
        const s = resolveSymbology(o.symbology);
        if (s.bwip === 'qrcode') { out.push(`b${x},${y},Q,m2,s${Math.min(10, Math.max(1, Math.round(h / 60)))},${eplQuote(data)}`); continue; }
        if (s.bwip === 'datamatrix') { out.push(`b${x},${y},D,c${Math.max(10, Math.round(w / 6))},r${Math.max(10, Math.round(h / 6))},${eplQuote(data)}`); continue; }
        if (s.bwip === 'azteccode') { out.push(`b${x},${y},A,d${Math.max(1, Math.min(55, Math.round(h / 24)))},${eplQuote(data)}`); continue; }
        if (s.bwip === 'maxicode') { out.push(`b${x},${y},M,m4,${eplQuote(data)}`); continue; }
        if (s.bwip === 'pdf417') { out.push(`b${x},${y},P,${w},${h},${eplQuote(data)}`); continue; }
        const type: Record<string, string> = {
          code128: '1', 'gs1-128': '1E', code39: '3', code39ext: '3', code93: '9', ean13: 'E30', ean8: 'E80',
          upca: 'UA0', upce: 'UE0', interleaved2of5: '2', itf14: '2', rationalizedCodabar: 'K', msi: 'M1',
        };
        const payload = s.gs1 ? gs1EplPayload(data) : data;
        // Without a fit, `h` (full box) stays the bar height as before.
        const p = options.barcodeFits?.[o.id] ? linearPlacement(o, options, x, y, w, h, narrow, 0) : { x, y, module: narrow, barH: h };
        out.push(`B${p.x},${p.y},${r},${type[s.bwip] ?? '1'},${p.module},${p.module * 3},${p.barH},${o.humanReadable ? 'B' : 'N'},${s.gs1 ? eplQuoteGs1(payload) : eplQuote(payload)}`);
      } else if (o.type === 'shape') {
        const t = Math.max(1, dots(o.strokeWidth ?? 0.3, dpi));
        const [rx, ry, rw, rh] = rotBox(o, x, y, w, h);
        const shapeInvert = pageInvert !== !!o.invert;
        if (o.shape === 'line' && w > t && h > t) out.push(`LS${x},${y},${t},${x + w},${y + h}`); // diagonal (EPL2 LS)
        else if (o.shape === 'line') out.push(`LO${rx},${ry},${Math.max(t, rw)},${Math.max(t, rh <= t ? t : rh)}`);
        else if (o.fill && o.fill !== 'none') out.push(shapeInvert ? `LW${rx},${ry},${rw},${rh}` : `LO${rx},${ry},${rw},${rh}`);
        else out.push(`X${rx},${ry},${t},${rx + rw},${ry + rh}`);
      } else if (o.type === 'table') {
        // One `X` box per cell, text centred in the cell — mirrors the ZPL table layout.
        const t = Math.max(1, dots(o.borderWidth ?? 0.2, dpi));
        const cw = Math.floor(w / o.columns), ch = Math.floor(h / o.rows);
        const want = dots(((o.fontSize ?? 8) * 25.4) / 72, dpi);
        const font = eplFont(o.fontSize ?? 8, dpi);
        const reverse = (pageInvert !== !!o.invert) ? 'R' : 'N';
        const repeat = o.repeat === 'records' && ctx.records?.length ? ctx.records.slice(0, o.maxRows ?? 200) : null;
        const tpl = o.rows - 1;
        for (let row = 0; row < (repeat ? tpl + repeat.length : o.rows); row++) {
          const inRepeat = !!repeat && row >= tpl;
          const rowCtx = inRepeat ? { ...ctx, record: { ...(ctx.defaults ?? {}), ...repeat![row - tpl]! }, index: row - tpl } : ctx;
          for (let c = 0; c < o.columns; c++) {
            const cx = x + c * cw, cy = y + row * ch;
            out.push(`X${cx},${cy},${t},${cx + cw + t},${cy + ch + t}`);
            const v = interpolate(o.cells?.[inRepeat ? tpl : row]?.[c] ?? '', rowCtx);
            if (v) out.push(`A${cx + 4},${cy + Math.max(0, Math.round((ch - want) / 2))},0,${font},1,1,${reverse},${eplQuote(v)}`);
          }
        }
      }
    }
  }
  out.push(`P${normalizeCopies(options.copies)},1`);
  return `${out.join('\n')}\n`;
}

// ---------------------------------------------------------------- TSPL ---------

const tsplEscape = (s: string) => stripControl(s).replace(/"/g, '\\["');
const tsplQuote = (s: string) => utf8ByteString(`"${tsplEscape(s)}"`);

/** TSPL for TSC and compatible printers (legacy command set). */
export function toTSPL(doc: LabelDocument, options: RenderOptions = {}): string {
  return toTSPLVariant(doc, options, false);
}

/**
 * TSPL2 for TSC and compatible printers. Same core syntax as TSPL, with the TSPL2
 * differences the TSPL/TSPL2 Programming Manual documents: BARCODE "39" means Code 39
 * full ASCII (standard Code 39 is "39S"), and Codablock F has a native CODABLOCK command.
 */
export function toTSPL2(doc: LabelDocument, options: RenderOptions = {}): string {
  return toTSPLVariant(doc, options, true);
}

function toTSPLVariant(doc: LabelDocument, options: RenderOptions, tspl2: boolean): string {
  const dpi = normalizeDpi(options.dpi, 203);
  const { ctx, objects, sheet } = prepare(doc, options);
  // TSPL works in millimetres; the sheet size includes gaps and margins.
  const toMillimetres = (dotsValue: number) => (dotsValue / dpi * 25.4).toFixed(1);
  // Media sensing like BarTender's TSC driver: GAP for gap stock, BLINE for black marks,
  // GAP 0,0 only for genuinely continuous stock (on gap stock it makes the printer ignore the
  // gaps, so every label drifts by the gap height into the next one), nothing = printer's setting.
  const media = mediaSensing(doc.page);
  const sensing = media.type === 'gap' ? `GAP ${media.gapMm.toFixed(1)} mm,${media.offsetMm.toFixed(1)} mm`
    : media.type === 'mark' ? `BLINE ${media.gapMm.toFixed(1)} mm,${media.offsetMm.toFixed(1)} mm`
      : media.type === 'continuous' ? 'GAP 0 mm,0 mm' : undefined;
  // Optional printer setup (page.printer), sent only when set: SET TEAR/PEEL/CUTTER/
  // PARTIAL_CUTTER/REPRINT toggles, SPEED (in/s), DENSITY (0-15; the ZPL-style 0-30 value
  // is clamped). Unset fields keep the printer's own setting.
  const po = doc.page.printer;
  const onOff = (v: boolean | undefined) => (v === undefined ? undefined : v ? 'ON' : 'OFF');
  const printerSetup = [
    po?.tear !== undefined ? `SET TEAR ${onOff(po.tear)}` : undefined,
    po?.peel !== undefined ? `SET PEEL ${onOff(po.peel)}` : undefined,
    po?.cutter !== undefined ? `SET CUTTER ${onOff(po.cutter)}` : undefined,
    po?.partialCut !== undefined ? `SET PARTIAL_CUTTER ${onOff(po.partialCut)}` : undefined,
    po?.reprint !== undefined ? `SET REPRINT ${onOff(po.reprint)}` : undefined,
    po?.speed !== undefined && Number.isFinite(po.speed) ? `SPEED ${Math.min(14, +po.speed.toFixed(2))}` : undefined,
    po?.darkness !== undefined && Number.isFinite(po.darkness) ? `DENSITY ${Math.min(15, Math.max(0, Math.round(po.darkness)))}` : undefined,
  ].filter((l): l is string => l !== undefined);
  const out = [
    `SIZE ${toMillimetres(sheet.width)} mm,${toMillimetres(sheet.height)} mm`,
    ...(sensing ? [sensing] : []), ...printerSetup, 'DIRECTION 1,0', 'CODEPAGE UTF-8', 'CLS',
  ];
  if (doc.page.invert) out.push(`REVERSE 0,0,${Math.max(1, sheet.width - 1)},${Math.max(1, sheet.height - 1)}`);
  const narrow = Math.max(1, Math.round(dpi / 100));
  for (const { dx, dy } of sheet.offsets) {
    for (const o of objects) {
      const g = geo(o, dpi);
      const x = g.x + dx, y = g.y + dy, w = g.w, h = g.h;
      const rawRot = ((o.rotation ?? 0) % 360 + 360) % 360;
      const rot = rawRot % 90 === 0 ? rawRot : 0; // same as ZPL/EPL: arbitrary angles are not printable
      const bm = options.bitmaps?.[o.id];
      if (bm) { const [bx, by] = bitmapAt(o, x, y, w, h); out.push(bitmapToTsplBitmap(bm, bx, by, !!o.invert)); continue; }
      if (o.type === 'text') {
        const want = dots(((o.fontSize ?? 10) * 25.4) / 72, dpi);
        const m = Math.max(1, Math.min(10, Math.round(want / 24)));
        const lh = o.lineHeight ?? 1.2;
        const text = interpolate(o.text, ctx);
        if (o.wrap || o.shrinkToFit) {
          // BLOCK wraps inside the box: [space,]align,]fit — space is extra dots between lines.
          const space = Math.round(24 * m * (lh - 1));
          const align = o.align === 'center' ? 2 : o.align === 'right' ? 3 : 1;
          const content = utf8ByteString(`"${text.split(/\r?\n/).map(tsplEscape).join('\\[L]')}"`);
          out.push(`BLOCK ${x},${y},${w},${h},"3",${rot},${m},${m},${space},${align},${o.shrinkToFit ? 1 : 0},${content}`);
        } else {
          // TEXT alignment (manual: 1 left, 2 centre, 3 right) anchors on the reference point,
          // so centre/right anchor on the box centre/right edge. Skipped at 90°/270°.
          const centred = rot % 180 === 0 && o.align === 'center';
          const righted = rot % 180 === 0 && o.align === 'right';
          const tx = centred ? x + Math.round(w / 2) : righted ? x + w : x;
          const suffix = centred ? ',2' : righted ? ',3' : '';
          text.split(/\r?\n/).forEach((line, i) => {
            out.push(`TEXT ${tx},${y + i * Math.round(24 * m * lh)},"3",${rot},${m},${m}${suffix},${tsplQuote(line)}`);
          });
        }
        if (o.invert) out.push(`REVERSE ${x},${y},${w},${h}`);
      } else if (o.type === 'barcode') {
        const data = interpolate(o.data, ctx);
        const s = resolveSymbology(o.symbology);
        // GS1-128 and SSCC-18 are rasterised (needsBitmapFor): TSPL "EAN128" would encode the
        // "(01)…" AI brackets literally and omit the FNC1 separators. The bitmap, when the
        // caller supplied one, was already emitted above; without one, emit nothing.
        if (s.bwip === 'gs1-128' || s.bwip === 'sscc18') continue;
        if (s.bwip === 'qrcode') {
          const ec = /^[LMQH]$/.test(o.errorCorrection ?? '') ? o.errorCorrection! : 'M';
          out.push(`QRCODE ${x},${y},${ec},${Math.min(10, Math.max(1, Math.round(h / 30)))},A,${rot},${tsplQuote(data)}`); continue;
        }
        if (s.bwip === 'datamatrix' || s.bwip === 'datamatrixrectangular' || s.bwip === 'gs1datamatrix') {
          // DMATRIX options: a1 = rectangular, r# = rotation; GS1 data uses ~1 as the FNC1 separator.
          const opts: string[] = [];
          if (s.bwip === 'datamatrixrectangular') opts.push('a1');
          if (rot !== 0) opts.push(`r${rot}`);
          const payload = s.bwip === 'gs1datamatrix' ? `~1${gs1Parts(data).join('~1')}` : data;
          out.push(`DMATRIX ${x},${y},${w},${h}${opts.length ? `,${opts.join(',')}` : ''},${tsplQuote(payload)}`); continue;
        }
        if (s.bwip === 'azteccode') { out.push(`AZTEC ${x},${y},${rot},${Math.max(1, Math.min(20, Math.round(h / 24)))},${tsplQuote(data)}`); continue; }
        if (s.bwip === 'maxicode') { out.push(`MAXICODE ${x},${y},4,${tsplQuote(data)}`); continue; }
        if (s.bwip === 'pdf417') { out.push(`PDF417 ${x},${y},${w},${h},${rot},${tsplQuote(data)}`); continue; }
        if (s.bwip === 'codablockf' && tspl2) {
          // CODABLOCK x,y,rotation,[row height,]module width,] "content" — TSPL2 manual;
          // row height is in module widths (default 8), the printer derives the row count.
          out.push(`CODABLOCK ${x},${y},${rot},8,${narrow},${tsplQuote(data)}`); continue;
        }
        const type: Record<string, string> = {
          // Manual: BARCODE "39" is Code 39 standard on TSPL but full ASCII on TSPL2,
          // where standard Code 39 is "39S" — so only TSPL2 splits the two symbologies.
          code128: '128', code39: tspl2 ? '39S' : '39', code39ext: '39', code93: '93', ean13: 'EAN13', ean8: 'EAN8',
          upca: 'UPCA', upce: 'UPCE', interleaved2of5: '25', itf14: 'ITF14', rationalizedCodabar: 'CODA', msi: 'MSI',
          code11: '11', telepen: 'TELEPEN', postnet: 'POST', plessey: 'PLESSEY', industrial2of5: '25I', code49: 'CODE49', ean14: 'EAN14',
        };
        const payload = (() => {
          if (s.bwip === 'ean14') {
            let d = gs1Parts(data).join('').replace(/^01/, '') || data.replace(/\D/g, '');
            if (d.length === 14) d = d.slice(1);
            return d.slice(0, 13);
          }
          return data;
        })();
        const textH = o.humanReadable ? 24 : 0;
        // Human-readable alignment per manual: 0 none, 1 left, 2 centre, 3 right — centre matches the SVG renderer.
        const p = linearPlacement(o, options, x, y, w, h, narrow, textH);
        out.push(`BARCODE ${p.x},${p.y},"${type[s.bwip] ?? '128'}",${p.barH},${o.humanReadable ? 2 : 0},${rot},${p.module},${p.module * 2},${tsplQuote(payload)}`);
      } else if (o.type === 'shape') {
        const t = Math.max(1, dots(o.strokeWidth ?? 0.3, dpi));
        const [rx, ry, rw, rh] = rotBox(o, x, y, w, h);
        if (o.shape === 'line' && w > t && h > t) out.push(`DIAGONAL ${x},${y},${x + w},${y + h},${t}`);
        else if (o.shape === 'line') out.push(`BAR ${rx},${ry},${Math.max(t, rw)},${Math.max(t, rh <= t ? t : rh)}`);
        else if (o.shape === 'ellipse') out.push(`ELLIPSE ${rx},${ry},${rw},${rh},${t}`);
        else if (o.fill && o.fill !== 'none') out.push(`BAR ${rx},${ry},${rw},${rh}`);
        else out.push(`BOX ${rx},${ry},${rx + rw},${ry + rh},${t},${dots(o.radius ?? 0, dpi)}`);
        if (o.invert) out.push(`REVERSE ${rx},${ry},${rw},${rh}`);
      } else if (o.type === 'table') {
        // One `BOX` per cell with its text — mirrors the ZPL table layout.
        const t = Math.max(1, dots(o.borderWidth ?? 0.2, dpi));
        const cw = Math.floor(w / o.columns), ch = Math.floor(h / o.rows);
        const want = dots(((o.fontSize ?? 8) * 25.4) / 72, dpi);
        const m = Math.max(1, Math.min(10, Math.round(want / 24)));
        const repeat = o.repeat === 'records' && ctx.records?.length ? ctx.records.slice(0, o.maxRows ?? 200) : null;
        const tpl = o.rows - 1;
        for (let row = 0; row < (repeat ? tpl + repeat.length : o.rows); row++) {
          const inRepeat = !!repeat && row >= tpl;
          const rowCtx = inRepeat ? { ...ctx, record: { ...(ctx.defaults ?? {}), ...repeat![row - tpl]! }, index: row - tpl } : ctx;
          for (let c = 0; c < o.columns; c++) {
            const cx = x + c * cw, cy = y + row * ch;
            out.push(`BOX ${cx},${cy},${cx + cw + t},${cy + ch + t},${t}`);
            const v = interpolate(o.cells?.[inRepeat ? tpl : row]?.[c] ?? '', rowCtx);
            if (v) out.push(`TEXT ${cx + 4},${cy + Math.max(0, Math.round((ch - want) / 2))},"3",0,${m},${m},${tsplQuote(v)}`);
          }
        }
      }
    }
  }
  out.push(`PRINT 1,${normalizeCopies(options.copies)}`);
  // CRLF framing (and a terminated final PRINT) like TSC's own drivers emit: TSPL is
  // line-oriented and some firmware ignores LF-only jobs or an unterminated last line —
  // the spooler accepts them, the printer prints nothing.
  return `${out.join('\r\n')}\r\n`;
}
