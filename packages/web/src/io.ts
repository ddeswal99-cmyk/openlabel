import { assertDocument, bitmapCacheKey, contextFor, effectiveObjects, encodeBMP, encodePBM, encodeTIFF, isObjectVisible, ditherBitmapFor, needsBitmapFor, parseDocument, printerBytes, printerLanguageGaps, ensurePluginsFor, unknownObjectTypes, sheetGrid, rotateBitmap1, toBitmap1, toEPL, toTSPL, toTSPL2, toZPL, type Bitmap1, type LabelDocument, type RenderFormat, type RenderOptions } from '@openlabel/core';

import { withSvgSize } from './svgSize';

type RenderSvgFn = (doc: LabelDocument, options?: RenderOptions) => string;
type RendererModule = typeof import('../../core/dist/index.js');
let rendererPromise: Promise<RendererModule> | undefined;
/** Loads the SVG/barcode renderer chunk on first export instead of at startup. */
const loadRenderer = (): Promise<RendererModule> =>
  (rendererPromise ??= import('../../core/dist/index.js').catch((err: unknown) => { rendererPromise = undefined; throw err; }));
const loadRenderSVG = (): Promise<RenderSvgFn> => loadRenderer().then((m) => m.renderSVG);

/**
 * Before any output: load the plugins the label needs (on demand) and refuse objects that still
 * cannot be drawn — the same rule as server printing, naming the missing plugin.
 */
async function assertDrawable(doc: LabelDocument, record: Record<string, unknown>, records?: Record<string, unknown>[]): Promise<void> {
  await ensurePluginsFor(doc);
  const unknown = unknownObjectTypes(doc, { record, records });
  if (unknown.length) throw new Error(unknown.join('; '));
}

export function download(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = Object.assign(document.createElement('a'), { href: url, download: filename });
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export const slug = (s: string): string => {
  const base = s.trim().replace(/[^\w.-]+/g, '-').replace(/^-+|-+$/g, '').toLowerCase();
  if (!base) return 'label';
  // Windows reserved device stems (CON, PRN, AUX, NUL, COM1-9, LPT1-9) break saves there.
  return /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/.test(base) ? `label-${base}` : base;
};

/** The attribute-escaped form of a URL as the renderer writes it into the SVG. */
const escAttr = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
const unescAttr = (s: string) => s.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#0?39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>');

/**
 * Make an SVG self-contained for rasterising: an SVG decoded as an image may not load
 * external subresources (linked images vanish, page @font-faces are unavailable), so
 * replace linked image hrefs with data URLs fetched here, and embed uploaded fonts the
 * label uses as @font-face data URLs. A fetch that fails is a loud error, never a
 * silently missing image/font in the export.
 */
export async function embedExternalResources(svg: string): Promise<string> {
  let out = svg;
  const hrefs = new Set([...out.matchAll(/<image\b[^>]*\bhref="([^"]+)"/g)].map((m) => unescAttr(m[1]!)));
  for (const href of hrefs) {
    if (/^data:/i.test(href)) continue;
    let res: Response;
    try { res = await fetch(href, { signal: typeof AbortSignal !== 'undefined' && 'timeout' in AbortSignal ? AbortSignal.timeout(20_000) : undefined }); }
    catch (e) { throw new Error(`Could not embed image ${href} in the export (${e instanceof Error ? e.message : String(e)}). Embed the image in the label instead.`); }
    if (!res.ok) throw new Error(`Could not embed image ${href} in the export (HTTP ${res.status}). Embed the image in the label instead.`);
    // Stream with a byte cap: arrayBuffer() has no limit, so a hostile/slow URL could
    // allocate gigabytes inside the fetch timeout before any size check ran.
    const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
    const declared = Number(res.headers.get('content-length') ?? 0);
    if (declared > MAX_IMAGE_BYTES) throw new Error(`Could not embed image ${href} in the export (larger than 20 MB). Embed the image in the label instead.`);
    const chunks: Uint8Array[] = []; let total = 0;
    if (res.body) {
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > MAX_IMAGE_BYTES) { await reader.cancel().catch(() => undefined); throw new Error(`Could not embed image ${href} in the export (larger than 20 MB). Embed the image in the label instead.`); }
        chunks.push(value);
      }
    }
    // No readable body (a null-body response, or a mocked fetch): fall back to arrayBuffer,
    // still capped by the declared-length check above plus this one.
    const bytes = res.body ? (() => { const b = new Uint8Array(total); let off = 0; for (const c of chunks) { b.set(c, off); off += c.byteLength; } return b; })() : new Uint8Array(await res.arrayBuffer());
    if (!res.body && bytes.byteLength > MAX_IMAGE_BYTES) throw new Error(`Could not embed image ${href} in the export (larger than 20 MB). Embed the image in the label instead.`);
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    const type = res.headers.get('content-type')?.split(';')[0]?.trim() || 'application/octet-stream';
    out = out.split(escAttr(href)).join(`data:${type};base64,${btoa(bin)}`);
  }
  const families = new Set<string>();
  for (const m of out.matchAll(/font-family="([^"]+)"/g)) {
    for (const f of m[1]!.split(',')) { const name = f.trim().replace(/^['"]|['"]$/g, ''); if (name) families.add(name); }
  }
  if (families.size) {
    const { fontFaceCss } = await import('./fonts');
    const css = await fontFaceCss(families).catch(() => '');
    if (css) out = out.replace(/<svg\b[^>]*>/, (tag) => `${tag}<style>${css}</style>`);
  }
  return out;
}

/** Match the server's raster limit so a huge export fails cleanly instead of exhausting the tab. */
const MAX_EXPORT_PIXELS = 50_000_000;

/** Rasterise an SVG (laid out at 96 dpi) onto a white canvas at the target dpi. */
async function toCanvas(svg: string, dpi: number): Promise<HTMLCanvasElement> {
  const vb = /viewBox="0 0 ([\d.]+) ([\d.]+)"/.exec(svg);
  const w = vb ? Number(vb[1]) : 800, h = vb ? Number(vb[2]) : 400;
  const k = dpi / 96;
  const width = Math.max(1, Math.round(w * k)), height = Math.max(1, Math.round(h * k));
  if (width * height > MAX_EXPORT_PIXELS) throw new Error(`Export would be ${width}×${height} pixels; use a smaller label or lower dpi`);
  // Re-declare the SVG's own size at the TARGET resolution before decoding: an SVG image
  // decoded at its intrinsic (96 dpi) size and then stretched onto a 300 dpi canvas is a
  // blurry upscale in every browser, whereas declaring the target size makes the browser
  // rasterise the vectors (and text/barcodes) directly at full resolution.
  const sized = await embedExternalResources(withSvgSize(svg, width, height));
  const url = URL.createObjectURL(new Blob([sized], { type: 'image/svg+xml' }));
  try {
    const img = new Image();
    img.src = url;
    // A stalled decode must not wedge the export forever.
    await Promise.race([
      img.decode(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('Export image decoding timed out')), 15_000)),
    ]);
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    return canvas;
  } finally {
    URL.revokeObjectURL(url);
  }
}

const toBlob = (c: HTMLCanvasElement, type: string, quality?: number) =>
  new Promise<Blob>((ok, fail) => c.toBlob((b) => (b ? ok(b) : fail(new Error('Rasterizing failed'))), type, quality));

export const EXPORT_FORMATS: { format: RenderFormat; hint: string }[] = [
  { format: 'pdf', hint: '300 dpi' }, { format: 'png', hint: '300 dpi' }, { format: 'jpg', hint: '300 dpi' },
  { format: 'svg', hint: 'vector' }, { format: 'bmp', hint: '300 dpi' }, { format: 'tiff', hint: '300 dpi' }, { format: 'pbm', hint: '1-bit' },
  { format: 'zpl', hint: 'printer code' }, { format: 'epl', hint: 'printer code' }, { format: 'tspl', hint: 'printer code' }, { format: 'tspl2', hint: 'printer code' },
];

/** Rasterise the objects a printer language cannot draw natively, mirroring the server's buildBitmaps. */
async function buildBrowserBitmaps(doc: LabelDocument, format: 'zpl' | 'epl' | 'tspl' | 'tspl2', record: Record<string, unknown>, records: Record<string, unknown>[] | undefined, dpi: number, cache?: Map<string, Bitmap1>): Promise<Record<string, Bitmap1>> {
  const ctx = contextFor(doc, { record, records, dpi });
  const renderSVG = await loadRenderSVG();
  const bitmaps: Record<string, Bitmap1> = {};
  for (const o of effectiveObjects(doc, ctx, undefined)) {
    if (!needsBitmapFor(o, format, doc.page) || !isObjectVisible(o, ctx)) continue;
    const key = cache ? bitmapCacheKey(o, dpi, format) : undefined;
    if (key) {
      const hit = cache!.get(key);
      if (hit) { bitmaps[o.id] = hit; continue; }
    }
    const solo: LabelDocument = {
      ...doc,
      page: { ...doc.page, width: o.width, height: o.height, unit: o.unit, columns: 1, rows: 1, margin: { top: 0, right: 0, bottom: 0, left: 0 }, invert: false, background: '#ffffff' },
      objects: [{ ...o, x: 0, y: 0, rotation: 0, invert: false, rules: undefined } as typeof o],
      templates: undefined,
    };
    const canvas = await toCanvas(renderSVG(solo, { record, records, dpi: 96 }), dpi);
    const img = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height);
    const bm = rotateBitmap1(toBitmap1({ width: img.width, height: img.height, rgba: new Uint8Array(img.data.buffer) }, ditherBitmapFor(o)), o.rotation ?? 0);
    bitmaps[o.id] = bm;
    if (key) cache!.set(key, bm);
  }
  return bitmaps;
}

export type PrinterLanguageFormat = 'zpl' | 'epl' | 'tspl' | 'tspl2';

/**
 * Render one record to raw printer-language bytes in the browser (native commands plus
 * rasterised bitmap objects). Shared by file export and plugin print transports. Anything the
 * language cannot reproduce is refused, not dropped.
 */
export async function buildPrinterBytes(
  doc: LabelDocument, format: PrinterLanguageFormat, record: Record<string, unknown>,
  records?: Record<string, unknown>[], dpi = 203, copies = 1, bitmapCache?: Map<string, Bitmap1>,
): Promise<Uint8Array> {
  await assertDrawable(doc, record, records);
  const fn = format === 'zpl' ? toZPL : format === 'epl' ? toEPL : format === 'tspl2' ? toTSPL2 : toTSPL;
  // Size native barcodes like the canvas draws them (same as the server's renderText);
  // the fits also feed the gaps' box-overflow refusal.
  const renderer = await loadRenderer();
  const barcodeFits = renderer.barcodeFits(doc, { record, records, dpi });
  const gaps = printerLanguageGaps(doc, format, { record, records, dpi, barcodeFits });
  if (gaps.length) throw new Error(`${gaps.join('; ')}. Use PDF or PNG.`);
  // Same encodability gate as the server's renderText: invalid barcode data must
  // refuse here too instead of shipping a native command the printer cannot encode.
  const badBarcodes = renderer.barcodeErrors(doc, { record, records, dpi });
  if (badBarcodes.length) throw new Error(badBarcodes.join('; '));
  const bitmaps = await buildBrowserBitmaps(doc, format, record, records, dpi, bitmapCache);
  const text = fn(doc, { record, records, dpi, bitmaps, copies, barcodeFits });
  // EPL/TSPL text is a byte-string and may carry raw bitmap bytes: send the exact bytes.
  return format === 'zpl' ? new TextEncoder().encode(text) : printerBytes(text);
}

/** Render one record to a PDF (image-based, like the PNG export but PDF-wrapped). */
export async function buildPdfBytes(
  doc: LabelDocument, record: Record<string, unknown>, records?: Record<string, unknown>[], dpi = 300,
): Promise<Uint8Array> {
  await assertDrawable(doc, record, records);
  const renderSVG = await loadRenderSVG();
  const canvas = await toCanvas(renderSVG(doc, { record, records, dpi: 96 }), dpi);
  const { PDFDocument } = await import('pdf-lib');
  const pdf = await PDFDocument.create();
  const image = await pdf.embedPng(await (await toBlob(canvas, 'image/png')).arrayBuffer());
  const size = sheetGrid(doc.page); // whole-sheet size in mm (same value sheetSizeMM returns)
  const page = pdf.addPage([(size.width * 72) / 25.4, (size.height * 72) / 25.4]);
  page.drawImage(image, { x: 0, y: 0, width: page.getWidth(), height: page.getHeight() });
  return new Uint8Array(await pdf.save());
}

/** Render one record to PNG bytes. */
export async function buildPngBytes(
  doc: LabelDocument, record: Record<string, unknown>, records?: Record<string, unknown>[], dpi = 300,
): Promise<Uint8Array> {
  await assertDrawable(doc, record, records);
  const renderSVG = await loadRenderSVG();
  const canvas = await toCanvas(renderSVG(doc, { record, records, dpi: 96 }), dpi);
  return new Uint8Array(await (await toBlob(canvas, 'image/png')).arrayBuffer());
}

export async function exportDocument(doc: LabelDocument, format: RenderFormat, record: Record<string, unknown>, dpi = 300, records?: Record<string, unknown>[]): Promise<void> {
  const base = slug(doc.name);
  if (format === 'svg') await assertDrawable(doc, record, records);
  if (format === 'svg') return download(new Blob([ (await loadRenderSVG())(doc, { record, records })], { type: 'image/svg+xml' }), `${base}.svg`);
  if (format === 'zpl' || format === 'epl' || format === 'tspl' || format === 'tspl2') {
    // Tables are emitted natively; bitmap objects are rasterised here on canvas.
    const bytes = await buildPrinterBytes(doc, format, record, records, dpi);
    return download(new Blob([bytes as BlobPart], { type: 'text/plain' }), `${base}.${format}`);
  }
  if (format === 'png') return download(new Blob([await buildPngBytes(doc, record, records, dpi) as BlobPart], { type: 'image/png' }), `${base}.png`);
  if (format === 'pdf') return download(new Blob([await buildPdfBytes(doc, record, records, dpi) as BlobPart], { type: 'application/pdf' }), `${base}.pdf`);
  // Raster formats (jpg/bmp/tiff/pbm) get the same refusal as every other format:
  // a label needing a missing plugin must not silently export with placeholder boxes.
  await assertDrawable(doc, record, records);
  const renderSVG = await loadRenderSVG();
  const canvas = await toCanvas(renderSVG(doc, { record, records, dpi: 96 }), dpi);
  if (format === 'jpg') return download(await toBlob(canvas, 'image/jpeg', 0.92), `${base}.jpg`);
  if (format === 'bmp' || format === 'tiff' || format === 'pbm') {
    const img = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height);
    const raster = { width: img.width, height: img.height, rgba: new Uint8Array(img.data.buffer) };
    const bytes = format === 'bmp' ? encodeBMP(raster, dpi) : format === 'tiff' ? encodeTIFF(raster, dpi) : encodePBM(raster);
    const type = format === 'bmp' ? 'image/bmp' : format === 'tiff' ? 'image/tiff' : 'image/x-portable-bitmap';
    return download(new Blob([bytes as BlobPart], { type }), `${base}.${format}`);
  }
}

export function saveJson(doc: LabelDocument): void {
  download(new Blob([JSON.stringify(doc, null, 2)], { type: 'application/json' }), `${slug(doc.name)}.label.json`);
}

async function decode(bytes: Uint8Array): Promise<ImageBitmap> {
  return createImageBitmap(new Blob([bytes as BlobPart], { type: 'image/png' }));
}

/** OffscreenCanvas where available, otherwise a plain canvas (older Safari). */
function makeCanvas(width: number, height: number): { canvas: OffscreenCanvas | HTMLCanvasElement; ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D } {
  if (typeof OffscreenCanvas !== 'undefined') {
    const canvas = new OffscreenCanvas(width, height);
    return { canvas: canvas as OffscreenCanvas, ctx: canvas.getContext('2d')! };
  }
  const canvas = document.createElement('canvas');
  canvas.width = width; canvas.height = height;
  return { canvas, ctx: canvas.getContext('2d')! };
}
async function canvasToBytes(canvas: OffscreenCanvas | HTMLCanvasElement): Promise<Uint8Array> {
  const blob = canvas instanceof OffscreenCanvas ? await canvas.convertToBlob({ type: 'image/png' }) : await toBlob(canvas, 'image/png');
  return new Uint8Array(await blob.arrayBuffer());
}

/** Import .btw (cropped to the label's used area), BTXML data, or OpenLabel JSON. */
export async function importFile(file: File): Promise<{ doc?: LabelDocument; records?: Record<string, unknown>[]; note: string }> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const btw = await import('@openlabel/btw');
  if (btw.isBTW(bytes)) {
    const info = btw.parseBTW(bytes);
    // Find the used area from the mask, then crop the preview to it.
    const mask = await decode(info.mask.data);
    const { canvas: c, ctx } = makeCanvas(mask.width, mask.height);
    ctx.drawImage(mask, 0, 0);
    const px = ctx.getImageData(0, 0, mask.width, mask.height).data;
    let x0 = mask.width, y0 = mask.height, x1 = -1, y1 = -1;
    for (let y = 0; y < mask.height; y++) {
      for (let x = 0; x < mask.width; x++) {
        const i = (y * mask.width + x) * 4;
        if (px[i]! < 128 && px[i + 1]! < 128 && px[i + 2]! < 128) {
          if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
        }
      }
    }
    const rawBounds = x1 < 0 ? { x: 0, y: 0, width: mask.width, height: mask.height } : { x: x0, y: y0, width: x1 - x0 + 1, height: y1 - y0 + 1 };
    mask.close();
    const preview = await decode(info.preview.data);
    // The mask and preview need not share dimensions: clamp the crop to the preview.
    const bx = Math.min(rawBounds.x, preview.width), by = Math.min(rawBounds.y, preview.height);
    const bounds = bx >= preview.width || by >= preview.height
      ? { x: 0, y: 0, width: preview.width, height: preview.height }
      : { x: bx, y: by, width: Math.min(rawBounds.width, preview.width - bx), height: Math.min(rawBounds.height, preview.height - by) };
    const { canvas: out } = makeCanvas(bounds.width, bounds.height);
    out.getContext('2d')!.drawImage(preview, bounds.x, bounds.y, bounds.width, bounds.height, 0, 0, bounds.width, bounds.height);
    preview.close();
    const cropped = await canvasToBytes(out);
    const doc = assertDocument(btw.importBTW(info, file.name.replace(/\.btw$/i, ''), { bounds, crop: () => cropped }));
    return { doc, note: `Imported ${file.name}. Recovered objects are hidden in the “recovered” layer.` };
  }
  const text = new TextDecoder().decode(bytes);
  if (text.trimStart().startsWith('<')) {
    const job = btw.parseBTXML(text);
    return { records: job.records, note: `Loaded ${job.records.length} record(s) from BTXML` };
  }
  return { doc: parseDocument(text), note: `Opened ${file.name}` };
}
