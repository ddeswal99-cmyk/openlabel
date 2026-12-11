/** Regression tests from the full recheck: null bodies, role gates, sync, monitors, db, socket trigger, audit tail. */
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { connect, createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, describe, expect, it } from 'vitest';
import { sampleLabel, type LabelDocument } from '@openlabel/core';
import { buildServer, syncDocuments } from '../src/index.js';
import { DocumentStore, type StoredDocument } from '../src/store.js';
import { Monitors } from '../src/monitors.js';
import { Connections, toPlaceholders } from '../src/db.js';

const dirs: string[] = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'openlabel-recheck-')); dirs.push(d); return d; };
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

const TOKENS = { v: { role: 'viewer', name: 'vera' }, o: { role: 'operator', name: 'otto' }, a: { role: 'admin', name: 'ada' }, d: { role: 'designer', name: 'des' } } as const;
const setup = (extra: Record<string, unknown> = {}) => {
  const app = buildServer({ dataDir: tmp(), tokens: TOKENS as never, ...extra });
  const call = (method: 'GET' | 'POST' | 'DELETE', url: string, token = 'a', payload?: unknown, headers?: Record<string, string>) =>
    app.inject({ method, url, payload: payload as never, headers: { authorization: `Bearer ${token}`, ...headers } });
  return { app, call };
};
const storedDoc = (over: Partial<StoredDocument> = {}): StoredDocument => {
  const document = { ...sampleLabel(), id: 'sync-doc' } as LabelDocument;
  return {
    id: 'sync-doc', document, rev: 1, updatedAt: '2026-01-01T00:00:00.000Z', status: 'draft',
    signatures: [], revisions: [], ...over,
  };
};
async function listen(app: ReturnType<typeof buildServer>): Promise<string> {
  await app.listen({ port: 0, host: '127.0.0.1' });
  const port = (app.server.address() as { port: number }).port;
  return `http://127.0.0.1:${port}`;
}
async function freePort(): Promise<number> {
  const srv = createNetServer();
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const port = (srv.address() as { port: number }).port;
  await new Promise<void>((r) => srv.close(() => r()));
  return port;
}

describe('request hardening', () => {
  it('a JSON null body is a clean 400/validation result, not a 500', async () => {
    const s = setup();
    const render = await s.app.inject({ method: 'POST', url: '/api/render', payload: 'null', headers: { 'content-type': 'application/json', authorization: 'Bearer a' } });
    expect(render.statusCode).toBe(400);
    const save = await s.app.inject({ method: 'POST', url: '/api/documents', payload: 'null', headers: { 'content-type': 'application/json', authorization: 'Bearer d' } });
    expect(save.statusCode).toBe(400);
    const validate = await s.app.inject({ method: 'POST', url: '/api/validate', payload: 'null', headers: { 'content-type': 'application/json', authorization: 'Bearer v' } });
    expect(validate.statusCode).toBe(200);
    expect(validate.json()).toMatchObject({ valid: false });
    await s.app.close();
  });
  it('revision history requires admin, like ?full=1', async () => {
    const s = setup();
    const doc = sampleLabel();
    expect((await s.call('POST', '/api/documents', 'd', { document: doc })).statusCode).toBe(200);
    expect((await s.call('GET', `/api/documents/${doc.id}/revisions/0`, 'v')).statusCode).toBe(403);
    expect((await s.call('GET', `/api/documents/${doc.id}/revisions/0`, 'a')).statusCode).toBe(200);
    await s.app.close();
  });
  it('the Bearer scheme is case-insensitive and tolerates extra spaces', async () => {
    const s = setup();
    const lower = await s.app.inject({ method: 'GET', url: '/api/documents', headers: { authorization: 'bearer a' } });
    expect(lower.statusCode).toBe(200);
    const spaced = await s.app.inject({ method: 'GET', url: '/api/documents', headers: { authorization: 'BEARER   a' } });
    expect(spaced.statusCode).toBe(200);
    await s.app.close();
  });
  it('scrypt-backed endpoints require designer, not viewer', async () => {
    const s = setup();
    expect((await s.call('POST', '/api/security/hash', 'v', { password: 'x' })).statusCode).toBe(403);
    expect((await s.call('POST', '/api/security/hash', 'd', { password: 'x' })).statusCode).toBe(200);
    expect((await s.call('POST', '/api/documents/encrypt', 'v', { document: sampleLabel(), password: 'x' })).statusCode).toBe(403);
    await s.app.close();
  });
});

describe('document store', () => {
  it('a workflow transition bumps updatedAt (sync must not roll an approval back)', () => {
    const store = new DocumentStore(tmp());
    const doc = { ...sampleLabel(), id: 'flow-doc' };
    store.put(doc, { by: 'ada', updatedAt: '2026-01-01T00:00:00.000Z' });
    store.transition('flow-doc', 'submit', 'des', 'ready');
    const approved = store.transition('flow-doc', 'approve', 'ada', 'checked');
    expect(approved.updatedAt).toBe(approved.signatures.at(-1)!.at);
    expect(approved.updatedAt > '2026-01-01T00:00:00.000Z').toBe(true);
  });
  it('a non-array metadata.revisions can neither be saved nor synced in to poison later saves', () => {
    const store = new DocumentStore(tmp());
    const doc = { ...sampleLabel(), id: 'poison-doc', metadata: { revisions: 5 } } as never;
    store.put(doc);
    expect((store.get('poison-doc')!.document.metadata?.revisions as unknown[]).length).toBe(1);
    store.put({ ...sampleLabel(), id: 'poison-doc' }); // still works
    expect(() => store.putSynced(storedDoc({ id: 'poison-doc', document: { ...sampleLabel(), id: 'poison-doc', metadata: { revisions: 5 } } as never }))).toThrow(/revisions must be an array/);
  });
  it('duplicate document files: canonical wins in list(), delete removes every copy', async () => {
    const dir = tmp();
    mkdirSync(join(dir, 'documents'), { recursive: true });
    const canonical = storedDoc({ rev: 7 });
    const copy = storedDoc({ rev: 2 });
    writeFileSync(join(dir, 'documents', 'sync-doc.json'), JSON.stringify(canonical));
    writeFileSync(join(dir, 'documents', 'copy.json'), JSON.stringify(copy));
    const store = new DocumentStore(dir);
    expect(store.list().find((d) => d.id === 'sync-doc')?.rev).toBe(7);
    expect(store.get('sync-doc')?.rev).toBe(7);
    expect(store.delete('sync-doc', 'ada')).toBe(true);
    expect(existsSync(join(dir, 'documents', 'copy.json'))).toBe(false);
    expect(new DocumentStore(dir).get('sync-doc')).toBeUndefined();
  });
  it('a torn audit tail is repaired and the chain continues', () => {
    const dir = tmp();
    const first = new DocumentStore(dir);
    first.auditLog().record({ action: 'one' });
    first.auditLog().record({ action: 'two' });
    appendFileSync(join(dir, 'audit.jsonl'), '{"seq":3,"at":"2026-'); // torn, no newline
    const second = new DocumentStore(dir);
    const third = second.auditLog().record({ action: 'three' });
    expect(third.seq).toBe(3);
    expect(second.auditLog().verify()).toEqual({ ok: true, entries: 3 });
    const lines = readFileSync(join(dir, 'audit.jsonl'), 'utf8').trim().split('\n');
    expect(lines).toHaveLength(4); // 2 valid + torn fragment (now its own line) + new entry
    expect(JSON.parse(lines[3]!).seq).toBe(3);
  });
  it('an unwritable audit log does not fail mutations', () => {
    const dir = tmp();
    mkdirSync(join(dir, 'audit.jsonl'));
    const store = new DocumentStore(dir);
    expect(() => store.put({ ...sampleLabel(), id: 'audit-doc' })).not.toThrow();
    expect(store.get('audit-doc')).toBeDefined();
  });
  it('corrupt counter values are quarantined instead of poisoning serials', () => {
    const dir = tmp();
    writeFileSync(join(dir, 'counters.json'), JSON.stringify({ a: 'x', b: 41 }));
    const store = new DocumentStore(dir);
    expect(store.counters.get('a')).toBeUndefined();
    expect(store.counters.reserve('a', 10, 1, 1)).toBe(10);
    expect(store.counters.get('b')).toBe(41);
  });
});

describe('sync', () => {
  it('a local edit during pull is rechecked and never clobbered', async () => {
    const remoteApp = buildServer({ dataDir: tmp(), tokens: TOKENS as never });
    const url = await listen(remoteApp);
    try {
      const seed = storedDoc({ updatedAt: '2026-06-01T00:00:00.000Z' });
      const receive = await remoteApp.inject({ method: 'POST', url: '/api/sync/receive', payload: { stored: seed }, headers: { authorization: 'Bearer a' } });
      expect(receive.statusCode).toBe(200);
      const put = { called: false };
      const fakeStore = {
        list: () => [{ id: 'sync-doc', name: 'Local', updatedAt: '2026-01-01T00:00:00.000Z', rev: 1, status: 'draft', revisions: 1 }],
        // By the time pull gets to this document, a designer saved rev 2 locally.
        get: () => ({ ...seed, rev: 2, updatedAt: '2026-07-01T00:00:00.000Z' }),
        putSynced: () => { put.called = true; },
        listTombstones: () => [] as [string, string][],
      };
      const r = await syncDocuments(fakeStore as never, url, 'a', 'pull');
      expect(put.called).toBe(false);
      expect(r.pulled).toEqual([]);
      expect(r.errors.join()).toMatch(/changed locally during sync/);
    } finally { await remoteApp.close(); }
  });
  it('equal timestamps are tie-broken by rev then status (approved beats draft)', async () => {
    const remoteApp = buildServer({ dataDir: tmp(), tokens: TOKENS as never });
    const url = await listen(remoteApp);
    try {
      const at = '2026-06-01T00:00:00.000Z';
      const approved = storedDoc({ updatedAt: at, rev: 2, status: 'approved', signatures: [{ at, by: 'ada', action: 'approve', reason: 'ok', documentHash: 'h', rev: 2 }] });
      await remoteApp.inject({ method: 'POST', url: '/api/sync/receive', payload: { stored: approved }, headers: { authorization: 'Bearer a' } });
      const local = new DocumentStore(tmp());
      local.putSynced(storedDoc({ updatedAt: at, rev: 2, status: 'draft' }));
      const r = await syncDocuments(local, url, 'a', 'pull');
      expect(r.pulled).toEqual(['sync-doc']);
      expect(local.get('sync-doc')?.status).toBe('approved');
    } finally { await remoteApp.close(); }
  });
  it('deletions propagate: no resurrection on pull, remote copy deleted on push', async () => {
    const remoteApp = buildServer({ dataDir: tmp(), tokens: TOKENS as never });
    const url = await listen(remoteApp);
    try {
      const seed = storedDoc();
      await remoteApp.inject({ method: 'POST', url: '/api/sync/receive', payload: { stored: seed }, headers: { authorization: 'Bearer a' } });
      const local = new DocumentStore(tmp());
      local.putSynced(seed);
      expect(local.delete('sync-doc', 'ada')).toBe(true);
      const pulled = await syncDocuments(local, url, 'a', 'pull');
      expect(pulled.pulled).toEqual([]);
      expect(local.get('sync-doc')).toBeUndefined();
      const pushed = await syncDocuments(local, url, 'a', 'push');
      expect(pushed.pushed).toContain('sync-doc');
      const after = await remoteApp.inject({ method: 'GET', url: '/api/documents/sync-doc', headers: { authorization: 'Bearer a' } });
      expect(after.statusCode).toBe(404);
    } finally { await remoteApp.close(); }
  });
});

describe('monitors', () => {
  it('stopping during a slow poll prevents the print and leaves no zombie timer', async () => {
    const handled: unknown[] = [];
    let release!: (rows: { id: string }[]) => void;
    const m = new Monitors(join(tmp(), 'monitors.json'),
      () => new Promise<{ id: string }[]>((r) => { release = r; }),
      async (_c, rows) => { handled.push(rows); });
    const started = m.start({ id: 'm1', documentId: 'doc', keyField: 'id', intervalSec: 30 });
    expect(m.stop('m1')).toBe(true);
    release([{ id: '1' }]);
    await started;
    expect(handled).toEqual([]);
    expect(m.list()).toEqual([]);
    expect((m as unknown as { timers: Map<string, unknown> }).timers.size).toBe(0);
  });
  it('restarting with a new config mid-poll isolates the generations', async () => {
    const handled: { doc: string; ids: string[] }[] = [];
    const releases: ((rows: { id: string }[]) => void)[] = [];
    const m = new Monitors(join(tmp(), 'monitors.json'),
      () => new Promise<{ id: string }[]>((r) => { releases.push(r); }),
      async (c, rows) => { handled.push({ doc: c.documentId, ids: rows.map((r) => r.id) }); });
    const first = m.start({ id: 'm1', documentId: 'doc-a', keyField: 'id', intervalSec: 30 });
    const second = m.start({ id: 'm1', documentId: 'doc-b', keyField: 'id', intervalSec: 30, printExisting: true });
    // Generations isolate by token, not by mutual exclusion: the new generation polls
    // immediately (a hung old fetch cannot wedge it), and the old fetch's rows are
    // discarded when they eventually arrive.
    releases[0]!([{ id: 'old' }]);
    await new Promise((r) => setTimeout(r, 20));
    expect(handled).toEqual([]);
    releases[1]!([{ id: 'new' }]);
    await second;
    await first;
    expect(handled).toEqual([{ doc: 'doc-b', ids: ['new'] }]);
    m.stopAll();
  });
});

describe('database layer', () => {
  it('placeholders inside dollar-quoted, hashed-comment and nested-comment text are not counted', () => {
    expect(toPlaceholders('UPDATE t SET note = $$why?$$, a = ?', 'postgres', 1)).toContain('$$why?$$');
    expect(toPlaceholders('UPDATE t SET note = $$why?$$, a = ?', 'postgres', 1)).toContain('$1');
    expect(() => toPlaceholders('UPDATE t SET a = ? # why?\n', 'mysql', 1)).not.toThrow();
    expect(toPlaceholders('UPDATE t /* outer /* inner ? */ still ? */ SET a = ?', 'postgres', 1)).toContain('$1');
  });
  it('a semicolon inside a string literal is not a second statement', async () => {
    const dir = tmp();
    const db = new DatabaseSync(join(dir, 't.db'));
    db.exec("CREATE TABLE t (note TEXT); INSERT INTO t VALUES ('a; b');");
    db.close();
    const c = new Connections({}, dir, { local: 'sqlite:t.db' });
    await expect(c.select('local', "SELECT note FROM t WHERE note = 'a; b'")).resolves.toEqual([{ note: 'a; b' }]);
    await c.close();
  });
  it('concurrent first opens share one pool', async () => {
    const dir = tmp();
    const db = new DatabaseSync(join(dir, 't.db'));
    db.exec('CREATE TABLE t (x INTEGER);');
    db.close();
    const c = new Connections({}, dir, { local: 'sqlite:t.db' });
    const open = (c as unknown as { open(n: string): Promise<unknown> }).open.bind(c);
    const [p1, p2] = await Promise.all([open('local'), open('local')]);
    expect(p1).toBe(p2);
    await c.close();
  });
});

describe('socket trigger and webhooks', () => {
  it('the socket trigger answers ERR when the print fails, OK when it prints', async () => {
    const s = setup();
    const doc = sampleLabel();
    await s.call('POST', '/api/documents', 'a', { document: doc });
    const port = await freePort();
    expect((await s.call('POST', '/api/socket/start', 'a', { port, documentId: doc.id, format: 'pdf' })).statusCode).toBe(200);
    const socket = connect({ host: '127.0.0.1', port });
    const reply = (line: string) => new Promise<string>((resolve, reject) => {
      const onData = (d: Buffer) => { if (d.toString().includes('\n')) { socket.off('data', onData); resolve(d.toString()); } };
      socket.on('data', onData);
      socket.write(`${line}\n`);
      setTimeout(() => reject(new Error('timeout waiting for socket reply')), 5000);
    });
    try {
      // A client-supplied documentId is ignored: the configured document is authoritative.
      expect(await reply(JSON.stringify({ documentId: 'missing-doc', records: [{ sku: '1' }] }))).toMatch(/OK/);
      expect(await reply('{not json')).toMatch(/ERR/);
      expect(await reply(JSON.stringify({ records: [{ sku: '1' }] }))).toMatch(/OK/);
    } finally { socket.destroy(); await s.app.close(); }
  });
  it('a webhook redirect is refused instead of following to an unlisted host', async () => {
    const hook = createHttpServer((_req, res) => { res.writeHead(302, { location: 'http://127.0.0.1:9/internal' }); res.end(); });
    await new Promise<void>((r) => hook.listen(0, '127.0.0.1', r));
    try {
      const port = (hook.address() as { port: number }).port;
      const s = setup({ allowHosts: ['127.0.0.1'] });
      const doc = {
        ...sampleLabel(),
        automations: [{ on: 'afterPrint', actions: [{ type: 'webhook', url: `http://127.0.0.1:${port}/hook` }] }],
      };
      // A designer's inline label (operators' inline labels bring no automations of their own).
      const printed = await s.call('POST', '/api/print', 'a', { document: doc, format: 'pdf', transport: 'file', path: 'hook-test.pdf' });
      expect(printed.statusCode).toBe(200);
      expect(printed.json().automationErrors.join()).toMatch(/redirects are not followed/);
      await s.app.close();
    } finally { hook.close(); }
  });
});

describe('recheck regressions 2', () => {
  it('the socket trigger can restart on the same port', async () => {
    const s = setup();
    const doc = sampleLabel();
    await s.call('POST', '/api/documents', 'a', { document: doc });
    const port = await freePort();
    expect((await s.call('POST', '/api/socket/start', 'a', { port, documentId: doc.id, format: 'pdf' })).statusCode).toBe(200);
    expect((await s.call('POST', '/api/socket/start', 'a', { port, documentId: doc.id, format: 'png' })).statusCode).toBe(200);
    await s.app.close();
  });
  it('a truncated GS1 parse is a 400, not a 500', async () => {
    const s = setup();
    const r = await s.call('POST', '/api/gs1/parse', 'v', { data: '01123' });
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toMatch(/Truncated/);
    await s.app.close();
  });
  it('duplicate document files: the newest valid copy wins, corrupt canonicals are quarantined/fallen back', () => {
    const dir = tmp();
    mkdirSync(join(dir, 'documents'), { recursive: true });
    writeFileSync(join(dir, 'documents', 'sync-doc.json'), JSON.stringify(storedDoc({ rev: 2, updatedAt: '2026-01-01T00:00:00.000Z' })));
    writeFileSync(join(dir, 'documents', 'copy.json'), JSON.stringify(storedDoc({ rev: 9, updatedAt: '2026-06-01T00:00:00.000Z' })));
    const store = new DocumentStore(dir);
    expect(store.get('sync-doc')?.rev).toBe(9);
    expect(store.list().find((d) => d.id === 'sync-doc')?.rev).toBe(9);
  });
  it('a corrupt canonical file is quarantined and the valid duplicate takes its place', () => {
    const dir = tmp();
    mkdirSync(join(dir, 'documents'), { recursive: true });
    writeFileSync(join(dir, 'documents', 'sync-doc.json'), 'not json{');
    writeFileSync(join(dir, 'documents', 'copy.json'), JSON.stringify(storedDoc({ rev: 9, updatedAt: '2026-06-01T00:00:00.000Z' })));
    const store = new DocumentStore(dir);
    expect(store.get('sync-doc')?.rev).toBe(9);
    expect(store.list().find((d) => d.id === 'sync-doc')?.rev).toBe(9);
    expect(existsSync(join(dir, 'documents', 'sync-doc.json.corrupt'))).toBe(true);
  });
  it('a document created locally during pull is not overwritten', async () => {
    const remoteApp = buildServer({ dataDir: tmp(), tokens: TOKENS as never });
    const url = await listen(remoteApp);
    try {
      const seed = storedDoc({ updatedAt: '2026-06-01T00:00:00.000Z' });
      await remoteApp.inject({ method: 'POST', url: '/api/sync/receive', payload: { stored: seed }, headers: { authorization: 'Bearer a' } });
      const put = { called: false };
      const fakeStore = {
        list: () => [],
        get: () => seed,
        putSynced: () => { put.called = true; return true; },
        listTombstones: () => [] as [string, string][],
      };
      const r = await syncDocuments(fakeStore as never, url, 'a', 'pull');
      expect(put.called).toBe(false);
      expect(r.errors.join()).toMatch(/created locally during sync/);
    } finally { await remoteApp.close(); }
  });
  it('stopping mid-print still marks the printed rows seen', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const m = new Monitors(join(tmp(), 'monitors.json'),
      async () => [{ id: '1' }],
      async () => { await gate; });
    const started = m.start({ id: 'm1', documentId: 'doc', keyField: 'id', intervalSec: 30, printExisting: true });
    await new Promise((r) => setTimeout(r, 30)); // poll is inside handle()
    expect(m.stop('m1')).toBe(true);
    release();
    await started;
    const seen = (m as unknown as { seen: Map<string, Set<string>> }).seen.get('m1');
    expect(seen?.has('1')).toBe(true);
  });
});

describe('recheck round 3', () => {
  it('read endpoints with operational data require operator', async () => {
    const s = setup();
    for (const url of ['/api/reprints', '/api/printers', '/api/plugins', '/api/stats']) {
      expect((await s.call('GET', url, 'v')).statusCode, url).toBe(403);
      expect((await s.call('GET', url, 'o')).statusCode, url).toBe(200);
    }
    await s.app.close();
  });

  it('/api/render refuses unencodable barcode data for printer formats (400, not a shipped label)', async () => {
    const s = setup();
    const doc = { ...sampleLabel(), objects: [{ id: 'b', type: 'barcode', x: 5, y: 5, width: 40, height: 15, unit: 'mm', symbology: 'ean13', data: 'ABC', name: 'Bc' }] };
    const r = await s.call('POST', '/api/render', 'o', { document: doc, format: 'zpl' });
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toMatch(/cannot encode/);
    await s.app.close();
  });

  it('print refusals are 422 and printer outages stay 502', async () => {
    const s = setup();
    const doc = sampleLabel();
    const refused = await s.call('POST', '/api/print', 'o', { document: doc, format: 'zpl', transport: 'tcp' });
    expect(refused.statusCode).toBe(422);
    expect(refused.json().error).toMatch(/requires a host/);
    const outage = await s.call('POST', '/api/print', 'o', { document: doc, format: 'zpl', transport: 'tcp', host: '127.0.0.1', port: 1 });
    expect(outage.statusCode).toBe(502);
    await s.app.close();
  });

  it('sync receive reports keptDeleted when a tombstone refuses the document', async () => {
    const s = setup();
    const doc = { ...sampleLabel(), id: 'gone-doc' };
    expect((await s.call('POST', '/api/documents', 'd', { document: doc })).statusCode).toBe(200);
    const stored = (await s.call('GET', '/api/documents/gone-doc?full=1', 'a')).json();
    await s.call('DELETE', '/api/documents/gone-doc', 'a');
    const r = await s.call('POST', '/api/sync/receive', 'a', { stored });
    expect(r.json()).toMatchObject({ ok: false, keptDeleted: true });
    await s.app.close();
  });

  it('two stores on one data dir keep one audit chain (CLI + server interleaved)', () => {
    const dir = tmp();
    const server = new DocumentStore(dir);
    const cli = new DocumentStore(dir);
    server.auditLog().record({ action: 'one' });
    cli.auditLog().record({ action: 'two' });
    server.auditLog().record({ action: 'three' });
    cli.auditLog().record({ action: 'four' });
    const fresh = new DocumentStore(dir);
    expect(fresh.auditLog().verify()).toMatchObject({ ok: true, entries: 4 });
    const seqs = fresh.auditLog().list(10).map((e) => e.seq).sort((a, b) => a - b);
    expect(seqs).toEqual([1, 2, 3, 4]);
  });

  it('loopback-admin mode rejects foreign Host headers (DNS rebinding)', async () => {
    const app = buildServer({ dataDir: tmp() });
    const evil = await app.inject({ method: 'GET', url: '/api/documents', headers: { host: 'evil.example' } });
    expect(evil.statusCode).toBe(403);
    const local = await app.inject({ method: 'GET', url: '/api/documents', headers: { host: 'localhost:3100' } });
    expect(local.statusCode).toBe(200);
    await app.close();
  });

  it('refused prints do not burn serial counters; a real print advances them once', async () => {
    const dir = tmp();
    const app = buildServer({ dataDir: dir, tokens: TOKENS as never });
    const call = (method: 'GET' | 'POST' | 'DELETE', url: string, token: string, payload?: unknown) =>
      app.inject({ method, url, payload: payload as never, headers: { authorization: `Bearer ${token}` } });
    const badDoc = { ...sampleLabel(), objects: [{ id: 'b', type: 'barcode', x: 5, y: 5, width: 40, height: 15, unit: 'mm', symbology: 'ean13', data: 'ABC', name: 'Bc' }] };
    const refused = await call('POST', '/api/print', 'o', { document: badDoc, format: 'zpl', transport: 'file', path: 'x.zpl' });
    expect(refused.statusCode).toBe(422);
    const readCounters = () => { try { return JSON.parse(readFileSync(join(dir, 'counters.json'), 'utf8')) as Record<string, number>; } catch { return {}; } };
    expect(readCounters()[`doc:${badDoc.id}`] ?? 0).toBe(0);
    const goodDoc = sampleLabel();
    const good = await call('POST', '/api/print', 'o', { document: goodDoc, format: 'zpl', transport: 'file', path: 'x.zpl' });
    expect(good.statusCode).toBe(200);
    expect(readCounters()[`doc:${goodDoc.id}`] ?? 0).toBeGreaterThan(0);
    await app.close();
  });

  it('monitor configs persist across instances and forget on stop', async () => {
    const file = join(tmp(), 'monitors.json');
    const m1 = new Monitors(file, async () => [], async () => undefined);
    await m1.start({ id: 'm1', documentId: 'd', keyField: 'id', intervalSec: 30 });
    const m2 = new Monitors(file, async () => [], async () => undefined);
    expect(m2.savedConfigs().map((c) => c.id)).toEqual(['m1']);
    m2.stop('m1'); // never started in m2: forget still clears the persisted config
    const m3 = new Monitors(file, async () => [], async () => undefined);
    expect(m3.savedConfigs()).toEqual([]);
    await m1.stopAll();
  });

  it('a misshapen newest duplicate does not hide the older valid copy', () => {
    const dir = tmp();
    const store = new DocumentStore(dir);
    const doc = { ...sampleLabel(), id: 'dup-doc' };
    store.put(doc, {});
    // Plant a newer but document-less copy under a stray filename.
    writeFileSync(join(dir, 'documents', 'dup-doc-stray.json'), JSON.stringify({ id: 'dup-doc', updatedAt: '2999-01-01T00:00:00.000Z', rev: 99, status: 'draft' }));
    const fresh = new DocumentStore(dir);
    expect(fresh.list().map((d) => d.id)).toContain('dup-doc');
    expect(fresh.get('dup-doc')?.document.id).toBe('dup-doc');
  });
});
