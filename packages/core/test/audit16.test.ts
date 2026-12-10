/** New labels default to 1.3 mm left/right page margins (thermal printers rarely print
 * right up to the media edge); margins are added around the label in the printed sheet
 * size and offset every object by the left/top margin. Explicit margins (stock presets,
 * sample label, .btw import) are unaffected. */
import { describe, expect, it } from 'vitest';
import { defaultPage, emptyDocument, sheetSizeMM, toTSPL, type LabelDocument } from '../src/index.js';

describe('default page margins', () => {
  it('defaultPage has 1.3 mm left/right margins and none top/bottom', () => {
    expect(defaultPage().margin).toEqual({ top: 0, right: 1.3, bottom: 0, left: 1.3 });
  });
  it('a new blank label sheet is label width + 2.6 mm, height unchanged', () => {
    expect(sheetSizeMM(emptyDocument('x'))).toEqual({ width: 102.6, height: 50 });
  });
  it('objects are offset by the left margin in printer output', () => {
    const d = emptyDocument('x');
    d.objects = [{ id: 't', type: 'text', text: 'hi', x: 0, y: 0, width: 30, height: 10, unit: 'mm' }] as LabelDocument['objects'];
    // 1.3 mm at 203 dpi = 10.4 dots -> TEXT starts at x=10 (margin), not x=0
    expect(toTSPL(d)).toMatch(/^TEXT 10,\d+,/m);
    // SIZE is derived from the dot-rounded sheet (799 + 10 + 10 dots), so 102.5 mm not 102.6.
    expect(toTSPL(d)).toContain('SIZE 102.5 mm,50.0 mm');
  });
});
