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
