import { createServer as netServer, type Server, type Socket } from 'node:net';
import { createServer as httpServer, type IncomingMessage } from 'node:http';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { sampleLabel, type LabelDocument } from '@openlabel/core';
import { hashPassword, labelFontFiles } from '@openlabel/core/node';
import { buildServer, DocumentStore, syncDocuments } from '../src/index.js';
import { Connections, toPlaceholders } from '../src/db.js';

const dirs: string[] = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'openlabel-feat-')); dirs.push(d); return d; };
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

const local = { remoteAddress: '127.0.0.1' };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (cond: () => boolean, ms = 4000) => { const t = Date.now(); while (!cond() && Date.now() - t < ms) await sleep(25); return cond(); };

/** A fake network printer that records everything sent to it. */
async function fakePrinter() {
  const received: string[] = [];
  const server = netServer((s: Socket) => { let buf = ''; s.on('data', (d) => { buf += d.toString('latin1'); }); s.on('end', () => received.push(buf)); });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { server, port: (server.address() as { port: number }).port, received };
}

/** Minimal SMTP server that stores each message's raw text. */
async function fakeSmtp() {
  const mails: string[] = [];
  const server = netServer((s) => {
    let data = false, body = '';
    s.write('220 fake ESMTP\r\n');
    s.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      if (data) {
        body += text;
        if (body.endsWith('\r\n.\r\n')) { mails.push(body); body = ''; data = false; s.write('250 queued\r\n'); }
        return;
      }
      for (const line of text.split('\r\n').filter(Boolean)) {
        const cmd = line.slice(0, 4).toUpperCase();
        if (cmd === 'EHLO' || cmd === 'HELO') s.write('250-fake\r\n250 8BITMIME\r\n');
        else if (cmd === 'DATA') { data = true; s.write('354 go ahead\r\n'); }
        else if (cmd === 'QUIT') { s.write('221 bye\r\n'); s.end(); }
        else s.write('250 ok\r\n');
      }
    });
    s.on('error', () => undefined);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { server, mails, url: `smtp://127.0.0.1:${(server.address() as { port: number }).port}?ignoreTLS=true` };
}

const close = (s: Server) => new Promise<void>((r) => s.close(() => r()));
const post = (app: ReturnType<typeof buildServer>, url: string, payload: unknown, headers: Record<string, string> = {}) =>
  app.inject({ method: 'POST', url, payload: payload as object, headers, ...local });

describe('print password', () => {
  const dataDir = tmp();
  const app = buildServer({ dataDir });
  const doc: LabelDocument = { ...sampleLabel(), id: 'pw-doc', security: { printPassword: hashPassword('open sesame') } };
  const body = (extra: object = {}) => ({ document: doc, transport: 'file', path: 'pw.zpl', ...extra });

  it('blocks missing and wrong passwords, allows the right one', async () => {
    const none = await post(app, '/api/print', body());
    expect(none.statusCode).toBe(401);
    expect(none.json().code).toBe('PRINT_PASSWORD');
    expect((await post(app, '/api/print', body({ printPassword: 'nope' }))).statusCode).toBe(401);
    expect((await post(app, '/api/print', body({ printPassword: 'open sesame' }))).statusCode).toBe(200);
  });
  it('cannot be bypassed by sending the stored document without its security block', async () => {
    await post(app, '/api/documents', { document: doc });
    const stripped = { ...doc, security: undefined };
    const res = await post(app, '/api/print', { document: stripped, transport: 'file', path: 'x.zpl' });
    expect(res.statusCode).toBe(401);
  });
  it('records denied attempts in the audit log', async () => {
    const log = (await app.inject({ url: '/api/audit', ...local })).json() as { action: string }[];
    expect(log.some((e) => e.action === 'print-denied')).toBe(true);
  });
  it('hashes passwords via the API', async () => {
    const { hash } = (await post(app, '/api/security/hash', { password: 'x' })).json();
    expect(hash).toMatch(/^scrypt\$/);
  });
});

describe('approval workflow and electronic signatures', () => {
  const dataDir = tmp();
  const tokens = { des: { role: 'designer' as const, name: 'dana' }, adm: { role: 'admin' as const, name: 'alex' }, op: { role: 'operator' as const, name: 'olu' } };
  const app = buildServer({ dataDir, tokens, requireApproval: true });
  const h = (t: string) => ({ authorization: `Bearer ${t}` });
  const doc: LabelDocument = { ...sampleLabel(), id: 'wf-doc' };
  const act = (token: string, action: string, reason = 'checked') => app.inject({ method: 'POST', url: '/api/documents/wf-doc/transition', headers: h(token), payload: { action, reason }, remoteAddress: '10.0.0.5' });
  const print = (token: string, d: object = { documentId: 'wf-doc' }) => app.inject({ method: 'POST', url: '/api/print', headers: h(token), payload: { ...d, transport: 'file', path: 'wf.zpl' }, remoteAddress: '10.0.0.5' });

  it('only approved, unchanged documents print', async () => {
    await app.inject({ method: 'POST', url: '/api/documents', headers: h('des'), payload: { document: doc }, remoteAddress: '10.0.0.5' });
    expect((await print('op')).statusCode).toBe(403);
    expect((await act('des', 'submit')).statusCode).toBe(200);
    expect((await print('op')).statusCode).toBe(403); // still in review
    expect((await act('op', 'approve')).statusCode).toBe(403); // operators cannot approve
    const ok = await act('adm', 'approve', 'Barcode and layout verified');
    expect(ok.statusCode).toBe(200);
    expect(ok.json().signature).toMatchObject({ by: 'alex', action: 'approve', reason: 'Barcode and layout verified' });
    expect(ok.json().signature.documentHash).toMatch(/^[0-9a-f]{64}$/);
    expect((await print('op')).statusCode).toBe(200);
  });
  it('an inline copy that differs from the approved one is refused', async () => {
    const edited = { ...doc, name: 'tampered' };
    const res = await print('op', { document: edited });
    expect(res.statusCode).toBe(403);
    expect(res.json().code).toBe('NOT_APPROVED');
  });
  it('editing an approved document returns it to draft', async () => {
    await app.inject({ method: 'POST', url: '/api/documents', headers: h('des'), payload: { document: { ...doc, name: 'v2' } }, remoteAddress: '10.0.0.5' });
    expect((await print('op')).statusCode).toBe(403);
    const info = (await app.inject({ url: '/api/documents/wf-doc', headers: h('op'), remoteAddress: '10.0.0.5' })).json();
    expect(info.status).toBe('draft');
    expect(info.signatures.map((s: { action: string }) => s.action)).toEqual(['submit', 'approve']); // history kept
  });
  it('requires a reason and a legal move', async () => {
    expect((await act('des', 'submit', '  ')).statusCode).toBe(409);
    expect((await act('adm', 'retire')).statusCode).toBe(409); // draft cannot be retired
  });
  it('four-eyes mode: the submitter cannot approve', async () => {
    const strict = buildServer({ dataDir: tmp(), fourEyes: true, tokens: { a: { role: 'admin', name: 'sam' } } });
    const H = { authorization: 'Bearer a' };
    await strict.inject({ method: 'POST', url: '/api/documents', headers: H, payload: { document: doc }, remoteAddress: '10.0.0.5' });
    await strict.inject({ method: 'POST', url: '/api/documents/wf-doc/transition', headers: H, payload: { action: 'submit', reason: 'r' }, remoteAddress: '10.0.0.5' });
    const res = await strict.inject({ method: 'POST', url: '/api/documents/wf-doc/transition', headers: H, payload: { action: 'approve', reason: 'r' }, remoteAddress: '10.0.0.5' });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toMatch(/cannot approve/);
  });
});

describe('tamper-evident audit log', () => {
  it('persists across restarts, verifies, and detects edits to the file', async () => {
    const dataDir = tmp();
    const a = buildServer({ dataDir });
    for (let i = 0; i < 4; i++) await post(a, '/api/documents', { document: { ...sampleLabel(), id: `d${i}` }, note: `n${i}` });
    expect((await a.inject({ url: '/api/audit/verify', ...local })).json()).toMatchObject({ ok: true, entries: 4 });
    await a.close();

    const b = buildServer({ dataDir });
    await post(b, '/api/documents', { document: { ...sampleLabel(), id: 'after-restart' } });
    expect((await b.inject({ url: '/api/audit/verify', ...local })).json()).toMatchObject({ ok: true, entries: 5 });
    await b.close();

    const file = join(dataDir, 'audit.jsonl');
    const lines = readFileSync(file, 'utf8').split('\n').filter(Boolean);
    lines[1] = lines[1]!.replace('"create"', '"update"');
    writeFileSync(file, `${lines.join('\n')}\n`);
    const c = buildServer({ dataDir });
    const verdict = (await c.inject({ url: '/api/audit/verify', ...local })).json();
    expect(verdict.ok).toBe(false);
    expect(verdict.brokenAt).toBe(2);
    await c.close();
  });
});

describe('collaboration: conflicts, revision metadata, change events', () => {
  const dataDir = tmp();
  const app = buildServer({ dataDir });
  const doc: LabelDocument = { ...sampleLabel(), id: 'collab' };

  it('detects a stale save and lets the editor force it', async () => {
    const first = (await post(app, '/api/documents', { document: doc })).json();
    expect(first.rev).toBe(1);
    const second = (await post(app, '/api/documents', { document: { ...doc, name: 'alice' }, baseRev: 1 })).json();
    expect(second.rev).toBe(2);
    const stale = await post(app, '/api/documents', { document: { ...doc, name: 'bob' }, baseRev: 1 });
    expect(stale.statusCode).toBe(409);
    expect(stale.json()).toMatchObject({ code: 'CONFLICT', currentRev: 2 });
    expect((await post(app, '/api/documents', { document: { ...doc, name: 'bob' }, baseRev: 1, force: true })).json().rev).toBe(3);
  });
  it('embeds revision history in the document metadata', async () => {
    const got = (await app.inject({ url: '/api/documents/collab', ...local })).json();
    expect(got.document.metadata.revisions.length).toBe(3);
    expect(got.document.metadata.revisions[0]).toMatchObject({ note: 'save' });
  });
  it('streams change events over SSE', async () => {
    await app.listen({ port: 0, host: '127.0.0.1' });
    const port = (app.server.address() as { port: number }).port;
    const ctl = new AbortController();
    const res = await fetch(`http://127.0.0.1:${port}/api/documents/collab/events`, { signal: ctl.signal });
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    const reader = res.body!.getReader();
    let text = '';
    const pump = (async () => { for (;;) { const { value, done } = await reader.read(); if (done) return; text += new TextDecoder().decode(value); } })().catch(() => undefined);
    await sleep(100);
    await fetch(`http://127.0.0.1:${port}/api/documents`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ document: { ...doc, name: 'live' } }) });
    expect(await until(() => text.includes('event: change'))).toBe(true);
    expect(text).toContain('"id":"collab"');
    ctl.abort();
    await pump;
    await app.close();
  });
});

describe('font manager', () => {
  const file = labelFontFiles().find((f) => /LiberationSerif-Regular\.ttf$/i.test(f)) ?? labelFontFiles().find((f) => f.endsWith('.ttf'));
  it.skipIf(!file)('uploads, lists, uses and deletes a custom font', async () => {
    const app = buildServer({ dataDir: tmp() });
    const bytes = readFileSync(file!);
    const up = await post(app, '/api/fonts', { name: 'My Brand Font.ttf', content: bytes.toString('base64') });
    expect(up.statusCode).toBe(200);
    const family = up.json().family as string;
    expect(family.length).toBeGreaterThan(2);
    const list = (await app.inject({ url: '/api/fonts', ...local })).json() as { family: string; custom: boolean }[];
    expect(list.find((f) => f.family === family)?.custom).toBe(true);
    const served = await app.inject({ url: '/api/fonts/file/My%20Brand%20Font.ttf', ...local });
    expect(served.statusCode).toBe(200);
    expect(served.rawPayload.length).toBe(bytes.length);
    const doc = sampleLabel();
    doc.objects = doc.objects.map((o) => (o.type === 'text' ? { ...o, fontFamily: family } : o));
    const png = await post(app, '/api/render', { document: doc, format: 'png' });
    expect(png.statusCode).toBe(200);
    expect((await app.inject({ method: 'DELETE', url: '/api/fonts/My%20Brand%20Font.ttf', ...local })).statusCode).toBe(200);
    await app.close();
  });
  it('rejects non-fonts, bad names and path tricks', async () => {
    const app = buildServer({ dataDir: tmp() });
    expect((await post(app, '/api/fonts', { name: 'x.ttf', content: Buffer.from('not a font').toString('base64') })).statusCode).toBe(400);
    expect((await post(app, '/api/fonts', { name: 'x.exe', content: 'AA==' })).statusCode).toBe(400);
    expect((await app.inject({ url: '/api/fonts/file/..%2F..%2Fetc%2Fpasswd', ...local })).statusCode).toBeGreaterThanOrEqual(400);
    await app.close();
  });
});

describe('regressions from the quality pass', () => {
  it('returns 404 for events on an unknown document instead of hanging', async () => {
    const app = buildServer({ dataDir: tmp() });
    const res = await app.inject({ url: '/api/documents/no-such-doc/events', ...local });
    expect(res.statusCode).toBe(404);
    await app.close();
  });

  it('validation reports semantic problems, not just structure', async () => {
    const app = buildServer({ dataDir: tmp() });
    const bad = {
      ...sampleLabel(),
      objects: [
        { id: 'b', type: 'barcode', symbology: 'ean13', data: 'ABC', x: 1, y: 1, width: 20, height: 10, unit: 'mm' },
        { id: 't', type: 'text', text: 'x', x: 1, y: 12, width: 10, height: 5, unit: 'mm', visible: '{a} ==' },
      ],
      automations: [{ on: 'beforePrint', actions: [{ type: 'nope' }] }],
    };
    const res = await post(app, '/api/validate', { document: bad });
    const body = res.json();
    expect(body.valid).toBe(false);
    expect(body.errors.length).toBeGreaterThan(0);
    expect(body.warnings.join(' ')).toMatch(/EAN-13|digits/i);
    expect((await post(app, '/api/validate', { document: sampleLabel() })).json()).toMatchObject({ valid: true, warnings: [] });
    await app.close();
  });

  it('a malformed visible condition no longer fails the render', async () => {
    const app = buildServer({ dataDir: tmp() });
    const doc = { ...sampleLabel(), objects: [{ id: 't', type: 'text', text: 'x', x: 1, y: 1, width: 20, height: 5, unit: 'mm', visible: '{a} ==' }] };
    const res = await post(app, '/api/render', { document: doc, format: 'svg' });
    expect(res.statusCode).toBe(200);
    expect(res.body.startsWith('<svg')).toBe(true);
    await app.close();
  });

  it('rejects an unbounded page size', async () => {
    const app = buildServer({ dataDir: tmp() });
    const doc = { ...sampleLabel(), page: { ...sampleLabel().page, width: 5000, height: 5000 } };
    expect((await post(app, '/api/render', { document: doc, format: 'png' })).statusCode).toBe(400);
    await app.close();
  });

  it('monitor start reports the labels it actually printed', async () => {
    const app = buildServer({ dataDir: tmp() });
    await post(app, '/api/documents', { document: { ...sampleLabel(), id: 'md', data: { kind: 'inline', records: [{ id: 1 }, { id: 2 }] } } });
    const res = await post(app, '/api/monitors/start', { id: 'm', documentId: 'md', keyField: 'id', intervalSec: 3600, printExisting: true, target: { transport: 'file', path: 'm.zpl' } });
    expect(res.json().printed).toBe(2);
    await post(app, '/api/monitors/m/stop', {});
    await app.close();
  });

  it('prints a multi-up sheet: the media is the sheet and every cell is drawn', async () => {
    const app = buildServer({ dataDir: tmp() });
    const doc = { ...sampleLabel(), page: { ...sampleLabel().page, columns: 2, rows: 2, margin: { top: 10, right: 5, bottom: 10, left: 5 } } };
    const res = await post(app, '/api/render', { document: doc, format: 'zpl' });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('^PW');
    expect((res.body.match(/\^FO/g) ?? []).length).toBe((await post(app, '/api/render', { document: sampleLabel(), format: 'zpl' })).body.match(/\^FO/g)!.length * 4);
    await app.close();
  });
});

describe('raster export through the API', () => {
  it('defaults every image format to 300 dpi (not the 203 dpi printer default)', async () => {
    const app = buildServer({ dataDir: tmp() });
    const doc = { ...sampleLabel(), page: { ...sampleLabel().page, width: 60, height: 30 } };
    for (const [format, width] of [['png', (b: Buffer) => b.readUInt32BE(16)], ['bmp', (b: Buffer) => b.readInt32LE(18)]] as const) {
      const res = await post(app, '/api/render', { document: doc, format });
      expect(res.statusCode, format).toBe(200);
      expect(width(res.rawPayload), format).toBe(709); // 60 mm @ 300 dpi
    }
    const jpg = await post(app, '/api/render', { document: doc, format: 'jpg' });
    expect(jpg.headers['content-type']).toBe('image/jpeg');
    expect(jpg.rawPayload.length).toBeGreaterThan(1000);
    const small = await post(app, '/api/render', { document: doc, format: 'bmp', dpi: 100 });
    expect(small.rawPayload.readInt32LE(18)).toBe(236); // explicit dpi still wins
    await app.close();
  });
});

describe('printer diagnostics and test print (fake Zebra over TCP)', () => {
  it('reports status and sends a test label', async () => {
    const STX = '\x02', ETX = '\x03';
    const hs = `${STX}030,1,0,0100,000,0,0,0,000,0,0,0${ETX}\r\n${STX}000,0,0,0,0,2,6,0,00000000,1,000${ETX}\r\n${STX}1234,0${ETX}\r\n`;
    const got: string[] = [];
    const server = netServer((s) => { s.on('data', (d) => { const t = d.toString('latin1'); got.push(t); if (t.includes('~HS')) s.write(hs); }); });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as { port: number }).port;
    const app = buildServer({ dataDir: tmp() });
    const status = (await post(app, '/api/printers/status', { host: '127.0.0.1', port })).json();
    expect(status.zebra.problems).toEqual(['Out of media']);
    const test = await post(app, '/api/printers/test', { host: '127.0.0.1', port });
    expect(test.statusCode).toBe(200);
    expect(await until(() => got.some((g) => g.includes('^XA')))).toBe(true);
    expect(got.join('')).toContain('OpenLabel test');
    await close(server);
    await app.close();
  });
});

describe('user templates', () => {
  it('saves a label as a template that then appears in the library', async () => {
    const app = buildServer({ dataDir: tmp() });
    const saved = (await post(app, '/api/templates', { document: { ...sampleLabel(), name: 'My Shelf Label' } })).json();
    expect(saved.id).toBe('user:my-shelf-label');
    const list = (await app.inject({ url: '/api/templates', ...local })).json() as { id: string }[];
    expect(list.length).toBeGreaterThanOrEqual(22);
    expect(list.some((t) => t.id === saved.id)).toBe(true);
    const got = (await app.inject({ url: '/api/templates/user:my-shelf-label', ...local })).json();
    expect(got.name).toBe('My Shelf Label');
    await app.close();
  });
});

describe('SQL connections, monitors, write-back, email', () => {
  it('db placeholder translation', () => {
    expect(toPlaceholders('UPDATE t SET a=? WHERE id=?', 'postgres', 2)).toBe('UPDATE t SET a=$1 WHERE id=$2');
    expect(toPlaceholders('UPDATE t SET a=? WHERE id=?', 'mysql', 2)).toBe('UPDATE t SET a=? WHERE id=?');
    expect(() => toPlaceholders('UPDATE t SET a=?', 'postgres', 2)).toThrow(/placeholder/);
  });

  it('refuses unsafe SQL', async () => {
    const dataDir = tmp();
    const c = new Connections({}, dataDir, { db: 'sqlite:t.db' });
    await expect(c.select('db', 'DROP TABLE x')).rejects.toThrow(/must be a SELECT/);
    await expect(c.select('db', 'SELECT 1; DROP TABLE x')).rejects.toThrow(/single SELECT statement/);
    await expect(c.execute('db', 'DROP TABLE x', [])).rejects.toThrow(/INSERT, UPDATE and DELETE/);
    await expect(c.select('missing', 'SELECT 1')).rejects.toThrow(/Unknown database connection/);
    await expect(new Connections({}, dataDir, { bad: 'sqlite:../escape.db' }).select('bad', 'SELECT 1')).rejects.toThrow(/inside the data directory/);
    await c.close();
  });

  it('loads records from SQL, prints new rows via a monitor, writes back and emails', async () => {
    const dataDir = tmp();
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(join(dataDir, 'erp.db'));
    db.exec('CREATE TABLE orders (id INTEGER PRIMARY KEY, sku TEXT, qty INTEGER, printed INTEGER DEFAULT 0)');
    db.exec("INSERT INTO orders (id, sku, qty) VALUES (1, 'OLD-1', 5)");

    const printer = await fakePrinter();
    const smtp = await fakeSmtp();
    const hook: { body: string; headers: IncomingMessage['headers'] }[] = [];
    const web = httpServer((req, res) => { let b = ''; req.on('data', (d) => { b += d; }); req.on('end', () => { hook.push({ body: b, headers: req.headers }); res.end('ok'); }); });
    await new Promise<void>((r) => web.listen(0, '127.0.0.1', r));
    const webPort = (web.address() as { port: number }).port;

    const app = buildServer({ dataDir, connections: { erp: 'sqlite:erp.db' }, mail: { url: smtp.url, from: 'ol@test' }, allowHosts: ['127.0.0.1'], alertEmail: 'ops@test' });
    const doc: LabelDocument = {
      ...sampleLabel(), id: 'orders-label', name: 'Orders', defaults: {},
      page: { ...sampleLabel().page, printer: { nativeText: true } }, // readable text in the job
      data: { kind: 'sql', connection: 'erp', query: 'SELECT id, sku, qty FROM orders WHERE printed = 0' },
      objects: [{ id: 't', type: 'text', x: 1, y: 1, width: 50, height: 8, unit: 'mm', text: 'Order {id} {sku} x{qty}' }],
      automations: [
        { on: 'beforePrint', actions: [{ type: 'set', field: 'qty', value: '{qty}' }, { type: 'require', condition: '{qty} > 0', message: 'Quantity must be positive' }] },
        { on: 'afterPrint', actions: [
          { type: 'sql', connection: 'erp', statement: 'UPDATE orders SET printed = 1 WHERE id = ?', params: ['{id}'] },
          { type: 'webhook', url: `http://127.0.0.1:${webPort}/hook`, body: '{"order":"{id}","labels":"{labels}"}' },
          { type: 'email', to: 'boss@test', subject: 'Printed order {id}', body: 'Order {id} printed on {printer} by {user}' },
          { type: 'webhook', url: 'http://not-allowed.example/hook' },
        ] },
      ],
    };
    await post(app, '/api/documents', { document: doc });

    expect((await app.inject({ url: '/api/connections', ...local })).json()).toEqual([{ name: 'erp', kind: 'sqlite' }]);
    const q = (await post(app, '/api/data/query', { documentId: 'orders-label' })).json();
    expect(q.records).toEqual([{ id: 1, sku: 'OLD-1', qty: 5 }]);

    // Monitor: baseline ignores the existing row, then prints each new one exactly once.
    const target = { transport: 'tcp', host: '127.0.0.1', port: printer.port };
    const started = await post(app, '/api/monitors/start', { id: 'm1', documentId: 'orders-label', keyField: 'id', intervalSec: 3600, target });
    expect(started.statusCode).toBe(200);
    await sleep(300); // start() polls once for the baseline
    expect(printer.received.length).toBe(0);
    db.exec("INSERT INTO orders (id, sku, qty) VALUES (2, 'NEW-2', 3), (3, 'NEW-3', 1)");
    expect((await post(app, '/api/monitors/m1/poll', {})).json().printed).toBe(2);
    expect((await post(app, '/api/monitors/m1/poll', {})).json().printed).toBe(0);
    expect(await until(() => printer.received.length > 0)).toBe(true);
    const zpl = printer.received.join('');
    expect(zpl).toContain('Order 2 NEW-2 x3');
    expect(zpl).toContain('Order 3 NEW-3 x1');
    expect(zpl.match(/\^XA/g)!.length).toBe(2);

    // Write-back ran (rows 2 and 3 are marked printed; row 1 untouched)
    const printed = db.prepare('SELECT id FROM orders WHERE printed = 1 ORDER BY id').all() as { id: number }[];
    expect(printed.map((r) => r.id)).toEqual([2, 3]);

    // Webhook delivered with interpolated body; email delivered; disallowed host reported not fatal
    // both new rows went out as ONE job of 2 labels, so {labels} is 2 for each webhook
    expect(hook.map((h) => JSON.parse(h.body))).toEqual([{ order: '2', labels: '2' }, { order: '3', labels: '2' }]);
    expect(await until(() => smtp.mails.length >= 2)).toBe(true);
    expect(smtp.mails.join('')).toContain('Printed order 2');
    expect(smtp.mails.join('')).toMatch(/printed on 127\.0\.0\.1:\d+ by monitor:m1/);
    const audit = (await app.inject({ url: '/api/audit?limit=200', ...local })).json() as { action: string; detail?: string }[];
    expect(audit.some((e) => e.action === 'automation:failed' && /not-allowed\.example/.test(e.detail ?? ''))).toBe(true);

    // beforePrint `require` blocks a bad record with 422 and nothing is sent
    const sent = printer.received.length;
    const bad = await post(app, '/api/print', { documentId: 'orders-label', records: [{ id: 9, sku: 'X', qty: 0 }], transport: 'tcp', host: '127.0.0.1', port: printer.port });
    expect(bad.statusCode).toBe(422);
    expect(bad.json().error).toBe('Quantity must be positive');
    await sleep(100);
    expect(printer.received.length).toBe(sent);

    // A failing printer triggers the alert email
    const failed = await post(app, '/api/print', { documentId: 'orders-label', records: [{ id: 5, sku: 'Z', qty: 1 }], transport: 'tcp', host: '127.0.0.1', port: 1 });
    expect(failed.statusCode).toBe(502);
    expect(await until(() => smtp.mails.some((m) => m.includes('print failed')))).toBe(true);

    await app.close();
    db.close();
    await Promise.all([close(printer.server), close(smtp.server), close(web)]);
  });
});

describe('server-to-server sync', () => {
  it('pushes, pulls and resolves newest-wins, carrying approval state', async () => {
    const tokens = { t: { role: 'admin' as const, name: 'sync-admin' } };
    const remoteApp = buildServer({ dataDir: tmp(), tokens });
    await remoteApp.listen({ port: 0, host: '127.0.0.1' });
    const url = `http://127.0.0.1:${(remoteApp.server.address() as { port: number }).port}`;

    const local = new DocumentStore(tmp());
    const a: LabelDocument = { ...sampleLabel(), id: 'a', name: 'A local' };
    const b: LabelDocument = { ...sampleLabel(), id: 'b', name: 'B local' };
    local.put(a, { by: 'me' }); local.put(b, { by: 'me' });
    local.transition('a', 'submit', 'me', 'ready');
    local.transition('a', 'approve', 'boss', 'good');

    const r1 = await syncDocuments(local, url, 't', 'push');
    expect(r1.pushed.sort()).toEqual(['a', 'b']);
    expect(r1.errors).toEqual([]);
    const remoteA = (await remoteApp.inject({ url: '/api/documents/a', headers: { authorization: 'Bearer t' }, remoteAddress: '10.0.0.1' })).json();
    expect(remoteA.status).toBe('approved');
    expect(remoteA.signatures.map((s: { by: string }) => s.by)).toEqual(['me', 'boss']);

    // Second push is a no-op
    expect((await syncDocuments(local, url, 't', 'push')).pushed).toEqual([]);

    // Remote edits b later → pull brings it back; local newer doc c pushes only c
    await remoteApp.inject({ method: 'POST', url: '/api/documents', headers: { authorization: 'Bearer t' }, payload: { document: { ...b, name: 'B remote edit' } }, remoteAddress: '10.0.0.1' });
    local.put({ ...sampleLabel(), id: 'c', name: 'C local' }, { by: 'me' });
    const r2 = await syncDocuments(local, url, 't', 'both');
    expect(r2.pulled).toEqual(['b']);
    expect(r2.pushed).toEqual(['c']);
    expect(local.get('b')!.document.name).toBe('B remote edit');

    // Wrong token surfaces an error rather than silently doing nothing
    await expect(syncDocuments(local, url, 'wrong', 'push')).rejects.toThrow(/401/);
    await remoteApp.close();
  });
});

describe('document-level store invariants', () => {
  it('rejects illegal workflow moves without touching state', () => {
    const store = new DocumentStore(tmp());
    store.put({ ...sampleLabel(), id: 'x' });
    expect(() => store.transition('x', 'approve', 'a', 'r')).toThrow(/Cannot approve a document that is draft/);
    expect(store.get('x')!.status).toBe('draft');
    expect(() => store.transition('nope', 'submit', 'a', 'r')).toThrow(/not found/);
  });
  it('keeps at most 25 revisions but a monotonic revision number', () => {
    const store = new DocumentStore(tmp());
    for (let i = 0; i < 30; i++) store.put({ ...sampleLabel(), id: 'y', name: `v${i}` });
    const s = store.get('y')!;
    expect(s.rev).toBe(30);
    expect(s.revisions.length).toBe(25);
    expect(s.document.metadata?.revisions?.length).toBe(30); // embedded log keeps up to 50
  });
  it('ignores stray files in the documents folder', () => {
    const dir = tmp();
    const store = new DocumentStore(dir);
    store.put({ ...sampleLabel(), id: 'z' });
    appendFileSync(join(dir, 'documents', 'junk.json'), '{not json');
    expect(new DocumentStore(dir).list().map((d) => d.id)).toEqual(['z']);
    expect(existsSync(join(dir, 'audit.jsonl'))).toBe(true);
    expect(readdirSync(join(dir, 'documents')).length).toBe(2);
  });
});
