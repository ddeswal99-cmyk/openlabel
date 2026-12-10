/**
 * Table geometry + per-cell style resolution, shared by the SVG renderer and the
 * printer-language generators so the canvas, PDF and thermal output agree.
 *
 * Column widths / row heights are relative weights (positive numbers): the box is split
 * proportionally, so resizing the table object scales every column/row with it. Per-cell
 * styles override the table defaults; the header row (row 0 with `header`) additionally
 * uses headerFill/headerColor and bold text unless a cell style says otherwise.
 */
import type { Align, TableCellStyle, TableObject, VAlign } from './types.js';

export const tableCellKey = (r: number, c: number): string => `${r},${c}`;

/** Positive finite weights for `count` slots; invalid/missing entries fall back to 1. */
function weights(values: number[] | undefined, count: number): number[] {
  return Array.from({ length: count }, (_, i) => {
    const v = values?.[i];
    return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 1;
  });
}

export const columnWeights = (o: TableObject): number[] => weights(o.columnWidths, Math.max(1, o.columns || 1));
export const rowWeights = (o: TableObject): number[] => weights(o.rowHeights, Math.max(1, o.rows || 1));

/** Fractional spans (0..1) along one axis: cumulative [start, end) per slot. */
export function axisSpans(ws: number[]): [number, number][] {
  const total = ws.reduce((a, b) => a + b, 0) || 1;
  const out: [number, number][] = [];
  let acc = 0;
  for (const w of ws) { out.push([acc / total, (acc + w) / total]); acc += w; }
  return out;
}

export const columnSpans = (o: TableObject): [number, number][] => axisSpans(columnWeights(o));
export const rowSpans = (o: TableObject): [number, number][] => axisSpans(rowWeights(o));

/** The raw per-cell override for template cell (r, c), if any and well-formed. */
export function cellStyle(o: TableObject, r: number, c: number): TableCellStyle | undefined {
  const s = o.cellStyles?.[tableCellKey(r, c)];
  return s && typeof s === 'object' ? s : undefined;
}

export interface ResolvedTableCell {
  align: Align;
  verticalAlign: VAlign;
  fontSize: number;
  fontFamily: string;
  bold: boolean;
  italic: boolean;
  /** Raw text colour; undefined on a filled header means "auto-contrast" (renderer decides). */
  color?: string;
  /** Raw cell fill; undefined = no fill. */
  fill?: string;
  padding?: number;
  isHeader: boolean;
}

/**
 * Effective style of template cell (r, c): table defaults < header treatment < cell override.
 * `r` is a template row index (for repeating tables the caller passes the template row).
 */
export function resolveTableCell(o: TableObject, r: number, c: number): ResolvedTableCell {
  const isHeader = !!o.header && r === 0;
  const s = cellStyle(o, r, c) ?? {};
  const fill = s.fill ?? (isHeader ? o.headerFill : undefined);
  return {
    align: s.align ?? o.align ?? 'left',
    verticalAlign: s.verticalAlign ?? o.verticalAlign ?? 'middle',
    fontSize: s.fontSize ?? o.fontSize ?? 8,
    fontFamily: s.fontFamily ?? o.fontFamily ?? 'Arial',
    bold: s.bold ?? (isHeader || o.bold) ?? false,
    italic: s.italic ?? o.italic ?? false,
    color: s.color ?? (isHeader ? (o.headerColor ?? (fill ? undefined : o.color)) : o.color),
    fill,
    padding: s.padding ?? o.padding,
    isHeader,
  };
}
