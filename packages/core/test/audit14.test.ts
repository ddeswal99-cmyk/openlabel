/** Media sensing (BarTender's driver "Stock → Media type"). TSPL used to send `GAP 0.0 mm`
 * for every label, which TSC firmware reads as continuous media: on die-cut gap stock the
 * printer then ignores the gaps and feeds exactly the label height, so each job drifts by
 * the gap until the bottom of the label prints onto the next one (seen on a TSC TE244). */
import { describe, expect, it } from 'vitest';
import { mediaSensing, sampleLabel, toEPL, toTSPL, toZPL, validateDocument, type LabelDocument } from '../src/index.js';

const withMedia = (media?: LabelDocument['page']['media'], extra: Partial<LabelDocument['page']> = {}): LabelDocument => {
  const d = sampleLabel();
  d.page = { ...d.page, columns: 1, rows: 1, gap: { horizontal: 0, vertical: 0 }, ...extra, ...(media ? { media } : {}) };
  return d;
};

describe('media sensing', () => {
  it('defaults to labels with a 3 mm gap, or the sheet vertical gap when set', () => {
    expect(mediaSensing(withMedia().page)).toEqual({ type: 'gap', gapMm: 3, offsetMm: 0 });
    expect(mediaSensing(withMedia(undefined, { gap: { horizontal: 0, vertical: 2 } }).page).gapMm).toBe(2);
    expect(toTSPL(withMedia())).toContain('GAP 3.0 mm,0.0 mm\r\n');
    expect(toTSPL(withMedia())).not.toMatch(/GAP 0(\.0)? mm,0/);
  });
  it('TSPL: gap, black mark, continuous and printer setting', () => {
    expect(toTSPL(withMedia({ type: 'gap', gap: 2.5, offset: 1 }))).toContain('GAP 2.5 mm,1.0 mm\r\n');
    expect(toTSPL(withMedia({ type: 'mark', gap: 4 }))).toContain('BLINE 4.0 mm,0.0 mm\r\n');
    expect(toTSPL(withMedia({ type: 'continuous' }))).toContain('GAP 0 mm,0 mm\r\n');
    const printer = toTSPL(withMedia({ type: 'printer' }));
    expect(printer).not.toMatch(/^(GAP|BLINE) /m);
    expect(printer).toMatch(/^SIZE .*\r\nDIRECTION 1,0\r\n/);
  });
  it('gap is given in the page unit', () => {
    expect(toTSPL(withMedia({ type: 'gap', gap: 0.12 }, { unit: 'in', width: 3, height: 5 }))).toContain('GAP 3.0 mm,');
  });
  it('EPL Q and ZPL ^MN follow the media type', () => {
    expect(toEPL(withMedia())).toMatch(/^Q\d+,24$/m);
    expect(toEPL(withMedia({ type: 'mark', gap: 3, offset: 1 }))).toMatch(/^Q\d+,B24,\+8$/m);
    expect(toEPL(withMedia({ type: 'continuous' }))).toMatch(/^Q\d+,0$/m);
    expect(toEPL(withMedia({ type: 'printer' }))).not.toMatch(/^Q/m);
    expect(toZPL(withMedia())).toContain('^MNY');
    expect(toZPL(withMedia({ type: 'mark' }))).toContain('^MNM');
    expect(toZPL(withMedia({ type: 'continuous' }))).toContain('^MNN');
    expect(toZPL(withMedia({ type: 'printer' }))).not.toContain('^MN');
  });
  it('validation rejects bad media settings', () => {
    expect(validateDocument(withMedia({ type: 'gap', gap: 3 }))).toEqual([]);
    expect(validateDocument(withMedia({ type: 'tape' as never })).join()).toMatch(/media/);
    expect(validateDocument(withMedia({ type: 'gap', gap: -1 })).join()).toMatch(/media/);
  });
});
