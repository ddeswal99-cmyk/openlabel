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
