import type { PDFDocument } from 'pdf-lib';
import type { LabelDocument, RenderFormat, RenderOptions } from './types.js';
import { barcodeErrors, barcodeFits, renderSVG, sheetSizeMM } from './render.js';
import { bitmapPadDots, printerLanguageGaps, toZPL, toEPL, toTSPL, toTSPL2 } from './printer-languages.js';
import { defaultFontFamily, labelFontFiles } from './fonts.js';
import { encodeBMP, encodePBM, encodeTIFF, printerBytes, rotateBitmap1, toBitmap1, type Raster } from './encoders.js';
import { rowSpans } from './table.js';
import { bitmapCacheKey, ditherBitmapFor, needsBitmapFor } from './printer-languages.js';
import { ensurePluginsFor } from './registry.js';
import { contextFor, effectiveObjects, isObjectVisible } from './templates.js';
import { normalizeCopies, normalizeDpi, sheetGrid } from './units.js';

// Native rasteriser and PDF writer load on first use, so the CLI, ZPL output and an
// idle server never pay for them.
let resvg: Promise<typeof import('@resvg/resvg-js')> | undefined;
const Resvg = async () => (await (resvg ??= import('@resvg/resvg-js'))).Resvg;
const pdfLib = () => import('pdf-lib');

export type { RenderFormat };

export function renderText(doc: LabelDocument, format: RenderFormat, options: RenderOptions = {}): string {
  // Native barcodes are sized like the designer draws them (see RenderOptions.barcodeFits).
  const fitted = (): RenderOptions => (options.barcodeFits ? options : { ...options, barcodeFits: barcodeFits(doc, options) });
  // Printer languages refuse what they cannot reproduce faithfully — in every entry
  // point (render/renderBatch/print), not just printLabel.
  if ((PRINTER_FORMATS as readonly string[]).includes(format)) {
    const fo = fitted();
    const gaps = printerLanguageGaps(doc, format as PrinterFormat, fo);
    if (gaps.length) throw new Error(`Cannot render as ${format.toUpperCase()}: ${gaps.join('; ')}`);
    // Encodability is format-independent: invalid barcode data must refuse here too,
    // not only in printLabel — otherwise /api/render and the CLI ship it to the printer.
    const bad = barcodeErrors(doc, fo);
    if (bad.length) throw new Error(`Cannot render as ${format.toUpperCase()}: ${bad.join('; ')}`);
  }
  switch (format) {
    case 'svg': return renderSVG(doc, options);
    case 'zpl': return toZPL(doc, fitted());
    case 'epl': return toEPL(doc, fitted());
    case 'tspl': return toTSPL(doc, fitted());
    case 'tspl2': return toTSPL2(doc, fitted());
    default: throw new Error(`Format ${format} is binary`);
  }
}

/**
 * Rasterize to PNG. The SVG is laid out at 96 dpi (CSS px) and resvg scales it
 * by dpi/96, so a 100 mm label at 300 dpi is exactly 1181 px wide.
 */
/** Largest raster we will allocate: 50 megapixels ≈ 200 MB RGBA. */
export const MAX_RASTER_PIXELS = 50_000_000;

async function rasterize(doc: LabelDocument, options: RenderOptions) {
  // Unencodable barcodes draw a red error box in the SVG (designer feedback); a raster
  // export must refuse instead of shipping that box as the printed/PDF label.
  const badBarcodes = barcodeErrors(doc, options);
  if (badBarcodes.length) throw new Error(`Cannot render: ${badBarcodes.join('; ')}`);
  const dpi = normalizeDpi(options.dpi, 300);
  const grid = sheetGrid(doc.page, options.single);
  const w = Math.ceil((grid.width * dpi) / 25.4), h = Math.ceil((grid.height * dpi) / 25.4);
  if (w * h > MAX_RASTER_PIXELS) {
    throw new Error(`Output would be ${w}×${h} pixels (limit ${MAX_RASTER_PIXELS}); lower the dpi`);
  }
  const svg = renderSVG(doc, { ...options, dpi: 96 });
  // Sandbox: resvg happily loads LOCAL files named by <image href> (absolute paths,
  // relative paths, file: URLs) — a document could exfiltrate any readable image on
  // the server into a PNG/PDF. Refuse local references outright; data: URLs (the
  // designer's embedded images) and http(s): (which resvg cannot fetch, rendering
  // blank — the known server-side limitation) are the only allowed hrefs.
  for (const m of svg.matchAll(/<image\b[^>]*\bhref="([^"]+)"/g)) {
    const href = m[1]!;
    if (/^(data:|https?:\/\/)/i.test(href)) continue;
    throw new Error(`Cannot rasterise: image source "${href}" is a local path. Embed the image in the label (data URL) instead.`);
  }
  const fontFiles = labelFontFiles();
  const r = new (await Resvg())(svg, {
    fitTo: { mode: 'zoom', value: dpi / 96 },
    font: fontFiles.length
      ? { loadSystemFonts: false, fontFiles, defaultFontFamily: defaultFontFamily(), sansSerifFamily: defaultFontFamily() }
      : { loadSystemFonts: true },
  });
  return r.render();
}

export async function renderPNG(doc: LabelDocument, options: RenderOptions = {}): Promise<Buffer> {
  return Buffer.from((await rasterize(doc, options)).asPng());
}

/** Raw RGBA pixels at the requested dpi. */
export async function renderRaster(doc: LabelDocument, options: RenderOptions = {}): Promise<Raster> {
  const img = await rasterize(doc, options);
  return { width: img.width, height: img.height, rgba: new Uint8Array(img.pixels) };
}

/**
 * Rasterise the objects a printer language cannot draw natively (images, symbols, preset
 * shapes, and format-specific cases like an EPL ellipse) into 1-bit bitmaps at printer
 * resolution, keyed by object id, ready for `^GFA` (ZPL), `GW` (EPL) or `BITMAP` (TSPL).
 */
export async function buildBitmaps(doc: LabelDocument, options: RenderOptions = {}, format: 'zpl' | 'epl' | 'tspl' | 'tspl2' = 'zpl', cache?: Map<string, import('./types.js').Bitmap1>): Promise<Record<string, import('./types.js').Bitmap1>> {
  const dpi = normalizeDpi(options.dpi, 203);
  const ctx = contextFor(doc, options);
  const out: Record<string, import('./types.js').Bitmap1> = {};
  for (const o of effectiveObjects(doc, ctx, options.side)) {
    if (!needsBitmapFor(o, format, doc.page) || !isObjectVisible(o, ctx)) continue;
    // Record-independent objects rasterise identically for every record: reuse the caller's
    // cache (keyed by bitmapCacheKey) instead of re-rasterising per record in a batch.
    const key = cache ? bitmapCacheKey(o, dpi, format) : undefined;
    if (key) {
      const hit = cache!.get(key);
      if (hit) { out[o.id] = hit; continue; }
    }
    // Pad the solo canvas by half the stroke width: strokes are centred on the path,
    // so the outer half would be clipped at the object box edge (bitmapAt offsets back).
    const padDots = bitmapPadDots(o, dpi);
    const mmPerUnit = o.unit === 'in' ? 25.4 : o.unit === 'pt' ? 25.4 / 72 : o.unit === 'px' ? 25.4 / 96 : 1;
    const padU = (padDots * 25.4) / dpi / mmPerUnit;
    // A repeating table's rows continue below its box (as the canvas draws them): the
    // solo page must be tall enough to contain them or the bitmap clips the overflow.
    let extraH = 0;
    if (o.type === 'table' && o.repeat === 'records' && options.records?.length) {
      const lastSpan = rowSpans(o).at(-1);
      const lastH = lastSpan ? (lastSpan[1] - lastSpan[0]) * o.height : 0;
      extraH = Math.min(options.records.length, o.maxRows ?? 200) * lastH;
    }
    const solo: LabelDocument = {
      ...doc,
      page: { ...doc.page, width: o.width + 2 * padU, height: o.height + extraH + 2 * padU, unit: o.unit, columns: 1, rows: 1, margin: { top: 0, right: 0, bottom: 0, left: 0 }, invert: false, background: '#ffffff' },
      // Canonical black-on-white bitmap: inversion is applied by the printer generators
      // (ZPL ^FR, EPL/TSPL payload polarity), and cardinal rotation by rotating the pixels.
      objects: [{ ...o, x: padU, y: padU, rotation: 0, invert: false, rules: undefined } as typeof o],
      templates: undefined,
    };
    const rotated = rotateBitmap1(toBitmap1(await renderRaster(solo, { ...options, dpi, single: true, bitmaps: undefined }), ditherBitmapFor(o)), o.rotation ?? 0);
    const bm = padDots ? { ...rotated, pad: padDots } : rotated;
    out[o.id] = bm;
    if (key) cache!.set(key, bm);
  }
  return out;
}

const FORMAT_DPI: Partial<Record<RenderFormat, number>> = { jpg: 300, bmp: 300, tiff: 300, pbm: 300 };

async function renderBinary(doc: LabelDocument, format: RenderFormat, options: RenderOptions): Promise<Buffer | undefined> {
  const dpi = normalizeDpi(options.dpi, FORMAT_DPI[format] ?? 300);
  if (format === 'jpg') {
    const raster = await renderRaster(doc, { ...options, dpi });
    const jpeg = await import('jpeg-js');
    // Flatten transparency onto white; JPEG has no alpha.
    const px = new Uint8Array(raster.rgba);
    for (let i = 0; i < px.length; i += 4) {
      const a = px[i + 3]! / 255;
      for (let k = 0; k < 3; k++) px[i + k] = Math.round(px[i + k]! * a + 255 * (1 - a));
      px[i + 3] = 255;
    }
    return Buffer.from(jpeg.encode({ data: px, width: raster.width, height: raster.height }, 92).data);
  }
  if (format === 'bmp') return Buffer.from(encodeBMP(await renderRaster(doc, { ...options, dpi }), dpi));
  if (format === 'tiff') return Buffer.from(encodeTIFF(await renderRaster(doc, { ...options, dpi }), dpi));
  if (format === 'pbm') return Buffer.from(encodePBM(await renderRaster(doc, { ...options, dpi })));
  return undefined;
}

/** Rasterise + embed a label once; every copy/record page then reuses the same image XObject. */
async function embedDocImage(pdf: PDFDocument, doc: LabelDocument, options: RenderOptions) {
  const dpi = normalizeDpi(options.dpi, 300);
  const png = await renderPNG(doc, { ...options, dpi: dpi > 96 ? dpi : 300 });
  return pdf.embedPng(png);
}

function addPdfPage(pdf: PDFDocument, doc: LabelDocument, options: RenderOptions, img: Awaited<ReturnType<typeof embedDocImage>>): void {
  const size = sheetSizeMM(doc, options.single);
  const page = pdf.addPage([(size.width * 72) / 25.4, (size.height * 72) / 25.4]);
  page.drawImage(img, { x: 0, y: 0, width: page.getWidth(), height: page.getHeight() });
}

/** PDF at print resolution: one page per copy, like the batch path. */
export async function renderPDF(doc: LabelDocument, options: RenderOptions = {}): Promise<Buffer> {
  const pdf = await (await pdfLib()).PDFDocument.create();
  const copies = normalizeCopies(options.copies);
  const img = await embedDocImage(pdf, doc, options);
  for (let c = 0; c < copies; c++) addPdfPage(pdf, doc, options, img);
  return Buffer.from(await pdf.save());
}

const PRINTER_FORMATS = ['zpl', 'epl', 'tspl', 'tspl2'] as const;
type PrinterFormat = (typeof PRINTER_FORMATS)[number];

/**
 * EPL/TSPL jobs can carry raw bitmap bytes, so the async renderers return them as a Buffer
 * built from the generators' byte-strings (direct `toEPL`/`toTSPL` calls return the string;
 * convert with `printerBytes`). ZPL output is pure ASCII and stays a string.
 */
function printerOut(format: PrinterFormat, text: string): string | Buffer {
  return format === 'zpl' ? text : Buffer.from(printerBytes(text));
}

export async function render(doc: LabelDocument, format: RenderFormat, options: RenderOptions = {}): Promise<string | Buffer> {
  await ensurePluginsFor(doc);
  if (format === 'png') return renderPNG(doc, options);
  if (format === 'pdf') return renderPDF(doc, options);
  const bin = await renderBinary(doc, format, options);
  if (bin) return bin;
  if ((PRINTER_FORMATS as readonly string[]).includes(format) && !options.bitmaps) {
    const pf = format as PrinterFormat;
    return printerOut(pf, renderText(doc, format, { ...options, bitmaps: await buildBitmaps(doc, options, pf) }));
  }
  return renderText(doc, format, options);
}

export const BINARY_FORMATS: RenderFormat[] = ['png', 'pdf', 'jpg', 'bmp', 'tiff', 'pbm'];

const batchOptions = (options: RenderOptions, list: Record<string, unknown>[]) =>
  (record: Record<string, unknown>, index: number): RenderOptions => ({
    ...options, record, records: list, index: (options.index ?? 0) + index, count: list.length,
  });

/**
 * Batch output for many records: printer languages are concatenated into one job,
 * PDF gets one page per record (and copy); single-image formats (svg/png/…) refuse
 * more than one record rather than silently rendering only the first.
 */
export async function renderBatch(
  doc: LabelDocument,
  format: RenderFormat,
  records: Record<string, unknown>[],
  options: RenderOptions = {},
): Promise<string | Buffer> {
  await ensurePluginsFor(doc);
  const list = records.length ? records : [{}];
  const at = batchOptions(options, list);
  if (format === 'zpl' || format === 'epl' || format === 'tspl' || format === 'tspl2') {
    // Bitmaps depend on the record (e.g. a bound image), so they are built per record — except
    // record-independent ones (no interpolation), which the cache rasterises only once (the
    // stored-graphics idea from Seagull's drivers, without printer-side storage).
    const parts: Uint8Array[] = [];
    const bitmapCache = new Map<string, import('./types.js').Bitmap1>();
    for (let i = 0; i < list.length; i++) {
      const o = at(list[i]!, i);
      const text = renderText(doc, format, { ...o, bitmaps: await buildBitmaps(doc, o, format, bitmapCache) });
      parts.push(format === 'zpl' ? new TextEncoder().encode(i ? `\n${text}` : text) : printerBytes(i ? `\n${text}` : text));
    }
    if (format === 'zpl') return Buffer.concat(parts).toString('utf8');
    const total = parts.reduce((n, p) => n + p.length, 0);
    const buf = new Uint8Array(total);
    let offset = 0;
    for (const p of parts) { buf.set(p, offset); offset += p.length; }
    return Buffer.from(buf);
  }
  if (format === 'pdf') {
    const pdf = await (await pdfLib()).PDFDocument.create();
    const copies = normalizeCopies(options.copies);
    for (let i = 0; i < list.length; i++) {
      const o = at(list[i]!, i);
      const img = await embedDocImage(pdf, doc, o);
      for (let c = 0; c < copies; c++) addPdfPage(pdf, doc, o, img);
    }
    return Buffer.from(await pdf.save());
  }
  if (list.length > 1) {
    throw new Error(`Cannot render ${list.length} records as one ${format.toUpperCase()} image: one image holds one label — render per record (renderEachPNG for PNG)`);
  }
  return render(doc, format, at(list[0]!, 0));
}

/** One PNG per record (an image holds one label, so a batch is several images). */
export async function renderEachPNG(doc: LabelDocument, records: Record<string, unknown>[], options: RenderOptions = {}): Promise<Buffer[]> {
  await ensurePluginsFor(doc);
  const list = records.length ? records : [{}];
  const at = batchOptions(options, list);
  const out: Buffer[] = [];
  for (let i = 0; i < list.length; i++) out.push(await renderPNG(doc, at(list[i]!, i)));
  return out;
}
