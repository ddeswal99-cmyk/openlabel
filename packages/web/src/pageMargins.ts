import type { LabelDocument } from '@openlabel/core';

/**
 * Keep single-label margins inside the page: when opposing margins meet or pass the
 * page size the pair is scaled down proportionally, so the design area never goes
 * negative and the document stays valid (and reloadable) instead of being discarded.
 * Multi-up sheets keep their margins (they are the sheet edges, not inside a cell).
 */
export function repairMargins(page: { width: number; height: number; margin?: LabelDocument['page']['margin']; columns?: number; rows?: number }): LabelDocument['page']['margin'] | undefined {
  const m = page.margin;
  if (!m) return m;
  const cols = Math.floor(page.columns ?? 1), rows = Math.floor(page.rows ?? 1);
  if (cols > 1 || rows > 1) return m;
  const fixPair = (a: number, b: number, size: number): [number, number] => {
    const x = Math.max(0, a || 0), y = Math.max(0, b || 0);
    if (size <= 0 || x + y < size) return [x, y];
    const k = (size * 0.95) / (x + y);
    const r = (n: number) => Math.round(n * 10000) / 10000;
    return [r(x * k), r(y * k)];
  };
  const [left, right] = fixPair(m.left ?? 0, m.right ?? 0, page.width);
  const [top, bottom] = fixPair(m.top ?? 0, m.bottom ?? 0, page.height);
  return { ...m, left, right, top, bottom };
}
