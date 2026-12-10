/** Regressions for the bugs found in the feature-completion pass (tiling, margins, invert,
 *  control characters, date formats, stock sizes, condition safety, linting, size limits). */
import { describe, expect, it } from 'vitest';
import {
  applyStock, emptyDocument, evaluateConditionSafe, formatDate, lintDocument, renderSVG, sampleLabel,
  sheetSizeMM, STOCK_PRESETS, toEPL, toTSPL, toZPL, validateDocument, MAX_DIMENSION_MM,
} from '../src/index.js';

const sheet = () => {
  const d = sampleLabel();
  d.page = { ...d.page, columns: 3, rows: 2, gap: { horizontal: 2, vertical: 2 }, margin: { top: 10, right: 7, bottom: 10, left: 7 } };
  return d;
};
const obj = (o: Record<string, unknown>) => ({ ...sampleLabel(), objects: [{ id: 'o', x: 1, y: 1, width: 30, height: 10, unit: 'mm', ...o }] });

describe('printer languages: multi-up sheets and margins', () => {
  it('ZPL covers the whole sheet and draws every cell', () => {
    const d = sheet();
    const zpl = toZPL(d);
    const sheetDots = Math.round(sheetSizeMM(d).width / 25.4 * 203);
    expect(zpl).toContain(`^PW${sheetDots}`);
    const perLabel = (toZPL(sampleLabel()).match(/\^FO/g) ?? []).length;
    expect((zpl.match(/\^FO/g) ?? []).length).toBe(perLabel * 6);
  });
  it('EPL and TSPL use the whole sheet size and repeat the label', () => {
    const d = sheet();
    const size = sheetSizeMM(d);
    expect(toEPL(d)).toContain(`q${Math.round(size.width / 25.4 * 203)}`);
    const tspl = toTSPL(d);
    const [, w, h] = /SIZE ([\d.]+) mm,([\d.]+) mm/.exec(tspl)!;
    expect(Math.abs(Number(w) - size.width)).toBeLessThan(0.5);
    expect(Math.abs(Number(h) - size.height)).toBeLessThan(0.5);
    expect((tspl.match(/^TEXT /gm) ?? []).length).toBe(6 * (toTSPL(sampleLabel()).match(/^TEXT /gm) ?? []).length);
  });
  it('applies page margins in every printer language', () => {
    // title at 5 mm,4 mm + 7 mm left / 10 mm top margin → 12 mm,14 mm → 96,112 dots at 203 dpi
    const zpl = toZPL(sheet());
    expect(zpl).toContain('^FO96,123'); // title y 112 + middle-anchor offset 11
    expect(toTSPL(sheet())).toContain('TEXT 96,124,');
    expect(toEPL(sheet())).toContain('A96,123,');
  });
  it('a single cell ignores margins, like the SVG single-cell render', () => {
    expect(toZPL(sheet(), { single: true })).toContain('^FO40,43'); // 32 + middle-anchor offset 11
  });
});

describe('printer languages: page invert and control characters', () => {
  it('white-on-black reaches every language', () => {
    const inv = { ...sampleLabel(), page: { ...sampleLabel().page, invert: true } };
    expect(toZPL(inv)).toContain('^LRY');
    expect(toTSPL(inv)).toMatch(/^REVERSE 0,0,\d+,\d+\r?$/m);
    expect(toEPL(inv)).toMatch(/,R,"Demo product"/); // EPL reverses text (no area reverse exists)
  });
  it('never emits raw control bytes', () => {
    const doc = { ...sampleLabel(), objects: [
      { id: 't', type: 'text', text: 'A\u0000B\u001fC', x: 1, y: 1, width: 30, height: 5, unit: 'mm' },
      { id: 'b', type: 'barcode', symbology: 'code128', data: 'X\u0001Y', x: 1, y: 8, width: 30, height: 10, unit: 'mm' },
    ] } as ReturnType<typeof sampleLabel>;
    for (const out of [toZPL(doc), toEPL(doc), toTSPL(doc)]) expect(out).not.toMatch(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/);
    expect(toZPL(doc)).toContain('_00'); // ZPL hex-escapes them instead
  });
});

describe('conditions cannot break a label', () => {
  it('a malformed visible hides only that object', () => {
    const doc = { ...sampleLabel(), objects: [
      { id: 'bad', type: 'text', text: 'x', x: 1, y: 1, width: 20, height: 5, unit: 'mm', visible: '{a} ==' },
      { id: 'good', type: 'text', text: 'kept', x: 1, y: 8, width: 20, height: 5, unit: 'mm' },
    ] } as ReturnType<typeof sampleLabel>;
    const svg = renderSVG(doc);
    expect(svg).not.toContain('id="bad"');
    expect(svg).toContain('kept');
    expect(() => toZPL(doc)).not.toThrow();
    expect(evaluateConditionSafe('{a} ==', { record: { a: 1 } })).toBe(false);
  });
  it('lint reports the malformed conditions it swallows', () => {
    const doc = { ...sampleLabel(), objects: [{ id: 't', type: 'text', text: 'x', x: 1, y: 1, width: 10, height: 5, unit: 'mm', visible: '{a} ==', rules: [{ when: '{b} >', set: {} }] }] } as ReturnType<typeof sampleLabel>;
    const result = lintDocument(doc);
    expect(result.warnings.map((w) => w.where)).toEqual(['t.visible', 't.rules[0].when']);
  });
});

describe('document linting', () => {
  it('accepts a clean document', () => {
    expect(lintDocument(sampleLabel())).toMatchObject({ valid: true });
  });
  it.each([
    ['barcode data invalid for its symbology', { objects: [{ id: 'b', type: 'barcode', symbology: 'ean13', data: 'ABC', x: 1, y: 1, width: 20, height: 10, unit: 'mm' }] }],
    ['unknown symbol', { objects: [{ id: 's', type: 'symbol', symbol: 'nope', x: 1, y: 1, width: 10, height: 10, unit: 'mm' }] }],
    ['unknown automation event', { automations: [{ on: 'nope', actions: [{ type: 'set', field: 'a', value: 'b' }] }] }],
    ['unknown automation action', { automations: [{ on: 'beforePrint', actions: [{ type: 'nope' }] }] }],
  ])('flags %s', (_name, patch) => {
    const doc = { ...sampleLabel(), ...patch } as ReturnType<typeof sampleLabel>;
    const { errors, warnings } = lintDocument(doc);
    expect(errors.length + warnings.length).toBeGreaterThan(0);
  });
  it('rejects an unbounded page size', () => {
    const doc = { ...sampleLabel(), page: { ...sampleLabel().page, width: MAX_DIMENSION_MM + 1 } };
    expect(validateDocument(doc).some((e) => /limit/.test(e))).toBe(true);
    expect(validateDocument(sampleLabel())).toEqual([]);
  });
});

describe('date formats keep ordinary words', () => {
  const d = new Date(2026, 0, 5, 15, 7, 9);
  it.each([
    ['Date: YYYY', 'Date: 2026'], ['March YYYY', 'March 2026'], ['yyyy-MM-dd', '2026-01-05'],
    ['YYYY-MM-DD HH:mm', '2026-01-05 15:07'], ['DD/MM/YYYY', '05/01/2026'], ['YYYYMMDD', '20260105'],
    ['[Date] YYYY', 'Date 2026'], ['Today: D MMMM YYYY', 'Today: 5 January 2026'],
  ])('%s → %s', (format, expected) => expect(formatDate(d, format)).toBe(expected));
});

describe('stock presets match real paper', () => {
  it.each([
    ['a4-3x7', 210, 297], ['a4-2x7', 210, 297], ['a4-2x4', 210, 297],
    ['letter-3x10', 215.9, 279.4], ['letter-2x5', 215.9, 279.4],
  ])('%s is %s × %s mm', (id, w, h) => {
    const page = applyStock(emptyDocument('x').page, STOCK_PRESETS.find((s) => s.id === id)!);
    const size = sheetSizeMM({ ...emptyDocument('x'), page });
    expect(size.width).toBeCloseTo(w, 1);
    expect(size.height).toBeCloseTo(h, 1);
  });
});
