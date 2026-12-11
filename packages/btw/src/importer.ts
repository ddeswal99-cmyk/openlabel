import { emptyDocument, MAX_DIMENSION_MM, type ImageObject, type LabelDocument, type LabelObject, type TextObject } from '@openlabel/core';
import { toBase64, type Bytes } from './bytes.js';
import type { BtwInfo } from './parser.js';
import { objectHints, scanBlobs, scanStrings } from './container.js';

export interface Bounds { x: number; y: number; width: number; height: number }

export interface ImportOptions {
  /** DPI assumed for the preview when no TemplateSize is present. */
  previewDpi?: number;
  /** Used-area bounding box inside the preview (from the mask image). */
  bounds?: Bounds;
  /** Optional cropper for the preview (Node uses pngjs, browsers use canvas). */
  crop?: (png: Bytes, bounds: Bounds) => Bytes;
}

const DEFAULT_PREVIEW_DPI = 150;

export function templateSize(info: BtwInfo): { width: number; height: number } | undefined {
  const raw = info.metadata.TemplateSize;
  if (!raw) return undefined;
  const m = /([\d.]+)\s*"\s*[x×]\s*([\d.]+)\s*"/.exec(raw)
    ?? /([\d.]+)\s*mm\s*[x×]\s*([\d.]+)\s*mm/i.exec(raw);
  if (!m) return undefined;
  const k = raw.includes('"') ? 25.4 : 1;
  return { width: Number(m[1]) * k, height: Number(m[2]) * k };
}

function dataUrl(png: Bytes): string {
  return `data:image/png;base64,${toBase64(png)}`;
}

/** Best-effort conversion. The original preview is kept as a locked background. */
export function importBTW(info: BtwInfo, name = 'Imported BarTender label', options: ImportOptions = {}): LabelDocument {
  const labelName = name?.trim() || 'Imported BarTender label';
  // The preview PNG's pHYs chunk records its true resolution (3780 ppm = 96 dpi in
  // practice); assuming 150 dpi shrinks the recovered page to 64% of its real size.
  const ppmDpi = info.preview.ppm && info.preview.ppm > 0 ? Math.round(info.preview.ppm * 0.0254 * 10) / 10 : undefined;
  const previewDpi = options.previewDpi ?? ppmDpi ?? DEFAULT_PREVIEW_DPI;
  // Bounds come from the mask image, whose dimensions need not match the preview's:
  // clamp them to the preview so cropping can never read outside it.
  const rawBounds = options.bounds ?? { x: 0, y: 0, width: info.preview.width, height: info.preview.height };
  const bx = Math.min(Math.max(0, rawBounds.x), info.preview.width);
  const by = Math.min(Math.max(0, rawBounds.y), info.preview.height);
  const bounds = bx >= info.preview.width || by >= info.preview.height
    ? { x: 0, y: 0, width: info.preview.width, height: info.preview.height }
    : {
      x: bx, y: by,
      width: Math.max(1, Math.min(rawBounds.width, info.preview.width - bx)),
      height: Math.max(1, Math.min(rawBounds.height, info.preview.height - by)),
    };
  const estimated = templateSize(info) ?? {
    width: Math.round(bounds.width / previewDpi * 25.4 * 10) / 10,
    height: Math.round(bounds.height / previewDpi * 25.4 * 10) / 10,
  };
  // A hostile header/preview must not produce a page (or a recovered-object list) larger than allowed.
  const size = {
    width: Math.min(MAX_DIMENSION_MM, Math.max(1, Number.isFinite(estimated.width) ? estimated.width : 100)),
    height: Math.min(MAX_DIMENSION_MM, Math.max(1, Number.isFinite(estimated.height) ? estimated.height : 50)),
  };
  const previewPng = options.crop ? options.crop(info.preview.data, bounds) : info.preview.data;

  const doc = emptyDocument(labelName);
  doc.page = {
    width: size.width, height: size.height, unit: 'mm',
    margin: { top: 0, right: 0, bottom: 0, left: 0 },
    gap: { horizontal: 0, vertical: 0 },
    columns: 1, rows: 1, background: '#ffffff',
  };
  doc.metadata = {
    fidelity: 'approximate',
    importedFrom: 'BarTender .btw',
    originalVersion: info.metadata.Version ?? info.metadata['Application: Version'],
    notes: [
      'Imported from a proprietary BarTender .btw file by reverse engineering.',
      'The original preview is kept as a locked background so nothing is lost.',
      `Page size estimated from a ${previewDpi} dpi preview unless TemplateSize was present.`,
      'Recovered objects start hidden in the "recovered" layer — enable and reposition them.',
    ],
  };

  const objects: LabelObject[] = [];
  objects.push({
    id: 'btw-preview', name: 'Original BarTender preview', type: 'image',
    x: 0, y: 0, width: size.width, height: size.height, unit: 'mm',
    src: dataUrl(previewPng), fit: 'fill', locked: true,
  } satisfies ImageObject);

  const strings = scanStrings(info.container.data, 1);
  const hints = objectHints(strings);
  const blobs = scanBlobs(info.container.data).filter((b) => b.type === 'png');
  const used = new Set<string>();

  let slot = 0;
  for (const hint of hints) {
    const value = hint.nearby.find((v) => v.length > 0 && v.length < 80 && !used.has(v) && !/^\d{1,3}$/.test(v));
    if (value) used.add(value);
    const isBarcode = /bar ?code/i.test(hint.name);
    if (/^(box|line|circle|ellipse|rectangle)/i.test(hint.name)) continue;
    if (/^picture(?:\s*\d+)?$/i.test(hint.name.trim())) continue;
    const margin = Math.min(5, size.width / 10);
    const rowHeight = Math.min(8, size.height / 8);
    const y = margin + slot * rowHeight;
    slot++;
    if (y + rowHeight > size.height) continue;
    if (isBarcode) {
      objects.push({
        id: `btw-obj-${hint.index}`, name: hint.name, type: 'barcode',
        x: margin, y, width: Math.min(50, size.width / 2), height: rowHeight, unit: 'mm',
        symbology: 'code128', data: value ?? '', layer: 'recovered', visible: false,
      });
    } else {
      objects.push({
        id: `btw-obj-${hint.index}`, name: hint.name, type: 'text',
        x: margin, y, width: size.width - margin * 2, height: rowHeight, unit: 'mm',
        text: value ?? '', fontFamily: 'Arial', fontSize: 10, layer: 'recovered', visible: false,
      } satisfies TextObject);
    }
  }

  // Keep recovered images on the page, however small the label is.
  const bw = Math.min(20, size.width / 2), bh = Math.min(8, size.height / 5);
  blobs.slice(0, 4).forEach((blob, i) => {
    const y = Math.min(5, size.height / 10) + i * bh;
    if (y + bh > size.height) return;
    objects.push({
      id: `btw-blob-${i}`, name: `Embedded image ${i + 1}`, type: 'image',
      x: Math.max(0, size.width - bw - Math.min(5, size.width / 10)), y, width: bw, height: bh, unit: 'mm',
      src: `data:image/${blob.type};base64,${toBase64(blob.data)}`,
      visible: false, layer: 'recovered',
    });
  });

  doc.objects = objects;
  return doc;
}
