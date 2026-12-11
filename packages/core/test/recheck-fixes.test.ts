/** Regression tests for the full-codebase recheck fixes (core side). */
import { appendFileSync, existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, describe, expect, it } from 'vitest';
import {
  assertSelectOnly, formatDate, interpolate, interpolateDeep, loadRecordsAsync, parseDelimited, printLabel,
  printerLanguageGaps, runBeforePrint, sampleLabel, sqliteQueryRows, startSocketTrigger, toTSPL, validateDocument,
  watchFileDrop, type LabelDocument,
} from '../src/node.js';

const dirs: string[] = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'ol-corefix-')); dirs.push(d); return d; };
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const loneSurrogate = (s: string) => /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s);
const docWith = (objects: LabelDocument['objects']): LabelDocument => ({ ...sampleLabel(), objects });

describe('print callbacks', () => {
  it('a throwing onAttempt after delivery does not duplicate the job or fail it', async () => {
    const outputs: number[] = [];
    const attempts: boolean[] = [];
    const job = await printLabel(sampleLabel(), 'zpl', {
      transport: 'download', records: [{}],
      onOutput: (parts) => { outputs.push(parts.length); },
      onAttempt: (a) => { attempts.push(a.ok); throw new Error('logger exploded'); },
    });
    expect(job.labels).toBe(1);
    expect(outputs).toEqual([1]);
    expect(attempts).toEqual([true]);
  });
});

describe('interpolate', () => {
  it('slice/left/right/pad are code-point safe (no lone surrogates)', () => {
    const ctx = { record: { x: 'a😀b' } };
    for (const out of [
      interpolate('{x|left:2}', ctx), interpolate('{x|right:1}', { record: { x: 'ab😀' } }),
      interpolate('{x|slice:1,2}', ctx), interpolate('{x|pad:6,😀,right}', ctx),
    ]) expect(loneSurrogate(out)).toBe(false);
    expect(interpolate('{x|left:2}', ctx)).toBe('a😀');
  });
  it('$date huge offset/months stay a valid date', () => {
    expect(interpolate('{$date[format=YYYY-MM-DD;offset=1000000000]}', {})).not.toMatch(/NaN/);
    expect(formatDate(new Date(NaN), 'YYYY')).toBe('');
  });
  it('interpolateDeep passes Dates/Uint8Array through and survives cycles', () => {
    const d = new Date(0);
    const cyclic: Record<string, unknown> = { a: '{x}' };
    cyclic.self = cyclic;
    const out = interpolateDeep({ d, b: new Uint8Array([1, 2]), cyclic }, { record: { x: 'hit' } }) as { d: unknown; b: unknown; cyclic: { a: string } };
    expect(out.d).toBe(d);
    expect(out.b).toBeInstanceOf(Uint8Array);
    expect(out.cyclic.a).toBe('hit');
  });
});

describe('document validation', () => {
  const text = { id: 't', type: 'text', name: 'T', width: 40, height: 10, unit: 'mm', text: 'hi' } as unknown as LabelDocument['objects'][number];
  it('missing or unbounded positions are errors', () => {
    expect(validateDocument(docWith([text])).some((e) => e.includes('position'))).toBe(true);
    expect(validateDocument(docWith([{ ...text, x: 1e9, y: 0 }])) .some((e) => e.includes('position'))).toBe(true);
    expect(validateDocument(docWith([{ ...text, x: 5, y: 5 }] ))).toEqual([]);
  });
  it('duplicate form field names and multi-char delimiters are errors', () => {
    const formDoc = { ...sampleLabel(), form: { fields: [{ name: 'sku', type: 'text' }, { name: 'sku', type: 'text' }] } } as unknown as LabelDocument;
    expect(validateDocument(formDoc).some((e) => e.includes('duplicated'))).toBe(true);
    const delimDoc = { ...sampleLabel(), data: { kind: 'csv', path: 'x.csv', delimiter: '||' } } as unknown as LabelDocument;
    expect(validateDocument(delimDoc).some((e) => e.includes('delimiter'))).toBe(true);
  });
});

describe('printer language fidelity', () => {
  it('EPL/TSPL refuse a rotated shape whose box goes negative', () => {
    const rect = { id: 'r', type: 'shape', shape: 'rect', x: 2, y: 2, width: 40, height: 10, unit: 'mm', rotation: 90, fill: '#000' } as unknown as LabelDocument['objects'][number];
    expect(printerLanguageGaps(docWith([rect]), 'epl').join(' ')).toMatch(/negative/);
    expect(printerLanguageGaps(docWith([rect]), 'tspl').join(' ')).toMatch(/negative/);
    expect(printerLanguageGaps(docWith([rect]), 'zpl').join(' ')).not.toMatch(/negative/);
  });
  it('printer-resident fonts refuse bold/italic/underline/charSpacing instead of dropping them', () => {
    const text = { id: 't', type: 'text', x: 5, y: 5, width: 60, height: 10, unit: 'mm', text: 'hi', fontFamily: 'Zebra Font D', bold: true, italic: true } as unknown as LabelDocument['objects'][number];
    expect(printerLanguageGaps(docWith([text]), 'zpl').join(' ')).toMatch(/cannot reproduce bold, italic/);
  });
  it('TSPL wrapped text containing the line-feed token is refused', () => {
    const text = { id: 't', type: 'text', x: 5, y: 5, width: 60, height: 20, unit: 'mm', text: 'a\\[L]b', wrap: true, fontFamily: 'EPL Font 1' } as unknown as LabelDocument['objects'][number];
    expect(printerLanguageGaps(docWith([text]), 'tspl').join(' ')).toMatch(/line-feed token/);
  });
  it('a maxRows:0 repeating table draws no repeated row in TSPL (matches SVG)', () => {
    const table = {
      id: 'tb', type: 'table', x: 5, y: 5, width: 60, height: 12, unit: 'mm', columns: 2, rows: 2, header: true, repeat: 'records', maxRows: 0,
      cells: [['SKU', 'Qty'], ['{sku}', '{qty}']],
    } as unknown as LabelDocument['objects'][number];
    const records = [{ sku: 'A', qty: 1 }];
    const tspl = toTSPL(docWith([table]), { record: records[0], records });
    expect(tspl.match(/BOX /g)?.length).toBe(2); // header cells only; the template row is not repeated
  });
});

describe('data loading', () => {
  it('CSV duplicate/blank headers keep every column; multi-char delimiter is an error', () => {
    expect(parseDelimited('a,a,\n1,2,3', ',')).toEqual([{ a: '1', a_2: '2', col3: '3' }]);
    expect(() => parseDelimited('a||b\n1||2', '||')).toThrow(/single character/);
  });
  it('a BOM-prefixed JSON file loads', async () => {
    const dir = tmp();
    writeFileSync(join(dir, 'd.json'), '\uFEFF[{"sku":"A"}]');
    await expect(loadRecordsAsync({ kind: 'json', path: join(dir, 'd.json') })).resolves.toEqual([{ sku: 'A' }]);
  });
  it('SQL guard is dialect-aware about comment nesting and dollar quoting', () => {
    expect(() => assertSelectOnly('SELECT 1 /* a /* b */; DELETE FROM t; -- */', 'q', 'mysql')).toThrow();
    expect(() => assertSelectOnly('SELECT 1 /* a /* b */; DELETE FROM t; -- */', 'q', 'postgres')).not.toThrow();
    expect(() => assertSelectOnly('SELECT * FROM t WHERE a=$x$; DELETE FROM t; $x$', 'q', 'sqlite')).toThrow();
    expect(() => assertSelectOnly('SELECT * FROM t WHERE a=$x$; DELETE FROM t; $x$', 'q', 'postgres')).not.toThrow();
  });
  it('a runaway SQLite query times out in the worker instead of freezing', async () => {
    const dir = tmp();
    const file = join(dir, 't.db');
    const db = new DatabaseSync(file);
    db.exec('CREATE TABLE t (id INTEGER)');
    db.close();
    await expect(sqliteQueryRows(file, 'SELECT id FROM t')).resolves.toEqual([]);
    const started = Date.now();
    await expect(sqliteQueryRows(file, 'WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c) SELECT x FROM c', 300)).rejects.toThrow(/timed out/);
    expect(Date.now() - started).toBeLessThan(5000);
  }, 15000);
});

describe('automations', () => {
  it('a malformed when fails closed for require rules, and skips plain rules', () => {
    const doc = { ...sampleLabel(), automations: [{ on: 'beforePrint', when: 'sku ===', actions: [{ type: 'require', condition: 'sku', message: 'need sku' }] }] } as unknown as LabelDocument;
    expect(() => runBeforePrint(doc, { sku: 'A' })).toThrow(/Invalid automation condition/);
    const plain = { ...sampleLabel(), automations: [{ on: 'beforePrint', when: 'sku ===', actions: [{ type: 'set', field: 'x', value: 'y' }] }] } as unknown as LabelDocument;
    expect(runBeforePrint(plain, { sku: 'A' })).toEqual({ sku: 'A' });
  });
});

describe('socket trigger', () => {
  it('answers in order and delivers a final line without newline', async () => {
    const server = await startSocketTrigger({
      port: 0, host: '127.0.0.1',
      onLine: async (line) => { if (line === 'slow') await new Promise((r) => setTimeout(r, 150)); return line.toUpperCase(); },
    });
    try {
      const port = (server.address() as { port: number }).port;
      const replies = await new Promise<string[]>((resolve, reject) => {
        const c = createConnection(port, '127.0.0.1', () => c.write('slow\nfast\n'));
        let buf = '';
        const timer = setTimeout(() => reject(new Error('timeout')), 3000);
        c.on('data', (d) => { buf += d; if ((buf.match(/\n/g) ?? []).length >= 2) { clearTimeout(timer); c.end(); resolve(buf.trim().split('\n')); } });
        c.on('error', reject);
      });
      expect(replies).toEqual(['SLOW', 'FAST']);
      const last = await new Promise<string>((resolve, reject) => {
        const c = createConnection(port, '127.0.0.1', () => { c.write('tail-no-newline'); c.end(); });
        let buf = '';
        const timer = setTimeout(() => reject(new Error('timeout')), 3000);
        c.on('data', (d) => { buf += d; clearTimeout(timer); resolve(buf.trim()); });
        c.on('error', reject);
      });
      expect(last).toBe('TAIL-NO-NEWLINE');
    } finally { await new Promise<void>((r) => server.close(() => r())); }
  });
});

describe('file drop watcher', () => {
  it('waits for the writer to finish, dedupes identical rewrites, and refuses symlink escapes', async () => {
    const dir = tmp();
    const outside = join(tmp(), 'secret.csv');
    writeFileSync(outside, 'sku\nSECRET\n');
    const seen: string[] = [];
    const errors: string[] = [];
    const watcher = watchFileDrop({
      directory: dir, extensions: ['.csv'], debounceMs: 250,
      onFile: (_p, c) => { seen.push(c.toString('utf8')); },
      onError: (_p, e) => { errors.push(e.message); },
    });
    const waitFor = async (fn: () => boolean, ms = 5000) => {
      const start = Date.now();
      while (Date.now() - start < ms) { if (fn()) return; await new Promise((r) => setTimeout(r, 50)); }
      throw new Error('condition not met in time');
    };
    try {
      const file = join(dir, 'in.csv');
      writeFileSync(file, 'sku\nA');
      await new Promise((r) => setTimeout(r, 350)); // pause mid-write, longer than the old 250ms debounce
      appendFileSync(file, '1\n');
      await waitFor(() => seen.length === 1);
      expect(seen).toEqual(['sku\nA1\n']);
      writeFileSync(file, 'sku\nA1\n'); // identical rewrite
      await new Promise((r) => setTimeout(r, 900));
      expect(seen.length).toBe(1);
      symlinkSync(outside, join(dir, 'link.csv'));
      await waitFor(() => errors.length >= 1);
      expect(seen.length).toBe(1);
      expect(existsSync(file)).toBe(true);
    } finally { watcher.close(); }
  }, 20000);
});

describe('deep recheck: expressions', () => {
  it('word operators are case-insensitive, `in` works, and misspelled operators are refused', async () => {
    const { evaluateCondition, conditionError } = await import('../src/node.js');
    const ctx = { record: { s: 'hello', qty: '3', empty: '' } };
    expect(evaluateCondition("{s} CONTAINS 'ell'", ctx)).toBe(true);
    expect(evaluateCondition("{s} CONTAINS 'zz'", ctx)).toBe(false);
    expect(evaluateCondition("{qty} IN '1,2,3'", ctx)).toBe(true);
    expect(evaluateCondition("{empty} in 'a,b'", ctx)).toBe(false);
    expect(() => evaluateCondition("{qty} eq 0", ctx)).toThrow(/Unknown operator/);
    expect(() => evaluateCondition('{s} is hello', ctx)).toThrow(/Unknown operator/);
    expect(conditionError("{s} notcontains 'zz'", ctx)).toMatch(/Unknown operator/);
  });
});

describe('deep recheck: rendering fidelity', () => {
  it('charSpacing participates in shrink-to-fit measurement', async () => {
    const { renderSVG } = await import('../src/node.js');
    const base = { id: 't', type: 'text', x: 5, y: 5, width: 20, height: 10, unit: 'mm', text: 'hello world foo bar', wrap: true, shrinkToFit: true, fontSize: 10 };
    const sizeOf = (svg: string) => Number(/font-size="([\d.]+)"/.exec(svg)?.[1]);
    const plain = sizeOf(renderSVG(docWith([{ ...base, charSpacing: 0 } as never]), { record: {} }));
    const spaced = sizeOf(renderSVG(docWith([{ ...base, charSpacing: 5 } as never]), { record: {} }));
    expect(spaced).toBeLessThan(plain);
  });
  it('barcode fontSize >= 25 no longer breaks encoding (human-readable on or off)', async () => {
    const { barcodeErrors, renderSVG } = await import('../src/node.js');
    for (const hr of [true, false]) {
      const bc = { id: 'b', type: 'barcode', symbology: 'code128', data: 'ABC123', x: 5, y: 5, width: 50, height: 20, unit: 'mm', fontSize: 30, humanReadable: hr } as never;
      expect(barcodeErrors(docWith([bc]), { record: {} })).toEqual([]);
      expect(renderSVG(docWith([bc]), { record: {} })).not.toContain('cannot encode');
    }
  });
  it('undashed ISBNs encode (13-digit and ISBN-10 conversion)', async () => {
    const { barcodeErrors, toZPL } = await import('../src/node.js');
    for (const data of ['9783161484100', '0306406152']) {
      const bc = { id: 'b', type: 'barcode', symbology: 'isbn', data, x: 5, y: 5, width: 50, height: 20, unit: 'mm' } as never;
      expect(barcodeErrors(docWith([bc]), { record: {} })).toEqual([]);
      expect(toZPL(docWith([bc]), { record: {} })).toContain('^BE');
    }
  });
  it('quietZone gap check uses the horizontal axis for linear barcodes', () => {
    const bc = { id: 'b', type: 'barcode', symbology: 'code128', data: 'ABC', x: 5, y: 5, width: 50, height: 20, unit: 'mm', quietZone: 10, stretch: true } as never;
    expect(printerLanguageGaps(docWith([bc]), 'zpl').join(' ')).not.toMatch(/quietZone/);
  });
  it('title transform is Unicode-aware', () => {
    expect(interpolate('{x|title}', { record: { x: 'élan vital ßeta ﬁle' } })).toBe('Élan Vital SSeta FIle');
  });
  it('native shapes with opacity < 1 are gap-refused; TSPL radius is clamped', async () => {
    const { toTSPL } = await import('../src/node.js');
    const rect = { id: 'r', type: 'shape', shape: 'rect', x: 2, y: 2, width: 40, height: 10, unit: 'mm', fill: '#000', opacity: 0 } as never;
    expect(printerLanguageGaps(docWith([rect]), 'zpl').join(' ')).toMatch(/opacity/);
    const rr = { id: 'r', type: 'shape', shape: 'rect', x: 2, y: 2, width: 20, height: 10, unit: 'mm', fill: '#000', radius: 100 } as never;
    const box = /BOX [\d,]+,(\d+),(\d+),(\d+),(\d+),(\d+)/.exec(toTSPL(docWith([rr]), { record: {} }));
    const tspl = toTSPL(docWith([rr]), { record: {} });
    const m2 = /BOX \d+,\d+,\d+,\d+,\d+,(\d+)/.exec(tspl);
    expect(box).toBeTruthy();
    expect(Number(m2![1])).toBeLessThanOrEqual(40);
  });
  it('rotated multiline native TSPL text is gap-refused', () => {
    const text = { id: 't', type: 'text', x: 5, y: 5, width: 60, height: 30, unit: 'mm', text: 'aaa\nbbb', rotation: 90, fontFamily: 'EPL Font 1' } as never;
    expect(printerLanguageGaps(docWith([text]), 'tspl').join(' ')).toMatch(/rotated multiline/);
  });
  it('repeating-table overflow rows survive in printer bitmaps', async () => {
    const { render } = await import('../src/node.js');
    const table = {
      id: 'tb', type: 'table', x: 5, y: 5, width: 60, height: 15, unit: 'mm', columns: 2, rows: 2, header: true, repeat: 'records', fontSize: 8,
      cells: [['H', '2'], ['{v}', '{v}']],
    } as never;
    const records = [{ v: 'r1' }, { v: 'r2' }, { v: 'r3' }, { v: 'r4' }];
    const out = String(await render(docWith([table]), 'zpl', { record: records[0], records }));
    const m = /\^GFA,(\d+),(\d+),(\d+),/.exec(out);
    expect(m).toBeTruthy();
    expect(Number(m![1]) / Number(m![3])).toBeGreaterThan(120); // taller than the 15mm box alone
  });
  it('page.rotation is rejected instead of silently ignored', () => {
    const doc = { ...sampleLabel(), page: { ...sampleLabel().page, rotation: 90 } } as unknown as LabelDocument;
    expect(validateDocument(doc).some((e) => e.includes('page.rotation'))).toBe(true);
  });
  it('template selection is side-aware', async () => {
    const { renderSVG } = await import('../src/node.js');
    const obj = (id: string, side: string | undefined, text: string) => ({ id, type: 'text', side, x: 5, y: 5, width: 40, height: 10, unit: 'mm', text }) as never;
    const doc = {
      ...sampleLabel(),
      objects: [],
      templates: [
        { id: 'back-tpl', when: '1 == 1', objects: [obj('b', 'back', 'BACKTEXT')] },
        { id: 'front-tpl', objects: [obj('f', 'front', 'FRONTEXT')] },
      ],
    } as unknown as LabelDocument;
    const svg = renderSVG(doc, { record: {}, side: 'front' });
    expect(svg).toContain('FRONTEXT');
    expect(svg).not.toContain('BACKTEXT');
  });
});

describe('deep recheck: serials and counters', () => {
  it('sequenceValue is sign-aware and rejects non-safe integers', async () => {
    const { sequenceValue, CounterStore } = await import('../src/node.js');
    expect(sequenceValue(-5, { pad: 6 })).toBe('-00005');
    expect(() => sequenceValue(1e21)).toThrow(/safe whole number/);
    const store = new CounterStore({ initial: { k: Number.MAX_VALUE } });
    expect(() => store.reserve('k', 0, 1, 1)).toThrow(/overflow/);
    const fresh = new CounterStore();
    expect(fresh.reserve('n', 10, 5, 0)).toBe(10);
    expect(fresh.get('n')).toBeUndefined();
  });
  it('$serial truncates and falls back for non-numeric counters; negative pads keep the sign', () => {
    expect(interpolate('{$serial[key=k;start=4]}', { index: 0, counters: { k: 'A12' } })).toBe('4');
    expect(interpolate('{$serial[start=-5;pad=3]}', { index: 0 })).toBe('-05');
    expect(interpolate('{x|slice:1,}', { record: { x: 'abcdef' } })).toBe('bcdef');
  });
});

describe('deep recheck: data loading', () => {
  it('capSelect strips trailing comments instead of dropping the cap', async () => {
    const { capSelect } = await import('../src/node.js');
    expect(capSelect('SELECT id FROM t -- note', 2, 'sqlite')).toBe('SELECT * FROM (SELECT id FROM t) LIMIT 2');
    expect(capSelect("SELECT id FROM t WHERE v=' --x' /* done */", 2, 'sqlite')).toBe("SELECT * FROM (SELECT id FROM t WHERE v=' --x') LIMIT 2");
    expect(capSelect('SELECT id FROM t FOR UPDATE', 2)).toBe('SELECT * FROM (SELECT id FROM t) LIMIT 2 FOR UPDATE');
  });
  it('an uncloneable SQLite param rejects promptly instead of leaking the worker', async () => {
    const { sqliteRun } = await import('../src/node.js');
    const dir = tmp();
    const file = join(dir, 'w.db');
    const db = new DatabaseSync(file);
    db.exec('CREATE TABLE t (id INTEGER)');
    db.close();
    const started = Date.now();
    await expect(sqliteRun(file, 'INSERT INTO t VALUES (?)', [() => 1])).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(5000);
  });
  it('CSV __proto__ header is preserved as an own field', () => {
    const [rec] = parseDelimited('__proto__,a\nx,1', ',');
    expect(Object.prototype.hasOwnProperty.call(rec, '__proto__')).toBe(true);
    expect((rec as Record<string, unknown>)['__proto__']).toBe('x');
  });
  it('UTF-16 XML loads instead of silently returning zero records', async () => {
    const dir = tmp();
    const xml = '<records><record><sku>A1</sku></record></records>';
    const buf = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(xml, 'utf16le')]);
    writeFileSync(join(dir, 'd.xml'), buf);
    await expect(loadRecordsAsync({ kind: 'xml', path: join(dir, 'd.xml') })).resolves.toEqual([{ sku: 'A1' }]);
  });
  it('XLSX duplicate headers, formula errors, merged cells, invalid dates', async () => {
    const { default: ExcelJS } = await import('exceljs');
    const dir = tmp();
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('S');
    ws.getCell('A1').value = 'sku';
    ws.getCell('B1').value = 'sku';
    ws.getCell('C1').value = 'when';
    ws.getCell('A2').value = 'first';
    ws.getCell('B2').value = 'second';
    ws.getCell('C2').value = new Date('not-a-date');
    ws.getCell('A3').value = 'merged-val';
    ws.mergeCells('A3:B3');
    ws.getCell('C3').value = { formula: '1/0', result: { error: '#DIV/0!' } };
    const path = join(dir, 't.xlsx');
    await wb.xlsx.writeFile(path);
    const rows = await loadRecordsAsync({ kind: 'xlsx', path });
    expect(rows[0]).toMatchObject({ sku: 'first', sku_2: 'second' });
    expect(rows[0]!.when).toBe('');
    expect(rows[1]).toMatchObject({ sku: 'merged-val', when: '#DIV/0!' });
    expect('sku_2' in rows[1]!).toBe(false);
  });
});

describe('deep recheck 2: data-source guardrails', () => {
  it('REST loads fail closed without an allow-list', async () => {
    await expect(loadRecordsAsync({ kind: 'rest', url: 'http://127.0.0.1:9/x' })).rejects.toThrow(/not allowed/);
  });
  it('hostAllowed supports scheme/port pinning; bare hosts match any port', async () => {
    const { hostAllowed } = await import('../src/node.js');
    expect(hostAllowed(['api.internal'], 'http://api.internal:8080/x')).toBe(true);
    expect(hostAllowed(['https://api.internal:8443'], 'https://api.internal:8443/x')).toBe(true);
    expect(hostAllowed(['https://api.internal:8443'], 'http://api.internal:8443/x')).toBe(false);
    expect(hostAllowed(['https://api.internal'], 'https://api.internal:8443/x')).toBe(false);
    expect(hostAllowed(['https://api.internal'], 'https://api.internal/x')).toBe(true);
    expect(hostAllowed([], 'http://api.internal/x')).toBe(false);
    expect(hostAllowed(undefined, 'http://api.internal/x')).toBe(false);
  });
  it('the SELECT guard refuses file/system and sequence-mutating functions', () => {
    expect(() => assertSelectOnly("SELECT load_file('/etc/passwd')", 'q', 'mysql')).toThrow();
    expect(() => assertSelectOnly("SELECT pg_read_file('/etc/passwd')", 'q', 'postgres')).toThrow();
    expect(() => assertSelectOnly('SELECT setval(\'s\', 1)', 'q', 'postgres')).toThrow();
    expect(() => assertSelectOnly("SELECT sku FROM t", 'q', 'mysql')).not.toThrow();
  });
  it('concurrent prints to the same file path do not clobber each other', async () => {
    const dir = tmp();
    const pathA = join(dir, 'out.zpl');
    const doc = sampleLabel();
    const print = (sku: string, path: string) => printLabel(doc, 'zpl', { transport: 'file', path, records: [{ sku }] });
    await print('B-ONLY', pathA);
    const expected = (await import('node:fs')).readFileSync(pathA, 'utf8');
    const j1 = print('A-ONLY', pathA);
    const j2 = print('B-ONLY', pathA);
    await Promise.all([j1, j2]);
    const final = (await import('node:fs')).readFileSync(pathA, 'utf8');
    expect(final).toBe(expected); // whichever job wrote last wrote COMPLETE output, never a mixture
    expect(final.startsWith('^XA')).toBe(true);
    expect(final.trimEnd().endsWith('^XZ')).toBe(true);
  });
});
