/** Bug-sweep regressions: unknown symbologies and TSPL full-ASCII Code 39 must be refused, not mis-encoded. */
import { describe, expect, it } from 'vitest';
import {
  isKnownSymbology, lintDocument, printerLanguageGaps, sampleLabel, type LabelDocument,
} from '../src/index.js';
import { printLabel } from '../src/node.js';

const withObjects = (objects: unknown[]): LabelDocument => ({ ...sampleLabel(), objects: objects as LabelDocument['objects'] });
const bc = (symbology: string, data: string, extra: object = {}) =>
  ({ id: 'b', type: 'barcode', name: 'B', x: 5, y: 5, width: 50, height: 20, unit: 'mm', symbology, data, ...extra });
const ALL = ['zpl', 'epl', 'tspl', 'tspl2'] as const;

describe('unknown symbology ids are gaps, not silent Code 128 fallbacks', () => {
  it('isKnownSymbology accepts app ids and bwip aliases, rejects anything else', () => {
    expect(isKnownSymbology('code39')).toBe(true);
    expect(isKnownSymbology('qr')).toBe(true);
    expect(isKnownSymbology('databaromni')).toBe(true); // bwip alias of gs1-databar
    expect(isKnownSymbology('CODE128')).toBe(true);
    expect(isKnownSymbology('nosuchsym')).toBe(false);
    expect(isKnownSymbology('')).toBe(false);
    expect(isKnownSymbology(undefined)).toBe(false);
  });
  it('printerLanguageGaps names the unknown symbology in every printer format', () => {
    const doc = withObjects([bc('nosuchsym', 'X')]);
    for (const f of ALL) expect(printerLanguageGaps(doc, f)[0], f).toMatch(/unknown symbology 'nosuchsym'/);
    expect(printerLanguageGaps(withObjects([bc('', 'X')]), 'tspl2')[0]).toMatch(/unknown symbology ''/);
  });
  it('lint warns on an unknown symbology, like unknown symbols and object types', () => {
    const r = lintDocument(withObjects([bc('nosuchsym', 'X')]));
    expect(r.warnings.map((w) => w.message)).toContain("Unknown symbology 'nosuchsym'");
    expect(lintDocument(withObjects([bc('code39ext', 'Abc')])).warnings).toEqual([]);
  });
  it('printLabel still refuses an unknown symbology (via barcode validation)', async () => {
    await expect(printLabel(withObjects([bc('nosuchsym', 'X')]), 'tspl2', { transport: 'file', path: 'x.tspl2', fileRoot: '/nonexistent-root' }))
      .rejects.toThrow(/cannot encode/);
  });
});

describe('TSPL Code 39 charset limits (manual: "39" standard on TSPL, full ASCII on TSPL2)', () => {
  it('TSPL refuses full-ASCII Code 39 Extended data; TSPL2 accepts it', () => {
    const doc = withObjects([bc('code39ext', 'Abc-123')]);
    expect(printerLanguageGaps(doc, 'tspl')[0]).toMatch(/full-ASCII data has no native TSPL command/);
    expect(printerLanguageGaps(doc, 'tspl2')).toEqual([]);
  });
  it('Code 39 Extended data inside the standard charset still prints as TSPL', () => {
    expect(printerLanguageGaps(withObjects([bc('code39ext', 'ABC-123 $/+%.')]), 'tspl')).toEqual([]);
  });
  it('standard Code 39 with non-standard characters is a gap in TSPL and TSPL2', () => {
    const doc = withObjects([bc('code39', 'abc-123')]);
    for (const f of ['tspl', 'tspl2'] as const) expect(printerLanguageGaps(doc, f)[0], f).toMatch(/outside standard Code 39/);
    expect(printerLanguageGaps(withObjects([bc('code39', 'ABC-123')]), 'tspl2')).toEqual([]);
  });
  it('the charset check sees the interpolated (record) data', () => {
    const doc = withObjects([bc('code39ext', '{code}')]);
    expect(printerLanguageGaps(doc, 'tspl', { record: { code: 'Abc' } })[0]).toMatch(/full-ASCII/);
    expect(printerLanguageGaps(doc, 'tspl', { record: { code: 'ABC' } })).toEqual([]);
  });
  it('printLabel refuses TSPL full-ASCII Code 39 Extended instead of mis-encoding it', async () => {
    await expect(printLabel(withObjects([bc('code39ext', 'Abc-123')]), 'tspl', { transport: 'file', path: 'x.tspl', fileRoot: '/nonexistent-root' }))
      .rejects.toThrow(/full-ASCII data has no native TSPL command/);
  });
});
