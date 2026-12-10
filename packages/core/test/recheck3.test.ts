/** Regression tests from recheck round 3: render-path barcode refusal, control chars, symbol validation/resolution, lineHeight, EPL 2D sizing, TSPL headers, SQL verbs, dpi cap. */
import { afterEach, describe, expect, it } from 'vitest';
import {
  emptyDocument, normalizeDpi, printerLanguageGaps, renderSVG, resolveRecord, unknownObjectTypes, validateDocument,
  type LabelDocument,
} from '../src/index.js';
import { assertSelectOnly, renderText } from '../src/node.js';
import { resetRegistries } from '../src/index.js';

afterEach(() => resetRegistries());

const docWith = (objects: LabelDocument['objects']): LabelDocument => {
  const d = emptyDocument('Recheck3');
  d.objects = objects;
  return d;
};
const bc = (extra: Record<string, unknown> = {}) => ({
  id: 'b1', type: 'barcode', x: 5, y: 5, width: 40, height: 15, unit: 'mm', symbology: 'ean13', data: '5901234123457', name: 'Bc', ...extra,
} as LabelDocument['objects'][number]);

describe('printer-format rendering refuses unencodable barcodes (not just printLabel)', () => {
  it('invalid EAN-13 data refuses in renderText instead of emitting ^FDABC', () => {
    const doc = docWith([bc({ data: 'ABC' })]);
    expect(() => renderText(doc, 'zpl')).toThrow(/cannot encode/);
    expect(() => renderText(doc, 'epl')).toThrow(/cannot encode/);
  });
  it('truncated GS1 element strings refuse instead of silently dropping the remainder', () => {
    const doc = docWith([bc({ symbology: 'gs1-128', data: '(10)ABC(DEF' })]);
    expect(printerLanguageGaps(doc, 'zpl')[0]).toMatch(/not well-formed GS1/);
    expect(() => renderText(doc, 'zpl')).toThrow(/not well-formed GS1/);
  });
  it('well-formed GS1 still renders', () => {
    const doc = docWith([bc({ symbology: 'gs1-128', data: '(01)09501101530003(10)ABC123' })]);
    expect(renderText(doc, 'zpl')).toContain('>8');
  });
});

describe('control characters in barcode data', () => {
  const doc = docWith([bc({ symbology: 'qrcode', data: 'line1\nline2\tTAB' })]);
  it('ZPL preserves them hex-escaped (payload unchanged)', () => {
    const out = renderText(doc, 'zpl');
    expect(out).toContain('_0a');
    expect(out).toContain('_09');
    expect(printerLanguageGaps(doc, 'zpl')).toEqual([]);
  });
  it('EPL/TSPL refuse rather than silently altering the payload', () => {
    expect(printerLanguageGaps(doc, 'epl')[0]).toMatch(/control characters/);
    expect(printerLanguageGaps(doc, 'tspl')[0]).toMatch(/control characters/);
    expect(() => renderText(doc, 'epl')).toThrow(/control characters/);
  });
});

describe('symbol objects', () => {
  const sym = (extra: Record<string, unknown> = {}) => ({
    id: 's1', type: 'symbol', x: 5, y: 5, width: 20, height: 20, unit: 'mm', name: 'Sym', ...extra,
  } as LabelDocument['objects'][number]);
  it('missing/non-string symbol fails validation and is undrawable', () => {
    expect(validateDocument(docWith([sym()])).join(';')).toMatch(/symbol must be a string/);
    expect(validateDocument(docWith([sym({ symbol: 123 })])).join(';')).toMatch(/symbol must be a string/);
    expect(unknownObjectTypes(docWith([sym()]))[0]).toMatch(/no symbol id/);
    expect(unknownObjectTypes(docWith([sym({ symbol: '' })]))[0]).toMatch(/no symbol id/);
  });
  it('interpolated symbol ids resolve against the record (valid passes, unknown refuses)', () => {
    const doc = docWith([sym({ symbol: '{sym}' })]);
    expect(unknownObjectTypes(doc, { record: { sym: 'warning' } })).toEqual([]);
    expect(renderSVG(doc, { record: { sym: 'warning' } })).toContain('<path');
    expect(unknownObjectTypes(doc, { record: { sym: 'nosuchsymbol' } })[0]).toMatch(/unknown symbol 'nosuchsymbol'/);
  });
  it('brace-freezing covers symbol ids (resolved documents stay frozen)', () => {
    const doc = docWith([sym({ symbol: '{which}' })]);
    const resolved = resolveRecord(doc, { which: '{evil}', evil: 'check' });
    const s = (resolved.objects[0] as { symbol?: unknown }).symbol;
    expect(s).not.toBe('{evil}');
    expect(String(s)).toContain('{{');
  });
  it('a shape without a kind fails validation', () => {
    const shape = { id: 'sh', type: 'shape', x: 1, y: 1, width: 10, height: 10, unit: 'mm' } as LabelDocument['objects'][number];
    expect(validateDocument(docWith([shape])).join(';')).toMatch(/shape kind is required/);
  });
});

describe('lineHeight below 1', () => {
  const doc = docWith([{
    id: 't1', type: 'text', x: 5, y: 5, width: 60, height: 20, unit: 'mm', text: 'hello world this is text', fontSize: 10, lineHeight: 0.5, wrap: true, name: 'T',
  } as LabelDocument['objects'][number]]);
  it('ZPL/TSPL refuse negative spacing; EPL (positive pitch) still renders', () => {
    expect(printerLanguageGaps(doc, 'zpl')[0]).toMatch(/negative ZPL line spacing/);
    expect(printerLanguageGaps(doc, 'tspl')[0]).toMatch(/negative TSPL line spacing/);
    expect(printerLanguageGaps(doc, 'epl').join(';')).not.toMatch(/lineHeight/);
  });
});

describe('MaxiCode ZPL orientation', () => {
  it('rotated MaxiCode carries the ^BD orientation letter; EPL still refuses', () => {
    const doc = docWith([bc({ symbology: 'maxicode', data: 'MaxiCode sample', rotation: 90 })]);
    expect(renderText(doc, 'zpl')).toContain('^BD2,R');
    expect(printerLanguageGaps(doc, 'epl')[0]).toMatch(/rotation is not supported/);
  });
});

describe('shrink-to-fit consistency with the canvas', () => {
  it('single-line text the SVG shrinks is also refused for ZPL (same fit test)', () => {
    const doc = docWith([{
      id: 't1', type: 'text', x: 5, y: 5, width: 30, height: 3.8, unit: 'mm', text: 'Hello', fontSize: 10, shrinkToFit: true, name: 'T',
    } as LabelDocument['objects'][number]]);
    expect(printerLanguageGaps(doc, 'zpl')[0]).toMatch(/shrink-to-fit/);
  });
});

describe('TSPL table header fill', () => {
  it('header text is drawn then reversed (no BAR fill flipping it back to invisible)', () => {
    const doc = docWith([{
      id: 'tb', type: 'table', x: 5, y: 5, width: 60, height: 20, unit: 'mm', columns: 2, rows: 2, header: true, headerFill: '#111111', cells: [['H1', 'H2'], ['a', 'b']], name: 'Tab',
    } as LabelDocument['objects'][number]]);
    const out = renderText(doc, 'tspl');
    expect(out).toContain('"H1"');
    expect(out).toMatch(/REVERSE/);
    expect(out).not.toMatch(/BAR \d+,\d+,\d+,\d+\r\nBOX/);
  });
});

describe('EPL 2D sizing follows the fit, not box heuristics', () => {
  it('DataMatrix emits module size h plus the fitted c/r geometry within the box', () => {
    const doc = docWith([bc({ symbology: 'datamatrix', data: 'DM-DATA-123456', width: 30, height: 30 })]);
    const out = renderText(doc, 'epl');
    const m = /,D,h(\d+),c(\d+),r(\d+),/.exec(out);
    expect(m).toBeTruthy();
    const mag = Number(m![1]), cols = Number(m![2]);
    expect(mag).toBeGreaterThanOrEqual(1);
    expect(mag).toBeLessThanOrEqual(40);
    expect(cols * mag).toBeLessThanOrEqual(Math.round((30 / 25.4) * 203)); // 30 mm box at 203 dpi
  });
  it('Aztec scaling comes from the fit', () => {
    const doc = docWith([bc({ symbology: 'azteccode', data: 'AZTEC-DATA-123', width: 30, height: 30 })]);
    const out = renderText(doc, 'epl');
    const m = /,A,d(\d+),/.exec(out);
    expect(m).toBeTruthy();
    expect(Number(m![1])).toBeGreaterThanOrEqual(1);
  });
});

describe('SQL guard verb-named identifiers', () => {
  it('FROM/JOIN/WHERE/ORDER BY identifiers named like verbs pass', () => {
    for (const q of [
      'SELECT * FROM t WHERE update = 1',
      'SELECT * FROM update',
      'SELECT * FROM copy',
      'SELECT * FROM t ORDER BY delete',
      'SELECT * FROM t JOIN update u ON t.id = u.id',
      "SELECT replace(name, 'a', 'b') FROM t AS copy",
      'SELECT * FROM t FOR UPDATE',
    ]) expect(() => assertSelectOnly(q), q).not.toThrow();
  });
  it('real writes still refuse', () => {
    for (const q of ['SELECT * INTO t2 FROM t', 'WITH x AS (SELECT 1) DELETE FROM t', 'SELECT 1; DROP TABLE t']) {
      expect(() => assertSelectOnly(q), q).toThrow(/must be a (single )?SELECT/);
    }
  });
});

describe('dpi ceiling', () => {
  it('absurd dpi values are capped at 4800', () => {
    expect(normalizeDpi(999999999)).toBe(4800);
    expect(normalizeDpi(203)).toBe(203);
    expect(normalizeDpi(undefined, 96)).toBe(96);
  });
});
