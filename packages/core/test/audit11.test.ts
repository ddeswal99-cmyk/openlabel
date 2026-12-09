/** Bug-sweep regressions: TSPL/TSPL2 must not encode GS1-128/SSCC-18 AI brackets literally. */
import { describe, expect, it } from 'vitest';
import {
  needsBitmapFor, printerLanguageGaps, sampleLabel, toEPL, toTSPL, toTSPL2, toZPL, type LabelDocument,
} from '../src/index.js';
import { render } from '../src/node.js';

const withObjects = (objects: unknown[]): LabelDocument => ({ ...sampleLabel(), objects: objects as LabelDocument['objects'] });
const bc = (symbology: string, data: string, extra: object = {}) =>
  ({ id: 'b', type: 'barcode', name: 'B', x: 5, y: 5, width: 50, height: 20, unit: 'mm', symbology, data, ...extra });
const gs1 = () => withObjects([bc('gs1-128', '(01)09501101530003(10)LOT1')]);
const sscc = () => withObjects([bc('sscc18', '(00)095011015300000015')]);

// The TSC TSPL/TSPL2 manual's BARCODE "EAN128" charset is the Code 128 set, which includes
// "(" and ")", and no command inserts the intermediate FNC1 separators for GS1 data. So the
// bracketed payload must never reach a TSPL BARCODE line; these objects are rasterised instead.
describe('TSPL/TSPL2 GS1-128 and SSCC-18 are rasterised, never mis-encoded', () => {
  it('needsBitmapFor flags GS1-128 and SSCC-18 only for TSPL/TSPL2', () => {
    for (const o of [bc('gs1-128', '(01)09501101530003'), bc('sscc18', '(00)09501101530000001')]) {
      expect(needsBitmapFor(o as never, 'tspl')).toBe(true);
      expect(needsBitmapFor(o as never, 'tspl2')).toBe(true);
      expect(needsBitmapFor(o as never, 'zpl')).toBe(false);
      expect(needsBitmapFor(o as never, 'epl')).toBe(false);
    }
    expect(needsBitmapFor(bc('code128', 'ABC') as never, 'tspl')).toBe(false);
  });

  it('direct TSPL/TSPL2 output omits the barcode rather than encoding "(01)…" literally', () => {
    for (const doc of [gs1(), sscc()]) {
      for (const text of [toTSPL(doc), toTSPL2(doc)]) {
        expect(text).not.toContain('EAN128');
        expect(text).not.toContain('(01)');
        expect(text).not.toContain('(00)');
      }
    }
  });

  it('the async renderer rasterises it (BITMAP payload, no brackets)', async () => {
    const out = await render(gs1(), 'tspl');
    const text = Buffer.isBuffer(out) ? out.toString('latin1') : out;
    expect(text).toContain('BITMAP');
    expect(text).not.toContain('(01)');
    expect(text).not.toContain('EAN128');
  });

  it('printerLanguageGaps accepts it with bitmaps and refuses it without', () => {
    for (const f of ['tspl', 'tspl2'] as const) {
      expect(printerLanguageGaps(gs1(), f), f).toEqual([]); // rasterised by default
      expect(printerLanguageGaps(gs1(), f, {}, false).join()).toMatch(/needs a bitmap/);
      expect(printerLanguageGaps(sscc(), f, {}, false).join()).toMatch(/needs a bitmap/);
    }
    // ZPL and EPL keep a native command, so they never demand a bitmap.
    expect(printerLanguageGaps(gs1(), 'zpl')).toEqual([]);
    expect(printerLanguageGaps(gs1(), 'epl')).toEqual([]);
  });

  it('ZPL and EPL still encode the AI fields natively, without literal brackets', () => {
    const z = toZPL(gs1());
    expect(z).toMatch(/,D\^FH\^FD0109501101530003>810LOT1\^FS/);
    expect(z).not.toContain('(01)');
    const e = toEPL(gs1());
    expect(e).toContain('010950110153000310LOT1');
    expect(e).not.toContain('(01)');
  });
});

// EPL BARCODE "1E" (UCC/EAN-128) notes: "Use ASCII 06 to delimit variable length fields".
// A variable-length AI that is not last needs that separator; fixed-length and last fields do not.
describe('EPL GS1-128 gets the ASCII 06 field separator where it is required', () => {
  const epl = (data: string) => {
    const line = toEPL(withObjects([bc('gs1-128', data)])).split('\n').find((l) => /^B\d/.test(l))!;
    return line.replace(/[^"]*"/, '').replace(/"$/, '');
  };
  it('omits the separator for a fixed-length or last field', () => {
    expect(epl('(01)09501101530003(10)LOT1')).toBe('010950110153000310LOT1');
    expect(epl('(10)X')).toBe('10X');
  });
  it('inserts ASCII 06 after a variable-length field that is followed by another', () => {
    expect(epl('(10)BATCH(17)261231')).toBe('10BATCH\x0617261231');
    expect(epl('(01)09501101530003(10)LOT1(21)SN1')).toBe('010950110153000310LOT1\x0621SN1');
  });
  it('the renderer preserves the raw delimiter byte', async () => {
    const out = await render(withObjects([bc('gs1-128', '(10)BATCH(17)261231')]), 'epl');
    expect(Buffer.isBuffer(out) && out.includes(0x06)).toBe(true);
  });
});
