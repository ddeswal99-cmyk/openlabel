/** Label stock presets for the New Label wizard (all dimensions in millimetres). */
import type { LabelDocument, PageDef } from './types.js';
import { emptyDocument } from './types.js';

export interface StockPreset {
  id: string;
  group: 'Thermal roll' | 'Sheet' | 'Tag';
  label: string;
  width: number;
  height: number;
  columns?: number;
  rows?: number;
  gap?: { horizontal: number; vertical: number };
  margin?: { top: number; right: number; bottom: number; left: number };
}

const inch = (v: number) => Math.round(v * 25.4 * 100) / 100;
const roll = (id: string, label: string, w: number, h: number): StockPreset => ({ id, group: 'Thermal roll', label, width: w, height: h });

export const STOCK_PRESETS: StockPreset[] = [
  roll('4x6', '4 × 6 in — shipping', inch(4), inch(6)),
  roll('4x4', '4 × 4 in', inch(4), inch(4)),
  roll('4x3', '4 × 3 in', inch(4), inch(3)),
  roll('4x2', '4 × 2 in', inch(4), inch(2)),
  roll('3x2', '3 × 2 in', inch(3), inch(2)),
  roll('2.25x1.25', '2.25 × 1.25 in — product', inch(2.25), inch(1.25)),
  roll('2x1', '2 × 1 in — small', inch(2), inch(1)),
  roll('100x150', '100 × 150 mm — shipping', 100, 150),
  roll('100x100', '100 × 100 mm', 100, 100),
  roll('100x50', '100 × 50 mm', 100, 50),
  roll('60x40', '60 × 40 mm', 60, 40),
  roll('50x30', '50 × 30 mm', 50, 30),
  roll('40x30', '40 × 30 mm', 40, 30),
  roll('40x20', '40 × 20 mm', 40, 20),
  roll('25x15', '25 × 15 mm — jewellery/cable', 25, 15),
  { id: 'tag-hang', group: 'Tag', label: '30 × 70 mm — hang tag', width: 30, height: 70 },
  {
    id: 'a4-3x7', group: 'Sheet', label: 'A4 · 21 per sheet (63.5 × 38.1, L7160 type)', width: 63.5, height: 38.1, columns: 3, rows: 7,
    gap: { horizontal: 2.54, vertical: 0 }, margin: { top: 15.15, right: 7.22, bottom: 15.15, left: 7.21 },
  },
  {
    id: 'a4-2x7', group: 'Sheet', label: 'A4 · 14 per sheet (99.1 × 38.1, L7163 type)', width: 99.1, height: 38.1, columns: 2, rows: 7,
    gap: { horizontal: 2.54, vertical: 0 }, margin: { top: 15.15, right: 4.65, bottom: 15.15, left: 4.65 },
  },
  {
    id: 'a4-2x4', group: 'Sheet', label: 'A4 · 8 per sheet (99.1 × 67.7)', width: 99.1, height: 67.7, columns: 2, rows: 4,
    gap: { horizontal: 2.54, vertical: 0 }, margin: { top: 13.1, right: 4.65, bottom: 13.1, left: 4.65 },
  },
  {
    id: 'letter-3x10', group: 'Sheet', label: 'US Letter · 30 per sheet (66.7 × 25.4, 5160 type)', width: 66.675, height: 25.4, columns: 3, rows: 10,
    gap: { horizontal: 3.175, vertical: 0 }, margin: { top: 12.7, right: 4.76, bottom: 12.7, left: 4.76 },
  },
  {
    id: 'letter-2x5', group: 'Sheet', label: 'US Letter · 10 per sheet (101.6 × 50.8, 5163 type)', width: 101.6, height: 50.8, columns: 2, rows: 5,
    gap: { horizontal: 3.175, vertical: 0 }, margin: { top: 12.7, right: 4.7625, bottom: 12.7, left: 4.7625 },
  },
];

export const getStock = (id: string) => STOCK_PRESETS.find((s) => s.id === id);

/** Apply a stock preset's geometry to a page definition. */
export function applyStock(page: PageDef, stock: StockPreset): PageDef {
  return {
    ...page,
    width: stock.width, height: stock.height, unit: 'mm',
    columns: stock.columns ?? 1, rows: stock.rows ?? 1,
    gap: stock.gap ?? { horizontal: 0, vertical: 0 },
    margin: stock.margin ?? { top: 0, right: 0, bottom: 0, left: 0 },
  };
}

export function documentFromStock(stock: StockPreset, name = 'Untitled label'): LabelDocument {
  const doc = emptyDocument(name);
  doc.page = applyStock(doc.page, stock);
  return doc;
}
