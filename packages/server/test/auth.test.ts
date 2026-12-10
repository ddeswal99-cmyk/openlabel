import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { sampleLabel } from '@openlabel/core';
import { buildServer } from '../src/index.js';
import { UserStore } from '../src/users.js';

const dirs: string[] = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'ol-auth-')); dirs.push(d); return d; };
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

const ADMIN_PW = 'initial-admin-password';

interface Session { cookie: string; csrf: string; user: { id: string; username: string; role: string } }

function cookieOf(res: { headers: Record<string, unknown> }): string {
  const set = res.headers['set-cookie'];
  const line = Array.isArray(set) ? set.find((c) => String(c).startsWith('openlabel_session=')) : set;
  const m = /openlabel_session=([^;]*)/.exec(String(line ?? ''));
  if (!m) throw new Error(`no session cookie in ${JSON.stringify(line)}`);
  return m[1]!;
}

const server = (extra: Parameters<typeof buildServer>[0] = {}) => buildServer({ dataDir: tmp(), auth: true, adminPassword: ADMIN_PW, ...extra });

async function login(app: ReturnType<typeof buildServer>, username: string, password: string): Promise<Session> {
  const res = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password } });
  expect(res.statusCode, res.body).toBe(200);
  const body = res.json();
  return { cookie: cookieOf(res), csrf: body.csrfToken, user: body.user };
}

const asSession = (s: Session, csrf = true) => ({ cookie: `openlabel_session=${s.cookie}`, ...(csrf ? { 'x-csrf-token': s.csrf } : {}) });

describe('first-run admin seeding', () => {
  it('generates a temporary password, reports it once, and marks must-change', async () => {
    const dir = tmp();
    let reported: { username: string; password: string } | undefined;
    const store = new UserStore(dir, { onAdminCreated: (username, password) => { reported = { username, password }; } });
    expect(reported?.username).toBe('admin');
    expect(reported!.password.length).toBeGreaterThanOrEqual(20);
    const auth = store.authenticate('admin', reported!.password);
    expect(auth.user.role).toBe('admin');
    expect(auth.user.mustChangePassword).toBe(true);
    // Not stored in plaintext anywhere in the file, and the file is owner-only.
    const raw = readFileSync(join(dir, 'users.json'), 'utf8');
    expect(raw).not.toContain(reported!.password);
    if (process.platform !== 'win32') expect(statSync(join(dir, 'users.json')).mode & 0o777).toBe(0o600);
    // A second store over the same dir does not reseed.
    const again = new UserStore(dir, { onAdminCreated: () => { throw new Error('reseeded!'); } });
    expect(again.list()).toHaveLength(1);
  });

  it('an operator-provided first-run password is not must-change', async () => {
    const store = new UserStore(tmp(), { adminPassword: 'chosen-by-operator' });
    expect(store.authenticate('admin', 'chosen-by-operator').user.mustChangePassword).toBe(false);
  });
});

describe('sign-up and sign-in', () => {
  it('requires a session for /api even from loopback, but health and auth config stay public', async () => {
    const app = server();
    expect((await app.inject({ url: '/api/documents' })).statusCode).toBe(401);
    expect((await app.inject({ url: '/api/auth/config' })).json()).toMatchObject({ authEnabled: true, signupMode: 'open' });
    expect((await app.inject({ url: '/health' })).statusCode).toBe(200);
    await app.close();
  });

  it('sign-up creates a viewer with a session; duplicates and weak passwords are refused', async () => {
    const app = server();
    const res = await app.inject({ method: 'POST', url: '/api/auth/signup', payload: { username: 'Sam', password: 'sam-password-1' } });
    expect(res.statusCode).toBe(201);
    expect(res.json().user).toMatchObject({ username: 'sam', role: 'viewer', status: 'active' });
    expect(res.json().user.features.plugins).toBe(false);
    expect(cookieOf(res)).toBeTruthy();
    expect((await app.inject({ method: 'POST', url: '/api/auth/signup', payload: { username: 'sam', password: 'sam-password-1' } })).statusCode).toBe(409);
    expect((await app.inject({ method: 'POST', url: '/api/auth/signup', payload: { username: 'x!', password: 'long-enough-password' } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: '/api/auth/signup', payload: { username: 'pat', password: 'short' } })).statusCode).toBe(400);
    // Cross-origin signup attempts are refused.
    expect((await app.inject({ method: 'POST', url: '/api/auth/signup', payload: { username: 'eve', password: 'eve-password-1' }, headers: { origin: 'https://evil.example' } })).statusCode).toBe(403);
    await app.close();
  });

  it('sign-in failures are generic, and 5 failures lock the account', async () => {
    const app = server();
    const admin = await login(app, 'admin', ADMIN_PW);
    await app.inject({ method: 'POST', url: '/api/users', headers: asSession(admin), payload: { username: 'victim', password: 'victim-password' } });
    const wrongUser = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'nosuch', password: 'whatever-123' } });
    const wrongPass = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'victim', password: 'wrong-password' } });
    expect(wrongUser.statusCode).toBe(401);
    expect(wrongPass.statusCode).toBe(401);
    expect(wrongUser.json().error).toBe(wrongPass.json().error);
    for (let i = 0; i < 4; i++) await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'victim', password: 'wrong-password' } });
    // While locked, wrong guesses still read as a generic 401 (no existence/lock oracle)…
    expect((await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'victim', password: 'wrong-password' } })).statusCode).toBe(401);
    // …and only the correct password learns the account is locked.
    const locked = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'victim', password: 'victim-password' } });
    expect(locked.statusCode).toBe(429);
    await app.close();
  });

  it('cookie mutations need the CSRF token; session Bearer tokens do not', async () => {
    const app = server();
    const admin = await login(app, 'admin', ADMIN_PW);
    const made = await app.inject({ method: 'POST', url: '/api/users', headers: asSession(admin), payload: { username: 'des', password: 'des-password-1', role: 'designer' } });
    expect(made.statusCode).toBe(200);
    const des = await login(app, 'des', 'des-password-1');
    const doc = sampleLabel();
    const noCsrf = await app.inject({ method: 'POST', url: '/api/documents', headers: asSession(des, false), payload: { document: doc } });
    expect(noCsrf.statusCode).toBe(403);
    expect(noCsrf.json().code).toBe('CSRF');
    const withCsrf = await app.inject({ method: 'POST', url: '/api/documents', headers: asSession(des), payload: { document: doc } });
    expect(withCsrf.statusCode).toBe(200);
    const bearer = await app.inject({ method: 'POST', url: '/api/documents', headers: { authorization: `Bearer ${des.cookie}` }, payload: { document: { ...doc, name: 'v2' } } });
    expect(bearer.statusCode).toBe(200);
    await app.close();
  });

  it('logout revokes the session', async () => {
    const app = server();
    const admin = await login(app, 'admin', ADMIN_PW);
    const me = await app.inject({ url: '/api/auth/me', headers: asSession(admin) });
    expect(me.statusCode).toBe(200);
    admin.csrf = me.json().csrfToken; // /me rotates the CSRF token
    await app.inject({ method: 'POST', url: '/api/auth/logout', headers: asSession(admin), payload: {} });
    expect((await app.inject({ url: '/api/auth/me', headers: asSession(admin) })).statusCode).toBe(401);
    await app.close();
  });
});

describe('password changes', () => {
  it('a must-change session can only reach account endpoints until the password changes', async () => {
    const app = server();
    const admin = await login(app, 'admin', ADMIN_PW);
    const made = await app.inject({ method: 'POST', url: '/api/users', headers: asSession(admin), payload: { username: 'temp', password: 'temp-password-1' } });
    const id = made.json().user.id;
    await app.inject({ method: 'POST', url: `/api/users/${id}/reset-password`, headers: asSession(admin), payload: { password: 'reset-password-1' } });
    const temp = await login(app, 'temp', 'reset-password-1');
    expect(temp.user.mustChangePassword ?? (await app.inject({ url: '/api/auth/me', headers: asSession(temp) })).json().user.mustChangePassword).toBeTruthy();
    const blocked = await app.inject({ url: '/api/documents', headers: asSession(temp) });
    expect(blocked.statusCode).toBe(403);
    expect(blocked.json().code).toBe('MUST_CHANGE_PASSWORD');
    const same = await app.inject({ method: 'POST', url: '/api/auth/change-password', headers: asSession(temp), payload: { currentPassword: 'reset-password-1', newPassword: 'reset-password-1' } });
    expect(same.statusCode).toBe(400);
    const changed = await app.inject({ method: 'POST', url: '/api/auth/change-password', headers: asSession(temp), payload: { currentPassword: 'reset-password-1', newPassword: 'my-own-password-2' } });
    expect(changed.statusCode).toBe(200);
    temp.csrf = changed.json().csrfToken;
    expect((await app.inject({ url: '/api/documents', headers: asSession(temp) })).statusCode).toBe(200);
    await app.close();
  });

  it('changing a password ends the user’s other sessions', async () => {
    const app = server();
    const admin = await login(app, 'admin', ADMIN_PW);
    await app.inject({ method: 'POST', url: '/api/users', headers: asSession(admin), payload: { username: 'multi', password: 'multi-password' } });
    const s1 = await login(app, 'multi', 'multi-password');
    const s2 = await login(app, 'multi', 'multi-password');
    const wrong = await app.inject({ method: 'POST', url: '/api/auth/change-password', headers: asSession(s1), payload: { currentPassword: 'nope-nope-nope', newPassword: 'brand-new-password' } });
    expect(wrong.statusCode).toBe(401);
    await app.inject({ method: 'POST', url: '/api/auth/change-password', headers: asSession(s1), payload: { currentPassword: 'multi-password', newPassword: 'brand-new-password' } });
    expect((await app.inject({ url: '/api/auth/me', headers: { authorization: `Bearer ${s2.cookie}` } })).statusCode).toBe(401);
    await app.close();
  });
});

describe('roles, features and administration', () => {
  it('feature switches gate plugins, printing and export server-side', async () => {
    const app = server();
    const admin = await login(app, 'admin', ADMIN_PW);
    const made = await app.inject({ method: 'POST', url: '/api/users', headers: asSession(admin), payload: { username: 'operator1', password: 'op-password-1', role: 'operator', features: { plugins: false, printing: false, export: false } } });
    const op = await login(app, 'operator1', 'op-password-1');
    expect((await app.inject({ url: '/api/plugins', headers: asSession(op) })).json().code).toBe('FEATURE_DISABLED');
    const print = await app.inject({ method: 'POST', url: '/api/print', headers: asSession(op), payload: { document: sampleLabel(), transport: 'file', path: 'x.zpl' } });
    expect(print.statusCode).toBe(403);
    expect(print.json().code).toBe('FEATURE_DISABLED');
    expect((await app.inject({ method: 'POST', url: '/api/render', headers: asSession(op), payload: { document: sampleLabel(), format: 'png' } })).statusCode).toBe(403);
    // SVG preview renders stay available (the canvas preview path).
    expect((await app.inject({ method: 'POST', url: '/api/render', headers: asSession(op), payload: { document: sampleLabel(), format: 'svg' } })).statusCode).toBe(200);
    // Contributions come back empty while plugins are off.
    expect((await app.inject({ url: '/api/plugins/contributions', headers: asSession(op) })).json()).toMatchObject({ objectTypes: [], templates: [] });
    // Admin turns them on; the same session gains access immediately.
    await app.inject({ method: 'PATCH', url: `/api/users/${made.json().user.id}`, headers: asSession(admin), payload: { features: { plugins: true, printing: true, export: true } } });
    expect((await app.inject({ url: '/api/plugins', headers: asSession(op) })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: '/api/print', headers: asSession(op), payload: { document: sampleLabel(), transport: 'file', path: 'x.zpl' } })).statusCode).toBe(200);
    await app.close();
  });

  it('non-admins cannot manage users; disabling kills sessions and blocks sign-in', async () => {
    const app = server();
    const admin = await login(app, 'admin', ADMIN_PW);
    const made = await app.inject({ method: 'POST', url: '/api/users', headers: asSession(admin), payload: { username: 'plain', password: 'plain-password' } });
    const plain = await login(app, 'plain', 'plain-password');
    expect((await app.inject({ url: '/api/users', headers: asSession(plain) })).statusCode).toBe(403);
    await app.inject({ method: 'PATCH', url: `/api/users/${made.json().user.id}`, headers: asSession(admin), payload: { status: 'disabled' } });
    expect((await app.inject({ url: '/api/auth/me', headers: asSession(plain) })).statusCode).toBe(401);
    const denied = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'plain', password: 'plain-password' } });
    expect(denied.statusCode).toBe(403);
    expect(denied.json().code).toBe('ACCOUNT_DISABLED');
    await app.close();
  });

  it('admins cannot lock themselves out: self demote/disable/delete and last-admin demotion refuse', async () => {
    const app = server({ tokens: { svc: 'admin' } });
    const admin = await login(app, 'admin', ADMIN_PW);
    expect((await app.inject({ method: 'PATCH', url: `/api/users/${admin.user.id}`, headers: asSession(admin), payload: { status: 'disabled' } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'PATCH', url: `/api/users/${admin.user.id}`, headers: asSession(admin), payload: { role: 'viewer' } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'DELETE', url: `/api/users/${admin.user.id}`, headers: asSession(admin) })).statusCode).toBe(400);
    // Even via the legacy service token, the last active admin cannot be demoted/deleted.
    const svc = { authorization: 'Bearer svc' };
    const users = (await app.inject({ url: '/api/users', headers: svc })).json().users;
    const onlyAdmin = users.find((u: { role: string }) => u.role === 'admin');
    expect((await app.inject({ method: 'PATCH', url: `/api/users/${onlyAdmin.id}`, headers: svc, payload: { role: 'viewer' } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'DELETE', url: `/api/users/${onlyAdmin.id}`, headers: svc })).statusCode).toBe(400);
    // Legacy token callers keep full access and see a synthetic identity at /api/auth/me.
    expect((await app.inject({ url: '/api/plugins', headers: svc })).statusCode).toBe(200);
    expect((await app.inject({ url: '/api/auth/me', headers: svc })).json().user.legacy).toBe(true);
    await app.close();
  });

  it('signup modes: approval holds sign-in until activated; off refuses sign-up', async () => {
    const app = server();
    const admin = await login(app, 'admin', ADMIN_PW);
    await app.inject({ method: 'POST', url: '/api/users/settings', headers: asSession(admin), payload: { signupMode: 'approval' } });
    const pending = await app.inject({ method: 'POST', url: '/api/auth/signup', payload: { username: 'hopeful', password: 'hopeful-password' } });
    expect(pending.statusCode).toBe(201);
    expect(pending.json()).toMatchObject({ pending: true });
    expect(pending.headers['set-cookie']).toBeUndefined();
    const denied = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'hopeful', password: 'hopeful-password' } });
    expect(denied.json().code).toBe('ACCOUNT_PENDING');
    const users = (await app.inject({ url: '/api/users', headers: asSession(admin) })).json().users;
    const hopeful = users.find((u: { username: string }) => u.username === 'hopeful');
    await app.inject({ method: 'PATCH', url: `/api/users/${hopeful.id}`, headers: asSession(admin), payload: { status: 'active' } });
    await expect(login(app, 'hopeful', 'hopeful-password')).resolves.toBeTruthy();
    await app.inject({ method: 'POST', url: '/api/users/settings', headers: asSession(admin), payload: { signupMode: 'off' } });
    expect((await app.inject({ method: 'POST', url: '/api/auth/signup', payload: { username: 'late', password: 'late-password-1' } })).statusCode).toBe(403);
    await app.close();
  });

  it('a partial features patch merges onto current switches (never resets them to defaults)', async () => {
    const app = server();
    const admin = await login(app, 'admin', ADMIN_PW);
    const made = await app.inject({ method: 'POST', url: '/api/users', headers: asSession(admin), payload: { username: 'partial', password: 'partial-password', role: 'operator', features: { plugins: true, export: false, data: false, library: false } } });
    const id = made.json().user.id;
    const patched = await app.inject({ method: 'PATCH', url: `/api/users/${id}`, headers: asSession(admin), payload: { features: { printing: false } } });
    expect(patched.json().user.features).toEqual({
      plugins: true, printing: false, export: false, data: false, library: false,
      // Untouched switches keep their defaults.
      printNetwork: true, printSystem: true, printFile: true, printDownload: true, pluginInstall: false, pluginInstallUnapproved: false,
    });
    // And the printing gate covers the reprint history list too.
    const partial = await login(app, 'partial', 'partial-password');
    const reprints = await app.inject({ url: '/api/reprints', headers: asSession(partial) });
    expect(reprints.statusCode).toBe(403);
    expect(reprints.json().code).toBe('FEATURE_DISABLED');
    await app.close();
  });

  it('unknown feature keys and bad roles are refused', async () => {
    const app = server();
    const admin = await login(app, 'admin', ADMIN_PW);
    expect((await app.inject({ method: 'POST', url: '/api/users', headers: asSession(admin), payload: { username: 'z', password: 'z-password-1', role: 'superuser' } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: '/api/users', headers: asSession(admin), payload: { username: 'z2', password: 'z-password-1', features: { teleport: true } } })).statusCode).toBe(400);
    await app.close();
  });
});

describe('recheck 5 hardening', () => {
  it('a refused user patch applies nothing (validated before mutation)', async () => {
    const app = server();
    const admin = await login(app, 'admin', ADMIN_PW);
    const made = await app.inject({ method: 'POST', url: '/api/users', headers: asSession(admin), payload: { username: 'atomic', password: 'atomic-password' } });
    const id = made.json().user.id;
    const target = await login(app, 'atomic', 'atomic-password');
    const bad = await app.inject({ method: 'PATCH', url: `/api/users/${id}`, headers: asSession(admin), payload: { status: 'disabled', email: 'not-an-email' } });
    expect(bad.statusCode).toBe(400);
    // Still active, session intact.
    expect((await app.inject({ url: '/api/auth/me', headers: asSession(target) })).json().user.status).toBe('active');
    const bad2 = await app.inject({ method: 'PATCH', url: `/api/users/${id}`, headers: asSession(admin), payload: { role: 'operator', features: { nope: true } } });
    expect(bad2.statusCode).toBe(400);
    expect((await app.inject({ url: '/api/users', headers: asSession(admin) })).json().users.find((u: { id: string }) => u.id === id).role).toBe('viewer');
    await app.close();
  });

  it('admin-created accounts can require a password change at first sign-in', async () => {
    const app = server();
    const admin = await login(app, 'admin', ADMIN_PW);
    const made = await app.inject({ method: 'POST', url: '/api/users', headers: asSession(admin), payload: { username: 'provisioned', password: 'provisioned-password', mustChangePassword: true } });
    expect(made.json().user.mustChangePassword).toBe(true);
    const prov = await login(app, 'provisioned', 'provisioned-password');
    const blocked = await app.inject({ url: '/api/documents', headers: asSession(prov) });
    expect(blocked.json().code).toBe('MUST_CHANGE_PASSWORD');
    await app.close();
  });

  it('printing with allRecords needs the data feature (same as render/query)', async () => {
    const app = server();
    const admin = await login(app, 'admin', ADMIN_PW);
    const made = await app.inject({ method: 'POST', url: '/api/users', headers: asSession(admin), payload: { username: 'printer1', password: 'printer-password', role: 'operator', features: { printing: true, data: false } } });
    const op = await login(app, 'printer1', 'printer-password');
    const doc = { ...sampleLabel(), data: { kind: 'inline' as const, records: [{ sku: 'A' }] } };
    const denied = await app.inject({ method: 'POST', url: '/api/print', headers: asSession(op), payload: { document: doc, allRecords: true, transport: 'file', path: 'gate.zpl' } });
    expect(denied.statusCode).toBe(403);
    expect(denied.json().code).toBe('FEATURE_DISABLED');
    await app.inject({ method: 'PATCH', url: `/api/users/${made.json().user.id}`, headers: asSession(admin), payload: { features: { data: true } } });
    const ok = await app.inject({ method: 'POST', url: '/api/print', headers: asSession(op), payload: { document: doc, allRecords: true, transport: 'file', path: 'gate.zpl' } });
    expect(ok.statusCode).toBe(200);
    await app.close();
  });

  it('the CSRF token is stable across /me calls (multi-tab safe)', async () => {
    const app = server();
    const admin = await login(app, 'admin', ADMIN_PW);
    await app.inject({ method: 'POST', url: '/api/users', headers: asSession(admin), payload: { username: 'tabuser', password: 'tab-password-1', role: 'designer' } });
    const tab = await login(app, 'tabuser', 'tab-password-1');
    const me1 = await app.inject({ url: '/api/auth/me', headers: asSession(tab) });
    const me2 = await app.inject({ url: '/api/auth/me', headers: asSession(tab) });
    expect(me1.json().csrfToken).toBe(tab.csrf);
    expect(me2.json().csrfToken).toBe(tab.csrf);
    // The original token still works for mutations after the /me calls.
    expect((await app.inject({ method: 'POST', url: '/api/documents', headers: asSession(tab), payload: { document: sampleLabel() } })).statusCode).toBe(200);
    await app.close();
  });

  it('sign-up is throttled per IP after 10 successful sign-ups', async () => {
    const app = server();
    for (let i = 0; i < 10; i++) {
      const res = await app.inject({ method: 'POST', url: '/api/auth/signup', payload: { username: `bulkuser${i}`, password: 'bulk-password-1' } });
      expect(res.statusCode).toBe(201);
    }
    const eleventh = await app.inject({ method: 'POST', url: '/api/auth/signup', payload: { username: 'bulkuser10', password: 'bulk-password-1' } });
    expect(eleventh.statusCode).toBe(429);
    await app.close();
  });
});

describe('feature migration', () => {
  it('a legacy qz:true switch migrates to plugins access on load (QZ is a plugin now)', async () => {
    const dir = tmp();
    const { writeFileSync } = await import('node:fs');
    writeFileSync(join(dir, 'users.json'), JSON.stringify({
      version: 1, settings: { signupMode: 'open' }, sessions: [],
      users: [{
        id: 'u1', username: 'legacy', passwordHash: 'scrypt$00$00', role: 'operator', status: 'active',
        features: { plugins: false, printing: true, export: true, data: true, library: true, qz: true },
        mustChangePassword: false, failedAttempts: 0, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
      }],
    }));
    const { UserStore } = await import('../src/users.js');
    const store = new UserStore(dir);
    const legacy = store.list().find((u) => u.username === 'legacy');
    expect(legacy?.features.plugins).toBe(true);
    expect(legacy?.features).not.toHaveProperty('qz');
  });
});

describe('persistence', () => {
  it('accounts survive a restart and sessions keep working', async () => {
    const dir = tmp();
    const first = buildServer({ dataDir: dir, auth: true, adminPassword: ADMIN_PW });
    const admin = await login(first, 'admin', ADMIN_PW);
    const cookie = admin.cookie;
    await first.close();
    expect(existsSync(join(dir, 'users.json'))).toBe(true);
    const second = buildServer({ dataDir: dir, auth: true, adminPassword: ADMIN_PW });
    expect((await second.inject({ url: '/api/auth/me', headers: { cookie: `openlabel_session=${cookie}` } })).statusCode).toBe(200);
    await expect(login(second, 'admin', ADMIN_PW)).resolves.toBeTruthy();
    await second.close();
  });
});
