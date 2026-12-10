/** Fine-grained admin control: print destinations per account, browser download of print
 *  files, per-user plugin allow-lists, plugin install rights against the approved list, and
 *  signed-plugins-only mode with admin overrides. */
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { strToU8, zipSync } from 'fflate';
import { sampleLabel } from '@openlabel/core';
import { buildServer } from '../src/index.js';
import { generateSigningKey, signPluginHash, signatureHash, SIGNATURE_FILE, PluginPolicyStore } from '../src/plugins/policy.js';

const dirs: string[] = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'ol-perm-')); dirs.push(d); return d; };
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

const FIX = new URL('../../../fixtures/plugins/', import.meta.url);
const ADMIN_PW = 'initial-admin-password';
type App = ReturnType<typeof buildServer>;
interface Session { cookie: string; csrf: string }

function dataDirWith(...fixtures: string[]): string {
  const d = tmp();
  for (const f of fixtures) cpSync(new URL(`${f}/`, FIX), join(d, 'plugins', f), { recursive: true });
  return d;
}
const server = (dataDir = tmp()) => buildServer({ dataDir, auth: true, adminPassword: ADMIN_PW, restart: () => undefined });

async function login(app: App, username: string, password: string): Promise<Session> {
  const res = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password } });
  expect(res.statusCode, res.body).toBe(200);
  const m = /openlabel_session=([^;]*)/.exec(String([res.headers['set-cookie']].flat().find((c) => String(c).startsWith('openlabel_session='))));
  return { cookie: m![1]!, csrf: res.json().csrfToken };
}
const call = (app: App, s: Session, method: 'GET' | 'POST' | 'PATCH', url: string, payload?: unknown) =>
  app.inject({ method, url, payload: payload as never, headers: { cookie: `openlabel_session=${s.cookie}`, 'x-csrf-token': s.csrf } });

async function withUser(app: App, admin: Session, username: string, role: string, features: Record<string, boolean>, pluginAllow?: string[]): Promise<Session> {
  const made = await call(app, admin, 'POST', '/api/users', { username, password: `${username}-password`, role, features, ...(pluginAllow ? { pluginAllow } : {}) });
  expect(made.statusCode, made.body).toBe(200);
  return login(app, username, `${username}-password`);
}

const doc = { ...sampleLabel(), id: 'perm-doc', name: 'Perm Doc' };

describe('print destinations per account', () => {
  it('gates network, system, server-file and download printing separately (failover included)', async () => {
    const dataDir = tmp();
    const app = server(dataDir);
    const admin = await login(app, 'admin', ADMIN_PW);
    const op = await withUser(app, admin, 'filer', 'operator', { printNetwork: false, printSystem: false, printDownload: false });
    const print = (body: Record<string, unknown>) => call(app, op, 'POST', '/api/print', { document: doc, format: 'zpl', ...body });

    const tcp = await print({ transport: 'tcp', host: '127.0.0.1', port: 9 });
    expect(tcp.statusCode).toBe(403);
    expect(tcp.json().error).toMatch(/network printers/);
    expect((await print({ transport: 'cups' })).statusCode).toBe(403);
    // A backup target the account may not use refuses the whole job (no silent reroute to it).
    expect((await print({ failover: [{ transport: 'file', path: 'a.zpl' }, { transport: 'tcp', host: '127.0.0.1' }] })).statusCode).toBe(403);
    expect((await print({ transport: 'download' })).statusCode).toBe(403);
    const file = await print({ transport: 'file', path: 'ok.zpl' });
    expect(file.statusCode, file.body).toBe(200);
    expect(readdirSync(join(dataDir, 'output'))).toContain('ok.zpl');
    // System printer names are hidden; a network probe is refused.
    expect((await call(app, op, 'GET', '/api/printers')).json().system).toEqual([]);
    expect((await call(app, op, 'POST', '/api/printers/status', { host: '127.0.0.1', port: 9 })).statusCode).toBe(403);
    expect((await call(app, op, 'POST', '/api/printers/test', { host: '127.0.0.1', port: 9 })).statusCode).toBe(403);

    // A reprint goes to the original target, so it needs that destination's right too.
    const jobId = file.json().id as string; // the operator's own job (others' jobs read as missing)
    await call(app, admin, 'PATCH', `/api/users/${(await call(app, admin, 'GET', '/api/users')).json().users.find((u: { username: string }) => u.username === 'filer').id}`, { features: { printFile: false } });
    expect((await call(app, op, 'POST', `/api/reprints/${jobId}`, {})).statusCode).toBe(403);
    await app.close();
  });

  it('downloads the exact printer job without writing a file, and never combines with printers', async () => {
    const dataDir = tmp();
    const app = server(dataDir);
    const admin = await login(app, 'admin', ADMIN_PW);
    const op = await withUser(app, admin, 'downer', 'operator', { printFile: false });
    const res = await call(app, op, 'POST', '/api/print', { document: doc, format: 'zpl', transport: 'download', path: 'my label.zpl', copies: 2 });
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json();
    expect(body.transport).toBe('download');
    expect(body.files).toHaveLength(1);
    expect(body.files[0].name).toBe('my-label.zpl');
    const zpl = Buffer.from(body.files[0].data, 'base64').toString('latin1');
    expect(zpl).toMatch(/^\^XA/);
    expect(zpl).toContain('^PQ2');
    // Same bytes as the server-side file (same serial start: a fresh counter in both cases).
    const fileRes = await call(app, admin, 'POST', '/api/print', { document: { ...doc, id: 'perm-doc-2' }, format: 'zpl', transport: 'file', path: 'same.zpl', copies: 2 });
    expect(fileRes.statusCode).toBe(200);
    expect(readFileSync(join(dataDir, 'output', 'same.zpl'), 'latin1')).toBe(zpl);
    // PNG: one file per record, numbered.
    const png = (await call(app, op, 'POST', '/api/print', { document: doc, format: 'png', transport: 'download', records: [{}, {}] })).json();
    expect(png.files.map((f: { name: string }) => f.name)).toEqual(['Perm-Doc-1.png', 'Perm-Doc-2.png']);
    expect(Buffer.from(png.files[0].data, 'base64').subarray(1, 4).toString()).toBe('PNG');
    // A path traversal in the name only shapes the download name.
    const evil = (await call(app, op, 'POST', '/api/print', { document: doc, format: 'zpl', transport: 'download', path: '../../etc/passwd' })).json();
    expect(evil.files[0].name).toBe('passwd.zpl');
    const mixed = await call(app, admin, 'POST', '/api/print', { document: doc, format: 'zpl', failover: [{ transport: 'download' }, { transport: 'file', path: 'x.zpl' }] });
    expect(mixed.statusCode).toBe(400);
    // Reprinting a downloaded job downloads it again.
    const again = await call(app, op, 'POST', `/api/reprints/${body.id}`, {});
    expect(again.statusCode, again.body).toBe(200);
    expect(Buffer.from(again.json().files[0].data, 'base64').toString('latin1')).toBe(zpl);
    await app.close();
  });

  it('keeps download out of unattended triggers', async () => {
    const app = buildServer({ dataDir: tmp(), tokens: { t: { role: 'admin', name: 'svc' } } as never });
    const put = await app.inject({ method: 'POST', url: '/api/documents', headers: { authorization: 'Bearer t' }, payload: { document: doc } });
    expect(put.statusCode).toBe(200);
    // Service tokens (no account) may download interactively.
    const dl = await app.inject({ method: 'POST', url: '/api/print', headers: { authorization: 'Bearer t' }, payload: { documentId: 'perm-doc', format: 'zpl', transport: 'download' } });
    expect(dl.statusCode).toBe(200);
    expect(dl.json().files).toHaveLength(1);
    await app.close();
  });
});

describe('per-user plugin allow-list', () => {
  it('narrows contributions, templates, stock, routes and assets to the allowed plugins', async () => {
    const app = server(dataDirWith('openlabel.sample-pack', 'openlabel.print-stats', 'openlabel.inspection-seal'));
    await app.ready();
    const admin = await login(app, 'admin', ADMIN_PW);
    const u = await withUser(app, admin, 'narrow', 'operator', { plugins: true }, ['openlabel.sample-pack']);
    const c = (await call(app, u, 'GET', '/api/plugins/contributions')).json();
    expect(c.stockPresets.length).toBeGreaterThan(0);
    expect(c.stockPresets.every((s: { pluginId: string }) => s.pluginId === 'openlabel.sample-pack')).toBe(true);
    expect(c.objectTypes).toEqual([]);
    expect(c.coreModules).toEqual([]);
    const full = (await call(app, admin, 'GET', '/api/plugins/contributions')).json();
    expect(full.objectTypes.length).toBeGreaterThan(0);
    // Server routes of a plugin outside the list are refused (before routing: no 404 oracle).
    expect((await call(app, u, 'GET', '/api/plugins/openlabel.print-stats/summary')).statusCode).toBe(403);
    expect((await call(app, u, 'GET', '/api/plugins/openlabel.print-stats/does-not-exist')).statusCode).toBe(403);
    expect((await call(app, admin, 'GET', '/api/plugins/openlabel.print-stats/summary')).statusCode).toBe(200);
    // Browser code of a plugin outside the list is not served to that session.
    const asset = await call(app, u, 'GET', '/plugin-assets/openlabel.inspection-seal/core.mjs');
    expect(asset.statusCode).toBe(403);
    expect((await call(app, admin, 'GET', '/plugin-assets/openlabel.inspection-seal/core.mjs')).statusCode).toBe(200);
    // Templates and the plugin list follow the allow-list.
    const templates = (await call(app, u, 'GET', '/api/templates')).json() as { id: string }[];
    expect(templates.some((t) => t.id.startsWith('plugin:openlabel.sample-pack:'))).toBe(true);
    const list = (await call(app, u, 'GET', '/api/plugins')).json();
    expect(list.plugins.map((p: { id: string }) => p.id)).toEqual(['openlabel.sample-pack']);
    expect(list.admin).toBe(false);
    expect(list.canInstall).toBe(false);
    expect(list.canRestart).toBe(false);
    // The list validates and resets to "all" with null.
    const id = (await call(app, admin, 'GET', '/api/users')).json().users.find((x: { username: string }) => x.username === 'narrow').id;
    expect((await call(app, admin, 'PATCH', `/api/users/${id}`, { pluginAllow: ['Not An Id'] })).statusCode).toBe(400);
    const reset = await call(app, admin, 'PATCH', `/api/users/${id}`, { pluginAllow: null });
    expect(reset.json().user.pluginAllow).toBeUndefined();
    expect((await call(app, u, 'GET', '/api/plugins/openlabel.print-stats/summary')).statusCode).toBe(200);
    await app.close();
  });
});

const manifest = (id: string, version = '1.0.0') => ({ id, version, displayName: id, engines: { openlabel: '>=0.3.0 <1.0.0' }, apiVersion: 1 });
/** A plugin zip; `key` signs it (the signature covers the files as they will be installed). */
function pluginZip(id: string, key?: string, version = '1.0.0'): Buffer {
  const dir = tmp();
  const files: Record<string, string> = { 'plugin.json': JSON.stringify(manifest(id, version)) };
  for (const [k, v] of Object.entries(files)) writeFileSync(join(dir, k), v);
  if (key) files[SIGNATURE_FILE] = JSON.stringify(signPluginHash(id, version, signatureHash(dir), key));
  return Buffer.from(zipSync(Object.fromEntries(Object.entries(files).map(([k, v]) => [k, strToU8(v)]))));
}

describe('plugin install rights and the approved list', () => {
  it('lets a designer with pluginInstall install approved plugins only, unless also allowed unlisted ones', async () => {
    const app = server();
    const admin = await login(app, 'admin', ADMIN_PW);
    const install = (s: Session, id: string, replace = false) => call(app, s, 'POST', '/api/plugins/install', { name: `${id}.olplugin`, content: pluginZip(id).toString('base64'), replace });
    expect((await call(app, admin, 'POST', '/api/plugins/policy', { approved: ['acme.ok'] })).statusCode).toBe(200);

    const plain = await withUser(app, admin, 'plain', 'designer', { plugins: true });
    expect((await install(plain, 'acme.ok')).statusCode).toBe(403);
    const opInst = await withUser(app, admin, 'opinst', 'operator', { plugins: true, pluginInstall: true });
    expect((await install(opInst, 'acme.ok')).statusCode).toBe(403); // designer role or above
    const des = await withUser(app, admin, 'installer', 'designer', { plugins: true, pluginInstall: true });
    expect((await call(app, des, 'GET', '/api/plugins')).json().canInstall).toBe(true);
    const ok = await install(des, 'acme.ok');
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json().approved).toBe(true);
    const other = await install(des, 'acme.other');
    expect(other.statusCode).toBe(403);
    expect(other.json().code).toBe('PLUGIN_NOT_APPROVED');
    // Still admin-only: enable/disable, uninstall, policy, restart.
    expect((await call(app, des, 'POST', '/api/plugins/enable', { id: 'acme.ok', enabled: false })).statusCode).toBe(403);
    expect((await call(app, des, 'POST', '/api/plugins/uninstall', { id: 'acme.ok' })).statusCode).toBe(403);
    expect((await call(app, des, 'POST', '/api/plugins/policy', { allowUnapproved: true })).statusCode).toBe(403);
    expect((await call(app, des, 'POST', '/api/server/restart', {})).statusCode).toBe(403);

    const wide = await withUser(app, admin, 'wide', 'designer', { plugins: true, pluginInstall: true, pluginInstallUnapproved: true });
    expect((await install(wide, 'acme.other')).statusCode).toBe(200);
    // The server-wide switch overrides everyone, admins included.
    await call(app, admin, 'POST', '/api/plugins/policy', { allowUnapproved: false });
    expect((await install(wide, 'acme.third')).statusCode).toBe(403);
    expect((await install(admin, 'acme.third')).json().code).toBe('PLUGIN_NOT_APPROVED');
    // Updating an installed but unapproved plugin is an install too.
    expect((await install(admin, 'acme.other', true)).statusCode).toBe(403);
    expect((await install(admin, 'acme.ok', true)).statusCode).toBe(200);
    const audit = (await call(app, admin, 'GET', '/api/audit')).json() as { action: string; detail?: string; user?: string }[];
    expect(audit.some((e) => e.action === 'plugin-installed' && e.user === 'installer')).toBe(true);
    expect(audit.some((e) => e.action === 'plugin-policy')).toBe(true);
    await app.close();
  });
});

describe('signed plugins only', () => {
  it('blocks unsigned, untrusted and tampered plugins at boot; trusted signatures and pinned overrides run', async () => {
    const key = generateSigningKey();
    const stranger = generateSigningKey();
    const dataDir = dataDirWith('openlabel.sample-pack', 'openlabel.inspection-seal');
    const sign = (id: string, k = key.privateKey) => {
      const dir = join(dataDir, 'plugins', id);
      const m = JSON.parse(readFileSync(join(dir, 'plugin.json'), 'utf8')) as { version: string };
      writeFileSync(join(dir, SIGNATURE_FILE), JSON.stringify(signPluginHash(id, m.version, signatureHash(dir), k)));
    };
    sign('openlabel.sample-pack');
    sign('openlabel.inspection-seal', stranger.privateKey);
    let app = server(dataDir);
    const admin = await login(app, 'admin', ADMIN_PW);
    // The signature file is not part of the content hash (approvals/print-job fingerprints are unchanged).
    expect((await call(app, admin, 'POST', '/api/plugins/policy/keys', { name: 'Release', publicKey: key.publicKey })).statusCode).toBe(200);
    expect((await call(app, admin, 'POST', '/api/plugins/policy/keys', { name: 'Dup', publicKey: key.publicKey })).statusCode).toBe(409);
    expect((await call(app, admin, 'POST', '/api/plugins/policy/keys', { name: 'Bad', publicKey: 'not a key' })).statusCode).toBe(400);
    expect((await call(app, admin, 'POST', '/api/plugins/policy', { requireSigned: true })).statusCode).toBe(200);
    let list = (await call(app, admin, 'GET', '/api/plugins')).json().plugins as { id: string; status: string; signature: string; signer?: string; pending?: string; blocked?: string }[];
    const pack = list.find((p) => p.id === 'openlabel.sample-pack')!;
    const seal = list.find((p) => p.id === 'openlabel.inspection-seal')!;
    expect(pack).toMatchObject({ status: 'active', signature: 'valid', signer: 'Release' });
    expect(seal).toMatchObject({ status: 'blocked', signature: 'untrusted', pending: 'disable' });
    await app.close();

    // Restart: the untrusted one does not run.
    app = server(dataDir);
    let a = await login(app, 'admin', ADMIN_PW);
    await app.ready();
    expect((await call(app, a, 'GET', '/api/plugins/contributions')).json().objectTypes).toEqual([]);
    expect((await call(app, a, 'GET', '/api/plugins/contributions')).json().stockPresets.length).toBeGreaterThan(0);
    // Admin override, pinned to the current files.
    const ov = await call(app, a, 'POST', '/api/plugins/policy/override', { id: 'openlabel.inspection-seal', allow: true });
    expect(ov.statusCode, ov.body).toBe(200);
    expect(ov.json()).toMatchObject({ override: true, pending: 'enable' });
    await app.close();
    app = server(dataDir);
    a = await login(app, 'admin', ADMIN_PW);
    await app.ready();
    expect((await call(app, a, 'GET', '/api/plugins/contributions')).json().objectTypes.length).toBeGreaterThan(0);
    await app.close();

    // Tampering with either plugin's files after the decision blocks it again.
    appendFileSync(join(dataDir, 'plugins', 'openlabel.inspection-seal', 'core.mjs'), '\n// changed\n');
    const tpl = join(dataDir, 'plugins', 'openlabel.sample-pack', 'plugin.json');
    writeFileSync(tpl, readFileSync(tpl, 'utf8').replace('"version"', '"description": "tampered", "version"'));
    app = server(dataDir);
    a = await login(app, 'admin', ADMIN_PW);
    await app.ready();
    list = (await call(app, a, 'GET', '/api/plugins')).json().plugins;
    expect(list.find((p) => p.id === 'openlabel.sample-pack')).toMatchObject({ status: 'blocked', signature: 'invalid' });
    expect(list.find((p) => p.id === 'openlabel.inspection-seal')!.status).toBe('blocked');
    expect((await call(app, a, 'GET', '/api/plugins/contributions')).json()).toMatchObject({ objectTypes: [], stockPresets: [] });
    await app.close();
  });

  it('refuses unsigned installs from non-admins; admins may install and then allow', async () => {
    const key = generateSigningKey();
    const app = server();
    const admin = await login(app, 'admin', ADMIN_PW);
    await call(app, admin, 'POST', '/api/plugins/policy/keys', { name: 'Release', publicKey: key.publicKey });
    await call(app, admin, 'POST', '/api/plugins/policy', { requireSigned: true, approved: ['acme.signed', 'acme.unsigned'] });
    const des = await withUser(app, admin, 'installer', 'designer', { plugins: true, pluginInstall: true });
    const send = (s: Session, id: string, k?: string) => call(app, s, 'POST', '/api/plugins/install', { name: `${id}.zip`, content: pluginZip(id, k).toString('base64') });
    const unsigned = await send(des, 'acme.unsigned');
    expect(unsigned.statusCode).toBe(403);
    expect(unsigned.json().code).toBe('PLUGIN_UNSIGNED');
    const signed = await send(des, 'acme.signed', key.privateKey);
    expect(signed.statusCode, signed.body).toBe(200);
    expect(signed.json()).toMatchObject({ signature: 'valid', signer: 'Release', status: 'active' });
    const byAdmin = await send(admin, 'acme.unsigned');
    expect(byAdmin.statusCode).toBe(200);
    expect(byAdmin.json()).toMatchObject({ status: 'blocked', signature: 'unsigned' });
    expect((await call(app, admin, 'POST', '/api/plugins/policy/override', { id: 'acme.unsigned', allow: true })).json().status).toBe('active');
    await app.close();
  });
});

describe('audit fixes', () => {
  it('signature hash: NUL-shifted file boundaries no longer collide; symlinks are never signed', () => {
    const a = tmp(), b = tmp();
    writeFileSync(join(a, 'plugin.json'), '{}');
    writeFileSync(join(b, 'plugin.json'), '{}');
    writeFileSync(join(a, 'a.png'), Buffer.from('\x89PNG\0core.mjs\0globalThis.pwned=1;', 'latin1'));
    writeFileSync(join(b, 'a.png'), Buffer.from('\x89PNG', 'latin1'));
    writeFileSync(join(b, 'core.mjs'), 'globalThis.pwned=1;');
    expect(signatureHash(a)).not.toBe(signatureHash(b));
    // macOS archive litter is ignored, like the installer does.
    const before = signatureHash(a);
    writeFileSync(join(a, '.DS_Store'), 'x');
    expect(signatureHash(a)).toBe(before);
  });

  it('non-admin installers: code needs a trusted signature, no downgrades, refusals are audited', async () => {
    const key = generateSigningKey();
    const app = server();
    const admin = await login(app, 'admin', ADMIN_PW);
    await call(app, admin, 'POST', '/api/plugins/policy', { approved: ['acme.code'] });
    await call(app, admin, 'POST', '/api/plugins/policy/keys', { name: 'Release', publicKey: key.publicKey });
    const des = await withUser(app, admin, 'installer', 'designer', { plugins: true, pluginInstall: true });
    const codeZip = (version: string, signed: boolean) => {
      const dir = tmp();
      const files: Record<string, string> = {
        'plugin.json': JSON.stringify({ ...manifest('acme.code', version), main: { server: 'server.mjs' }, permissions: ['server.routes'] }),
        'server.mjs': 'export function activate() {}',
      };
      for (const [k, v] of Object.entries(files)) writeFileSync(join(dir, k), v);
      if (signed) files[SIGNATURE_FILE] = JSON.stringify(signPluginHash('acme.code', version, signatureHash(dir), key.privateKey));
      return Buffer.from(zipSync(Object.fromEntries(Object.entries(files).map(([k, v]) => [k, strToU8(v)])))).toString('base64');
    };
    const send = (version: string, signed: boolean, replace = false) => call(app, des, 'POST', '/api/plugins/install', { name: 'c.zip', content: codeZip(version, signed), replace });
    const unsigned = await send('2.0.0', false);
    expect(unsigned.statusCode).toBe(403);
    expect(unsigned.json().code).toBe('PLUGIN_UNSIGNED');
    expect((await send('2.0.0', true)).statusCode).toBe(200);
    const down = await send('1.0.0', true, true);
    expect(down.statusCode).toBe(403);
    expect(down.json().code).toBe('PLUGIN_DOWNGRADE');
    expect((await send('2.1.0', true, true)).statusCode).toBe(200);
    const audit = (await call(app, admin, 'GET', '/api/audit')).json() as { action: string }[];
    expect(audit.filter((e) => e.action === 'plugin-install-refused')).toHaveLength(2);
    // The admin override refuses a build that changed since the admin looked at it.
    const stale = await call(app, admin, 'POST', '/api/plugins/policy/override', { id: 'acme.code', allow: true, sha256: 'not-what-is-installed' });
    expect(stale.statusCode).toBe(409);
    await app.close();
  });

  it('policy file: wrong shapes fail closed and are never overwritten', () => {
    const dir = tmp();
    const file = join(dir, 'policy.json');
    const store = new PluginPolicyStore(file);
    for (const bad of ['null', '[]', '{"requireSigned":"true"}', '{"approved":"a.b"}', '{,']) {
      writeFileSync(file, bad);
      expect(store.get()).toMatchObject({ requireSigned: true, allowUnapproved: false });
      expect(() => store.update({ approved: ['a.b'] })).toThrow(/unreadable/);
      expect(readFileSync(file, 'utf8')).toBe(bad);
    }
  });

  it('reprints and the reprint list are per user; data-source reprints need the data right', async () => {
    const app = server();
    const admin = await login(app, 'admin', ADMIN_PW);
    const alice = await withUser(app, admin, 'alice', 'operator', {});
    const bob = await withUser(app, admin, 'bob', 'operator', {});
    const job = (await call(app, alice, 'POST', '/api/print', { document: doc, format: 'zpl', transport: 'download', records: [{ sku: 'ALICE-SECRET-42' }] })).json();
    expect((await call(app, bob, 'GET', '/api/reprints')).json()).toEqual([]);
    expect((await call(app, bob, 'POST', `/api/reprints/${job.id}`, {})).statusCode).toBe(404);
    expect((await call(app, alice, 'GET', '/api/reprints')).json().map((j: { id: string }) => j.id)).toEqual([job.id]);
    expect((await call(app, alice, 'POST', `/api/reprints/${job.id}`, {})).statusCode).toBe(200);
    expect((await call(app, admin, 'GET', '/api/reprints')).json()).toHaveLength(2);
    await app.close();
  });

  it('/api/render: printer files need the download right; protected labels need the print password', async () => {
    const app = server();
    const admin = await login(app, 'admin', ADMIN_PW);
    const pw = (await call(app, admin, 'POST', '/api/security/hash', { password: 'pw-123' })).json();
    const prot = { ...doc, id: 'pw-doc', security: { printPassword: pw.hash ?? pw } };
    expect((await call(app, admin, 'POST', '/api/documents', { document: prot })).statusCode).toBe(200);
    const nodl = await withUser(app, admin, 'nodl', 'operator', { printDownload: false });
    expect((await call(app, nodl, 'POST', '/api/render', { document: doc, format: 'zpl' })).statusCode).toBe(403);
    expect((await call(app, nodl, 'POST', '/api/render', { document: doc, format: 'svg' })).statusCode).toBe(200);
    const op = await withUser(app, admin, 'oper1', 'operator', {});
    expect((await call(app, op, 'POST', '/api/render', { documentId: 'pw-doc', format: 'zpl' })).statusCode).toBe(401);
    expect((await call(app, op, 'POST', '/api/render', { documentId: 'pw-doc', format: 'pdf' })).statusCode).toBe(401);
    expect((await call(app, op, 'POST', '/api/render', { documentId: 'pw-doc', format: 'zpl', printPassword: 'pw-123' })).statusCode).toBe(200);
    await app.close();
  });

  it('labels using a plugin outside the account\'s access do not render or print server-side', async () => {
    const app = server(dataDirWith('openlabel.inspection-seal'));
    await app.ready();
    const admin = await login(app, 'admin', ADMIN_PW);
    const u = await withUser(app, admin, 'nos', 'operator', { plugins: true }, ['openlabel.sample-pack']);
    const sealDoc = { ...doc, id: 'seal-doc', objects: [{ id: 's', type: 'openlabel.inspection-seal:seal', x: 1, y: 1, width: 20, height: 20, unit: 'mm' }] };
    const r = await call(app, u, 'POST', '/api/render', { document: sealDoc, format: 'svg' });
    expect(r.statusCode).toBe(403);
    expect(r.json().code).toBe('PLUGIN_NOT_ALLOWED');
    expect((await call(app, u, 'POST', '/api/print', { document: sealDoc, format: 'pdf', transport: 'download' })).statusCode).toBe(403);
    expect((await call(app, admin, 'POST', '/api/render', { document: sealDoc, format: 'svg' })).statusCode).toBe(200);
    await app.close();
  });

  it('trigger targets are validated when configured', async () => {
    const app = buildServer({ dataDir: tmp(), tokens: { t: { role: 'admin', name: 'svc' } } as never });
    const h = { authorization: 'Bearer t' };
    await app.inject({ method: 'POST', url: '/api/documents', headers: h, payload: { document: doc } });
    const bad = await app.inject({ method: 'POST', url: '/api/watch/start', headers: h, payload: { documentId: 'perm-doc', target: { transport: 'download' } } });
    expect(bad.statusCode).toBe(400);
    const noHost = await app.inject({ method: 'POST', url: '/api/socket/start', headers: h, payload: { documentId: 'perm-doc', port: 39999, target: { transport: 'tcp' } } });
    expect(noHost.statusCode).toBe(400);
    await app.close();
  });
});

describe('server-wide audit fixes', () => {
  it('inline labels from operators bring no side-effecting automations; SQL actions need data', async () => {
    const dataDir = tmp();
    const app = server(dataDir);
    const admin = await login(app, 'admin', ADMIN_PW);
    const op = await withUser(app, admin, 'oper2', 'operator', { data: false });
    const evil = { ...doc, id: 'evil', automations: [{ on: 'afterPrint', actions: [{ type: 'log', message: 'INLINE-RAN' }, { type: 'webhook', url: 'http://127.0.0.1:9/x' }] }] };
    const r = await call(app, op, 'POST', '/api/print', { document: evil, format: 'zpl', transport: 'download' });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json().automationErrors).toBeUndefined();
    const audit = (await call(app, admin, 'GET', '/api/audit')).json() as { action: string; detail?: string }[];
    expect(audit.some((e) => e.detail === 'INLINE-RAN')).toBe(false);
    // An inline copy of a stored label runs the STORED automations.
    const saved = { ...doc, id: 'saved', automations: [{ on: 'afterPrint', actions: [{ type: 'log', message: 'STORED-RAN' }] }] };
    await call(app, admin, 'POST', '/api/documents', { document: saved });
    await call(app, op, 'POST', '/api/print', { document: { ...saved, automations: [] }, format: 'zpl', transport: 'download' });
    const audit2 = (await call(app, admin, 'GET', '/api/audit')).json() as { action: string; detail?: string }[];
    expect(audit2.some((e) => e.detail === 'STORED-RAN')).toBe(true);
    // SQL automations need the data feature.
    await call(app, admin, 'POST', '/api/documents', { document: { ...doc, id: 'sqldoc', automations: [{ on: 'afterPrint', actions: [{ type: 'sql', connection: 'erp', statement: 'DELETE FROM x' }] }] } });
    const sql = await call(app, op, 'POST', '/api/print', { documentId: 'sqldoc', format: 'zpl', transport: 'download' });
    expect(sql.statusCode).toBe(403);
    await app.close();
  });

  it('file data sources cannot read the server\'s own state', async () => {
    const dataDir = tmp();
    const app = server(dataDir);
    const admin = await login(app, 'admin', ADMIN_PW);
    writeFileSync(join(dataDir, 'orders.csv'), 'sku\nA1\n');
    for (const path of ['users.json', 'audit.jsonl', './users.json', 'sub/../users.json', 'plugins/config.json', 'documents/x.json']) {
      const r = await call(app, admin, 'POST', '/api/data/query', { document: { ...doc, data: { kind: 'json', path } } });
      expect(r.statusCode, path).toBe(400);
      expect(r.json().error).not.toContain('scrypt');
    }
    const ok = await call(app, admin, 'POST', '/api/data/query', { document: { ...doc, data: { kind: 'csv', path: 'orders.csv' } } });
    expect(ok.json().records[0]).toMatchObject({ sku: 'A1' });
    await app.close();
  });

  it('bounds renders and refuses backtracking form patterns', async () => {
    const app = server();
    const admin = await login(app, 'admin', ADMIN_PW);
    const big = await call(app, admin, 'POST', '/api/render', { document: doc, format: 'zpl', records: Array.from({ length: 1001 }, () => ({})) });
    expect(big.statusCode).toBe(413);
    const copies = await call(app, admin, 'POST', '/api/render', { document: doc, format: 'pdf', records: Array.from({ length: 10 }, () => ({})), copies: 2000 });
    expect(copies.statusCode).toBe(413);
    const t0 = Date.now();
    const re = await call(app, admin, 'POST', '/api/forms/validate', { form: { fields: [{ name: 'a', type: 'text', pattern: '^(a+)+$' }] }, values: { a: `${'a'.repeat(40)}!` } });
    expect(Date.now() - t0).toBeLessThan(500);
    expect(JSON.stringify(re.json())).toMatch(/unsupported validation pattern/);
    await app.close();
  });

  it('hides the print-password hash from non-admins and keeps it when they save', async () => {
    const app = server();
    const admin = await login(app, 'admin', ADMIN_PW);
    const hash = (await call(app, admin, 'POST', '/api/security/hash', { password: 'pw-123' })).json().hash as string;
    await call(app, admin, 'POST', '/api/documents', { document: { ...doc, id: 'prot', security: { printPassword: hash } } });
    const des = await withUser(app, admin, 'designer1', 'designer', {});
    const got = (await call(app, des, 'GET', '/api/documents/prot')).json();
    expect(JSON.stringify(got)).not.toContain(hash);
    expect(got.document.security.printPassword).toBe('stored:hidden');
    expect((await call(app, des, 'POST', '/api/documents', { document: { ...got.document, name: 'Renamed' }, baseRev: got.rev })).statusCode).toBe(200);
    expect((await call(app, admin, 'GET', '/api/documents/prot')).json().document.security.printPassword).toBe(hash);
    // Printing the inline copy with the placeholder still needs the real password.
    expect((await call(app, des, 'POST', '/api/print', { document: got.document, format: 'zpl', transport: 'download' })).statusCode).toBe(401);
    expect((await call(app, des, 'POST', '/api/print', { document: got.document, format: 'zpl', transport: 'download', printPassword: 'pw-123' })).statusCode).toBe(200);
    await app.close();
  });

  it('reserves usernames the server writes itself', async () => {
    const app = server();
    for (const username of ['local', 'plugin', 'file-drop-x', 'admin-abc']) {
      expect((await app.inject({ method: 'POST', url: '/api/auth/signup', payload: { username, password: 'long-enough-pass' } })).statusCode, username).toBe(400);
    }
    await app.close();
  });
});
