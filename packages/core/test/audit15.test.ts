/** Per-document printer setup (page.printer), modelled on the Seagull TSC/Zebra driver
 * settings found by binary analysis: TSPL SET TEAR/PEEL/CUTTER/PARTIAL_CUTTER/REPRINT,
 * SPEED and DENSITY; ZPL ~SD darkness, ^PR speed and ^MM media mode. Unset fields send
 * nothing (the printer keeps its own setting). Also: record-independent bitmaps are
 * rasterised once per batch instead of per record. */
import { describe, expect, it } from 'vitest';
import { sampleLabel, toEPL, toTSPL, toTSPL2, toZPL, validateDocument, type LabelDocument } from '../src/index.js';
import { buildBitmaps } from '../src/node.js';

const withPrinter = (printer?: LabelDocument['page']['printer']): LabelDocument => {
  const d = sampleLabel();
  d.page = { ...d.page, columns: 1, rows: 1, gap: { horizontal: 0, vertical: 0 }, ...(printer ? { printer } : {}) };
  return d;
};

describe('page.printer setup options', () => {
  it('TSPL emits SET/SPEED/DENSITY lines only for set fields, before DIRECTION', () => {
    const out = toTSPL(withPrinter({ tear: true, peel: false, cutter: true, partialCut: false, reprint: true, speed: 4, darkness: 20 }));
    expect(out).toContain('SET TEAR ON\r\n');
    expect(out).toContain('SET PEEL OFF\r\n');
    expect(out).toContain('SET CUTTER ON\r\n');
    expect(out).toContain('SET PARTIAL_CUTTER OFF\r\n');
    expect(out).toContain('SET REPRINT ON\r\n');
    expect(out).toContain('SPEED 4\r\n');
    expect(out).toContain('DENSITY 15\r\n'); // clamped to TSPL's 0-15 range
    expect(out.indexOf('SET TEAR ON')).toBeLessThan(out.indexOf('DIRECTION'));
    expect(toTSPL2(withPrinter({ speed: 2.5 }))).toContain('SPEED 2.5\r\n');
  });
  it('TSPL sends nothing when no printer options are set', () => {
    const out = toTSPL(withPrinter());
    expect(out).not.toMatch(/^(SET |SPEED |DENSITY )/m);
  });
  it('ZPL emits ~SD/^PR/^MM; peel wins over cutter over tear', () => {
    expect(toZPL(withPrinter({ darkness: 12, speed: 6, tear: true }))).toContain('~SD12');
    expect(toZPL(withPrinter({ darkness: 12, speed: 6, tear: true }))).toContain('^PR6');
    expect(toZPL(withPrinter({ darkness: 12, speed: 6, tear: true }))).toContain('^MMT');
    expect(toZPL(withPrinter({ peel: true, cutter: true }))).toContain('^MMP');
    expect(toZPL(withPrinter({ cutter: true, tear: true }))).toContain('^MMC');
    expect(toZPL(withPrinter({ partialCut: true }))).toContain('^MMC');
    expect(toZPL(withPrinter({ speed: 2.6 }))).toContain('^PR3'); // ^PR is whole ips
    expect(toZPL(withPrinter({ darkness: 5 }))).toContain('~SD05');
  });
  it('ZPL sends no setup commands when unset; EPL ignores printer options', () => {
    const z = toZPL(withPrinter());
    expect(z).not.toMatch(/~SD\dd|^\^PR\d|^\^MM[TP C]/m);
    expect(toEPL(withPrinter({ speed: 4, darkness: 10, tear: true }))).not.toMatch(/^(S|D)\d/m);
  });
  it('non-finite direct values never reach the wire', () => {
    const bad = withPrinter({ speed: Number.NaN, darkness: Number.POSITIVE_INFINITY });
    expect(toTSPL(bad)).not.toMatch(/SPEED|DENSITY/);
    expect(toZPL(bad)).not.toMatch(/~SD|^\^PR/m);
  });
  it('validation rejects bad printer options', () => {
    expect(validateDocument(withPrinter({ speed: 4, darkness: 15, tear: true }))).toEqual([]);
    expect(validateDocument(withPrinter({ speed: 0 })).join()).toMatch(/printer/);
    expect(validateDocument(withPrinter({ speed: 25 })).join()).toMatch(/printer/);
    expect(validateDocument(withPrinter({ darkness: 31 })).join()).toMatch(/printer/);
    expect(validateDocument(withPrinter({ tear: 'yes' as never })).join()).toMatch(/printer/);
  });
});

describe('static bitmap cache across records', () => {
  const doc = (): LabelDocument => {
    const d = sampleLabel();
    d.page = { ...d.page, columns: 1, rows: 1 };
    d.objects = [
      { id: 'sy', type: 'symbol', name: 'W', x: 5, y: 5, width: 10, height: 10, unit: 'mm', symbol: 'warning' },
      { id: 'b', type: 'barcode', name: 'B', x: 5, y: 20, width: 50, height: 15, unit: 'mm', symbology: 'gs1-128', data: '(01)09501101530003(10){lot}' },
    ] as LabelDocument['objects'];
    return d;
  };
  it('record-independent bitmaps are reused (same instance); bound ones are rebuilt', async () => {
    const d = doc();
    const cache = new Map();
    const first = await buildBitmaps(d, { dpi: 203, record: { lot: 'A' } }, 'tspl', cache);
    const second = await buildBitmaps(d, { dpi: 203, record: { lot: 'B' } }, 'tspl', cache);
    expect(second.sy).toBe(first.sy); // static symbol: rasterised once
    expect(second.b).not.toBe(first.b); // GS1 data bound to {lot}: rebuilt per record
    expect(cache.size).toBe(1); // only the static symbol is cached (under a fingerprinted key)
  });
  it('same object id with different content never collides in the cache', async () => {
    const withSymbol = (symbol: string): LabelDocument => {
      const d = sampleLabel();
      d.objects = [{ id: 'sy', type: 'symbol', x: 5, y: 5, width: 10, height: 10, unit: 'mm', symbol }] as LabelDocument['objects'];
      return d;
    };
    const cache = new Map();
    const a = await buildBitmaps(withSymbol('warning'), { dpi: 203 }, 'tspl', cache);
    const b = await buildBitmaps(withSymbol('fragile'), { dpi: 203 }, 'tspl', cache);
    expect(b.sy).not.toBe(a.sy);
    expect(cache.size).toBe(2);
  });
  it('repeating tables are never cached (their bitmap depends on the records)', async () => {
    const d = sampleLabel();
    d.objects = [{
      id: 't', type: 'table', x: 5, y: 5, width: 60, height: 40, unit: 'mm', rotation: 90,
      columns: 1, rows: 2, repeat: 'records', cells: [['H'], ['{v}']],
    }] as LabelDocument['objects'];
    const cache = new Map();
    const recordsA = [{ v: 'AAA' }, { v: 'BBB' }];
    const recordsB = [{ v: 'CCC' }, { v: 'DDD' }];
    const first = await buildBitmaps(d, { dpi: 203, record: {}, records: recordsA }, 'tspl', cache);
    const second = await buildBitmaps(d, { dpi: 203, record: {}, records: recordsB }, 'tspl', cache);
    expect(second.t).not.toBe(first.t);
    expect(cache.size).toBe(0);
  });
});
