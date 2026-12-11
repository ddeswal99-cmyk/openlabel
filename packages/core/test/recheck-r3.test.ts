/** Regression tests for recheck round 3 (core side). */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  assertSelectOnly, capSelect, decryptDocument, encodeGS1, encryptDocument, hostAllowed, interpolate,
  MAX_SQL_ROWS, parseGS1, parseTMX, printLabel, printerLanguageGaps, printRawTCP, render, renderRaster,
  sampleLabel, watchFileDrop, type LabelDocument, type SqlDialect,
} from '../src/node.js';

const dirs: string[] = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'ol-r3-')); dirs.push(d); return d; };
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const docWith = (objects: LabelDocument['objects']): LabelDocument => ({ ...sampleLabel(), objects });
const gs1Barcode = (data: string): LabelDocument => docWith([{ id: 'b', type: 'barcode', x: 5, y: 5, width: 60, height: 15, unit: 'mm', symbology: 'gs1-128', data }]);

describe('SQL guard: quoted identifiers and side-effect functions', () => {
  it('denied functions are refused when quoted as identifiers, in every dialect', () => {
    expect(() => assertSelectOnly(`SELECT "pg_read_file"('/etc/passwd')`)).toThrow(/must be a SELECT/);
    expect(() => assertSelectOnly(`SELECT pg_catalog."pg_read_file"('/x')`)).toThrow(/must be a SELECT/);
    expect(() => assertSelectOnly("SELECT `load_file`('/x')", 'q', 'mysql' as SqlDialect)).toThrow(/must be a SELECT/);
    expect(() => assertSelectOnly(`SELECT "load_extension"('/tmp/x.so')`, 'q', 'sqlite' as SqlDialect)).toThrow(/must be a SELECT/);
  });
  it('session side-effect functions are refused', () => {
    expect(() => assertSelectOnly(`SELECT pg_notify('c','m')`)).toThrow(/must be a SELECT/);
    expect(() => assertSelectOnly(`SELECT pg_sleep(5)`)).toThrow(/must be a SELECT/);
    expect(() => assertSelectOnly(`SELECT pg_advisory_lock(1)`)).toThrow(/must be a SELECT/);
    expect(() => assertSelectOnly(`SELECT * FROM dblink('host=x', 'SELECT 1') AS t(a int)`)).toThrow(/must be a SELECT/);
    expect(() => assertSelectOnly(`SELECT GET_LOCK('x', 1)`, 'q', 'mysql' as SqlDialect)).toThrow(/must be a SELECT/);
  });
  it('legitimate lookalikes still pass', () => {
    expect(() => assertSelectOnly(`SELECT replace(sku, 'a', 'b') FROM t`)).not.toThrow();
    expect(() => assertSelectOnly(`SELECT "load_file" FROM t`)).not.toThrow(); // column, not a call
    expect(() => assertSelectOnly(`SELECT note FROM t WHERE note = 'call pg_sleep(5) now'`)).not.toThrow();
  });
});

describe('capSelect', () => {
  it('clamps an existing oversized top-level LIMIT instead of returning the query uncapped', () => {
    const out = capSelect('SELECT * FROM t LIMIT 999999999 FOR UPDATE');
    expect(out).toContain(`LIMIT ${MAX_SQL_ROWS} FOR UPDATE`);
    expect(out).not.toContain('999999999');
  });
  it('a column named limit does not count as a LIMIT clause', () => {
    const out = capSelect('SELECT limit FROM t FOR UPDATE');
    expect(out).toBe(`SELECT * FROM (SELECT limit FROM t) LIMIT ${MAX_SQL_ROWS} FOR UPDATE`);
  });
  it('LIMIT ALL is clamped; a small LIMIT is left alone', () => {
    expect(capSelect('SELECT * FROM t LIMIT ALL')).toBe(`SELECT * FROM t LIMIT ${MAX_SQL_ROWS}`);
    expect(capSelect('SELECT * FROM t LIMIT 3')).toBe('SELECT * FROM t LIMIT 3');
  });
  it('MySQL LIMIT offset,count clamps the count', () => {
    expect(capSelect('SELECT * FROM t LIMIT 5, 9999999', MAX_SQL_ROWS, 'mysql')).toBe(`SELECT * FROM t LIMIT 5, ${MAX_SQL_ROWS}`);
  });
  it('alternating trailing comments/semicolons are stripped to a fixpoint', () => {
    expect(capSelect("SELECT * FROM t --c\n /*b*/ --a")).toBe(`SELECT * FROM (SELECT * FROM t) LIMIT ${MAX_SQL_ROWS}`);
    expect(capSelect('SELECT * FROM t; /*b*/ /*b*/ --a')).toBe(`SELECT * FROM (SELECT * FROM t) LIMIT ${MAX_SQL_ROWS}`);
  });
  it('MySQL "--1" is arithmetic, not a comment', () => {
    expect(capSelect('SELECT a--1 FROM t', MAX_SQL_ROWS, 'mysql')).toContain('a--1');
  });
  it('locking clauses with hyphenated table names move out of the derived table', () => {
    expect(capSelect('SELECT * FROM t FOR UPDATE OF "my-table" NOWAIT'))
      .toBe(`SELECT * FROM (SELECT * FROM t) LIMIT ${MAX_SQL_ROWS} FOR UPDATE OF "my-table" NOWAIT`);
  });
});

describe('hostAllowed', () => {
  it('IPv6 entries match bracketed URL hosts', () => {
    expect(hostAllowed(['::1'], 'http://[::1]:8080/x')).toBe(true);
    expect(hostAllowed(['[::1]:8080'], 'http://[::1]:8080/x')).toBe(true);
    expect(hostAllowed(['http://[::1]:8080'], 'http://[::1]:8080/x')).toBe(true);
    expect(hostAllowed(['::1'], 'http://[::2]:8080/x')).toBe(false);
  });
  it('a pinned default port matches a URL that omits it', () => {
    expect(hostAllowed(['example.com:443'], 'https://example.com/x')).toBe(true);
    expect(hostAllowed(['example.com:443'], 'https://example.com:443/x')).toBe(true);
    expect(hostAllowed(['example.com:80'], 'http://example.com/x')).toBe(true);
    expect(hostAllowed(['example.com:443'], 'https://example.com:8443/x')).toBe(false);
    expect(hostAllowed(['example.com:443'], 'http://example.com:443/x')).toBe(true); // pinned port is not scheme-bound
  });
  it('trailing dots and Unicode entry hosts normalize to the URL form', () => {
    expect(hostAllowed(['example.com.'], 'http://example.com/x')).toBe(true);
    expect(hostAllowed(['example.com'], 'http://example.com./x')).toBe(true);
    expect(hostAllowed(['münchen.de'], 'http://xn--mnchen-3ya.de/x')).toBe(true);
  });
});

describe('GS1', () => {
  it('parseGS1 accepts the bracket form barcodes carry', () => {
    expect(parseGS1('(01)09506000134352(10)LOT123')).toEqual({ '01': '09506000134352', '10': 'LOT123' });
    expect(parseGS1('(3103)001250(17)250101')).toEqual({ '3103': '001250', '17': '250101' });
  });
  it('unbracketed GS1 data is a printer gap, not an empty barcode', () => {
    const gaps = printerLanguageGaps(gs1Barcode('0109506000134352'), 'zpl', { record: {} });
    expect(gaps.join()).toMatch(/GS1 element-string form/);
    expect(printerLanguageGaps(gs1Barcode('(01)09506000134352'), 'zpl', { record: {} })).toEqual([]);
  });
  it('encodeGS1 output still parses back', () => {
    const enc = encodeGS1({ '01': '09506000134352', '10': 'ABC' });
    const dec = parseGS1(enc);
    expect(dec['01']).toBe('09506000134352');
    expect(dec['10']).toBe('ABC');
  });
});

describe('rendering refusals and robustness', () => {
  it('control characters in text no longer crash PNG/PDF rasterisation', async () => {
    const doc = docWith([{ id: 't', type: 'text', x: 5, y: 5, width: 80, height: 10, unit: 'mm', text: 'A\x01B\x00C\x0bD' }]);
    const r = await renderRaster(doc, { record: {}, dpi: 72 });
    expect(r.width).toBeGreaterThan(0);
  });
  it('a bad-check-digit GS1 barcode refuses in PNG and PDF, not only in printer languages', async () => {
    const doc = gs1Barcode('(01)09506000134353(10)LOT1');
    await expect(render(doc, 'png', { record: {}, dpi: 72 })).rejects.toThrow(/cannot encode/);
    await expect(render(doc, 'pdf', { record: {} })).rejects.toThrow(/cannot encode/);
    await expect(render(doc, 'zpl', { record: {} })).rejects.toThrow(/cannot encode/);
  });
});

describe('TMX fallback parser', () => {
  const wrap = (inner: string) => `<tmx><body>${inner}</body></tmx>`;
  it('numeric character references decode in tuid and seg', () => {
    const out = parseTMX(wrap(`<tu tuid="a&#38;b"><tuv xml:lang="de"><seg>x&#60;y&#x3c;z</seg></tuv></tu>`));
    expect(out).toEqual({ 'a&b': { de: 'x<y<z' } });
  });
  it('single-pass decoding: &amp;lt; stays the literal text "&lt;"', () => {
    const out = parseTMX(wrap(`<tu tuid="a&amp;lt;b"><tuv xml:lang="de"><seg>&amp;lt;</seg></tuv></tu>`));
    expect(out).toEqual({ 'a&lt;b': { de: '&lt;' } });
  });
  it('a generated phrase-N key never overwrites a real tuid', () => {
    const out = parseTMX(wrap(`<tu tuid="phrase-1"><tuv xml:lang="de"><seg>REAL</seg></tuv></tu><tu><tuv xml:lang="de"><seg>MISSING</seg></tuv></tu>`));
    expect(out['phrase-1']).toEqual({ de: 'REAL' });
    expect(Object.values(out).flatMap((o) => Object.values(o))).toContain('MISSING');
  });
});

describe('encryption guards', () => {
  it('empty/non-string passwords are refused with the clean message both ways', () => {
    expect(() => encryptDocument('hi', '')).toThrow(/non-empty/);
    const enc = encryptDocument('hi', 'correct horse battery staple');
    expect(() => decryptDocument(enc, '')).toThrow(/Could not decrypt/);
    expect(() => decryptDocument(enc, null as never)).toThrow(/Could not decrypt/);
    expect(decryptDocument(enc, 'correct horse battery staple')).toBe('hi');
  });
});

describe('interpolate BLOBs', () => {
  it('Uint8Array record values decode as text, not byte-index JSON', () => {
    expect(interpolate('{payload}', { record: { payload: new Uint8Array([104, 105]) } })).toBe('hi');
  });
});

describe('file transport', () => {
  it('a dangling symlink inside the root cannot redirect the write outside it', async () => {
    const root = tmp();
    const outside = tmp();
    symlinkSync(join(outside, 'pwn.zpl'), join(root, 'evil.zpl'));
    await expect(printLabel(sampleLabel(), 'zpl', {
      transport: 'file', path: 'evil.zpl', fileRoot: root, records: [{}],
    })).rejects.toThrow(/outside|symlink/i);
    expect(existsSync(join(outside, 'pwn.zpl'))).toBe(false);
  });
  it('stale numbered parts from a previous batch are removed', async () => {
    const root = tmp();
    const doc = sampleLabel();
    await printLabel(doc, 'png', { transport: 'file', path: 'labels.png', fileRoot: root, records: [{}, {}, {}], dpi: 72 });
    expect(readdirSync(root).sort()).toEqual(['labels-1.png', 'labels-2.png', 'labels-3.png']);
    await printLabel(doc, 'png', { transport: 'file', path: 'labels.png', fileRoot: root, records: [{}, {}], dpi: 72 });
    expect(readdirSync(root).sort()).toEqual(['labels-1.png', 'labels-2.png']);
  });
});

describe('download refusal propagation', () => {
  it('a PRINT_REFUSED from onOutput fails the job instead of reporting a silent success', async () => {
    await expect(printLabel(sampleLabel(), 'zpl', {
      transport: 'download', records: [{}],
      onOutput: () => { throw Object.assign(new Error('download too large'), { code: 'PRINT_REFUSED' }); },
    })).rejects.toThrow(/download too large|All printers failed/);
  });
});

describe('TCP transport', () => {
  it('a peer that destroys the connection mid-send is a failure, not a success', async () => {
    const srv = createServer((s) => s.destroy());
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const port = (srv.address() as { port: number }).port;
    try {
      await expect(printRawTCP(Buffer.alloc(4 * 1024 * 1024, 65), '127.0.0.1', port, 5000)).rejects.toThrow();
    } finally { srv.close(); }
  });
});

describe('file-drop watcher', () => {
  it('delivers again after the watched directory is replaced', async () => {
    const base = tmp();
    const dir = join(base, 'drop');
    mkdirSync(dir);
    const got: string[] = [];
    const watcher = watchFileDrop({
      directory: dir, extensions: ['.txt'], debounceMs: 50,
      onFile: (_p, contents) => { got.push(contents.toString()); },
    });
    const until = async (n: number) => {
      const deadline = Date.now() + 12_000;
      while (got.length < n && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    };
    try {
      writeFileSync(join(dir, 'a.txt'), 'one');
      await until(1);
      expect(got).toEqual(['one']);
      renameSync(dir, join(base, 'moved'));
      mkdirSync(dir);
      // The identity rewatch polls every 500ms; a file dropped before the new
      // watcher attaches is simply not seen (fs.watch has no initial scan).
      await new Promise((r) => setTimeout(r, 1500));
      writeFileSync(join(dir, 'b.txt'), 'two');
      await until(2);
      expect(got).toEqual(['one', 'two']);
    } finally { watcher.close(); }
  }, 30_000);
});
