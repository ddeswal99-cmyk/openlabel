/** Core regressions from the fifth bug audit. */
import { describe, expect, it } from 'vitest';
import {
  applyInvert, barcodeErrors, encodeGS1, lintDocument, makeGtin, parseGS1, parseScaleReading, parseTMX, printerLanguageGaps,
  runBeforePrint, sampleLabel, validateDocument, type LabelDocument,
} from '../src/index.js';
import { printLabel } from '../src/node.js';

const withObjects = (objects: unknown[]): LabelDocument => ({ ...sampleLabel(), objects: objects as LabelDocument['objects'] });
/** Opt into native printer text (page.printer.nativeText): TrueType text otherwise prints as a bitmap. */
const nativeText = (d: LabelDocument): LabelDocument => ({ ...d, page: { ...d.page, printer: { ...d.page.printer, nativeText: true } } });

const text = (extra: object = {}) => ({ id: 't', type: 'text', name: 'T', x: 1, y: 1, width: 20, height: 5, unit: 'mm', text: 'Hi', ...extra });

describe('document validation of numeric and unit fields', () => {
  it('rejects values that would render NaN/Infinity', () => {
    for (const extra of [{ fontSize: 'big' }, { fontSize: 0 }, { rotation: 'x' }, { strokeWidth: -1 }, { radius: NaN }, { unit: 'cm' }]) {
      expect(validateDocument(withObjects([text(extra)])), JSON.stringify(extra)).not.toEqual([]);
    }
    expect(validateDocument(withObjects([text({ fontSize: 12, rotation: 45, unit: 'in' })]))).toEqual([]);
  });
});

describe('GS1', () => {
  it('parses measure AIs such as 3103', () => {
    expect(parseGS1('01095011015300033103000123')).toEqual({ '01': '09501101530003', '3103': '000123' });
  });
  it('enforces length, numeric and max constraints', () => {
    expect(() => encodeGS1({ '01': '123' })).toThrow(/14/);
    expect(() => encodeGS1({ '17': '99a999' })).toThrow(/numeric/);
    expect(() => encodeGS1({ '10': 'x'.repeat(40) })).toThrow(/at most 20/);
    expect(encodeGS1({ '01': '09501101530003', '10': 'B1' })).toBe('010950110153000310B1');
  });
  it('rejects non-digit GTIN bodies and non-string parse input', () => {
    expect(() => makeGtin('ABC')).toThrow();
    expect(() => makeGtin('')).toThrow();
    expect(parseGS1(null as unknown as string)).toEqual({});
  });
});

describe('colours', () => {
  it('parses CSS Color 4 rgb() forms and #RGBA without NaN', () => {
    expect(applyInvert('rgb(255 0 0)', true)).toBe('#00ffff');
    expect(applyInvert('rgb(100%, 0%, 0%)', true)).toBe('#00ffff');
    expect(applyInvert('rgb(255 0 0 / 50%)', true)).toBe('#00ffff');
    expect(applyInvert('#f008', true)).toBe('#00ffff');
    expect(applyInvert('rgb(x,y,z)', true)).not.toMatch(/NaN/);
  });
});

describe('TMX fallback parser', () => {
  it('decodes quote entities', () => {
    const tmx = '<tmx><body><tu tuid="g"><tuv xml:lang="en"><seg>Say &quot;hi&quot; &amp; don&apos;t</seg></tuv></tu></body></tmx>';
    expect(parseTMX(tmx).g!.en).toBe('Say "hi" & don\'t');
  });
});

describe('scale readings', () => {
  it('keeps the leading thousands group', () => {
    expect(parseScaleReading('1,234.56 kg')!.value).toBe(1234.56);
    expect(parseScaleReading('1.234,56 kg')!.value).toBe(1234.56);
    expect(parseScaleReading('1 234,56 kg')!.value).toBe(1234.56);
    expect(parseScaleReading('12,34 kg')!.value).toBe(12.34);
    expect(parseScaleReading('ST,GS,  +001.234 kg')!.value).toBe(1.234);
    expect(parseScaleReading('1234.56 kg')!.value).toBe(1234.56);
  });
});

describe('automation lint', () => {
  const doc = (action: object): LabelDocument => ({ ...sampleLabel(), automations: [{ on: 'beforePrint', actions: [action] }] as LabelDocument['automations'] });
  it('flags an empty require condition and a set without field', () => {
    expect(lintDocument(doc({ type: 'require', condition: '', message: 'm' })).valid).toBe(false);
    expect(lintDocument(doc({ type: 'set', value: 'x' })).valid).toBe(false);
    expect(lintDocument(doc({ type: 'set', field: 'a', value: '' })).valid).toBe(true);
  });
  it('a set without field fails instead of writing an "undefined" key', () => {
    expect(() => runBeforePrint(doc({ type: 'set', value: 'x' }), {})).toThrow(/field/);
  });
});

describe('printing refuses incomplete or invalid labels', () => {
  const table = { id: 'tb', type: 'table', name: 'Tb', x: 1, y: 1, width: 30, height: 10, unit: 'mm', columns: 2, rows: 1, cells: [['a', 'b']] };
  it('tables are native in every printer language (no gaps)', () => {
    const d = nativeText(withObjects([table]));
    expect(printerLanguageGaps(d, 'epl')).toEqual([]);
    expect(printerLanguageGaps(d, 'tspl')).toEqual([]);
    expect(printerLanguageGaps(d, 'zpl')).toEqual([]);
    expect(printerLanguageGaps(nativeText(withObjects([text({ rotation: 45 })])), 'zpl')[0]).toMatch(/multiples of 90/);
    // TrueType text prints as a bitmap by default, so any angle is printable.
    expect(printerLanguageGaps(withObjects([text({ rotation: 45 })]), 'zpl')).toEqual([]);
  });
  it('printLabel still throws for an unencodable barcode', async () => {
    const bc = { id: 'b', type: 'barcode', name: 'B', x: 1, y: 1, width: 30, height: 10, unit: 'mm', symbology: 'ean13', data: 'ABC' };
    expect(barcodeErrors(withObjects([bc]))[0]).toMatch(/cannot encode "ABC"/);
    await expect(printLabel(withObjects([bc]), 'pdf', { transport: 'file', path: 'x.pdf', fileRoot: '/nonexistent-root' })).rejects.toThrow(/cannot encode/);
  });
});
