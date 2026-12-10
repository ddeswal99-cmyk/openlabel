/** Structured logging: file + viewer, redaction, request ids, admin endpoints, client reports, rotation. */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { sampleLabel } from '@openlabel/core';
import { buildServer } from '../src/index.js';
import { Logger, errorInfo, redact } from '../src/log.js';

const dirs: string[] = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'ol-log-')); dirs.push(d); return d; };
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

const ADMIN_PW = 'initial-admin-password';
type App = ReturnType<typeof buildServer>;
interface Session { cookie: string; csrf: string }
const server = (dataDir = tmp()) => buildServer({ dataDir, auth: true, adminPassword: ADMIN_PW, restart: () => undefined });

async function login(app: App, username: string, password: string): Promise<Session> {
  const res = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password } });
  expect(res.statusCode, res.body).toBe(200);
  const m = /openlabel_session=([^;]*)/.exec(String([res.headers['set-cookie']].flat().find((c) => String(c).startsWith('openlabel_session='))));
  return { cookie: m![1]!, csrf: res.json().csrfToken };
}
const call = (app: App, s: Session, method: 'GET' | 'POST', url: string, payload?: unknown) =>
  app.inject({ method, url, payload: payload as never, headers: { cookie: `openlabel_session=${s.cookie}`, 'x-csrf-token': s.csrf } });
const lines = (dataDir: string) => readFileSync(join(dataDir, 'logs', 'openlabel.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);

describe('server log', () => {
  it('writes a private JSON-lines file with no passwords, session tokens, CSRF values or hashes', async () => {
    const dataDir = tmp();
    const app = server(dataDir);
    await app.ready();
    const admin = await login(app, 'admin', ADMIN_PW);
    await call(app, admin, 'POST', '/api/users', { username: 'alice', password: 'alice-secret-pw-1', role: 'designer' });
    await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'alice', password: 'wrong-password-zz' } });
    await login(app, 'alice', 'alice-secret-pw-1');
    await call(app, admin, 'POST', '/api/print', { document: { ...sampleLabel(), id: 'lg', printPassword: 'print-pw-secret' }, format: 'zpl', transport: 'file', path: 'x.zpl', printPassword: 'print-pw-secret' });
    await app.close();

    const file = join(dataDir, 'logs', 'openlabel.log');
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600);
    const text = readFileSync(file, 'utf8');
    for (const secret of [ADMIN_PW, 'alice-secret-pw-1', 'wrong-password-zz', 'print-pw-secret', admin.cookie, admin.csrf, 'scrypt$']) {
      expect(text, secret).not.toContain(secret);
    }
    const entries = lines(dataDir);
    expect(entries.find((e) => e.msg === 'server ready')).toMatchObject({ level: 'info', scope: 'server' });
    expect(entries.find((e) => e.msg === 'sign-in failed')).toMatchObject({ username: 'alice', status: 401 });
    expect(entries.find((e) => e.msg === 'signed in' && e.username === 'alice')).toBeTruthy();
    expect(entries.find((e) => e.msg === 'user-created')).toMatchObject({ scope: 'users', by: 'admin' });
    expect(entries.find((e) => e.msg === 'server stopped')).toBeTruthy();
    expect(entries.some((e) => e.level === 'trace')).toBe(false); // default level is debug
  });

  it('tags each request with an id (header + log line) and the signed-in user', async () => {
    const dataDir = tmp();
    const app = server(dataDir);
    const admin = await login(app, 'admin', ADMIN_PW);
    const res = await call(app, admin, 'GET', '/api/documents');
    const id = res.headers['x-request-id'];
    expect(id).toMatch(/^[0-9a-f]{10}$/);
    const r = await call(app, admin, 'GET', `/api/logs?scope=http&q=${id}`);
    expect(r.json().entries[0]).toMatchObject({ scope: 'http', msg: 'GET /api/documents 200', reqId: id, user: 'admin', level: 'debug' });
    await app.close();
  });

  it('logs print jobs with per-target attempts', async () => {
    const dataDir = tmp();
    const app = server(dataDir);
    const admin = await login(app, 'admin', ADMIN_PW);
    const res = await call(app, admin, 'POST', '/api/print', { document: { ...sampleLabel(), id: 'lp' }, format: 'zpl', failover: [{ transport: 'tcp', host: '127.0.0.1', port: 1 }, { transport: 'file', path: 'job.zpl' }] });
    expect(res.statusCode, res.body).toBe(200);
    const entries = (await call(app, admin, 'GET', '/api/logs?scope=print&limit=50')).json().entries as Record<string, unknown>[];
    const msgs = entries.map((e) => e.msg).reverse();
    expect(msgs).toEqual(['print requested', 'target failed', 'sent to target', 'printed']);
    expect(entries.find((e) => e.msg === 'target failed')).toMatchObject({ level: 'warn', transport: 'tcp', target: '127.0.0.1:1', documentId: 'lp', user: 'admin' });
    expect(entries.find((e) => e.msg === 'printed')).toMatchObject({ level: 'info', labels: 1 });
    await app.close();
  });

  it('viewer, download and level change are admin-only; level change applies and is audited', async () => {
    const dataDir = tmp();
    const app = server(dataDir);
    const admin = await login(app, 'admin', ADMIN_PW);
    await call(app, admin, 'POST', '/api/users', { username: 'oper', password: 'oper-password-1', role: 'operator' });
    const op = await login(app, 'oper', 'oper-password-1');
    expect((await call(app, op, 'GET', '/api/logs')).statusCode).toBe(403);
    expect((await call(app, op, 'GET', '/api/logs/download')).statusCode).toBe(403);
    expect((await call(app, op, 'POST', '/api/logs/level', { level: 'trace' })).statusCode).toBe(403);
    expect((await call(app, admin, 'POST', '/api/logs/level', { level: 'loud' })).statusCode).toBe(400);
    expect((await call(app, admin, 'GET', '/api/logs?level=loud')).statusCode).toBe(400);

    const view = (await call(app, admin, 'GET', '/api/logs')).json();
    expect(view.level).toBe('debug');
    expect(view.file).toBe(join(dataDir, 'logs', 'openlabel.log'));
    expect((await call(app, admin, 'POST', '/api/logs/level', { level: 'warn' })).json()).toEqual({ level: 'warn' });
    await call(app, admin, 'GET', '/api/documents');
    const after = (await call(app, admin, 'GET', '/api/logs?limit=5')).json();
    expect(after.level).toBe('warn');
    expect(after.entries[0]).toMatchObject({ msg: 'log level changed', from: 'debug', to: 'warn', by: 'admin' }); // the debug request line was not kept
    const audit = (await call(app, admin, 'GET', '/api/audit')).json() as { action: string; detail?: string }[];
    expect(audit.find((a) => a.action === 'log-level')?.detail).toBe('debug → warn');

    const dl = await call(app, admin, 'GET', '/api/logs/download');
    expect(dl.statusCode).toBe(200);
    expect(dl.headers['content-disposition']).toMatch(/attachment/);
    expect(dl.body).toContain('"msg":"server ready"');
    // Errors filter: only error entries come back.
    expect(((await call(app, admin, 'GET', '/api/logs?level=error')).json().entries as { level: string }[]).every((e) => e.level === 'error')).toBe(true);
    await app.close();
  });

  it('the logs directory is not readable through a file data source', async () => {
    const dataDir = tmp();
    const app = server(dataDir);
    const admin = await login(app, 'admin', ADMIN_PW);
    const res = await call(app, admin, 'POST', '/api/data/query', { document: { ...sampleLabel(), id: 'ds', data: { kind: 'csv', path: 'logs/openlabel.log' } } });
    expect(res.statusCode).toBe(400);
    expect(res.body).not.toContain('server ready');
    await app.close();
  });

  it('a custom log directory inside the data dir is private too', async () => {
    const dataDir = tmp();
    const log = new Logger({ dir: join(dataDir, 'mylogs') });
    const app = buildServer({ dataDir, auth: true, adminPassword: ADMIN_PW, restart: () => undefined, log });
    const admin = await login(app, 'admin', ADMIN_PW);
    const res = await call(app, admin, 'POST', '/api/data/query', { document: { ...sampleLabel(), id: 'ds2', data: { kind: 'csv', path: 'mylogs/openlabel.log' } } });
    expect(res.statusCode).toBe(400);
    await app.close();
    log.close();
  });

  it('caps what unauthenticated callers can write (a flood cannot rotate the log away)', async () => {
    const dataDir = tmp();
    const app = server(dataDir);
    for (let i = 0; i < 200; i++) await app.inject({ method: 'GET', url: '/api/documents' });
    const admin = await login(app, 'admin', ADMIN_PW);
    const entries = (await call(app, admin, 'GET', '/api/logs?limit=2000')).json().entries as Record<string, unknown>[];
    const anon = entries.filter((e) => e.msg === 'unauthenticated API request' || e.msg === 'GET /api/documents 401');
    expect(anon.length).toBeLessThanOrEqual(120);
    expect(entries.some((e) => String(e.msg).startsWith('too many log lines from an unauthenticated address'))).toBe(true);
    await app.close();
  });

  it('accepts browser reports from signed-in users only, rate-limited, without letting them fake fields', async () => {
    const dataDir = tmp();
    const app = server(dataDir);
    expect((await app.inject({ method: 'POST', url: '/api/logs/client', payload: { entries: [] } })).statusCode).toBe(401);
    const admin = await login(app, 'admin', ADMIN_PW);
    await call(app, admin, 'POST', '/api/users', { username: 'viewr', password: 'viewr-password-1', role: 'viewer' });
    const v = await login(app, 'viewr', 'viewr-password-1');
    const ok = await call(app, v, 'POST', '/api/logs/client', { entries: [
      { level: 'error', msg: 'boom\n\u001b[31mFAKE', data: { password: 'pw-in-client', level: 'trace' }, url: '/x', t: '2026-01-01T00:00:00Z' },
      { level: 'trace', msg: 'downgraded' }, 'junk',
    ] });
    expect(ok.json()).toEqual({ accepted: 2 });
    expect((await call(app, v, 'POST', '/api/logs/client', { entries: 'x' })).statusCode).toBe(400);
    const web = (await call(app, admin, 'GET', '/api/logs?scope=web')).json().entries as Record<string, unknown>[];
    const boom = web.find((e) => String(e.msg).startsWith('boom'))!;
    expect(boom).toMatchObject({ level: 'error', user: 'viewr', page: '/x', data: { password: '[redacted]', level: 'trace' } });
    expect(web.find((e) => e.msg === 'downgraded')).toMatchObject({ level: 'info' });
    // 30 posts a minute per user, then throttled (not an error).
    let last: Record<string, unknown> = {};
    for (let i = 0; i < 30; i++) last = (await call(app, v, 'POST', '/api/logs/client', { entries: [{ level: 'warn', msg: `n${i}` }] })).json();
    expect(last).toEqual({ accepted: 0, throttled: true });
    await app.close();
  });

  it('caps each browser entry and the bytes per minute', async () => {
    const dataDir = tmp();
    const app = server(dataDir);
    const admin = await login(app, 'admin', ADMIN_PW);
    const big = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`k${i}`, Array.from({ length: 19 }, () => 'y'.repeat(100))]));
    expect((await call(app, admin, 'POST', '/api/logs/client', { entries: [{ level: 'warn', msg: 'big', data: big }] })).json()).toEqual({ accepted: 1 });
    const e = ((await call(app, admin, 'GET', '/api/logs?scope=web')).json().entries as Record<string, { truncated?: string; bytes?: number }>[])[0]!;
    expect(e.data!.truncated!.length).toBeLessThan(4100);
    // About 16 such posts fill the 64KB-per-minute budget.
    let throttled = false;
    for (let i = 0; i < 25 && !throttled; i++) throttled = !!(await call(app, admin, 'POST', '/api/logs/client', { entries: [{ level: 'warn', msg: 'big', data: big }] })).json().throttled;
    expect(throttled).toBe(true);
    await app.close();
  });
});

describe('Logger', () => {
  it('rotates at maxBytes and keeps N files', () => {
    const dir = tmp();
    const log = new Logger({ dir, maxBytes: 2000, files: 2 });
    for (let i = 0; i < 200; i++) log.write('info', 't', `line ${i} ${'x'.repeat(50)}`);
    log.close();
    expect(existsSync(join(dir, 'openlabel.log.1'))).toBe(true);
    expect(existsSync(join(dir, 'openlabel.log.2'))).toBe(true);
    expect(existsSync(join(dir, 'openlabel.log.3'))).toBe(false);
    expect(statSync(join(dir, 'openlabel.log')).size).toBeLessThan(2200);
    expect(readFileSync(join(dir, 'openlabel.log'), 'utf8')).toContain('line 199');
  });

  it('backs off after a failed rotation instead of retrying on every line', () => {
    const dir = tmp();
    mkdirSync(join(dir, 'openlabel.log.1')); // rmSync(.1) fails: it is a directory
    writeFileSync(join(dir, 'openlabel.log.1', 'x'), 'x');
    const errs: string[] = [];
    const orig = process.stderr.write.bind(process.stderr);
    (process.stderr as { write: unknown }).write = (s: string) => { errs.push(s); return true; };
    try {
      const log = new Logger({ dir, maxBytes: 1000, files: 1 });
      for (let i = 0; i < 100; i++) log.write('info', 't', `line ${i} ${'x'.repeat(40)}`);
      log.close();
    } finally { (process.stderr as { write: unknown }).write = orig; }
    const attempts = errs.filter((s) => s.includes('log rotation failed')).length;
    expect(attempts).toBeGreaterThan(0);
    expect(attempts).toBeLessThan(20); // ~10KB written / 1000 bytes per retry window, not one per line (100)
  });

  it('downloads the tail by bytes, starting at a whole line', () => {
    const dir = tmp();
    const log = new Logger({ dir, maxBytes: 1e9 });
    for (let i = 0; i < 100; i++) log.write('info', 't', `ünïcödé ${i}`);
    const tail = log.fileText(1000);
    log.close();
    expect(Buffer.byteLength(tail)).toBeLessThanOrEqual(1000);
    for (const l of tail.trim().split('\n')) expect(() => JSON.parse(l)).not.toThrow();
    expect(tail).toContain('ünïcödé 99');
  });

  it('data cannot overwrite level/scope/msg/seq/t', () => {
    const log = new Logger({ level: 'info' });
    log.write('info', 'a', 'real', { level: 'error', scope: 'fake', msg: 'fake', seq: -1, t: 'x' });
    const [e] = log.recent();
    expect(e).toMatchObject({ level: 'info', scope: 'a', msg: 'real', data_level: 'error', data_scope: 'fake', data_msg: 'fake' });
    expect(e!.seq).toBe(1);
  });

  it('redacts secret keys, bearer tokens, private keys and scrypt hashes anywhere', () => {
    const out = JSON.stringify(redact({
      password: 'p', nested: { Authorization: 'Bearer abc', note: 'header was Bearer tok.en-123' },
      hash: 'scrypt$16384$8$1$salt$hash', key: '-----BEGIN PRIVATE KEY-----\nMII\n-----END PRIVATE KEY-----', buf: Buffer.from('hello'),
    }));
    for (const s of ['"p"', 'abc', 'tok.en-123', 'salt$hash', 'MII', 'hello']) expect(out).not.toContain(s);
    const url = String(redact('REST source https://bob:hunter2@api.example.com/x?api_key=K123&page=2 failed'));
    expect(url).toBe('REST source https://[redacted]@api.example.com/x?api_key=[redacted]&page=2 failed');
    expect(out).toContain('[5 bytes]');
  });

  it('keeps error messages out of stack lines', () => {
    const info = errorInfo(new Error('bad path x\n12:00:00.000 ERROR [auth] forged'));
    expect(String(info.stack)).not.toContain('forged');
    expect(String(info.stack)).toMatch(/^\s+at /);
  });

  it('escapes control characters on the pretty console', () => {
    const writes: string[] = [];
    const orig = process.stdout.write.bind(process.stdout);
    (process.stdout as { write: unknown }).write = (s: string) => { writes.push(s); return true; };
    try { new Logger({ console: 'pretty' }).write('info', 'web', 'a\nFAKE \u001b[31m', { k: 'v\u001b' }); }
    finally { (process.stdout as { write: unknown }).write = orig; }
    expect(writes.join('')).not.toMatch(/\u001b|\nFAKE/);
    expect(writes.join('')).toContain('a\\u000aFAKE \\u001b[31m');
  });
});
