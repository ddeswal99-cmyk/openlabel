import type { MediaType, PageDef, Unit } from './types.js';

const MM_PER_INCH = 25.4;
const PT_PER_INCH = 72;

/** Convert a length to millimetres. */
export function toMm(value: number, unit: Unit): number {
  switch (unit) {
    case 'mm': return value;
    case 'in': return value * MM_PER_INCH;
    case 'pt': return value * 25.4 / PT_PER_INCH;
    case 'px': return value * MM_PER_INCH / 96;
    default: return value;
  }
}

/** Largest accepted resolution (the CLI already caps there; the API path needs the same ceiling). */
export const MAX_DPI = 4800;

/** A usable resolution: a missing, non-numeric or non-positive dpi falls back instead of producing NaN output. */
export function normalizeDpi(dpi: number | undefined, fallback = 96): number {
  const n = Number(dpi);
  return Number.isFinite(n) && n > 0 ? Math.min(n, MAX_DPI) : fallback;
}

/** A usable copy count: at least one whole copy, 1 when the value is missing or not a number. */
export function normalizeCopies(copies: number | undefined): number {
  const n = Number(copies);
  // Match the designer's limit: an unbounded copy count would make a PDF/PNG batch unbounded too.
  return Number.isFinite(n) ? Math.min(9999, Math.max(1, Math.floor(n))) : 1;
}

/** Convert millimetres to CSS pixels at a given DPI. */
export function mmToPx(mm: number, dpi = 96): number {
  return mm / MM_PER_INCH * normalizeDpi(dpi);
}

export function toPx(value: number, unit: Unit, dpi = 96): number {
  return mmToPx(toMm(value, unit), dpi);
}

export function pxToMm(px: number, dpi = 96): number {
  return px / normalizeDpi(dpi) * MM_PER_INCH;
}

/** Sheet layout in millimetres. Missing grid fields default to one cell, no margin, no gap. */
export interface SheetGridMM {
  cellW: number; cellH: number; cols: number; rows: number;
  gapX: number; gapY: number; left: number; top: number; right: number; bottom: number;
  width: number; height: number;
}

const len = (v: unknown, unit: Unit) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? toMm(v, unit) : 0);
const count = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? Math.max(1, Math.floor(v)) : 1);

/**
 * One definition of the sheet grid, shared by SVG/PDF/raster and the printer languages.
 * Multi-label sheets: page.width/height is the label cell, margins/gaps sit around the
 * cells on the sheet. Single-label pages (1×1, e.g. a thermal roll): page.width/height is
 * the whole media size and the margins are *inside* it — the design cell is the page minus
 * margins, so the printed sheet stays exactly page-sized.
 */
export function sheetGrid(page: PageDef, single = false): SheetGridMM {
  const unit = page.unit;
  const pageW = toMm(page.width, unit), pageH = toMm(page.height, unit);
  const cols = count(page.columns), rows = count(page.rows);
  const left = len(page.margin?.left, unit), top = len(page.margin?.top, unit);
  const right = len(page.margin?.right, unit), bottom = len(page.margin?.bottom, unit);
  const oneUp = cols === 1 && rows === 1;
  const cellW = oneUp ? Math.max(0.01, pageW - left - right) : pageW;
  const cellH = oneUp ? Math.max(0.01, pageH - top - bottom) : pageH;
  if (single) return { cellW, cellH, cols: 1, rows: 1, gapX: 0, gapY: 0, left: 0, top: 0, right: 0, bottom: 0, width: cellW, height: cellH };
  const gapX = len(page.gap?.horizontal, unit), gapY = len(page.gap?.vertical, unit);
  if (oneUp) {
    return { cellW, cellH, cols: 1, rows: 1, gapX: 0, gapY: 0, left, top, right, bottom, width: pageW, height: pageH };
  }
  return {
    cellW, cellH, cols, rows, gapX, gapY, left, top, right, bottom,
    width: left + right + cols * cellW + (cols - 1) * gapX,
    height: top + bottom + rows * cellH + (rows - 1) * gapY,
  };
}

/** Gap TSC/Zebra assume for die-cut labels when none is given (0.12 in ≈ 3 mm). */
export const DEFAULT_MEDIA_GAP_MM = 3;

/**
 * Resolved media sensing in millimetres (see PageDef.media). Without a setting the stock is
 * treated as labels with gaps: the sheet's vertical gap when it has one (a multi-row roll
 * repeats the same gap after the last row), else the common 3 mm die-cut gap. Sending "no gap"
 * (continuous) for gap stock makes the printer ignore the gaps and drift into the next label.
 */
export function mediaSensing(page: PageDef): { type: MediaType; gapMm: number; offsetMm: number } {
  const type = page.media?.type ?? 'gap';
  if (type === 'continuous' || type === 'printer') return { type, gapMm: 0, offsetMm: 0 };
  const sheetGap = len(page.gap?.vertical, page.unit);
  const gapMm = page.media?.gap !== undefined ? len(page.media.gap, page.unit) : sheetGap > 0 ? sheetGap : DEFAULT_MEDIA_GAP_MM;
  return { type, gapMm, offsetMm: len(page.media?.offset, page.unit) };
}

export function formatMm(mm: number, digits = 2): string {
  return `${mm.toFixed(digits)} mm`;
}
