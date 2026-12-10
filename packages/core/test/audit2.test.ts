/** Regressions for the second bug audit (crashes, data loading, printing, security). */
import { mkdtempSync, readFileSync, readdirSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  conditionError, evaluateCondition, lintDocument, parseDelimited, recordsForDocument, renderSVG, printLabel,
  sampleLabel, toTSPL, toZPL, toEPL, validateDocument, verifyPassword, hashPassword, sheetSizeMM, type LabelDocument,
} from '../src/node.js';

const dir = mkdtempSync(join(tmpdir(), 'ol-audit2-'));
afterAll(() => { /* tmpdir is cleaned by the OS; nothing long-lived here */ });

const withBarcode = (data: string, symbology = 'code128'): LabelDocument => ({
  ...sampleLabel(),
  objects: [{ id: 'b', type: 'barcode', symbology, data, x: 1, y: 1, width: 60, height: 20, unit: 'mm' }],
});

describe('conditions never hang', () => {
  it.each(['a & b', 'a | b', '{sku} & 1', 'a } b', '&', '|'])('%s is a syntax error, not an endless loop', (expr) => {
    expect(() => evaluateCondition(expr, {})).toThrow(/Unexpected/);
    expect(conditionError(expr)).toMatch(/Unexpected/);
  });
  it('a hidden object with such a condition still renders the label', () => {
    const d = sampleLabel();
    d.objects[0]!.visible = '{sku} & 1';
    expect(renderSVG(d)).toContain('<svg');
  });
});

describe('document validation rejects what would crash or exhaust memory', () => {
  const page = sampleLabel().page;
  it.each([
    ['huge grid', { ...page, columns: 1e9 }],
    ['fractional grid', { ...page, columns: 2.5 }],
    ['string grid', { ...page, rows: '2' as unknown as number }],
    ['infinite width', { ...page, width: Infinity }],
    ['sheet over the limit', { ...page, width: 100, columns: 30 }],
    ['negative margin', { ...page, margin: { ...page.margin, left: -1 } }],
  ])('%s', (_name, p) => {
    expect(validateDocument({ ...sampleLabel(), page: p }).length).toBeGreaterThan(0);
  });
  it('a page without margin and gap is valid and renders', () => {
    const d = { ...sampleLabel(), page: { width: 100, height: 50, unit: 'mm' } as LabelDocument['page'] };
    expect(validateDocument(d)).toEqual([]);
    expect(renderSVG(d)).toContain('width="377.953"');
    expect(toZPL(d)).toContain('^PW799');
    expect(toTSPL(d)).toContain('GAP 3.0 mm,0.0 mm'); // gap stock by default (GAP 0 = continuous)
    expect(sheetSizeMM(d)).toEqual({ width: 100, height: 50 });
  });
  it.each([
    ['null object', { objects: [null] }],
    ['barcode without data', { objects: [{ id: 'b', type: 'barcode', symbology: 'code128', x: 1, y: 1, width: 10, height: 10, unit: 'mm' }] }],
    ['rules not an array', { objects: [{ id: 't', type: 'text', text: 'x', x: 1, y: 1, width: 10, height: 10, unit: 'mm', rules: {} }] }],
    ['null rule', { objects: [{ id: 't', type: 'text', text: 'x', x: 1, y: 1, width: 10, height: 10, unit: 'mm', rules: [null] }] }],
    ['templates object', { templates: {} }],
    ['template without objects', { templates: [{ id: 't', name: 't' }] }],
    ['automations object', { automations: {} }],
    ['null automation', { automations: [null] }],
    ['actions object', { automations: [{ on: 'beforePrint', actions: {} }] }],
    ['huge table', { objects: [{ id: 't', type: 'table', columns: 1e7, rows: 1, cells: [], x: 0, y: 0, width: 10, height: 10, unit: 'mm' }] }],
  ])('%s: lint reports errors instead of throwing', (_name, patch) => {
    const d = { ...sampleLabel(), ...patch } as unknown as LabelDocument;
    const r = lintDocument(d);
    expect(r.valid).toBe(false);
    expect(r.errors.length).toBeGreaterThan(0);
  });
});

describe('automation actions must fit their phase', () => {
  it.each([
    ['beforePrint', { type: 'webhook', url: 'https://example.com' }],
    ['afterPrint', { type: 'set', field: 'x', value: 'y' }],
    ['afterPrint', { type: 'require', condition: '1 == 1', message: 'm' }],
    ['onError', { type: 'sql', connection: 'c', statement: 'UPDATE t SET a = 1' }],
  ])('%s %o is an error', (on, action) => {
    const r = lintDocument({ ...sampleLabel(), automations: [{ on, actions: [action] }] } as unknown as LabelDocument);
    expect(r.errors.map((e) => e.message).join()).toMatch(/cannot run on/);
  });
  it('a log action is allowed everywhere', () => {
    for (const on of ['beforePrint', 'afterPrint', 'onError']) {
      expect(lintDocument({ ...sampleLabel(), automations: [{ on, actions: [{ type: 'log', message: 'x' }] }] } as unknown as LabelDocument).valid).toBe(true);
    }
  });
});

describe('data sources', () => {
  it('XML: one record per repeated element, entities decoded, attributes kept', async () => {
    const file = join(dir, 'rows.xml');
    writeFileSync(file, `<?xml version="1.0"?>
<!-- export -->
<rows>
  <row id="1"><name>A &amp; Sons</name><qty>1</qty></row>
  <row id="2"><name><![CDATA[B <b>]]></name><qty>2</qty><empty/></row>
</rows>`);
    const recs = await recordsForDocument({ ...sampleLabel(), defaults: {}, data: { kind: 'xml', path: file } });
    expect(recs).toEqual([
      { id: '1', name: 'A & Sons', qty: '1' },
      { id: '2', name: 'B <b>', qty: '2', empty: '' },
    ]);
  });
  it('CSV: quoted fields keep delimiters, quotes and line breaks', () => {
    expect(parseDelimited('name,notes\r\n"A","line one\nline two"\n"B","say ""hi"", ok"\n\n', ',')).toEqual([
      { name: 'A', notes: 'line one\nline two' },
      { name: 'B', notes: 'say "hi", ok' },
    ]);
  });
  it('a filter that matches nothing yields no records (not one label of defaults)', async () => {
    const doc = { ...sampleLabel(), data: { kind: 'inline' as const, records: [{ sku: 'A', qty: 0 }], filter: '{qty} > 0' } };
    expect(await recordsForDocument(doc)).toEqual([]);
  });
  it('no data source still gives one record of defaults', async () => {
    expect(await recordsForDocument(sampleLabel())).toEqual([sampleLabel().defaults]);
  });
  it('printing an empty batch is refused', async () => {
    await expect(printLabel(sampleLabel(), 'zpl', { transport: 'file', path: join(dir, 'none.zpl'), records: [] })).rejects.toThrow(/No records/);
    expect(readdirSync(dir)).not.toContain('none.zpl');
  });
});

describe('printer streams cannot be hijacked by record data', () => {
  it('ZPL barcode data is hex-escaped inside ^FH fields', () => {
    const z = toZPL(withBarcode('ABC^FS^XZ^XA~JR'));
    expect(z).toContain('^FH^FDABC_5eFS_5eXZ_5eXA_7eJR^FS');
    expect(z.match(/\^XZ/g)).toHaveLength(1);
  });
  it('every symbology escapes', () => {
    for (const sym of ['code39', 'code93', 'ean13', 'qrcode', 'datamatrix', 'pdf417', 'azteccode', 'maxicode', 'interleaved2of5', 'msi', 'upca']) {
      const z = toZPL(withBarcode('1^XZ', sym));
      expect(z.match(/\^XZ/g), sym).toHaveLength(1);
    }
  });
  it('GS1 DataMatrix keeps FNC1 and escapes values', () => {
    const z = toZPL(withBarcode('(01)09501101530003(10)A^B', 'gs1datamatrix'));
    expect(z).toContain(',_^FH\\^FD_10109501101530003_110A\\5eB^FS');
  });
  it('multi-line ZPL text still uses ^FB line breaks', () => {
    const d = { ...sampleLabel(), objects: [{ id: 't', type: 'text' as const, text: 'one\ntwo', x: 0, y: 0, width: 40, height: 10, unit: 'mm' as const }] };
    expect(toZPL(d)).toContain('^FDone\\&two^FS');
  });
  it('EPL and TSPL drop line breaks inside barcode data', () => {
    const e = toEPL(withBarcode('ABC\nP99'));
    const t = toTSPL(withBarcode('ABC\r\nPRINT 9'));
    expect(e).toContain('"ABCP99"');
    expect(e.split('\n').filter((l) => l.startsWith('P'))).toEqual(['P1,1']);
    expect(t).toContain('"ABCPRINT 9"');
  });
  it('TSPL REVERSE takes width and height', () => {
    const d = { ...sampleLabel(), objects: [{ id: 't', type: 'text' as const, text: 'X', x: 10, y: 10, width: 40, height: 20, unit: 'mm' as const, invert: true }] };
    expect(toTSPL(d)).toContain('REVERSE 80,80,320,160');
  });
});

describe('copies and multi-record images', () => {
  it('CUPS PDF: copies are pages, not also lp -n', async () => {
    const bin = mkdtempSync(join(tmpdir(), 'ol-lp-'));
    writeFileSync(join(bin, 'lp'), `#!/bin/sh\necho "$@" >> '${bin}/args.txt'\n`);
    chmodSync(join(bin, 'lp'), 0o755);
    const old = process.env.PATH;
    process.env.PATH = `${bin}:${old}`;
    try {
      await printLabel(sampleLabel(), 'pdf', { transport: 'cups', printer: 'Fake', copies: 2 });
      await printLabel(sampleLabel(), 'png', { transport: 'cups', printer: 'Fake', copies: 2, records: [{}, {}] });
    } finally { process.env.PATH = old; }
    const lines = readFileSync(join(bin, 'args.txt'), 'utf8').trim().split('\n');
    expect(lines[0]).not.toMatch(/-n/);
    // PNG: one image per record, each with -n copies.
    expect(lines.slice(1)).toHaveLength(2);
    for (const l of lines.slice(1)) expect(l).toMatch(/-n 2 .*\.png$/);
  });
  it('PNG file: one image per record and an honest label count', async () => {
    const out = mkdtempSync(join(tmpdir(), 'ol-png-'));
    const d = { ...sampleLabel(), objects: [{ id: 't', type: 'text' as const, text: '{sku}', x: 1, y: 1, width: 30, height: 10, unit: 'mm' as const }] };
    const job = await printLabel(d, 'png', { transport: 'file', path: 'labels.png', fileRoot: out, records: [{ sku: 'A' }, { sku: 'B' }, { sku: 'C' }], copies: 3 });
    expect(readdirSync(out).sort()).toEqual(['labels-1.png', 'labels-2.png', 'labels-3.png']);
    expect(job.labels).toBe(3);
  });
  it('jobs record their serial start and clock', async () => {
    const job = await printLabel(sampleLabel(), 'zpl', { transport: 'file', path: join(dir, 'j.zpl'), index: 7, now: new Date('2026-01-02T03:04:05Z') });
    expect(job.index).toBe(7);
    expect(job.renderedAt).toBe('2026-01-02T03:04:05.000Z');
  });
});

describe('print password hashes', () => {
  it.each(['scrypt$00$zz', 'scrypt$00$0', 'scrypt$zz$00', 'scrypt$00$00', 'scrypt$0$' + '0'.repeat(64)])('malformed %s never verifies', (h) => {
    expect(verifyPassword('anything', h)).toBe(false);
  });
  it('a real hash still verifies', () => {
    const h = hashPassword('s3cret');
    expect(verifyPassword('s3cret', h)).toBe(true);
    expect(verifyPassword('nope', h)).toBe(false);
  });
});
