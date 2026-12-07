import { describe, expect, it } from 'vitest';
import bwipjs from 'bwip-js';
import {
  SYMBOLOGIES, evaluateCondition, formatDate, interpolate, renderObjectMarkup, renderSVG, sampleLabel, selectTemplate,
  toEPL, toTSPL, toZPL, type LabelDocument,
} from '../src/index.js';
import { recordsForDocument, renderBatch, renderPNG } from '../src/node.js';

describe('expression evaluator (filter / when / visible)', () => {
  const ctx = (record: Record<string, unknown>) => ({ record });
  it('compares strings and numbers', () => {
    expect(evaluateCondition('{c|upper} == US', ctx({ c: 'us' }))).toBe(true);
    expect(evaluateCondition('{c|upper} == US', ctx({ c: 'de' }))).toBe(false);
    expect(evaluateCondition('{n} > 9', ctx({ n: '10' }))).toBe(true); // numeric, not lexicographic
    expect(evaluateCondition('{n} >= 5 && !{x}', ctx({ n: 5, x: '' }))).toBe(true);
    expect(evaluateCondition('({a} == 1 || {b} == 1) and {c} contains ab', ctx({ a: 0, b: 1, c: 'xaby' }))).toBe(true);
  });
  it('does not let record data inject operators', () => {
    expect(evaluateCondition('{v} == x', ctx({ v: 'x || 1 == 1' }))).toBe(false);
  });
  it('treats unquoted multi-word values as one value', () => {
    expect(evaluateCondition('{p} == Demo product', ctx({ p: 'Demo product' }))).toBe(true);
    expect(evaluateCondition('{p} == Demo product', ctx({ p: 'Demo' }))).toBe(false);
    expect(evaluateCondition('{a} {b} == Ada Lovelace', ctx({ a: 'Ada', b: 'Lovelace' }))).toBe(true);
    expect(evaluateCondition('{p} == Demo product && {q} > 1', ctx({ p: 'Demo product', q: 2 }))).toBe(true);
  });
  it('plain values are truthiness checks', () => {
    expect(evaluateCondition('{flag}', ctx({ flag: 'false' }))).toBe(false);
    expect(evaluateCondition('{flag}', ctx({ flag: 'yes' }))).toBe(true);
  });
  it('drives template selection and visibility', () => {
    const templates = [{ id: 'us', name: 'US', when: '{country} == US', objects: [] }, { id: 'eu', name: 'EU', objects: [] }];
    expect(selectTemplate(templates, { country: 'US' })?.id).toBe('us');
    expect(selectTemplate(templates, { country: 'DE' })?.id).toBe('eu');
    const doc = sampleLabel();
    doc.objects[0]!.visible = '{show} == 1';
    expect(renderSVG(doc, { record: { show: 0 } })).not.toContain('id="title"');
    expect(renderSVG(doc, { record: { show: 1 } })).toContain('id="title"');
  });
  it('filters data-source records', async () => {
    const doc: LabelDocument = { ...sampleLabel(), data: { kind: 'inline', filter: '{qty} > 0', records: [{ qty: 0 }, { qty: 3 }, { qty: 12 }] } };
    expect((await recordsForDocument(doc)).map((r) => r.qty)).toEqual([3, 12]);
  });
});

describe('interpolation fixes', () => {
  it('escapes literal text in date formats', () => {
    expect(formatDate(new Date(2026, 0, 5), '[Date:] YYYY-MM-DD')).toBe('Date: 2026-01-05');
  });
  it('looks up phrases by locale with language fallback, and resolves fields inside them', () => {
    const phrases = { hi: { en: 'Hello {name}', de: 'Hallo {name}' } };
    expect(interpolate('{$t:hi}', { phrases, locale: 'de-AT', record: { name: 'Ada' } })).toBe('Hallo Ada');
  });
  it('right:0 returns empty', () => {
    expect(interpolate('{x|right:0}', { record: { x: 'abc' } })).toBe('');
  });
});

describe('symbology registry', () => {
  for (const s of SYMBOLOGIES) {
    it(`${s.id} encodes its sample with bwip "${s.bwip}"`, () => {
      expect(() => bwipjs.toSVG({ bcid: s.bwip, text: s.sample } as never)).not.toThrow();
    });
  }
  it('renders QR codes (regression: bcid was "qr")', () => {
    const doc = sampleLabel();
    doc.objects = [{ id: 'q', type: 'barcode', symbology: 'qr', data: 'hello', x: 0, y: 0, width: 20, height: 20, unit: 'mm' }];
    expect(renderSVG(doc)).not.toContain('unknown encoder');
  });
});

describe('barcodes without data', () => {
  const empty = () => { const d = sampleLabel(); d.objects = [{ id: 'q', type: 'barcode', symbology: 'code128', data: '{missing}', x: 0, y: 0, width: 40, height: 15, unit: 'mm' }]; return d; };
  it('print nothing (and no error text) when exporting', () => {
    const svg = renderSVG(empty());
    expect(svg).not.toContain('bwip');
    expect(svg).not.toContain('<path');
    expect(svg).not.toContain('stroke-dasharray');
  });
  it('show a placeholder in the designer', () => {
    const d = empty();
    const ctx = { record: {} };
    const html = renderObjectMarkup(d, d.objects[0]!, ctx);
    expect(html).toContain('Code 128');
    expect(html).toContain('{missing}');
    expect(html).not.toContain('bwip');
  });
  it('still report genuinely invalid data', () => {
    const d = empty(); (d.objects[0] as { data: string }).data = 'x'; (d.objects[0] as { symbology: string }).symbology = 'ean13';
    expect(renderSVG(d)).toMatch(/EAN-13|digits|bwipp/i);
  });
});

describe('raster scale', () => {
  it('300 dpi PNG of a 100×50 mm label is 1181×591 px', async () => {
    const png = await renderPNG(sampleLabel(), { dpi: 300 });
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([1181, 591]);
  });
});

describe('printer languages', () => {
  const doc = (): LabelDocument => {
    const d = sampleLabel();
    d.objects = [
      { id: 'q', type: 'barcode', symbology: 'qr', data: 'hi', x: 0, y: 0, width: 20, height: 20, unit: 'mm' },
      { id: 'g', type: 'barcode', symbology: 'gs1-128', data: '(01)09501101530003(10)L1', x: 0, y: 25, width: 60, height: 15, unit: 'mm' },
      { id: 'r', type: 'rfid', data: 'E2801170', x: 0, y: 0, width: 1, height: 1, unit: 'mm' },
      { id: 'v', type: 'shape', shape: 'line', x: 80, y: 0, width: 0.3, height: 40, unit: 'mm', strokeWidth: 0.3 },
      { id: 't', type: 'text', text: 'a^b~c', x: 0, y: 45, width: 50, height: 5, unit: 'mm' },
    ];
    return d;
  };
  it('ZPL: valid QR, GS1 mode D, RFID write, vertical line, escaping, copies', () => {
    const z = toZPL(doc(), { copies: 4 });
    expect(z).toMatch(/\^BQN,2,\d{1,2},M\^FH\^FDMA,hi/);
    expect(z).toContain('^BCN,');
    expect(z).toMatch(/,D\^FH\^FD0109501101530003>810L1/);
    expect(z).toContain('^RFW,H,2,4,1^FDE2801170');
    expect(z).toMatch(/\^GB\d,\d{3},\d\^FS/); // tall thin box = vertical line
    expect(z).toContain('a_5eb_7ec');
    expect(z).toContain('^PQ4');
  });
  it('EPL: integer barcode params, quoted data, QR command, copies', () => {
    const e = toEPL(sampleLabel(), { copies: 2 });
    expect(e).toMatch(/^B\d+,\d+,0,1,2,6,\d+,B,"SKU-12345"$/m);
    expect(e).toMatch(/^P2,1$/m);
    expect(e.split("\n").map((l) => l.replace(/"[^"]*"/g, ""))).not.toContainEqual(expect.stringMatching(/\d\.\d/)); // no fractional parameters
  });
  it('TSPL: correct argument order', () => {
    const t = toTSPL(sampleLabel(), { copies: 3 });
    expect(t).toMatch(/^TEXT \d+,\d+,"3",0,\d+,\d+,"Demo product"$/m);
    expect(t).toMatch(/^BARCODE \d+,\d+,"128",\d+,1,0,2,4,"SKU-12345"$/m);
    expect(t).toContain('PRINT 1,3');
  });
  it('batches one job per record', async () => {
    const out = await renderBatch(sampleLabel(), 'zpl', [{ sku: 'A' }, { sku: 'B' }, { sku: 'C' }]);
    expect(String(out).match(/\^XA/g)?.length).toBe(3);
  });
});
