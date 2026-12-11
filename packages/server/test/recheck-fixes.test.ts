/** Regression tests for the full-codebase recheck fixes (server side). */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { sampleLabel } from '@openlabel/core';
import { buildServer } from '../src/index.js';
import { Monitors } from '../src/monitors.js';
import { DocumentStore } from '../src/store.js';

const dirs: string[] = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'ol-srvfix-')); dirs.push(d); return d; };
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

describe('recheck fixes: authorization', () => {
  it('a viewer cannot render finished files but can preview SVG', async () => {
    const app = server();
    const admin = await login(app, 'admin', ADMIN_PW);
    await call(app, admin, 'POST', '/api/documents', { document: { ...sampleLabel(), id: 'rv-doc' } });
    await call(app, admin, 'POST', '/api/users', { username: 'viewr', password: 'viewr-password-1', role: 'viewer' });
    const viewer = await login(app, 'viewr', 'viewr-password-1');
    expect((await call(app, viewer, 'POST', '/api/render', { documentId: 'rv-doc', format: 'zpl' })).statusCode).toBe(403);
    expect((await call(app, viewer, 'POST', '/api/render', { documentId: 'rv-doc', format: 'pdf' })).statusCode).toBe(403);
    expect((await call(app, viewer, 'POST', '/api/render', { documentId: 'rv-doc', format: 'svg' })).statusCode).toBe(200);
    await app.close();
  });

  it('custom templates hide the print-password hash from non-admins', async () => {
    const app = server();
    const admin = await login(app, 'admin', ADMIN_PW);
    const doc = { ...sampleLabel(), id: 'tpl-doc', security: { printPassword: 'scrypt$16384$8$1$FAKE$HASH' } };
    expect((await call(app, admin, 'POST', '/api/templates', { id: 'secret-tpl', document: doc })).statusCode).toBe(200);
    await call(app, admin, 'POST', '/api/users', { username: 'viewr', password: 'viewr-password-1', role: 'viewer' });
    const viewer = await login(app, 'viewr', 'viewr-password-1');
    const asViewer = await call(app, viewer, 'GET', '/api/templates/user:secret-tpl');
    expect(asViewer.body).not.toContain('FAKE$HASH');
    expect(asViewer.body).toContain('stored:hidden');
    expect((await call(app, admin, 'GET', '/api/templates/user:secret-tpl')).body).toContain('FAKE$HASH');
    await app.close();
  });

  it('plugin assets require a session in accounts mode', async () => {
    const app = server();
    const admin = await login(app, 'admin', ADMIN_PW);
    expect((await app.inject({ method: 'GET', url: '/plugin-assets/some.plugin/x.js' })).statusCode).toBe(401);
    expect((await call(app, admin, 'GET', '/plugin-assets/some.plugin/x.js')).statusCode).toBe(404);
    await app.close();
  });

  it('loopback-admin mode refuses cross-origin mutating requests', async () => {
    const app = buildServer({ dataDir: tmp(), auth: false, restart: () => undefined });
    const cross = await app.inject({ method: 'POST', url: '/api/server/restart', payload: {}, headers: { origin: 'https://evil.example', host: '127.0.0.1:3000' } });
    expect(cross.statusCode).toBe(403);
    expect(cross.json()).toMatchObject({ code: 'CSRF' });
    const local = await app.inject({ method: 'POST', url: '/api/server/restart', payload: {} });
    expect(local.statusCode).toBe(200);
    await app.close();
  });

  it('responses carry security headers', async () => {
    const app = server();
    const res = await app.inject({ method: 'GET', url: '/api/auth/config' });
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['referrer-policy']).toBe('no-referrer');
    expect(res.headers['cache-control']).toBe('no-store');
    await app.close();
  });
});

describe('recheck fixes: signup abuse', () => {
  it('invalid signups are validated cheaply and failures count toward the throttle', async () => {
    const app = server();
    let last: Awaited<ReturnType<App['inject']>> | undefined;
    for (let i = 0; i < 11; i++) {
      last = await app.inject({ method: 'POST', url: '/api/auth/signup', payload: { username: `user${String(i).padStart(3, '0')}`, password: 'password-1234', email: 'not-an-email' } });
      if (i < 10) expect(last.statusCode, last.body).toBe(400);
    }
    expect(last!.statusCode).toBe(429);
    await app.close();
  });
});

describe('recheck fixes: counters and private files', () => {
  it('two stores sharing a data dir cannot duplicate serials', () => {
    const dir = tmp();
    const a = new DocumentStore(dir);
    const b = new DocumentStore(dir);
    expect(a.counters.reserve('doc:x', 0, 1, 3)).toBe(0);
    expect(b.counters.reserve('doc:x', 0, 1, 3)).toBe(3);
    expect(a.counters.reserve('doc:x', 0, 1, 1)).toBe(6);
  });

  it('a torn counters file restores from the backup instead of zeroing', () => {
    const dir = tmp();
    const a = new DocumentStore(dir);
    a.counters.reserve('doc:y', 0, 1, 7);
    writeFileSync(join(dir, 'counters.json'), '{torn');
    const b = new DocumentStore(dir);
    expect(b.counters.get('doc:y')).toBe(7);
  });

  it('counters.json.bak/.corrupt are private to file data sources', async () => {
    const dataDir = tmp();
    writeFileSync(join(dataDir, 'counters.json.bak'), '{"doc:x":42}');
    writeFileSync(join(dataDir, 'counters.json.corrupt'), '{"doc:x":42}');
    const app = server(dataDir);
    const admin = await login(app, 'admin', ADMIN_PW);
    for (const path of ['counters.json.bak', 'counters.json.corrupt']) {
      const res = await call(app, admin, 'POST', '/api/data/query', { document: { ...sampleLabel(), id: 'dsx', data: { kind: 'csv', path } } });
      expect(res.statusCode, path).toBe(400);
    }
    await app.close();
  });
});

describe('recheck fixes: monitors', () => {
  it('does not reprint forever past the seen-set limit', async () => {
    const dir = tmp();
    let handled = 0;
    const rows = Array.from({ length: 20_005 }, (_, i) => ({ id: `r${i}` }));
    const monitors = new Monitors(join(dir, 'monitors.json'), async () => rows, async (_c, r) => { handled += r.length; });
    const state = await monitors.start({ id: 'm', documentId: 'd', keyField: 'id', intervalSec: 30, printExisting: true });
    expect(state.printed).toBe(20_005);
    expect(await monitors.poll('m')).toBe(0);
    expect(handled).toBe(20_005);
    await monitors.stopAll();
  });

  it('rows without the key field are surfaced, and an all-missing poll fails', async () => {
    const dir = tmp();
    const monitors = new Monitors(join(dir, 'monitors.json'), async () => [{ sku: 'A' }, { id: '' }, { id: 'K1' }], async () => undefined);
    const state = await monitors.start({ id: 'm', documentId: 'd', keyField: 'id', intervalSec: 30, printExisting: true });
    expect(state.dropped).toBe(2);
    expect(state.lastError).toMatch(/without key field/);
    await monitors.stopAll();

    const monitors2 = new Monitors(join(dir, 'monitors2.json'), async () => [{ sku: 'A' }], async () => undefined);
    const state2 = await monitors2.start({ id: 'm', documentId: 'd', keyField: 'id', intervalSec: 30, printExisting: true });
    expect(state2.printed).toBe(0);
    expect(state2.lastError).toMatch(/no row has key field/);
    await monitors2.stopAll();
  });
});

describe('deep recheck 2: store sharing and sync', () => {
  it('putSynced refuses to roll back a newer local document', async () => {
    const { DocumentStore: DS } = await import('../src/store.js');
    const dir = tmp();
    const store = new DS(dir);
    const v1 = store.put({ ...sampleLabel(), id: 'sync-doc', name: 'V1' });
    const v2 = store.put({ ...sampleLabel(), id: 'sync-doc', name: 'V2' });
    expect(store.putSynced(v1)).toBe(false);
    expect(store.get('sync-doc')?.document.name).toBe('V2');
    expect(store.putSynced(v2)).toBe(false); // equal rev: idempotent no-op
  });
  it('two stores sharing a data dir see and delete each other\'s documents; tombstones merge', async () => {
    const { DocumentStore: DS } = await import('../src/store.js');
    const { readFileSync } = await import('node:fs');
    const dir = tmp();
    const a = new DS(dir);
    const b = new DS(dir);
    a.put({ ...sampleLabel(), id: 'shared-1', name: 'One' });
    a.put({ ...sampleLabel(), id: 'shared-2', name: 'Two' });
    expect(b.list().map((d) => d.id).sort()).toEqual(['shared-1', 'shared-2']);
    expect(b.delete('shared-1')).toBe(true);
    expect(a.delete('shared-2')).toBe(true);
    const tomb = JSON.parse(readFileSync(join(dir, 'deleted.json'), 'utf8')) as Record<string, string>;
    expect(Object.keys(tomb).sort()).toEqual(['shared-1', 'shared-2']);
  });
  it('an external counter reset is honoured on the next reserve', async () => {
    const { DocumentStore: DS } = await import('../src/store.js');
    const { writeFileSync: wf } = await import('node:fs');
    const dir = tmp();
    const store = new DS(dir);
    expect(store.counters.reserve('doc:reset', 0, 1, 15)).toBe(0);
    expect(store.counters.get('doc:reset')).toBe(15);
    wf(join(dir, 'counters.json'), JSON.stringify({ 'doc:reset': 0 }));
    expect(store.counters.reserve('doc:reset', 0, 1, 1)).toBe(0);
  });
});

describe('deep recheck 2: monitors', () => {
  it('a hung poll does not wedge the next generation', async () => {
    const dir = tmp();
    let mode: 'empty' | 'hang' | 'rows' = 'empty';
    let handled = 0;
    const monitors = new Monitors(join(dir, 'monitors.json'),
      async () => mode === 'hang' ? new Promise<Record<string, unknown>[]>(() => undefined) : mode === 'rows' ? [{ id: 'r1' }] : [],
      async () => { handled++; });
    await monitors.start({ id: 'm', documentId: 'd', keyField: 'id', intervalSec: 30, printExisting: true });
    mode = 'hang';
    void monitors.poll('m'); // never settles (until its 120s deadline, unref'd)
    mode = 'rows';
    const state = await monitors.start({ id: 'm', documentId: 'd', keyField: 'id', intervalSec: 30, printExisting: true });
    expect(state.printed).toBe(1);
    expect(handled).toBe(1);
    await monitors.stopAll();
  });
});

describe('deep recheck 2: HTTP hardening', () => {
  it('plugin-assets accepts bearer credentials, not only cookies', async () => {
    const app = buildServer({ dataDir: tmp(), auth: true, adminPassword: ADMIN_PW, tokens: { 'legacy-token-123': 'admin' }, restart: () => undefined });
    expect((await app.inject({ method: 'GET', url: '/plugin-assets/x/y.js' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/plugin-assets/x/y.js', headers: { authorization: 'Bearer legacy-token-123' } })).statusCode).toBe(404);
    const admin = await login(app, 'admin', ADMIN_PW);
    expect((await app.inject({ method: 'GET', url: '/plugin-assets/x/y.js', headers: { authorization: `Bearer ${admin.cookie}` } })).statusCode).toBe(404);
    await app.close();
  });
  it('loopback Origin check canonicalizes default ports and falls back to Referer', async () => {
    const app = buildServer({ dataDir: tmp(), auth: false, restart: () => undefined });
    const same = await app.inject({ method: 'POST', url: '/api/server/restart', payload: {}, headers: { origin: 'https://127.0.0.1', host: '127.0.0.1:443' } });
    expect(same.statusCode).toBe(200); // passed the canonicalized origin check
    const crossRef = await app.inject({ method: 'POST', url: '/api/server/restart', payload: {}, headers: { referer: 'https://evil.example/x', host: '127.0.0.1:3000' } });
    expect(crossRef.statusCode).toBe(403);
    await app.close();
  });
  it('contributions carry an ETag and answer 304', async () => {
    const app = server();
    const admin = await login(app, 'admin', ADMIN_PW);
    const first = await call(app, admin, 'GET', '/api/plugins/contributions');
    expect(first.statusCode).toBe(200);
    const etag = first.headers.etag as string;
    expect(etag).toBeTruthy();
    const second = await app.inject({ method: 'GET', url: '/api/plugins/contributions', headers: { cookie: `openlabel_session=${admin.cookie}`, 'if-none-match': etag } });
    expect(second.statusCode).toBe(304);
    await app.close();
  });
  it('mail refuses multi-recipient and control-character recipients', async () => {
    const { Mailer } = await import('../src/mail.js');
    const mailer = new Mailer({ url: 'smtp://127.0.0.1:9', from: 'a@b.example' });
    await expect(mailer.send({ to: 'a@example.com, evil@attacker.example', subject: 'x', text: 'y' })).rejects.toThrow(/Invalid email recipient/);
    await expect(mailer.send({ to: 'a@example.com\r\nBcc: evil@attacker.example', subject: 'x', text: 'y' })).rejects.toThrow(/Invalid email recipient/);
    await expect(mailer.send({ to: 'a@example.com', subject: 'x\r\nBcc: evil@attacker.example', text: 'y' })).rejects.toThrow(/Invalid email subject/);
  });
});

describe('deep recheck 2: flows', () => {
  it('signup does not crash the pretty logger (anonymous audit user)', async () => {
    const { Logger } = await import('../src/log.js');
    const writes: string[] = [];
    const orig = process.stdout.write.bind(process.stdout);
    (process.stdout as { write: unknown }).write = (s: string) => { writes.push(s); return true; };
    try {
      const log = new Logger({ level: 'debug', console: 'pretty' });
      log.scope('users').info('user-signup', { by: undefined, detail: 'x' });
    } finally { (process.stdout as { write: unknown }).write = orig; }
    expect(writes.join('')).toContain('user-signup');

    const { Logger: L2 } = await import('../src/log.js');
    const app = buildServer({ dataDir: tmp(), auth: true, adminPassword: ADMIN_PW, restart: () => undefined, log: new L2({ level: 'debug', console: 'pretty' }) });
    const res = await app.inject({ method: 'POST', url: '/api/auth/signup', payload: { username: 'newbie1', password: 'password-1234' } });
    expect(res.statusCode, res.body).toBe(201);
    await app.close();
  });

  it('printer test print is exempt from the approval gate', async () => {
    const app = buildServer({ dataDir: tmp(), auth: true, adminPassword: ADMIN_PW, requireApproval: true, restart: () => undefined });
    const admin = await login(app, 'admin', ADMIN_PW);
    const res = await call(app, admin, 'POST', '/api/printers/test', { host: '127.0.0.1', port: 1, transport: 'tcp', format: 'zpl' });
    expect(res.body).not.toMatch(/not approved/);
    await app.close();
  });

  it('a non-admin can print an approved password-protected label with the placeholder hash', async () => {
    const { hashPassword } = await import('@openlabel/core/node');
    const app = buildServer({ dataDir: tmp(), auth: true, adminPassword: ADMIN_PW, requireApproval: true, restart: () => undefined });
    const admin = await login(app, 'admin', ADMIN_PW);
    const doc = { ...sampleLabel(), id: 'pw-flow-doc', security: { printPassword: hashPassword('open sesame') } };
    await call(app, admin, 'POST', '/api/documents', { document: doc });
    await call(app, admin, 'POST', '/api/documents/pw-flow-doc/transition', { action: 'submit', reason: 'go' });
    await call(app, admin, 'POST', '/api/documents/pw-flow-doc/transition', { action: 'approve', reason: 'ok' });
    await call(app, admin, 'POST', '/api/users', { username: 'des1', password: 'des1-password', role: 'designer' });
    const designer = await login(app, 'des1', 'des1-password');
    const fetched = (await call(app, designer, 'GET', '/api/documents/pw-flow-doc')).json().document;
    expect(fetched.security.printPassword).toBe('stored:hidden');
    const printed = await call(app, designer, 'POST', '/api/print', { document: fetched, transport: 'file', path: 'pw-flow.zpl', printPassword: 'open sesame' });
    expect(printed.statusCode, printed.body).toBe(200);
    await app.close();
  });
});
