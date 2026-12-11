/** Regression tests from the full recheck: interpolation, GS1, counters, audit, data sources, print gates. */
import { createServer } from 'node:http';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CounterStore, applyInvert, defineObjectType, emptyDocument, encodeGS1, evaluateCondition,
  evaluateConditionSafe, getAi, interpolate, markPluginLoaded, missingPlugins, parseColor, parseGS1, parseScaleReading, parseTMX,
  printerLanguageGaps, recordFromForm, registerGs1Ais, renderSVG, resetRegistries, resolveDocuments, resolveRecord,
  sequenceValue, setObjectTypeRenderer, translate, truthy, validateDocument, validateField, valuesToRecord,
  type LabelDocument,
} from '../src/index.js';
import { AuditLog, canonicalJson, decryptDocument, loadRecordsAsync, printLabel, recordsForDocument, startSocketTrigger } from '../src/node.js';

afterEach(() => resetRegistries());

const docWith = (objects: LabelDocument['objects'], extra: Partial<LabelDocument> = {}): LabelDocument => {
  const d = emptyDocument('Recheck');
  d.objects = objects;
  return { ...d, ...extra };
};
const textObj = (extra: Record<string, unknown> = {}) => ({
  id: 't1', type: 'text', x: 1, y: 1, width: 40, height: 10, unit: 'mm', text: '{name}', fontSize: 10, ...extra,
} as LabelDocument['objects'][number]);

describe('interpolation hardening', () => {
  it('prototype members are not record fields', () => {
    expect(interpolate('{toString}', { record: {} })).toBe('');
    expect(interpolate('{constructor}', { record: {} })).toBe('');
    expect(interpolate('{$var:toString}', { variables: {} })).toBe('');
    expect(interpolate('{$serial[key=toString]}', { counters: {}, index: 0 })).toBe('1');
  });
  it('modifiers degrade to empty instead of throwing or printing nonsense', () => {
    expect(interpolate('{missing|json|upper}', { record: {} })).toBe('');
    expect(interpolate('{missing|json}', { record: {} })).toBe('');
    expect(interpolate('{x|left:-1}', { record: { x: 'abc' } })).toBe('');
    expect(interpolate('{$serial[start=abc;pad=3]}', { index: 0 })).toBe('001');
    const circ: Record<string, unknown> = {}; circ.self = circ;
    expect(interpolate('{x}', { record: { x: circ } })).toBe('');
    expect(interpolate('{x|json}', { record: { x: 10n } })).toBe('');
  });
  it('{{ and }} are literal braces', () => {
    expect(interpolate('{{name}}', { record: { name: 'N' } })).toBe('{name}');
  });
});

describe('expressions', () => {
  it('numeric zero spellings are falsy', () => {
    expect(truthy('00')).toBe(false);
    expect(truthy('0.0')).toBe(false);
    expect(truthy('-0')).toBe(false);
    expect(truthy('0.5')).toBe(true);
  });
  it('deep nesting is a clean error, not a stack overflow', () => {
    const deep = `${'('.repeat(5000)}{a}==1${')'.repeat(5000)}`;
    expect(() => evaluateCondition(deep, { record: { a: '1' } })).toThrow(/nested too deeply/);
    expect(evaluateConditionSafe(deep, { record: { a: '1' } })).toBe(false);
    expect(() => evaluateCondition(`${'!'.repeat(5000)}true`, {})).toThrow(/nested too deeply/);
  });
});

describe('GS1', () => {
  it('a prefix-conflicting plugin AI is refused', () => {
    expect(() => registerGs1Ais('acme.x', [{ ai: '010', name: 'Trap' }])).toThrow(/conflicts with AI \(01\)/);
    expect(getAi('010')).toBeUndefined();
  });
  it('unknown AIs encode as variable-length with an FNC1 separator', () => {
    expect(encodeGS1({ '03': 'AB', '10': 'L1' })).toBe(`03AB\x1d10L1`);
  });
  it('missing values and truncated data are errors, not "undefined" text', () => {
    expect(() => encodeGS1({ '10': undefined as never })).toThrow(/has no value/);
    expect(() => parseGS1('01123')).toThrow(/Truncated GS1 data/);
  });
  it('disposing an older AI registration leaves the newer one in place', () => {
    const a = registerGs1Ais('acme.x', [{ ai: '7020', name: 'A' }]);
    const b = registerGs1Ais('acme.x', [{ ai: '7020', name: 'B' }]);
    a.dispose();
    expect(getAi('7020')?.name).toBe('B');
    b.dispose();
    expect(getAi('7020')).toBeUndefined();
  });
});

describe('counters and sequences', () => {
  it('prototype keys are ordinary counters; bad numbers are refused', () => {
    const c = new CounterStore();
    expect(c.get('toString')).toBeUndefined();
    expect(c.reserve('toString', 5, 1, 2)).toBe(5);
    expect(c.get('toString')).toBe(7);
    c.set('__proto__', 3);
    expect(c.get('__proto__')).toBe(3);
    expect(() => c.reserve('s', Number.NaN, 1, 1)).toThrow(/finite/);
    expect(() => c.reserve('s', 0, 1, -1)).toThrow(/whole number/);
    expect(() => c.set('s', Number.POSITIVE_INFINITY)).toThrow(/finite/);
    expect(new CounterStore({ initial: { a: 'x' as never, b: 2 } }).get('a')).toBeUndefined();
    expect(() => sequenceValue(5, { base: 1 })).toThrow(/base/);
    expect(() => sequenceValue(5, { base: 37 })).toThrow(/base/);
  });
});

describe('audit log and canonical json', () => {
  it('a failed append commits nothing (no consumed seq, no half entry)', () => {
    let fail = true;
    const log = new AuditLog(100, [], () => { if (fail) throw new Error('disk full'); });
    expect(() => log.record({ action: 'x' })).toThrow(/disk full/);
    expect(log.list(10)).toEqual([]);
    fail = false;
    expect(log.record({ action: 'x' }).seq).toBe(1);
  });
  it('constructor trims to the limit and continues past the largest seq', () => {
    const mk = (seq: number) => ({ seq, at: '', action: 'a', prev: 'p', hash: `h${seq}` });
    const log = new AuditLog(2, [mk(5), mk(3), mk(4)]);
    expect(log.list(10)).toHaveLength(2);
    expect(log.record({ action: 'b' }).seq).toBe(6);
  });
  it('canonicalJson refuses circular structures and BigInt cleanly', () => {
    const o: Record<string, unknown> = {}; o.self = o;
    expect(() => canonicalJson(o)).toThrow(/circular/);
    expect(() => canonicalJson({ a: 10n })).toThrow(/BigInt/);
    const shared = { x: 1 };
    expect(canonicalJson({ a: shared, b: shared })).toBe('{"a":{"x":1},"b":{"x":1}}');
  });
  it('decryptDocument refuses short payloads with a clean error', () => {
    expect(() => decryptDocument(`OPENLABEL-ENC1:${Buffer.from('short').toString('base64')}`, 'pw')).toThrow(/too short/);
  });
});

describe('colours and render injection', () => {
  it('cmyk percentages parse; malformed cmyk falls back instead of NaN', () => {
    expect(parseColor('cmyk(0%,100%,0%,0%)')).toMatchObject({ r: 255, g: 0, b: 255 });
    expect(parseColor('cmyk(x,y,z,w)')).toEqual({ r: 0, g: 0, b: 0 });
    expect(applyInvert('cmyk(100%,0%,0%,0%)', true)).toBe('#ff0000');
  });
  it('hostile colour strings cannot break out of SVG attributes', () => {
    const evil = 'red"/><script>alert(1)</script>';
    expect(applyInvert(evil, false)).toBe('#000000');
    expect(applyInvert(evil, true)).not.toContain('script');
    const doc = docWith([textObj({ color: evil })]);
    expect(renderSVG(doc)).not.toContain('<script>');
    expect(renderSVG(docWith([textObj({ backgroundColor: evil, type: 'barcode', symbology: 'code128', data: '123' })]))).not.toContain('<script>');
  });
  it('an inverted page with a #FFF background inverts the background', () => {
    const doc = docWith([textObj()], { page: { ...emptyDocument('x').page, invert: true, background: '#FFF' } });
    const svg = renderSVG(doc);
    expect(svg).toContain('fill="#000000"');
  });
});

describe('forms', () => {
  const form = { fields: [
    { name: 'qty', type: 'number', required: true, default: '7' },
    { name: 'agree', type: 'checkbox' },
  ] };
  it('checkbox strings parse as booleans, not Boolean("false")', () => {
    expect(valuesToRecord(form, { agree: 'false' }).agree).toBe(false);
    expect(valuesToRecord(form, { agree: 'true' }).agree).toBe(true);
  });
  it('whitespace-only required numbers are missing, in validation and in the record', () => {
    expect(validateField(form.fields[0]!, ' ')).toMatch(/required/);
    const doc = docWith([], { form });
    expect(recordFromForm(doc, { qty: '', agree: 'false' })).toEqual({ agree: false });
  });
});

describe('scale parsing', () => {
  it('thousands-grouped integers parse', () => {
    expect(parseScaleReading(' 1,234,567 g')?.value).toBe(1234567);
    expect(parseScaleReading(' 1.234.567 kg')?.value).toBe(1234567);
    expect(parseScaleReading('1,5 kg')?.value).toBe(1.5);
    expect(parseScaleReading('1,234.56 g')?.value).toBe(1234.56);
  });
});

describe('document validation', () => {
  it('rejects mishandled shapes, tables and shrink-to-fit settings', () => {
    const shape = { id: 's', type: 'shape', shape: 'line', x: 1, y: 1, width: 5, height: 5, unit: 'mm', x2: 'abc' };
    expect(validateDocument(docWith([shape as never])).join()).toMatch(/x2 must be a number/);
    expect(validateDocument(docWith([{ ...shape, x2: 3, shape: 'banana' } as never])).join()).toMatch(/unknown shape kind/);
    const table = { id: 'tb', type: 'table', x: 1, y: 1, width: 5, height: 5, unit: 'mm', columns: 1, rows: 1, maxRows: -1 };
    expect(validateDocument(docWith([table as never])).join()).toMatch(/maxRows/);
    expect(validateDocument(docWith([textObj({ shrinkToFit: true, fontSize: 10, minFontSize: 20 })])).join()).toMatch(/minFontSize/);
  });
  it('rejects bad data sources instead of passing them to the loader', () => {
    expect(validateDocument(docWith([], { data: { kind: 'oracle', path: 123 } as never })).join()).toMatch(/data\.kind/);
    expect(validateDocument(docWith([], { data: { kind: 'csv', path: 123 } as never })).join()).toMatch(/data\.path must be a string/);
  });
  it('rejects template ids colliding with base objects and non-array revisions history', () => {
    const doc = docWith([textObj()], { templates: [{ id: 'tpl', objects: [textObj()] }] });
    expect(validateDocument(doc).join()).toMatch(/Duplicate object id: t1/);
    expect(validateDocument(docWith([], { metadata: { revisions: 5 } as never })).join()).toMatch(/metadata\.revisions/);
  });
});

describe('resolveRecord', () => {
  it('templates are not merged twice when the resolved doc renders', () => {
    const doc = docWith([textObj({ text: 'BASE' })], { templates: [{ id: 'tpl', objects: [{ ...textObj({ id: 'tpl1' }), text: 'TPLTXT' }] }] });
    const resolved = resolveRecord(doc, {});
    expect(resolved.objects.filter((o) => o.type === 'text')).toHaveLength(2);
    expect(renderSVG(resolved).match(/TPLTXT/g)).toHaveLength(1);
  });
  it('record values containing braces are not interpolated a second time', () => {
    const doc = docWith([textObj({ text: '{name}' })]);
    const resolved = resolveRecord(doc, { name: '{price}', price: '9.99' });
    const svg = renderSVG(resolved);
    expect(svg).toContain('{price}');
    expect(svg).not.toContain('9.99');
  });
  it('$count is the batch size in resolveDocuments', () => {
    const doc = docWith([textObj({ text: '{$count}/{$index}/{$record}' })]);
    const out = resolveDocuments(doc, [{}, {}]);
    expect((out[0]!.objects[0] as { text: string }).text).toBe('2/0/1');
    expect((out[1]!.objects[0] as { text: string }).text).toBe('2/1/2');
  });
});

describe('registry disposal identity', () => {
  it('disposing the first markPluginLoaded does not unload the second', () => {
    const a = markPluginLoaded('acme.x', '1.0.0');
    const b = markPluginLoaded('acme.x', '1.0.0');
    a.dispose();
    expect(missingPlugins(docWith([], { requires: { 'acme.x': '^1.0.0' } }))).toEqual([]);
    b.dispose();
    expect(missingPlugins(docWith([], { requires: { 'acme.x': '^1.0.0' } })).map((m) => m.id)).toEqual(['acme.x']);
  });
});

describe('print gates', () => {
  const seal = (version: string) => ({
    type: 'acme.seal:seal', pluginId: 'acme.seal', pluginVersion: version, pluginName: 'Acme Seal', label: 'Seal',
    width: 20, height: 20, properties: {}, print: {},
  });
  const loadSeal = (version: string) => {
    markPluginLoaded('acme.seal', version, 'Acme Seal');
    defineObjectType(seal(version));
    setObjectTypeRenderer('acme.seal:seal', { render: () => '<rect/>' });
  };
  it('a wrong plugin version refuses printing even though a renderer exists', async () => {
    loadSeal('2.0.0');
    const doc = docWith([{ id: 's', type: 'acme.seal:seal', x: 1, y: 1, width: 20, height: 20, unit: 'mm' } as never], { requires: { 'acme.seal': '^1.0.0' } });
    await expect(printLabel(doc, 'pdf', { transport: 'file', path: 'x.pdf' })).rejects.toThrow(/needs plugin acme\.seal/);
  });
  it('an unknown built-in symbol refuses printing', async () => {
    const doc = docWith([{ id: 'sy', type: 'symbol', symbol: 'nope-nope', x: 1, y: 1, width: 5, height: 5, unit: 'mm' } as never]);
    await expect(printLabel(doc, 'pdf', { transport: 'file', path: 'x.pdf' })).rejects.toThrow(/unknown symbol/);
  });
  it('EPL refuses aligned and wrapped text instead of misplacing it', () => {
    const native = { page: { ...emptyDocument('x').page, printer: { nativeText: true } } } as Partial<LabelDocument>;
    expect(printerLanguageGaps(docWith([textObj({ align: 'right' })], native), 'epl').join()).toMatch(/alignment/);
    expect(printerLanguageGaps(docWith([textObj({ wrap: true })], native), 'epl').join()).toMatch(/wrapped/);
    expect(printerLanguageGaps(docWith([textObj({ align: 'right', wrap: true })]), 'epl')).toEqual([]); // bitmap by default
    expect(printerLanguageGaps(docWith([textObj()]), 'epl')).toEqual([]);
  });
  it('GS1 separator lookalikes in values are reported as gaps', () => {
    const bc = (data: string, symbology: string) => ({ id: 'b', type: 'barcode', symbology, data, x: 1, y: 1, width: 40, height: 15, unit: 'mm' } as never);
    expect(printerLanguageGaps(docWith([bc('(10)A>8B(01)09501101530003', 'gs1-128')]), 'zpl').join()).toMatch(/>8/);
    expect(printerLanguageGaps(docWith([bc('(10)A~1B', 'gs1-datamatrix')]), 'tspl').join()).toMatch(/~1/);
  });
});

describe('data sources', () => {
  it('empty and non-object inline records behave per contract', async () => {
    await expect(loadRecordsAsync({ kind: 'inline', records: [] })).resolves.toEqual([]);
    await expect(loadRecordsAsync({ kind: 'inline', records: ['hello'] as never })).rejects.toThrow(/object records/);
    await expect(recordsForDocument(docWith([], { data: { kind: 'inline', records: [] } }), {})).resolves.toEqual([]);
  });
  it('a symlinked path cannot escape the sandbox, a real file inside still loads', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ol-recheck-'));
    try {
      const sandbox = join(root, 'sandbox');
      const outside = join(root, 'outside');
      mkdirSync(sandbox); mkdirSync(outside);
      writeFileSync(join(outside, 'secret.csv'), 'sku\nSECRET\n');
      writeFileSync(join(sandbox, 'ok.csv'), 'sku\nOK1\n');
      symlinkSync(outside, join(sandbox, 'link'));
      const doc = (path: string) => docWith([], { data: { kind: 'csv', path } });
      await expect(recordsForDocument(doc('link/secret.csv'), { sandbox })).rejects.toThrow(/outside the allowed directory/);
      await expect(recordsForDocument(doc('ok.csv'), { sandbox })).resolves.toEqual([{ sku: 'OK1' }]);
      expect(existsSync(join(sandbox, 'link'))).toBe(true);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  it('SQL guards refuse writes and multiple statements but allow literals containing them', async () => {
    const seen: string[] = [];
    const sql = async (_c: string, q: string) => { seen.push(q); return [{ ok: 1 }]; };
    const run = (query: string) => loadRecordsAsync({ kind: 'sql', connection: 'db', query }, { sql });
    await expect(run('WITH x AS (SELECT 1) DELETE FROM t')).rejects.toThrow(/must be a SELECT/);
    await expect(run('SELECT 1; DELETE FROM t')).rejects.toThrow(/single SELECT/);
    await expect(run("SELECT 'a; DELETE' AS note")).resolves.toEqual([{ ok: 1 }]);
    await expect(run('WITH x AS (SELECT 1 AS a) SELECT * FROM x')).resolves.toEqual([{ ok: 1 }]);
    expect(seen).toHaveLength(2);
  });
  it('REST redirects are re-validated against the allow-list', async () => {
    const server = createServer((req, res) => {
      if (req.url === '/go') { res.writeHead(302, { location: `http://127.0.0.1:${(server.address() as { port: number }).port}/secret` }); res.end(); }
      else { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify([{ sku: 'SECRET' }])); }
    });
    await new Promise<void>((r) => server.listen(0, r));
    try {
      const port = (server.address() as { port: number }).port;
      await expect(loadRecordsAsync({ kind: 'rest', url: `http://localhost:${port}/go` }, { allowHosts: ['localhost'] }))
        .rejects.toThrow(/REST host not allowed: 127\.0\.0\.1/);
    } finally { server.close(); }
  });
  it('XLSX formula, rich-text and date cells become plain values', async () => {
    const { default: ExcelJS } = await import('exceljs');
    const root = mkdtempSync(join(tmpdir(), 'ol-xlsx-'));
    try {
      const wb = new ExcelJS.Workbook();
      const ws = wb.addWorksheet('s');
      ws.addRow(['name', 'calc', 'rich', 'when']);
      const row = ws.addRow('');
      row.getCell(1).value = 'Widget';
      row.getCell(2).value = { formula: '1+1', result: 42 };
      row.getCell(3).value = { richText: [{ text: 'Hel' }, { text: 'lo' }] };
      row.getCell(4).value = new Date('2024-01-02T03:04:05.000Z');
      const file = join(root, 'in.xlsx');
      await wb.xlsx.writeFile(file);
      const records = await loadRecordsAsync({ kind: 'xlsx', path: file }, { sandbox: root });
      expect(records[0]).toMatchObject({ name: 'Widget', calc: 42, rich: 'Hello', when: '2024-01-02T03:04:05.000Z' });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe('phrases', () => {
  it('translate honours locale prefixes like the $t token does', () => {
    expect(translate({ k: { de: 'Hallo', en: 'Hello' } }, 'k', 'de-DE')).toBe('Hallo');
  });
  it('TMX fallback parses single-quoted attributes', () => {
    const xml = `<tmx><body><tu tuid='Print'><tuv xml:lang='de'><seg>Drucken</seg></tuv></tu></body></tmx>`;
    expect(parseTMX(xml)).toEqual({ Print: { de: 'Drucken' } });
  });
});

describe('socket trigger utf-8', () => {
  it('multi-byte characters split across chunks arrive intact', async () => {
    const lines: string[] = [];
    const server = await startSocketTrigger({ port: 0, host: '127.0.0.1', onLine: (line) => { lines.push(line); } });
    try {
      const port = (server.address() as { port: number }).port;
      const socket = connect({ host: '127.0.0.1', port });
      await new Promise<void>((r) => socket.once('connect', r));
      socket.write(Buffer.from([0x63, 0x61, 0x66, 0xc3])); // "caf" + first byte of é
      await new Promise((r) => setTimeout(r, 30));
      socket.write(Buffer.concat([Buffer.from([0xa9]), Buffer.from(' €\n', 'utf8')]));
      for (let i = 0; i < 50 && !lines.length; i++) await new Promise((r) => setTimeout(r, 20));
      socket.destroy();
      expect(lines).toEqual(['café €']);
    } finally { server.close(); }
  });
});

describe('file drop watcher', () => {
  it('reads a file once, complete, after a burst of writes settles', async () => {
    const { watchFileDrop } = await import('../src/node.js');
    const dir = mkdtempSync(join(tmpdir(), 'ol-drop-'));
    const seen: string[] = [];
    const watcher = watchFileDrop({ directory: dir, extensions: ['.csv'], debounceMs: 80, onFile: (_p, c) => { seen.push(c.toString('utf8')); } });
    try {
      const file = join(dir, 'in.csv');
      writeFileSync(file, 'sku\nA');
      await new Promise((r) => setTimeout(r, 30));
      appendFileSync(file, '1\n');
      // Stability now requires a >=1s quiet window, so poll instead of a fixed sleep.
      const deadline = Date.now() + 5000;
      while (!seen.length && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
      expect(seen).toEqual(['sku\nA1\n']);
    } finally { watcher.close(); rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('output correctness recheck', () => {
  it('an explicit side filters even when the page is not flagged two-sided', () => {
    const doc = docWith([
      { ...textObj({ id: 'f', text: 'FRONT', side: 'front' }) },
      { ...textObj({ id: 'b', text: 'BACK', side: 'back' }) },
    ]);
    const front = renderSVG(doc, { side: 'front' });
    expect(front).toContain('FRONT');
    expect(front).not.toContain('BACK');
  });
  it('printer renders refuse unsupported symbologies instead of falling back to Code 128', async () => {
    const { render } = await import('../src/node.js');
    const doc = docWith([{ id: 'b', type: 'barcode', symbology: 'postnet', data: '01234', x: 1, y: 1, width: 40, height: 15, unit: 'mm' } as never]);
    await expect(render(doc, 'zpl')).rejects.toThrow(/Cannot render as ZPL.*postnet|POSTNET|no native ZPL/);
    const aligned = docWith([textObj({ align: 'right' })], { page: { ...emptyDocument('x').page, printer: { nativeText: true } } });
    await expect(render(aligned, 'epl')).rejects.toThrow(/Cannot render as EPL.*alignment/);
  });
  it('printer texts apply transform and vertical alignment like the SVG renderer', async () => {
    const { toZPL, toTSPL } = await import('../src/index.js');
    const doc = docWith([textObj({ text: 'priority', transform: 'upper', verticalAlign: 'bottom' })]);
    expect(toZPL(doc)).toContain('PRIORITY');
    const top = toTSPL(docWith([textObj({ text: 'priority', verticalAlign: 'top' })]));
    const bottom = toTSPL(doc);
    const yOf = (s: string) => Number(/TEXT \d+,(\d+),/.exec(s)![1]);
    expect(yOf(bottom)).toBeGreaterThan(yOf(top));
  });
  it('quietZone reserves a clear margin in the SVG viewBox and in native placement', async () => {
    const bc = (quietZone?: number) => ({ id: 'b', type: 'barcode', symbology: 'code128', data: 'ABC-123', x: 1, y: 1, width: 60, height: 15, unit: 'mm', ...(quietZone ? { quietZone } : {}) } as never);
    const bars = (s: string) => Number(/<svg x="[^"]*" y="[^"]*"[^>]*viewBox="([\d.-]+) ([\d.-]+) ([\d.]+) ([\d.]+)"/.exec(s)![3]);
    const plain = renderSVG(docWith([bc()]));
    const quiet = renderSVG(docWith([bc(5)]));
    expect(bars(quiet)).toBeGreaterThan(bars(plain));
    const { barcodeFits, toZPL } = await import('../src/index.js');
    const xOf = (s: string) => Number(/\^FO(\d+),\d+\^BC/.exec(s)![1]);
    const zplOf = (d: LabelDocument) => toZPL(d, { barcodeFits: barcodeFits(d) });
    expect(xOf(zplOf(docWith([bc(5)])))).toBeGreaterThan(xOf(zplOf(docWith([bc()]))));
  });
  it('BMP headers carry the render dpi', async () => {
    const { encodeBMP } = await import('../src/index.js');
    const bmp = encodeBMP({ width: 2, height: 2, rgba: new Uint8Array(16).fill(255) }, 300);
    expect(new DataView(bmp.buffer).getUint32(38, true)).toBe(Math.round(300 / 0.0254));
  });
  it('hideIfEmpty hides a symbol whose bound id resolves empty', () => {
    const sym = { id: 's', type: 'symbol', symbol: '{icon}', hideIfEmpty: true, x: 1, y: 1, width: 10, height: 10, unit: 'mm' } as never;
    const hidden = renderSVG(docWith([sym]), { record: { icon: '' } });
    expect(hidden).not.toContain('#e5484d');
    const shown = renderSVG(docWith([sym]), { record: { icon: 'warning' } });
    expect(shown).toContain('<svg');
    expect(shown).not.toContain('#e5484d');
  });
  it('pxToMm normalises dpi like mmToPx', async () => {
    const { pxToMm, mmToPx } = await import('../src/index.js');
    expect(pxToMm(96, 0)).toBeCloseTo(25.4);
    expect(pxToMm(mmToPx(25.4, 0), 0)).toBeCloseTo(25.4);
  });
  it('an invisible missing-plugin object (or phantom requires) does not block printing', async () => {
    const { unknownObjectTypes } = await import('../src/index.js');
    const phantom = docWith([], { requires: { 'acme.gone': '^1.0.0' } });
    expect(unknownObjectTypes(phantom)).toEqual([]);
    const hidden = docWith([{ id: 's', type: 'acme.seal:seal', visible: false, x: 1, y: 1, width: 10, height: 10, unit: 'mm' } as never], { requires: { 'acme.seal': '^1.0.0' } });
    expect(unknownObjectTypes(hidden)).toEqual([]);
  });
  it('resolveRecord escapes only text-bearing fields, not identifiers', () => {
    const doc = docWith([textObj({ name: '{sku}', text: '{name}' })]);
    const resolved = resolveRecord(doc, { sku: '{price}', name: '{price}', price: '9.99' });
    expect((resolved.objects[0] as { name: string }).name).toBe('{price}');
    expect(renderSVG(resolved)).toContain('{price}');
    expect(renderSVG(resolved)).not.toContain('9.99');
  });
  it('legitimate read-only SQL shapes pass the guard; SELECT INTO and hidden writes do not', async () => {
    const sql = async () => [{ ok: 1 }];
    const run = (query: string) => loadRecordsAsync({ kind: 'sql', connection: 'db', query }, { sql });
    await expect(run("SELECT replace(sku,'-','') FROM t")).resolves.toEqual([{ ok: 1 }]);
    await expect(run("SELECT 'x' AS copy, update FROM t")).resolves.toEqual([{ ok: 1 }]);
    await expect(run('SELECT * FROM t FOR UPDATE')).resolves.toEqual([{ ok: 1 }]);
    await expect(run('SELECT * INTO newt FROM t')).rejects.toThrow(/must be a SELECT/);
    await expect(run("SELECT data #>> '{a}'; DELETE FROM t")).rejects.toThrow(/single SELECT/);
    await expect(run("SELECT 'a\\'; DELETE FROM t")).rejects.toThrow(/single SELECT/);
  });
});
