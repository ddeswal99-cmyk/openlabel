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
import type { BarcodeFit, BarcodeObject, Bitmap1, LabelDocument, LabelObject, PageDef, RenderOptions, TextObject } from './types.js';
import { graphemeCount } from './render.js';
import { interpolate, titleCase, type InterpolateContext } from './interpolate.js';
import { mediaSensing, normalizeCopies, normalizeDpi, sheetGrid, toMm } from './units.js';
import { isKnownSymbology, isbnToEan13, resolveSymbology } from './symbologies.js';
import { getAi } from './gs1.js';
import { getObjectType, gs1PluginOwner, isBuiltinObjectType, isKnownObjectType, loadedPluginVersion, missingPlugins, pluginIdOf, pluginName } from './registry.js';
import { getSymbol } from './shapes.js';
import { contextFor, effectiveObjects, isObjectVisible } from './templates.js';
import { cellStyle, columnSpans, resolveTableCell, rowSpans, type ResolvedTableCell } from './table.js';
import { printerFontFor } from './printer-fonts.js';
import { bitmapToEplGW, bitmapToTsplBitmap, bitmapToZplGF, rotateBitmap1 } from './encoders.js';

/** Objects no printer language can draw natively; rasterised to bitmaps by the caller. */
export function needsBitmap(o: LabelObject): boolean {
  if (o.type === 'image' || o.type === 'symbol') return true;
  if (o.type === 'shape') return !['rect', 'ellipse', 'line'].includes(o.shape);
  return false;
}

/**
 * Text and tables set in a TrueType/system font print as a bitmap of the designer's own
 * rendering (BarTender's default), because no printer has that font: the native fallback
 * (TSPL font "3" in whole 24-dot steps, ZPL's condensed ^A0, EPL's nearest resident font)
 * prints visibly smaller/narrower than the canvas. Printer-resident fonts stay native, and
 * `page.printer.nativeText` opts back into substitution for speed.
 */
export function textAsBitmap(o: LabelObject, page?: PageDef): boolean {
  if (page?.printer?.nativeText) return false;
  if (o.type === 'text') return !printerFontFor(o.fontFamily);
  if (o.type === 'table') {
    if (!printerFontFor(o.fontFamily)) return true;
    for (let r = 0; r < o.rows; r++) for (let c = 0; c < o.columns; c++) {
      if (!printerFontFor(resolveTableCell(o, r, c).fontFamily)) return true;
    }
  }
  return false;
}

/**
 * Whether `format` needs object `o` rasterised: on top of the universally-bitmapped objects,
 * EPL has no ellipse or rounded-rectangle command, and TSPL's ELLIPSE draws an outline only.
 */
export function needsBitmapFor(o: LabelObject, format: 'zpl' | 'epl' | 'tspl' | 'tspl2', page?: PageDef): boolean {
  if (needsBitmap(o)) return true;
  if (textAsBitmap(o, page)) return true;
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

/** Whether an object's raster should be error-diffused when reduced to 1 bit: photos yes;
 *  text, barcodes, tables and line art threshold cleanly (dithering speckles their edges). */
export function ditherBitmapFor(o: LabelObject): boolean {
  return o.type === 'image' || !isBuiltinObjectType(o.type);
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
export function undrawableReason(o: LabelObject, doc?: LabelDocument, ctx?: InterpolateContext): string | undefined {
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
    const raw = (o as { symbol?: unknown }).symbol;
    if (typeof raw !== 'string' || !raw) return `${name} (symbol object has no symbol id)`;
    // Symbol ids may be interpolated ({field}) per record: judge the resolved id when a
    // record context is available, and do not refuse an unresolved template without one.
    const symbolId = ctx ? interpolate(raw, ctx) : raw;
    if (!symbolId) return `${name} (symbol object has no symbol id)`;
    if (!getSymbol(symbolId)) {
      if (!ctx && /\{/.test(raw)) return undefined;
      const plugin = pluginIdOf(symbolId);
      return plugin ? needs(plugin, `symbol '${symbolId}'`) : `${name} (unknown symbol '${symbolId}')`;
    }
  }
  return undefined;
}

/**
 * Document-level plugin problems (missing or wrong version) not already named per-object.
 * Scoped to plugins the VISIBLE objects actually reference (plus, for GS1 barcodes, any
 * plugin recorded in `requires`): an invisible object or a stale `requires` entry for a
 * removed object must not block printing a label whose visible output is complete.
 */
function missingPluginReasons(doc: LabelDocument, objects: LabelObject[], covered: Set<string>, ctx?: InterpolateContext): string[] {
  const visibleRefs = new Set<string>();
  let hasGs1Barcode = false;
  for (const o of objects) {
    const t = pluginIdOf(o.type);
    if (t) visibleRefs.add(t);
    if (o.type === 'symbol') { const sid = ctx && typeof o.symbol === 'string' ? interpolate(o.symbol, ctx) : o.symbol; const p = pluginIdOf(sid); if (p) visibleRefs.add(p); }
    if (o.type === 'barcode') {
      if (resolveSymbology(o.symbology).gs1) hasGs1Barcode = true;
      for (const m of String((o as { data?: unknown }).data ?? '').matchAll(/\((\d{2,4})\)/g)) {
        const owner = gs1PluginOwner(m[1]!);
        if (owner) visibleRefs.add(owner);
      }
    }
  }
  return missingPlugins(doc)
    .filter((m) => !covered.has(m.id) && (visibleRefs.has(m.id) || (hasGs1Barcode && doc.requires?.[m.id] !== undefined)))
    .map((m) => m.reason);
}

/** Per-object undrawable reasons plus the plugin ids they already name (doc-level dedupe). */
function collectReasons(doc: LabelDocument, objects: LabelObject[], ctx?: InterpolateContext): { reasons: string[]; covered: Set<string> } {
  const reasons: string[] = [];
  const covered = new Set<string>();
  for (const o of objects) {
    const r = undrawableReason(o, doc, ctx);
    if (!r) continue;
    reasons.push(r);
    const rawSymbol = (o as { symbol?: unknown }).symbol;
    const sid = ctx && o.type === 'symbol' && typeof rawSymbol === 'string' ? interpolate(rawSymbol, ctx) : rawSymbol;
    const t = pluginIdOf(o.type) ?? (o.type === 'symbol' ? pluginIdOf(sid) : undefined);
    if (t) covered.add(t);
  }
  return { reasons, covered };
}

/**
 * Visible plugin objects/symbols this runtime cannot draw because their plugin is missing.
 * Exports refuse these (a built-in unknown type keeps its old behaviour: drawn blank, lint warns).
 */
export function missingPluginObjects(doc: LabelDocument, options: RenderOptions = {}): string[] {
  const { ctx, objects } = prepare(doc, options);
  // Templated symbol ids ({field}) are included: with the record context they resolve
  // to a concrete symbol whose plugin (or absence) can then be judged.
  const pluginObjects = objects.filter((o) => pluginIdOf(o.type) || (o.type === 'symbol' && typeof o.symbol === 'string' && o.symbol !== ''));
  const { reasons, covered } = collectReasons(doc, pluginObjects, ctx);
  return [...reasons, ...missingPluginReasons(doc, objects, covered, ctx)];
}

/** Visible objects this app cannot draw (unknown types, or plugin content whose plugin is missing). */
export function unknownObjectTypes(doc: LabelDocument, options: RenderOptions = {}): string[] {
  const { ctx, objects } = prepare(doc, options);
  const { reasons, covered } = collectReasons(doc, objects, ctx);
  return [...reasons, ...missingPluginReasons(doc, objects, covered, ctx)];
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
    if (o.type === 'barcode' && o.quietZone && o.quietZone > 0) {
      // Linear symbols reserve the zone along their horizontal axis only (swapped at
      // 90/270); 2D/stacked/postal symbols need it on both axes.
      const rot = ((o.rotation ?? 0) % 360 + 360) % 360;
      const family = isKnownSymbology(o.symbology) ? resolveSymbology(o.symbology).family : 'linear';
      const availMm = family === 'linear'
        ? toMm(rot === 90 || rot === 270 ? o.height : o.width, o.unit)
        : Math.min(toMm(o.width, o.unit), toMm(o.height, o.unit));
      if (2 * o.quietZone >= availMm) gaps.push(`${name} quietZone ${o.quietZone}mm leaves no room inside the object box`);
    }
    if (o.type === 'barcode' && options.barcodeFits?.[o.id] && isKnownSymbology(o.symbology)) {
      // Even a 1-dot module must fit the box (the canvas scales the symbol into it);
      // linearPlacement/fitMag2d clamp to 1 and would overflow silently otherwise.
      const fit = options.barcodeFits[o.id]!;
      if (fit.modules > 0) {
        const dpiN = normalizeDpi(options.dpi, 203);
        const rotN = ((o.rotation ?? 0) % 360 + 360) % 360;
        const swapped = rotN === 90 || rotN === 270;
        const bw0 = dots(toMm(o.width, o.unit), dpiN), bh0 = dots(toMm(o.height, o.unit), dpiN);
        const bw = swapped ? bh0 : bw0, bh = swapped ? bw0 : bh0;
        const q = qDots(o, dpiN);
        const dims = resolveSymbology(o.symbology).family === '2d' ? fitDims2d(fit) : undefined;
        const overW = dims ? dims.cols > Math.max(0, bw - 2 * q) : fit.modules > Math.max(0, bw - 2 * q);
        const overH = dims ? dims.rows > Math.max(0, bh - 2 * q) : false;
        if (overW || overH) gaps.push(`${name} (${resolveSymbology(o.symbology).label}) does not fit its box even at 1-dot modules — widen the object or shorten the data`);
      }
    }
    if (o.type === 'barcode') {
      const s = resolveSymbology(o.symbology);
      const rot = ((o.rotation ?? 0) % 360 + 360) % 360;
      if (!isKnownSymbology(o.symbology)) {
        // Otherwise the generators silently fall back to Code 128 for a symbology that does not exist.
        gaps.push(`${name} has unknown symbology '${o.symbology}'`);
      } else if (UNSUPPORTED_SYMBOLOGIES[format].has(s.bwip) || (format === 'zpl' && s.bwip === 'isbn' && !isbnToEan13(interpolate(o.data, ctx)))) {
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
      } else if (s.gs1 && interpolate(o.data, ctx).includes('(') && !/^\((\d{2,4})\)[^(]*(\(\d{2,4}\)[^(]*)*$/.test(interpolate(o.data, ctx).trim())) {
        // gs1Parts would silently drop the unparsed remainder ("(10)ABC(DEF" → "10ABC").
        gaps.push(`${name} data is not well-formed GS1 element strings (unbalanced "(AI)") — the remainder would be lost`);
      } else if (s.gs1 && interpolate(o.data, ctx).trim() !== '' && !interpolate(o.data, ctx).trim().startsWith('(')) {
        // gs1Parts only understands "(AI)value" form: unbracketed data (e.g. a bare
        // GTIN) would emit an EMPTY barcode ("^FD^FS") with no complaint.
        gaps.push(`${name} data is not in "(AI)value" GS1 element-string form — the generators would emit an empty barcode`);
      } else if ((format === 'epl' || format === 'tspl' || format === 'tspl2') && /[\x00-\x1f\x7f]/.test(interpolate(o.data, ctx))) {
        // EPL/TSPL quoting strips control characters, silently changing the payload.
        // (ZPL hex-escapes them via ^FH, so ZPL encodes them faithfully and is exempt.)
        gaps.push(`${name} data contains control characters, which ${format.toUpperCase()} cannot encode (they would be dropped or changed)`);
      } else if (rot !== 0 && format === 'epl' && ['qrcode', 'datamatrix', 'pdf417', 'azteccode', 'maxicode'].includes(s.bwip)) {
        gaps.push(`${name} (${s.label}) rotation is not supported by EPL 2D barcode commands`);
      } else if (rot !== 0 && (format === 'zpl' || format === 'tspl' || format === 'tspl2') && s.bwip === 'maxicode') {
        // ^BD has no orientation parameter (mode,symbol,total only): rotation cannot be carried.
        gaps.push(`${name} (${s.label}) rotation is not supported by ${format.toUpperCase()} MAXICODE`);
      }
    }
    // Objects that go out as a bitmap of the canvas rendering have none of the native
    // text/table limitations below.
    const asBitmap = bitmapsSupported && needsBitmapFor(o, format, doc.page);
    // EPL/TSPL coordinates are unsigned: a shape rotated 90/270 near the origin can rotate
    // its box to negative coordinates, which firmware may drop or reject.
    if (!asBitmap && (format === 'epl' || format === 'tspl' || format === 'tspl2') && o.type === 'shape' && (o.shape === 'rect' || o.shape === 'ellipse' || o.shape === 'line') && !((o.fill === undefined || o.fill === 'none') && o.stroke === 'none')) {
      const g = geo(o, normalizeDpi(options.dpi, 203));
      const [rx, ry] = rotBox(o, g.x, g.y, g.w, g.h);
      if (rx < 0 || ry < 0) gaps.push(`${name} (rotated shape) would need negative ${format.toUpperCase()} coordinates; move it away from the top/left edge or use PDF/PNG`);
    }
    // TSPL BLOCK joins wrapped lines with a literal \\[L] token: the same sequence in the
    // text itself would be read by the printer as a line feed.
    if (!asBitmap && (format === 'tspl' || format === 'tspl2') && o.type === 'text' && o.wrap && interpolate(o.text ?? '', ctx).includes('\\[L]')) {
      gaps.push(`${name} (wrapped TSPL text) contains "\\[", which the printer reads as a line-feed token`);
    }
    if (o.type === 'text' && !asBitmap) {
      const pf = printerFontFor(o.fontFamily);
      if (pf) {
        // Printer-resident fonts have no bold/italic/underline/char-spacing: refuse rather
        // than silently drop the styling (rasterising via textAsBitmap keeps it).
        const styled = [o.bold ? 'bold' : '', o.italic ? 'italic' : '', o.underline ? 'underline' : '', o.charSpacing ? 'character spacing' : ''].filter(Boolean);
        if (styled.length) gaps.push(`${name} uses ${pf.family}, which cannot reproduce ${styled.join(', ')}; use a TrueType font or bitmap text`);
        const pfText = applyTextTransform(interpolate(o.text, ctx), o.transform);
        if (pf.tspl2Only && format === 'tspl') gaps.push(`${name} uses ${pf.family}, which needs TSPL2 firmware (TSPL v1 has no such font)`);
        if (pf.uppercaseOnly && format !== 'epl' && /[a-z]/.test(pfText.replace(/\{[^}]*\}/g, ''))) gaps.push(`${name} uses ${pf.family}, an uppercase-only font — lowercase letters cannot be printed in it`);
      }
    }
    if (o.type === 'table' && !asBitmap) {
      outer2: for (let r = 0; r < o.rows; r++) for (let c = 0; c < o.columns; c++) {
        const cell = resolveTableCell(o, r, c);
        const pf = printerFontFor(cell.fontFamily);
        if (!pf) continue;
        // Only EXPLICIT bold/italic refuses: header cells are bold by schema default, and
        // refusing those would block every printer-font table with a header (the header
        // simply prints non-bold, as it did before this check existed).
        const explicit = cellStyle(o, r, c);
        const cellStyled = [((explicit?.bold ?? o.bold) ? 'bold' : ''), ((explicit?.italic ?? o.italic) ? 'italic' : '')].filter(Boolean);
        if (cellStyled.length) { gaps.push(`${name} cell R${r + 1}C${c + 1} uses ${pf.family}, which cannot reproduce ${cellStyled.join(', ')}; use a TrueType font or bitmap text`); break outer2; }
        if (pf.tspl2Only && format === 'tspl') { gaps.push(`${name} cell R${r + 1}C${c + 1} uses ${pf.family}, which needs TSPL2 firmware (TSPL v1 has no such font)`); break outer2; }
        const raw = o.cells?.[r]?.[c] ?? '';
        if (pf.uppercaseOnly && format !== 'epl' && /[a-z]/.test(raw.replace(/\{[^}]*\}/g, ''))) { gaps.push(`${name} cell R${r + 1}C${c + 1} uses ${pf.family}, an uppercase-only font — lowercase letters cannot be printed in it`); break outer2; }
      }
    }
    if (!asBitmap && o.type === 'shape' && (o.shape === 'rect' || o.shape === 'ellipse' || o.shape === 'line') && Number.isFinite(o.opacity) && (o.opacity as number) < 1 && !((o.fill === undefined || o.fill === 'none') && o.stroke === 'none')) {
      gaps.push(`${name} (opacity ${o.opacity}) cannot be reproduced by native ${format.toUpperCase()} shapes; use PDF/PNG or a preset shape (rasterised)`);
    }
    if (!asBitmap && (format === 'epl' || format === 'tspl' || format === 'tspl2') && o.type === 'shape' && o.shape === 'line' && (o.x2 !== undefined || o.y2 !== undefined)) {
      if ((o.x2 !== undefined && toMm(o.x2, o.unit) < 0) || (o.y2 !== undefined && toMm(o.y2, o.unit) < 0)) {
        gaps.push(`${name} (line endpoint) has negative coordinates, which ${format.toUpperCase()} cannot emit`);
      }
    }
    if (!asBitmap && (format === 'epl' || format === 'tspl' || format === 'tspl2') && o.type === 'text') {
      const rot = ((o.rotation ?? 0) % 360 + 360) % 360;
      if (rot === 90 || rot === 270) {
        const rawText = interpolate(o.text ?? '', ctx);
        const multiline = /\r\n|\r|\n/.test(rawText) || (o.wrap && textBlockInfo(o, ctx, normalizeDpi(options.dpi, 203)).lines > 1);
        if (multiline) gaps.push(`${name} (rotated multiline text) stacks along the wrong axis in native ${format.toUpperCase()}; use PDF/PNG or unrotated text`);
        if ((format === 'tspl' || format === 'tspl2') && (o.align === 'center' || o.align === 'right')) gaps.push(`${name} (rotated ${o.align}-aligned text) cannot be anchored by native ${format.toUpperCase()}`);
      }
    }
    if (o.type === 'text' && !asBitmap && format === 'epl') {
      // EPL's A command anchors text at its top-left; there is no justification or
      // word-wrap command, so aligned/wrapped text would print in the wrong place.
      if ((o.align ?? 'left') !== 'left') gaps.push(`${name} (text alignment) cannot be reproduced by EPL; use PDF or PNG`);
      else if (o.wrap) gaps.push(`${name} (wrapped text) cannot be reproduced by EPL; use PDF or PNG`);
    }
    if (o.type === 'text' && !asBitmap && (format === 'zpl' || format === 'epl')) {
      const info = textBlockInfo(o, ctx, normalizeDpi(options.dpi, 203));
      if (o.shrinkToFit && !info.fits) gaps.push(`${name} (shrink-to-fit) cannot be reproduced by ${format.toUpperCase()}; use PDF or PNG`);
      if (format === 'zpl' && o.wrap && info.lines > info.maxLines) gaps.push(`${name} (wrapped text) overflows its box; ZPL would truncate the extra lines`);
    }
    if (o.type === 'text' && !asBitmap && ((o.lineHeight ?? 1.2) < 1)) {
      // ZPL ^FB line spacing and TSPL BLOCK space go negative below lineHeight 1;
      // EPL's pitch stays a positive dot count, so only those two refuse.
      if (format === 'zpl' && (o.wrap || (o.align ?? 'left') !== 'left' || textBlockInfo(o, ctx, normalizeDpi(options.dpi, 203)).lines > 1)) gaps.push(`${name} (lineHeight ${o.lineHeight}) would need negative ZPL line spacing`);
      else if ((format === 'tspl' || format === 'tspl2') && (o.wrap || o.shrinkToFit)) gaps.push(`${name} (lineHeight ${o.lineHeight}) would need negative TSPL line spacing`);
    }
    if (o.type === 'shape' && (o.shape === 'rect' || o.shape === 'ellipse' || o.shape === 'line') && o.lineStyle && o.lineStyle !== 'solid' && o.stroke !== 'none' && !(needsBitmapFor(o, format, doc.page) && (options.bitmaps as Record<string, unknown> | undefined)?.[o.id])) {
      gaps.push(`${name} (${o.lineStyle} outline) cannot be drawn by ${format.toUpperCase()}; preset shapes are rasterised with their dashing`);
    }
    if (o.type === 'shape' && o.shape === 'line' && format === 'zpl' && (o.x2 !== undefined || o.y2 !== undefined) && !(zplLineEndpoint(o) && ((o.rotation ?? 0) % 360 + 360) % 360 === 0)) {
      gaps.push(`${name} (line to a custom endpoint) cannot be drawn by ZPL; ^GD only connects box corners`);
    }
    if (o.type === 'table' && !asBitmap && format === 'epl') {
      // EPL A-text anchors at its top-left: only left-aligned cells can be placed faithfully.
      outer: for (let r = 0; r < o.rows; r++) for (let c = 0; c < o.columns; c++) {
        if (resolveTableCell(o, r, c).align !== 'left') { gaps.push(`${name} (cell alignment) cannot be reproduced by EPL; use ZPL, TSPL2, PDF or PNG`); break outer; }
      }
    }
    if (o.type === 'shape' && o.shape === 'line' && format !== 'zpl' && o.stroke !== 'none' && (o.x2 !== undefined || o.y2 !== undefined) && ((o.rotation ?? 0) % 360 + 360) % 360 !== 0) {
      gaps.push(`${name} (rotated line to a custom endpoint) cannot be reproduced by ${format.toUpperCase()}`);
    }
    if (format === 'epl' && o.invert) {
      // Filled rects invert via LW and text via its R flag; EPL has no reverse for
      // barcode fields or outline-only shapes/lines.
      if (o.type === 'barcode') gaps.push(`${name} (inverted barcode) cannot be reproduced by EPL; use PDF or PNG`);
      else if (o.type === 'shape' && !(o.shape === 'rect' && o.fill && o.fill !== 'none') && needsBitmapFor(o, format, doc.page) === false) {
        gaps.push(`${name} (inverted outline) cannot be reproduced by EPL; use PDF or PNG`);
      }
    }
    if (o.type === 'shape' && o.shape === 'line') {
      const r = ((o.rotation ?? 0) % 360 + 360) % 360;
      if ((r === 90 || r === 270) && Math.min(o.width, o.height) > (o.strokeWidth ?? 0.3)) {
        gaps.push(`${name} (rotated diagonal line) cannot be drawn in ${format.toUpperCase()}`);
      }
    }
    if (needsBitmapFor(o, format, doc.page) && !bitmapsSupported) gaps.push(`${name} (${o.type}${o.type === 'shape' ? ` ${o.shape}` : ''}) needs a bitmap, which ${format.toUpperCase()} output does not include`);
    if (typeof o.rotation === 'number' && o.rotation % 90 !== 0 && !asBitmap) gaps.push(`${name} has rotation ${o.rotation}°; ${format.toUpperCase()} supports only multiples of 90° (bitmap objects are rasterised rotated)`);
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

/** ZPL ^GD orientation when the line's endpoints are its box corners, else undefined. */
function zplLineEndpoint(o: LabelObject): 'R' | 'L' | undefined {
  if (o.type !== 'shape' || o.shape !== 'line' || (o.x2 === undefined && o.y2 === undefined)) return undefined;
  const x = toMm(o.x, o.unit), y = toMm(o.y, o.unit);
  const x2 = o.x2 !== undefined ? toMm(o.x2, o.unit) : x + toMm(o.width, o.unit);
  const y2 = o.y2 !== undefined ? toMm(o.y2, o.unit) : y + toMm(o.height, o.unit);
  const w = toMm(o.width, o.unit), h = toMm(o.height, o.unit);
  const corners = Math.abs(Math.abs(x2 - x) - w) < 0.01 && Math.abs(Math.abs(y2 - y) - h) < 0.01;
  if (!corners) return undefined;
  return (x2 - x) * (y2 - y) >= 0 ? 'R' : 'L';
}

interface TableDrawRow { source: number; y: number; h: number }
/** Drawing rows of a table in dots relative to the box top: template rows by weight, then
 *  (for repeat=records) one row per record at the last template row's height. */
function tableDrawRows(o: import('./types.js').TableObject, h: number, repeatCount: number | null): TableDrawRow[] {
  if (!(o.rows >= 1)) return [];
  const spans = rowSpans(o);
  const rows: TableDrawRow[] = [];
  const dot = (i: number) => Math.round(spans[i]![0] * h);
  const heightOf = (i: number) => Math.max(1, Math.round(spans[i]![1] * h) - dot(i));
  const tpl = o.rows - 1;
  if (repeatCount === null) return spans.map((_, r) => ({ source: r, y: dot(r), h: heightOf(r) }));
  for (let r = 0; r < tpl; r++) rows.push({ source: r, y: dot(r), h: heightOf(r) });
  const lastH = heightOf(tpl);
  for (let k = 0; k < repeatCount; k++) rows.push({ source: tpl, y: dot(tpl) + k * lastH, h: lastH });
  return rows;
}
/** Column rects in dots relative to the box left (cumulative rounding tiles exactly). */
function tableCols(o: import('./types.js').TableObject, w: number): { x: number; w: number }[] {
  return columnSpans(o).map(([a, b]) => ({ x: Math.round(a * w), w: Math.max(1, Math.round(b * w) - Math.round(a * w)) }));
}
/** Vertical start (dots from the cell top) of a text block of `blockH` in a cell of `ch`. */
function cellTextY(va: ResolvedTableCell['verticalAlign'], ch: number, blockH: number, pad: number): number {
  if (va === 'top') return pad;
  if (va === 'bottom') return Math.max(0, ch - pad - blockH);
  return Math.max(0, Math.round((ch - blockH) / 2));
}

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
  if (o.stretch) {
    // Stretched: the X dimension is the widest whole-dot module that fits the box width
    // (bars and spaces widen together), bars take the box height minus the caption band —
    // the same geometry the canvas previews (render.ts stretchedLinear).
    const dpiS = normalizeDpi(options.dpi, 203);
    const qS = o.quietZone && o.quietZone > 0 ? dots(o.quietZone, dpiS) : 0;
    const module = stretchModule(fit.modules, Math.max(0, w - 2 * qS), maxModule);
    const band = o.humanReadable ? captionBandDots(o, dpiS) : 0;
    const barH = Math.max(10, h - band);
    const rotS = ((o.rotation ?? 0) % 360 + 360) % 360;
    if (rotS !== 0) return { x, y, module, barH };
    return { x: x + qS + Math.max(0, Math.round((w - 2 * qS - fit.modules * module) / 2)), y, module, barH };
  }
  const k = Math.min(w / fit.viewWidth, h / fit.viewHeight); // dots per viewBox unit
  const ideal = (k * fit.barsWidth) / fit.modules;
  // quietZone (mm) is reserved inside the box: the bars fit the remaining width and sit inset.
  const q = o.quietZone && o.quietZone > 0 ? dots(o.quietZone, normalizeDpi(options.dpi, 203)) : 0;
  const availW = Math.max(fit.modules, w - 2 * q);
  const module = Math.max(1, Math.min(maxModule, Math.round(ideal), Math.floor(availW / fit.modules)));
  const barH = Math.max(10, Math.round(fit.barsHeight * k));
  const rot = ((o.rotation ?? 0) % 360 + 360) % 360;
  if (rot !== 0) return { x, y, module, barH };
  return {
    x: x + q + Math.max(0, Math.round((w - 2 * q - fit.modules * module) / 2)),
    y: y + Math.max(0, Math.round((h - fit.viewHeight * k) / 2)),
    module, barH,
  };
}

/** Whole-dot X dimension for a stretched linear barcode: as wide as the box allows (1..max). */
export function stretchModule(modules: number, availDots: number, maxModule = 10): number {
  return Math.max(1, Math.min(maxModule, Math.floor(availDots / Math.max(1, modules))));
}

/** Height in dots of a stretched barcode's human-readable band (font size + 25%). */
function captionBandDots(o: BarcodeObject, dpi: number): number {
  return Math.round((((o.fontSize ?? 8) * 25.4) / 72) * 1.25 / 25.4 * dpi);
}

/**
 * Wide:narrow ratio of the two-width symbologies as the canvas (bwip-js) encodes them —
 * measured from bwip's bar/space widths. The printer must use the same ratio or the
 * printed symbol is narrower/wider than designed (TSPL's fixed 2:1 shrank Code 39).
 */
const TWO_WIDTH_RATIO: Record<string, number> = {
  code39: 3, code39ext: 3, rationalizedCodabar: 3, industrial2of5: 3, code11: 3, matrix2of5: 3, code32: 3,
  interleaved2of5: 2, itf14: 2, msi: 2,
};
export const wideRatio = (bwip: string, fallback: number): number => TWO_WIDTH_RATIO[bwip] ?? fallback;

/** Dots of padding buildBitmaps adds around a stroked shape/symbol solo raster (stroke is centred on the path, so half of it falls outside the box). */
export function bitmapPadDots(o: LabelObject, dpi: number): number {
  if (o.type !== 'shape' && o.type !== 'symbol') return 0;
  const sw = (o as { strokeWidth?: number }).strokeWidth ?? (o.type === 'symbol' ? 0.4 : 0.3);
  return Math.ceil(dots(sw, dpi) / 2) + 1;
}

/** Top-left for a rasterised object: cardinal rotations keep the box centre, swapping w/h at 90°/270°. */
function bitmapAt(o: LabelObject, x: number, y: number, w: number, h: number, dpi = 203, bm?: Bitmap1, allowNegative = false): [number, number] {
  const r = ((o.rotation ?? 0) % 360 + 360) % 360;
  if (r % 90 !== 0 && bm) {
    // Arbitrary rotation: the bitmap is the rotated bounding box (pad included), centred
    // on the object's centre — place by centre, not by the unrotated box corner.
    const bx = Math.round(x + w / 2 - bm.width / 2), by = Math.round(y + h / 2 - bm.height / 2);
    return allowNegative ? [bx, by] : [Math.max(0, bx), Math.max(0, by)];
  }
  const [bx, by] = rotBox(o, x, y, w, h);
  const pad = bm?.pad ?? 0;
  // ZPL accepts a negative ^FO origin (the printer clips), so a padded bitmap at the
  // sheet edge lands at its true position; EPL/TSPL coordinates are unsigned, clamp there.
  return allowNegative ? [bx - pad, by - pad] : [Math.max(0, bx - pad), Math.max(0, by - pad)];
}

/** Text transform, mirroring render.ts transformText (printer generators must not drop it). */
function applyTextTransform(s: string, mode: TextObject['transform']): string {
  switch (mode) {
    case 'upper': return s.toUpperCase();
    case 'lower': return s.toLowerCase();
    case 'title': return titleCase(s);
    case 'sentence': return s.charAt(0).toUpperCase() + s.slice(1).toLowerCase();
    default: return s;
  }
}

/** `^A<id><rot>,h,w` for a font family at wanted height `fh` dots: a chosen bitmap font
 *  snaps to a whole multiple (1-10x) of its matrix; the scalable font 0 (and any font the
 *  language has no resident equivalent for) takes the exact size. */
function zplFontStr(family: string | undefined, fh: number, rot: string): string {
  const def = printerFontFor(family);
  if (def?.zplId && def.zplId !== '0' && def.zplBase) {
    const mag = Math.min(10, Math.max(1, Math.round(fh / def.zplBase[0])));
    return `^A${def.zplId}${rot},${def.zplBase[0] * mag},${def.zplBase[1] * mag}`;
  }
  return `^A0${rot},${fh},${fh}`;
}

/** TSPL font selection: resident/emulated font id + magnification + resulting glyph height
 *  in dots. Font "0" is sized in points (its mult params are points, not multipliers).
 *  Without a printer font this is the established default: font "3" at want/24. */
function tsplFontSel(family: string | undefined, wantDots: number, sizePt: number): { id: string; mult: number; glyphH: number } {
  const def = printerFontFor(family);
  if (def?.tsplId === '0') return { id: '0', mult: Math.max(1, Math.round(sizePt)), glyphH: Math.max(1, wantDots) };
  if (def?.tsplId && def.tsplBaseH) {
    const mult = Math.min(10, Math.max(1, Math.round(wantDots / def.tsplBaseH)));
    return { id: def.tsplId, mult, glyphH: def.tsplBaseH * mult };
  }
  const mult = Math.max(1, Math.min(10, Math.round(wantDots / 24)));
  return { id: '3', mult, glyphH: 24 * mult };
}

/** Extra top offset so a text block anchors like the SVG renderer (verticalAlign defaults to middle there). */
function textBlockDy(o: TextObject, blockH: number, h: number): number {
  const va = o.verticalAlign ?? 'middle';
  if (va === 'top') return 0;
  if (va === 'bottom') return Math.max(0, h - blockH);
  return Math.max(0, Math.round((h - blockH) / 2));
}

interface TextBlockInfo { lines: number; pitch: number; fits: boolean; maxLines: number }
/** Estimated wrapped block geometry, mirroring render.ts's 0.55em glyph estimate. */
function textBlockInfo(o: TextObject, ctx: InterpolateContext, dpi: number): TextBlockInfo {
  const fh = dots(((o.fontSize ?? 10) * 25.4) / 72, dpi);
  const pitch = Math.max(1, Math.round(fh * (o.lineHeight ?? 1.2)));
  const boxW = dots(toMm(o.width, o.unit), dpi);
  const boxH = dots(toMm(o.height, o.unit), dpi);
  const charDots = dots(toMm(Math.max(0, Number.isFinite(o.charSpacing) ? (o.charSpacing as number) : 0), o.unit), dpi);
  const advance = Math.max(1, fh * 0.55 + charDots);
  const maxChars = Math.max(1, Math.floor(boxW / advance));
  let lines = 0;
  let longest = 0;
  for (const paragraph of applyTextTransform(interpolate(o.text ?? '', ctx), o.transform).split(/\r\n|\r|\n/)) {
    if (!o.wrap) { lines++; longest = Math.max(longest, graphemeCount(paragraph)); continue; }
    if (!paragraph) { lines++; continue; }
    let line = '';
    for (const word of paragraph.split(/\s+/)) {
      const candidate = line ? `${line} ${word}` : word;
      if (graphemeCount(candidate) > maxChars && line) { lines++; longest = Math.max(longest, graphemeCount(line)); line = word; }
      else line = candidate;
    }
    lines++;
    longest = Math.max(longest, graphemeCount(line));
  }
  // Match the SVG renderer's fitsBox (lines × size × lineHeight): a single line at
  // lineHeight 1.2 needs the full pitch of height, not just the glyph height.
  const blockH = lines ? lines * pitch : 0;
  return { lines, pitch, fits: longest * advance <= boxW + 0.5 && blockH <= boxH + 0.5, maxLines: Math.max(1, Math.floor(boxH / pitch)) };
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
  const { cols, rows } = g;
  // Round once per offset from the exact millimetre geometry: rounding the cell and
  // gap separately and multiplying accumulated up to a millimetre of drift per column.
  const offsets: { dx: number; dy: number }[] = [];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      offsets.push({ dx: dots(g.left + c * (g.cellW + g.gapX), dpi), dy: dots(g.top + r * (g.cellH + g.gapY), dpi) });
    }
  }
  return { offsets, width: dots(g.width, dpi), height: dots(g.height, dpi), cols, rows };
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

/** Dots per module that fits a 2D symbol into its box (from barcodeFits), or undefined without a fit. */
function fitMag2d(fit: BarcodeFit | undefined, w: number, h: number, q = 0): number | undefined {
  if (!fit || fit.modules <= 0) return undefined;
  const scale = fit.barsWidth / fit.modules;
  const my = Math.max(1, Math.round(fit.barsHeight / Math.max(0.001, scale)));
  // quietZone reserves q dots on every side: the symbol must fit the remaining box.
  return Math.max(1, Math.floor(Math.min(Math.max(0, w - 2 * q) / fit.modules, Math.max(0, h - 2 * q) / my)));
}

/**
 * Native 2D magnification is capped by each command (TSPL QRCODE / ZPL ^BQ cell 1–10, …):
 * a symbol whose fitted module size exceeds the cap would print far smaller than the canvas
 * draws it (a 50 mm QR at 203 dpi came out ~55%). Such a symbol is sent instead as a bitmap
 * of the whole object box with the canvas's own module grid at the fitted whole-dot module
 * size, centred like the native path, rotated like other bitmap objects.
 */
function oversized2dBitmap(o: BarcodeObject, fit: BarcodeFit | undefined, w: number, h: number, q: number, cap: number): Bitmap1 | undefined {
  const mag = fitMag2d(fit, w, h, q);
  const m = fit?.matrix;
  if (mag === undefined || mag <= cap || !m || m.cols <= 0 || m.rows <= 0) return undefined;
  const bw = Math.max(1, w), bh = Math.max(1, h);
  const rowBytes = Math.ceil(bw / 8);
  const bytes = new Uint8Array(rowBytes * bh);
  const ox = q + Math.max(0, Math.floor((bw - 2 * q - m.cols * mag) / 2));
  const oy = q + Math.max(0, Math.floor((bh - 2 * q - m.rows * mag) / 2));
  for (let r = 0; r < m.rows; r++) {
    for (let c = 0; c < m.cols; c++) {
      if (!m.cells[r * m.cols + c]) continue;
      for (let dy = 0; dy < mag; dy++) {
        const py = oy + r * mag + dy;
        if (py >= bh) break;
        for (let dx = 0; dx < mag; dx++) {
          const px = ox + c * mag + dx;
          if (px >= bw) break;
          bytes[py * rowBytes + (px >> 3)]! |= 0x80 >> (px & 7);
        }
      }
    }
  }
  return rotateBitmap1({ width: bw, height: bh, bytes }, o.rotation ?? 0);
}

/** Centred origin for a magnification-sized 2D symbol (canvas "meet" fit), like ZPL's origin2d. */
function origin2dCentered(fit: BarcodeFit | undefined, x: number, y: number, w: number, h: number, q: number, mag: number): [number, number] {
  const d = fitDims2d(fit);
  if (!d) return [x + q, y + q];
  return [
    Math.min(x + q + Math.max(0, Math.round((w - 2 * q - d.cols * mag) / 2)), x + Math.max(0, w - 1)),
    Math.min(y + q + Math.max(0, Math.round((h - 2 * q - d.rows * mag) / 2)), y + Math.max(0, h - 1)),
  ];
}

function fitDims2d(fit: BarcodeFit | undefined): { cols: number; rows: number } | undefined {
  if (!fit || fit.modules <= 0) return undefined;
  const scale = fit.barsWidth / fit.modules;
  return { cols: Math.max(1, Math.round(fit.modules)), rows: Math.max(1, Math.round(fit.barsHeight / Math.max(0.001, scale))) };
}

/** quietZone in dots (0 when unset): native 2D symbols are inset by this on every side. */
const qDots = (o: BarcodeObject, dpi: number): number => (o.quietZone && o.quietZone > 0 ? dots(o.quietZone, dpi) : 0);

function zplBarcode(o: BarcodeObject, x: number, y: number, w: number, h: number, data: string, module: number, barHeight?: number, fit?: BarcodeFit, q = 0): string[] {
  const s = resolveSymbology(o.symbology);
  const r = zplRot(o.rotation);
  // Centred origin for a fitted 2D symbol: inset by the quiet zone, then centre the
  // symbol (cols×mag) in the remaining box, like the canvas "meet" fit.
  const origin2d = (mag: number): [number, number] => {
    const d = fitDims2d(fit);
    if (!d) return [Math.min(x + q, x + Math.max(0, w - 1)), Math.min(y + q, y + Math.max(0, h - 1))];
    return [
      Math.min(x + q + Math.max(0, Math.round((w - 2 * q - d.cols * mag) / 2)), x + Math.max(0, w - 1)),
      Math.min(y + q + Math.max(0, Math.round((h - 2 * q - d.rows * mag) / 2)), y + Math.max(0, h - 1)),
    ];
  };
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
      const mag = Math.min(10, fitMag2d(fit, w, h, q) ?? Math.max(1, Math.round(h / 60)));
      const ec = /^[LMQH]$/.test(o.errorCorrection ?? '') ? o.errorCorrection! : 'M';
      const [ox, oy] = origin2d(mag);
      return [`^FO${ox},${oy}^BQ${r},2,${mag},${ec}^FH^FD${ec}A,${zplText(data)}^FS`];
    }
    case 'datamatrix': case 'datamatrixrectangular': {
      const mod = fitMag2d(fit, w, h, q) ?? Math.max(2, Math.round(h / 24));
      const [ox, oy] = origin2d(mod);
      // ^BXo,h,s,c,r,f,g,a — rectangular symbols pass aspect a=2 (g is the escape char).
      return [`^FO${ox},${oy}^BX${r},${mod},200${s.bwip === 'datamatrixrectangular' ? ',,,,_,2' : ''}${fd(data)}^FS`];
    }
    case 'gs1datamatrix': {
      // '_' is the ^BX escape (_1 = FNC1), so ^FH uses '\\' as its hex indicator here.
      const module = fitMag2d(fit, w, h, q) ?? Math.max(2, Math.round(h / 24));
      const [ox, oy] = origin2d(module);
      return [`^FO${ox},${oy}^BX${r},${module},200,,,,_^FH\\^FD_1${gs1Parts(data).map((p) => zplText(p, '\\')).join('_1')}^FS`];
    }
    case 'pdf417': {
      const sec = /^[0-8]$/.test(o.errorCorrection ?? '') ? o.errorCorrection! : '5';
      // Each PDF417 column is 17 modules wide plus 69 fixed modules (start/indicators/stop).
      const cols = Math.max(1, Math.min(30, Math.round(((w / Math.max(1, module)) - 69) / 17) || 1));
      return [`^FO${x + q},${y + q}^B7${r},${Math.max(2, Math.round(h / 20))},${sec},${cols},,N${fd(data)}^FS`];
    }
    case 'code11': return [`^FO${x},${y}^B1${r},N,${barH},${hr},N${fd(data)}^FS`];
    case 'plessey': return [`^FO${x},${y}^BP${r},${barH},${hr},N,N${fd(data)}^FS`];
    case 'industrial2of5': return [`^FO${x},${y}^BI${r},${barH},${hr},N${fd(data)}^FS`];
    case 'micropdf417': return [`^FO${x},${y}^BF${r},${Math.max(1, Math.round(h / 20))},0${fd(data)}^FS`];
    case 'code49': return [`^FO${x},${y}^B4${r},${barH},${hr},0${fd(data)}^FS`];
    case 'codablockf': return [`^FO${x},${y}^BB${r},${Math.max(2, Math.round(h / 20))},Y,,,F${fd(data)}^FS`];
    case 'isbn': {
      const ean = isbnToEan13(data);
      if (ean) return [`^FO${x},${y}^BE${r},${barH},${hr},N${fd(ean)}^FS`];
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
    case 'azteccode': {
      const mag = Math.min(10, fitMag2d(fit, w, h, q) ?? Math.max(1, Math.round(h / 30)));
      const [ox, oy] = origin2d(mag);
      return [`^FO${ox},${oy}^B0${r},${mag},N,0${fd(data)}^FS`];
    }
    // ^BDm,n,t — mode, symbol number, total: there is NO orientation parameter (rotated
    // MaxiCode refuses in gaps). Mode 4 = standard symbol carrying the data whole, which
    // is what the canvas (bwip unstructured) encodes; mode 2 would expect a UPS postal header.
    case 'maxicode': return [`^FO${x + q},${y + q}^BD4${fd(data)}^FS`];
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
      if (bm) { const [bx, by] = bitmapAt(o, x, y, w, h, dpi, bm, true); out.push(`^FO${bx},${by}${reverse}${bitmapToZplGF(bm)}^FS`); continue; }
      switch (o.type) {
        case 'text': {
          const text = applyTextTransform(interpolate(o.text, ctx), o.transform);
          const fh = dots(((o.fontSize ?? 10) * 25.4) / 72, dpi);
          const textLines = text.split(/\r\n|\r|\n/);
          const lines = Math.max(1, textLines.length);
          const just = o.align === 'center' ? 'C' : o.align === 'right' ? 'R' : o.align === 'justify' ? 'J' : 'L';
          const lh = o.lineHeight ?? 1.2;
          const pitch = Math.max(1, Math.round(fh * lh));
          // ^FB wraps to textBlockInfo's line count, not the explicit \n count — the
          // vertical offset must use the wrapped count or the block overflows the box.
          const blockLines = o.wrap ? textBlockInfo(o, ctx, dpi).lines : lines;
          // At 90°/270° the block stacks along page X, so a page-Y offset is wrong (TSPL zeroes it too).
          const dy = (((o.rotation ?? 0) % 360 + 360) % 360 % 180 !== 0) ? 0 : textBlockDy(o, (blockLines - 1) * pitch + fh, h);
          // ^FB wraps at the box width, so a single left-aligned unwrapped line is sent plain
          // (it overflows the box like the SVG renderer instead of wrapping mid-word).
          if (o.wrap || just !== 'L' || lines > 1) {
            const maxLines = o.wrap ? Math.max(lines, Math.floor(h / pitch)) : lines;
            const lineSpace = Math.round(fh * (lh - 1));
            out.push(`^FO${x},${y + dy}${reverse}${zplFontStr(o.fontFamily, fh, zplRot(o.rotation))}^FB${w},${maxLines},${lineSpace},${just},0^FH^FD${textLines.map((l) => zplText(l)).join('\\&')}^FS`);
          } else {
            out.push(`^FO${x},${y + dy}${reverse}${zplFontStr(o.fontFamily, fh, zplRot(o.rotation))}^FH^FD${zplText(textLines[0] ?? '')}^FS`);
          }
          break;
        }
        case 'barcode': {
          // No stripControl here: ^FH hex-escapes control bytes, so ZPL encodes them
          // faithfully (EPL/TSPL refuse them in printerLanguageGaps instead).
          const data = interpolate(o.data, ctx);
          const fallback = Math.max(1, Math.min(10, Math.round(dpi / 100)));
          const p = options.barcodeFits?.[o.id] ? linearPlacement(o, options, x, y, w, h, fallback, o.humanReadable ? 30 : 0) : undefined;
          const module = p?.module ?? fallback;
          // 2D symbologies place themselves (quiet-zone inset + centring inside zplBarcode);
          // linear ones use linearPlacement's fitted origin.
          const is2d = resolveSymbology(o.symbology).family === '2d';
          if (is2d) {
            const bwip2 = resolveSymbology(o.symbology).bwip;
            // ^BQ / ^B0 magnification 1–10; ^BX module height has no small cap.
            const cap = bwip2 === 'qrcode' || bwip2 === 'azteccode' ? 10 : Infinity;
            const big = oversized2dBitmap(o, options.barcodeFits?.[o.id], w, h, qDots(o, dpi), cap);
            if (big) { const [bx, by] = bitmapAt(o, x, y, w, h, dpi, big, true); out.push(`^FO${bx},${by}${reverse}${bitmapToZplGF(big)}^FS`); break; }
          }
          out.push(`^BY${module},${wideRatio(resolveSymbology(o.symbology).bwip, 3)},${p?.barH ?? h}`, ...zplBarcode(o, is2d ? x : (p?.x ?? x), is2d ? y : (p?.y ?? y), w, h, data, module, p?.barH, options.barcodeFits?.[o.id], qDots(o, dpi)).map((l) => l.replace('^FD', `${reverse}^FD`)));
          break;
        }
        case 'shape': {
          const t = Math.max(1, dots(o.strokeWidth ?? 0.3, dpi));
          const fillAll = o.fill && o.fill !== 'none';
          const [rx, ry, rw, rh] = rotBox(o, x, y, w, h);
          // ^GB corner rounding r is an index 0..8: radius = (r/8) * (shorter side / 2).
          const rIdx = Math.min(8, Math.max(0, Math.round((Math.min(dots(o.radius ?? 0, dpi), Math.floor(Math.min(rw, rh) / 2)) * 8) / Math.max(1, Math.min(rw, rh) / 2))));
          if (!fillAll && o.stroke === 'none') break; // nothing to draw (SVG honours stroke:none too)
          if (o.shape === 'rect') out.push(`^FO${rx},${ry}${reverse}^GB${rw},${rh},${fillAll ? Math.min(rw, rh) : t},B,${rIdx}^FS`);
          else if (o.shape === 'ellipse') out.push(`^FO${rx},${ry}${reverse}^GE${rw},${rh},${fillAll ? Math.min(rw, rh) : t},B^FS`);
          else if (o.shape === 'line') {
            const gd = zplLineEndpoint(o) ?? 'R';
            if (rw <= t) out.push(`^FO${rx},${ry}${reverse}^GB${t},${Math.max(t, rh)},${t}^FS`);
            else if (rh <= t) out.push(`^FO${rx},${ry}${reverse}^GB${Math.max(t, rw)},${t},${t}^FS`);
            // ^GD orientation R connects top-left to bottom-right (the SVG slope); L is the mirror.
            // A custom endpoint may start at any corner: the field origin is the bbox top-left.
            else {
              const ex = o.x2 !== undefined ? dx + dots(toMm(o.x2, o.unit), dpi) : x + w;
              const ey = o.y2 !== undefined ? dy + dots(toMm(o.y2, o.unit), dpi) : y + h;
              const hasCustom = o.x2 !== undefined || o.y2 !== undefined;
              out.push(`^FO${hasCustom ? Math.min(rx, ex) : rx},${hasCustom ? Math.min(ry, ey) : ry}${reverse}^GD${rw},${rh},${t},B,${gd}^FS`);
            }
          } else out.push(`^FO${rx},${ry}${reverse}^GB${rw},${rh},${t}^FS`);
          break;
        }
        case 'table': {
          const t = Math.max(1, dots(o.borderWidth ?? 0.2, dpi));
          const repeat = o.repeat === 'records' && ctx.records?.length ? ctx.records.slice(0, o.maxRows ?? 200) : null;
          const tpl = o.rows - 1;
          const drawRows = tableDrawRows(o, h, repeat ? repeat.length : null);
          const cols = tableCols(o, w);
          drawRows.forEach((row, ri) => {
            const inRepeat = !!repeat && ri >= tpl;
            const rowCtx = inRepeat ? { ...ctx, record: { ...(ctx.defaults ?? {}), ...repeat![ri - tpl]! }, index: ri - tpl } : ctx;
            const cy = y + row.y, ch = row.h;
            for (let c = 0; c < o.columns; c++) {
              const cell = resolveTableCell(o, row.source, c);
              const cx = x + cols[c]!.x, cw = cols[c]!.w;
              if (cell.fill) out.push(`^FO${cx},${cy}^GB${cw},${ch},${ch}^FS`);
              out.push(`^FO${cx},${cy}^GB${cw + t},${ch + t},${t}^FS`);
              const v = interpolate(o.cells?.[row.source]?.[c] ?? '', rowCtx);
              if (!v) continue;
              const fh = dots((cell.fontSize * 25.4) / 72, dpi);
              const pad = dots(cell.padding ?? o.padding ?? 1, dpi);
              const lines = v.split(/\r\n|\r|\n/);
              const pitch = Math.max(1, Math.round(fh * 1.2));
              const ty = cy + cellTextY(cell.verticalAlign, ch, lines.length * pitch, pad);
              const rev = cell.fill ? '^FR' : reverse;
              const just = cell.align === 'center' ? 'C' : cell.align === 'right' ? 'R' : 'L';
              lines.forEach((line, li) => {
                const fx = just === 'L' ? cx + pad : cx;
                const fw = Math.max(1, just === 'L' ? cw - pad : cw);
                out.push(`^FO${fx},${ty + li * pitch}${rev}${zplFontStr(cell.fontFamily, fh, 'N')}^FB${fw},1,0,${just},0^FH^FD${zplText(line)}^FS`);
              });
            }
          });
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
      if (bm) { const [bx, by] = bitmapAt(o, x, y, w, h, dpi, bm); out.push(bitmapToEplGW(bm, bx, by, pageInvert !== !!o.invert)); continue; }
      if (o.type === 'text') {
        // White-on-black = reverse flag.
        const want = dots(((o.fontSize ?? 10) * 25.4) / 72, dpi);
        const font = printerFontFor(o.fontFamily)?.eplId ?? eplFont(o.fontSize ?? 10, dpi);
        const reverse = (pageInvert !== !!o.invert) ? 'R' : 'N';
        const pitch = Math.max(0, Math.round(want * (o.lineHeight ?? 1.2)));
        const lines = applyTextTransform(interpolate(o.text, ctx), o.transform).split(/\r\n|\r|\n/);
        const dy = (((o.rotation ?? 0) % 360 + 360) % 360 % 180 !== 0) ? 0 : textBlockDy(o, (lines.length - 1) * pitch + want, h);
        lines.forEach((line, i) => {
          out.push(`A${x},${y + dy + i * pitch},${r},${font},1,1,${reverse},${eplQuote(line)}`);
        });
      } else if (o.type === 'barcode') {
        const data = interpolate(o.data, ctx);
        const s = resolveSymbology(o.symbology);
        const q = qDots(o, dpi);
        const fit2d = options.barcodeFits?.[o.id];
        const eplCap = s.bwip === 'qrcode' ? 10 : s.bwip === 'datamatrix' ? 40 : s.bwip === 'azteccode' ? 55 : 0;
        const big = eplCap ? oversized2dBitmap(o, fit2d, w, h, q, eplCap) : undefined;
        if (big) { const [bx, by] = bitmapAt(o, x, y, w, h, dpi, big); out.push(bitmapToEplGW(big, bx, by, pageInvert !== !!o.invert)); continue; }
        if (s.bwip === 'qrcode') { const mag = Math.min(10, fitMag2d(fit2d, w, h, q) ?? Math.max(1, Math.round(h / 60))); const [ox, oy] = origin2dCentered(fit2d, x, y, w, h, q, mag); out.push(`b${ox},${oy},Q,m2,s${mag},${eplQuote(data)}`); continue; }
        if (s.bwip === 'datamatrix') {
          // EPL2 manual: c/r are the symbol's column/row counts and h the minimum module
          // size in dots (1–40) — not cell dimensions. Without a fit, let the printer
          // auto-calculate the geometry and only pin a module size.
          const dims = fitDims2d(fit2d);
          const mag = Math.min(40, Math.max(1, fitMag2d(fit2d, w, h, q) ?? Math.round(h / 24)));
          const [ox, oy] = origin2dCentered(fit2d, x, y, w, h, q, mag);
          out.push(`b${ox},${oy},D,h${mag}${dims ? `,c${dims.cols},r${dims.rows}` : ''},${eplQuote(data)}`);
          continue;
        }
        if (s.bwip === 'azteccode') { const mag = Math.min(55, Math.max(1, fitMag2d(fit2d, w, h, q) ?? Math.round(h / 24))); const [ox, oy] = origin2dCentered(fit2d, x, y, w, h, q, mag); out.push(`b${ox},${oy},A,d${mag},${eplQuote(data)}`); continue; }
        if (s.bwip === 'maxicode') { out.push(`b${x},${y},M,m4,${eplQuote(data)}`); continue; }
        if (s.bwip === 'pdf417') { out.push(`b${x + q},${y + q},P,${Math.max(1, w - 2 * q)},${Math.max(1, h - 2 * q)},${eplQuote(data)}`); continue; }
        const type: Record<string, string> = {
          code128: '1', 'gs1-128': '1E', code39: '3', code39ext: '3', code93: '9', ean13: 'E30', ean8: 'E80',
          upca: 'UA0', upce: 'UE0', interleaved2of5: '2', itf14: '2', rationalizedCodabar: 'K', msi: 'M1',
        };
        const payload = s.gs1 ? gs1EplPayload(data) : data;
        // Without a fit, `h` (full box) stays the bar height as before.
        const p = options.barcodeFits?.[o.id] ? linearPlacement(o, options, x, y, w, h, narrow, 0) : { x, y, module: narrow, barH: h };
        out.push(`B${p.x},${p.y},${r},${type[s.bwip] ?? '1'},${p.module},${p.module * wideRatio(s.bwip, 3)},${p.barH},${o.humanReadable ? 'B' : 'N'},${s.gs1 ? eplQuoteGs1(payload) : eplQuote(payload)}`);
      } else if (o.type === 'shape') {
        const t = Math.max(1, dots(o.strokeWidth ?? 0.3, dpi));
        const [rx, ry, rw, rh] = rotBox(o, x, y, w, h);
        const shapeInvert = pageInvert !== !!o.invert;
        const fillAll = !!(o.fill && o.fill !== 'none');
        if (!fillAll && o.stroke === 'none') continue;
        if (o.shape === 'line' && (o.x2 !== undefined || o.y2 !== undefined || (w > t && h > t))) {
          // Diagonal with a custom endpoint when x2/y2 are given (absolute page coords).
          const ex = o.x2 !== undefined ? dx + dots(toMm(o.x2, o.unit), dpi) : x + w;
          const ey = o.y2 !== undefined ? dy + dots(toMm(o.y2, o.unit), dpi) : y + h;
          out.push(`LS${x},${y},${t},${ex},${ey}`); // diagonal (EPL2 LS)
        }
        else if (o.shape === 'line') out.push(`LO${rx},${ry},${Math.max(t, rw)},${Math.max(t, rh <= t ? t : rh)}`);
        else if (fillAll) out.push(shapeInvert ? `LW${rx},${ry},${rw},${rh}` : `LO${rx},${ry},${rw},${rh}`);
        else out.push(`X${rx},${ry},${t},${rx + rw},${ry + rh}`);
      } else if (o.type === 'table') {
        // One `X` box per cell, text in the cell — mirrors the ZPL table layout.
        // (EPL text only anchors top-left; non-left alignment is refused in printerLanguageGaps.)
        const t = Math.max(1, dots(o.borderWidth ?? 0.2, dpi));
        const reverse = (pageInvert !== !!o.invert) ? 'R' : 'N';
        const repeat = o.repeat === 'records' && ctx.records?.length ? ctx.records.slice(0, o.maxRows ?? 200) : null;
        const tpl = o.rows - 1;
        const drawRows = tableDrawRows(o, h, repeat ? repeat.length : null);
        const cols = tableCols(o, w);
        drawRows.forEach((row, ri) => {
          const inRepeat = !!repeat && ri >= tpl;
          const rowCtx = inRepeat ? { ...ctx, record: { ...(ctx.defaults ?? {}), ...repeat![ri - tpl]! }, index: ri - tpl } : ctx;
          const cy = y + row.y, ch = row.h;
          for (let c = 0; c < o.columns; c++) {
            const cell = resolveTableCell(o, row.source, c);
            const cx = x + cols[c]!.x, cw = cols[c]!.w;
            if (cell.fill) out.push(`LO${cx},${cy},${cw},${ch}`);
            out.push(`X${cx},${cy},${t},${cx + cw + t},${cy + ch + t}`);
            const v = interpolate(o.cells?.[row.source]?.[c] ?? '', rowCtx);
            if (!v) continue;
            const want = dots((cell.fontSize * 25.4) / 72, dpi);
            const font = printerFontFor(cell.fontFamily)?.eplId ?? eplFont(cell.fontSize, dpi);
            const pad = dots(cell.padding ?? o.padding ?? 1, dpi);
            const lines = v.split(/\r\n|\r|\n/);
            const pitch = Math.max(1, Math.round(want * 1.2));
            const ty = cy + cellTextY(cell.verticalAlign, ch, lines.length * pitch, pad);
            lines.forEach((line, li) => {
              out.push(`A${cx + pad},${ty + li * pitch},0,${font},1,1,${cell.fill ? 'R' : reverse},${eplQuote(line)}`);
            });
          }
        });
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
  // TSPL works in millimetres; the sheet size includes gaps and margins. Use the exact
  // millimetre geometry (converting the rounded dot total back would requantise SIZE).
  const sheetMm = sheetGrid(doc.page, options.single);
  const sizeMm = `${sheetMm.width.toFixed(1)} mm,${sheetMm.height.toFixed(1)} mm`;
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
    `SIZE ${sizeMm}`,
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
      if (bm) { const [bx, by] = bitmapAt(o, x, y, w, h, dpi, bm); out.push(bitmapToTsplBitmap(bm, bx, by, !!o.invert)); continue; }
      if (o.type === 'text') {
        const want = dots(((o.fontSize ?? 10) * 25.4) / 72, dpi);
        const sel = tsplFontSel(o.fontFamily, want, o.fontSize ?? 10);
        const lh = o.lineHeight ?? 1.2;
        const text = applyTextTransform(interpolate(o.text, ctx), o.transform);
        if (o.wrap || o.shrinkToFit) {
          // BLOCK wraps inside the box: [space,]align,]fit — space is extra dots between lines.
          const space = Math.round(sel.glyphH * (lh - 1));
          const align = o.align === 'center' ? 2 : o.align === 'right' ? 3 : 1;
          const content = utf8ByteString(`"${text.split(/\r\n|\r|\n/).map(tsplEscape).join('\\[L]')}"`);
          out.push(`BLOCK ${x},${y},${w},${h},"${sel.id}",${rot},${sel.mult},${sel.mult},${space},${align},${o.shrinkToFit ? 1 : 0},${content}`);
        } else {
          // TEXT alignment (manual: 1 left, 2 centre, 3 right) anchors on the reference point,
          // so centre/right anchor on the box centre/right edge. Skipped at 90°/270°.
          const centred = rot % 180 === 0 && o.align === 'center';
          const righted = rot % 180 === 0 && o.align === 'right';
          const tx = centred ? x + Math.round(w / 2) : righted ? x + w : x;
          const suffix = centred ? ',2' : righted ? ',3' : '';
          const pitch = Math.round(sel.glyphH * lh);
          const textLines = text.split(/\r\n|\r|\n/);
          const dy = rot % 180 === 0 ? textBlockDy(o, (textLines.length - 1) * pitch + sel.glyphH, h) : 0;
          textLines.forEach((line, i) => {
            out.push(`TEXT ${tx},${y + dy + i * pitch},"${sel.id}",${rot},${sel.mult},${sel.mult}${suffix},${tsplQuote(line)}`);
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
          const q = qDots(o, dpi);
          const fit = options.barcodeFits?.[o.id];
          const big = oversized2dBitmap(o, fit, w, h, q, 10);
          if (big) { const [bx, by] = bitmapAt(o, x, y, w, h, dpi, big); out.push(bitmapToTsplBitmap(big, bx, by)); if (o.invert) out.push(`REVERSE ${x},${y},${w},${h}`); continue; }
          const mag = Math.min(10, fitMag2d(fit, w, h, q) ?? Math.max(1, Math.round(h / 30)));
          const [ox, oy] = origin2dCentered(fit, x, y, w, h, q, mag);
          out.push(`QRCODE ${ox},${oy},${ec},${mag},A,${rot},${tsplQuote(data)}`);
          if (o.invert) out.push(`REVERSE ${x},${y},${w},${h}`);
          continue;
        }
        if (s.bwip === 'datamatrix' || s.bwip === 'datamatrixrectangular' || s.bwip === 'gs1datamatrix') {
          // DMATRIX options: a1 = rectangular, r# = rotation; GS1 data uses ~1 as the FNC1 separator.
          // Option order per the TSC manual: x# (module size), r# (rotation), a# (shape).
          const opts: string[] = [];
          if (rot !== 0) opts.push(`r${rot}`);
          if (s.bwip === 'datamatrixrectangular') opts.push('a1');
          const payload = s.bwip === 'gs1datamatrix' ? `~1${gs1Parts(data).join('~1')}` : data;
          const q = qDots(o, dpi);
          const fit = options.barcodeFits?.[o.id];
          // Without x# the printer picks its own default module size and ignores the box
          // (TSC manual: width/height are only the "expected area"), so the symbol printed far
          // smaller than designed. Pin the fitted module size; beyond x9 send a bitmap.
          const big = oversized2dBitmap(o, fit, w, h, q, 9);
          if (big) { const [bx, by] = bitmapAt(o, x, y, w, h, dpi, big); out.push(bitmapToTsplBitmap(big, bx, by)); if (o.invert) out.push(`REVERSE ${x},${y},${w},${h}`); continue; }
          const xm = fitMag2d(fit, w, h, q);
          if (xm !== undefined) opts.unshift(`x${Math.min(9, xm)}`);
          const [dx0, dy0] = xm !== undefined ? origin2dCentered(fit, x, y, w, h, q, Math.min(9, xm)) : [x + q, y + q];
          out.push(`DMATRIX ${dx0},${dy0},${Math.max(1, w - 2 * q - (dx0 - x - q))},${Math.max(1, h - 2 * q - (dy0 - y - q))}${opts.length ? `,${opts.join(',')}` : ''},${tsplQuote(payload)}`);
          if (o.invert) out.push(`REVERSE ${x},${y},${w},${h}`);
          continue;
        }
        if (s.bwip === 'azteccode') { const q = qDots(o, dpi); const fit = options.barcodeFits?.[o.id]; const big = oversized2dBitmap(o, fit, w, h, q, 20); if (big) { const [bx, by] = bitmapAt(o, x, y, w, h, dpi, big); out.push(bitmapToTsplBitmap(big, bx, by)); if (o.invert) out.push(`REVERSE ${x},${y},${w},${h}`); continue; } const mag = Math.min(20, fitMag2d(fit, w, h, q) ?? Math.max(1, Math.round(h / 24))); const [ox, oy] = origin2dCentered(fit, x, y, w, h, q, mag); out.push(`AZTEC ${ox},${oy},${rot},${mag},${tsplQuote(data)}`); if (o.invert) out.push(`REVERSE ${x},${y},${w},${h}`); continue; }
        if (s.bwip === 'maxicode') { out.push(`MAXICODE ${x},${y},4,${tsplQuote(data)}`); if (o.invert) out.push(`REVERSE ${x},${y},${w},${h}`); continue; }
        if (s.bwip === 'pdf417') { const q = qDots(o, dpi); out.push(`PDF417 ${x + q},${y + q},${Math.max(1, w - 2 * q)},${Math.max(1, h - 2 * q)},${rot},${tsplQuote(data)}`); if (o.invert) out.push(`REVERSE ${x},${y},${w},${h}`); continue; }
        if (s.bwip === 'codablockf' && tspl2) {
          // CODABLOCK x,y,rotation,[row height,]module width,] "content" — TSPL2 manual;
          // row height is in module widths (default 8), the printer derives the row count.
          out.push(`CODABLOCK ${x},${y},${rot},8,${narrow},${tsplQuote(data)}`); if (o.invert) out.push(`REVERSE ${x},${y},${w},${h}`); continue;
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
        out.push(`BARCODE ${p.x},${p.y},"${type[s.bwip] ?? '128'}",${p.barH},${o.humanReadable ? 2 : 0},${rot},${p.module},${p.module * wideRatio(s.bwip, 2)},${tsplQuote(payload)}`);
        if (o.invert) out.push(`REVERSE ${x},${y},${w},${h}`);
      } else if (o.type === 'shape') {
        const t = Math.max(1, dots(o.strokeWidth ?? 0.3, dpi));
        const [rx, ry, rw, rh] = rotBox(o, x, y, w, h);
        const fillAll = !!(o.fill && o.fill !== 'none');
        if (!fillAll && o.stroke === 'none') continue;
        if (o.shape === 'line' && (o.x2 !== undefined || o.y2 !== undefined || (w > t && h > t))) {
          const ex = o.x2 !== undefined ? dx + dots(toMm(o.x2, o.unit), dpi) : x + w;
          const ey = o.y2 !== undefined ? dy + dots(toMm(o.y2, o.unit), dpi) : y + h;
          out.push(`DIAGONAL ${x},${y},${ex},${ey},${t}`);
        }
        else if (o.shape === 'line') out.push(`BAR ${rx},${ry},${Math.max(t, rw)},${Math.max(t, rh <= t ? t : rh)}`);
        else if (o.shape === 'ellipse') out.push(`ELLIPSE ${rx},${ry},${rw},${rh},${t}`);
        else if (fillAll && (o.radius ?? 0) > 0) out.push(`BOX ${rx},${ry},${rx + rw},${ry + rh},${Math.ceil(Math.min(rw, rh) / 2)},${Math.min(dots(o.radius ?? 0, dpi), Math.floor(Math.min(rw, rh) / 2))}`);
        else if (fillAll) out.push(`BAR ${rx},${ry},${rw},${rh}`);
        else out.push(`BOX ${rx},${ry},${rx + rw},${ry + rh},${t},${Math.min(dots(o.radius ?? 0, dpi), Math.floor(Math.min(rw, rh) / 2))}`);
        if (o.invert) out.push(`REVERSE ${rx},${ry},${rw},${rh}`);
      } else if (o.type === 'table') {
        // One `BOX` per cell with its text — mirrors the ZPL table layout.
        const t = Math.max(1, dots(o.borderWidth ?? 0.2, dpi));
        const repeat = o.repeat === 'records' && ctx.records?.length ? ctx.records.slice(0, o.maxRows ?? 200) : null;
        const tpl = o.rows - 1;
        const drawRows = tableDrawRows(o, h, repeat ? repeat.length : null);
        const cols = tableCols(o, w);
        drawRows.forEach((row, ri) => {
          const inRepeat = !!repeat && ri >= tpl;
          const rowCtx = inRepeat ? { ...ctx, record: { ...(ctx.defaults ?? {}), ...repeat![ri - tpl]! }, index: ri - tpl } : ctx;
          const cy = y + row.y, ch = row.h;
          for (let c = 0; c < o.columns; c++) {
            const cell = resolveTableCell(o, row.source, c);
            const cx = x + cols[c]!.x, cw = cols[c]!.w;
            // No BAR fill first: TEXT draws black glyphs, then REVERSE flips the finished
            // cell (glyphs included) to white-on-black. Filling first would flip the
            // glyphs back to white-on-white and the header would print blank.
            out.push(`BOX ${cx},${cy},${cx + cw + t},${cy + ch + t},${t}`);
            const v = interpolate(o.cells?.[row.source]?.[c] ?? '', rowCtx);
            if (v) {
              const want = dots((cell.fontSize * 25.4) / 72, dpi);
              const sel = tsplFontSel(cell.fontFamily, want, cell.fontSize);
              const pad = dots(cell.padding ?? o.padding ?? 1, dpi);
              const lines = v.split(/\r\n|\r|\n/);
              const pitch = Math.round(sel.glyphH * 1.2);
              const ty = cy + cellTextY(cell.verticalAlign, ch, lines.length * pitch, pad);
              const tx = cell.align === 'center' ? cx + Math.round(cw / 2) : cell.align === 'right' ? cx + cw - pad : cx + pad;
              const suffix = cell.align === 'center' ? ',2' : cell.align === 'right' ? ',3' : '';
              lines.forEach((line, li) => {
                out.push(`TEXT ${tx},${ty + li * pitch},"${sel.id}",0,${sel.mult},${sel.mult}${suffix},${tsplQuote(line)}`);
              });
            }
            if (cell.fill) out.push(`REVERSE ${cx},${cy},${cw},${ch}`);
          }
        });
      }
    }
  }
  out.push(`PRINT 1,${normalizeCopies(options.copies)}`);
  // CRLF framing (and a terminated final PRINT) like TSC's own drivers emit: TSPL is
  // line-oriented and some firmware ignores LF-only jobs or an unterminated last line —
  // the spooler accepts them, the printer prints nothing.
  return `${out.join('\r\n')}\r\n`;
}
