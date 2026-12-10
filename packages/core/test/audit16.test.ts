/** Margins on single-label pages are inside the page size: the design cell is the page
 * minus margins and the printed sheet stays exactly page-sized (a 100 mm label with the
 * default 1.3 mm side margins prints SIZE 100 mm, objects offset by the margin). On
 * multi-label sheets margins remain the sheet edges around the cells (unchanged). */
import { describe, expect, it } from 'vitest';
import { applyStock, defaultPage, emptyDocument, sheetGrid, sheetSizeMM, toTSPL, validateDocument, type LabelDocument } from '../src/index.js';

describe('single-label margins are inside the page size', () => {
  it('defaultPage has 1.3 mm left/right margins and none top/bottom', () => {
    expect(defaultPage().margin).toEqual({ top: 0, right: 1.3, bottom: 0, left: 1.3 });
  });
  it('a new blank label sheet is exactly the page size (not page + margins)', () => {
    expect(sheetSizeMM(emptyDocument('x'))).toEqual({ width: 100, height: 50 });
  });
  it('objects are offset by the left/top margin; SIZE stays the page size', () => {
    const d = emptyDocument('x');
    d.objects = [{ id: 't', type: 'text', text: 'hi', x: 0, y: 0, width: 30, height: 10, unit: 'mm' }] as LabelDocument['objects'];
    // 1.3 mm at 203 dpi = 10.4 dots -> TEXT starts at x=10 (margin). SIZE is the dot-rounded
    // page: 10 + 778 + 10 dots = 99.8 mm (the unrounded sheet is exactly 100 mm).
    expect(toTSPL(d)).toContain('SIZE 99.8 mm,50.0 mm');
    expect(toTSPL(d)).toMatch(/^TEXT 10,\d+,/m);
  });
  it('wizard-style custom preset: sheet stays the entered size, cell is size minus margins', () => {
    const page = applyStock(emptyDocument('x').page, {
      id: 'custom', group: 'Thermal roll', label: 'Custom', width: 76.2, height: 127,
      margin: { top: 0, right: 1.3, bottom: 0, left: 1.3 },
    });
    expect(sheetSizeMM({ ...emptyDocument('x'), page })).toEqual({ width: 76.2, height: 127 });
    expect(sheetGrid(page).cellW).toBeCloseTo(73.6);
    expect(sheetGrid(page).left).toBeCloseTo(1.3);
  });
  it('validation rejects margins that consume a single-label page, but not multi-up sheets', () => {
    const d = emptyDocument('x');
    d.page = { ...d.page, margin: { top: 0, right: 60, bottom: 0, left: 60 } };
    expect(validateDocument(d).join()).toMatch(/margins must be smaller than the page width/);
    const multi = { ...d, page: { ...d.page, columns: 2 } };
    expect(validateDocument(multi).join()).not.toMatch(/margins must be smaller/);
  });
});
