import { describe, expect, it } from 'vitest';
import {
  applyInvert, encodeGS1, interpolate, makeGtin, parseGS1, parseTMX, patternSequence, renderSVG,
  sampleLabel, sequenceValue, sheetSizeMM, toTMX, toZPL, toTSPL, translate, validateBarcodeData,
  validateForm, mmToPx, toMm, validateDocument, resolveRecord, TEMPLATE_LIBRARY, validateGtin,
} from '../src/index.js';

describe('units', () => {
  it('converts mm to px and back', () => {
    expect(mmToPx(25.4, 96)).toBeCloseTo(96, 5);
    expect(toMm(1, 'in')).toBeCloseTo(25.4, 5);
    expect(toMm(72, 'pt')).toBeCloseTo(25.4, 5);
  });
});

describe('interpolate', () => {
  it('substitutes fields and modifiers', () => {
    const ctx = { record: { sku: 'abc', qty: 3 } };
    expect(interpolate('SKU {sku|upper}', ctx)).toBe('SKU ABC');
    expect(interpolate('{qty|pad:5,0}', ctx)).toBe('00003');
  });

  it('supports serial and date functions', () => {
    expect(interpolate('{$serial[start=100;step=5;pad=4]}', { index: 2 })).toBe('0110');
    expect(interpolate('{$date[format=YYYY]}', { now: new Date('2026-12-06') })).toBe('2026');
  });
});

describe('barcode validation', () => {
  it('rejects non-numeric EAN-13', () => {
    expect(validateBarcodeData('ean13', 'ABC')).toMatch(/digits/);
    expect(validateBarcodeData('ean13', '123456789012')).toBeNull();
  });
});

describe('rendering', () => {
  const doc = sampleLabel();

  it('renders a well-formed SVG with the page size', () => {
    const svg = renderSVG(doc, { dpi: 96 });
    expect(svg.startsWith('<svg')).toBe(true);
    expect(svg).toContain('viewBox="0 0 377.953 188.976"');
    // The barcode is emitted as vector paths inside a nested <svg>.
    expect(svg).toContain('id="barcode"');
    expect(svg).toContain('<path');
  });

  it('binds record data in SVG', () => {
    const svg = renderSVG(doc, { record: { product: 'Widget', sku: 'X1' } });
    expect(svg).toContain('Widget');
  });

  it('emits valid ZPL and TSPL', () => {
    const zpl = toZPL(doc);
    expect(zpl.startsWith('^XA')).toBe(true);
    expect(zpl.trimEnd().endsWith('^XZ')).toBe(true);
    expect(zpl).toContain('^FD');
    const tspl = toTSPL(doc);
    expect(tspl).toContain('SIZE 100.0 mm,50.0 mm');
  });
});

describe('GS1', () => {
  it('encodes AIs in order with FNC1 separators', () => {
    const data = encodeGS1({ '01': '09501101530003', '10': 'LOT1', '17': '261231' });
    expect(data.startsWith('0109501101530003')).toBe(true);
    expect(data).toContain('\x1d');
  });
  it('parses back to the same values', () => {
    const parsed = parseGS1('0109501101530003\x1d10LOT1\x1d17261231');
    expect(parsed['01']).toBe('09501101530003');
    expect(parsed['10']).toBe('LOT1');
  });
  it('validates GTIN check digits', () => {
    expect(makeGtin('9501101530003')).toBe('95011015300038');
    expect(validateGtin('95011015300038')).toBe(true);
    expect(validateGtin('95011015300039')).toBe(false);
  });
});

describe('serialization & colors', () => {
  it('generates base16 and pattern sequences', () => {
    expect(sequenceValue(255, { base: 16, pad: 4 })).toBe('00FF');
    expect(patternSequence('SN-@@@-####', 42)).toBe('SN-016-0042');
  });
  it('inverts colors for white-on-black', () => {
    expect(applyInvert('#000000', true)).toBe('#ffffff');
    expect(applyInvert('#000000', false)).toBe('#000000');
  });
});

describe('i18n & forms', () => {
  it('round-trips TMX and translates', () => {
    const phrases = { hello: { en: 'Hello', de: 'Hallo' } };
    expect(parseTMX(toTMX(phrases))).toEqual(phrases);
    expect(translate(phrases, 'hello', 'de')).toBe('Hallo');
  });
  it('validates form fields', () => {
    const form = { fields: [{ name: 'n', type: 'number' as const, required: true, min: 1, max: 9 }] };
    expect(validateForm(form, { n: 5 })).toEqual([]);
    expect(validateForm(form, { n: 10 })[0]?.field).toBe('n');
    expect(validateForm(form, {})[0]?.message).toMatch(/required/);
  });
  it('resolves a form into a record', () => {
    const doc = sampleLabel();
    doc.form = { fields: [{ name: 'sku', type: 'text' }] };
    const rec = resolveRecord(doc, { sku: 'A1' }, 0, {});
    expect(rec.objects.length).toBeGreaterThan(0);
  });
});

describe('extended rendering', () => {
  it('tiles a multi-up sheet', () => {
    const doc = sampleLabel();
    doc.page.columns = 3;
    doc.page.rows = 2;
    doc.page.gap = { horizontal: 2, vertical: 2 };
    const size = sheetSizeMM(doc);
    expect(size.width).toBeCloseTo(100 * 3 + 2 * 2, 5);
    expect(size.height).toBeCloseTo(50 * 2 + 2, 5);
    const svg = renderSVG(doc);
    expect(svg).toContain(`viewBox="0 0 ${(mmToPx(304, 96)).toFixed(3)}`);
  });
  it('renders white-on-black', () => {
    const doc = sampleLabel();
    doc.page.invert = true;
    const svg = renderSVG(doc);
    expect(svg).toContain('fill="#000000"/>');
  });
  it('renders every built-in template', () => {
    for (const t of TEMPLATE_LIBRARY) {
      const svg = renderSVG(t.build(), { record: { name: 'x', product: 'y', gtin: '09501101530003', price: '1.00', currency: '$', sscc: '123456789012345675', batch: 'b', expiry: '261231', expiry_label: 'e', serial: 's', asset: 'a', asset_url: 'u', signal_word: 'Danger', hazard_statements: 'h', pictogram: 'data:image/png;base64,iVBORw0KGgo=' } });
      expect(svg.startsWith('<svg')).toBe(true);
    }
  });
});

describe('validateDocument', () => {
  it('accepts the sample and flags duplicates', () => {
    expect(validateDocument(sampleLabel())).toEqual([]);
    const bad = sampleLabel();
    bad.objects.push({ ...bad.objects[0]! });
    expect(validateDocument(bad)).toContain('Duplicate object id: title');
  });
});
