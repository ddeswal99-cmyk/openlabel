/** Phase 1 plugins: declarative packs installed through the API, applied on (in-process) restart. */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { strToU8, zipSync } from 'fflate';
import { sampleLabel } from '@openlabel/core';
import { buildServer, startServer } from '../src/index.js';

const dirs: string[] = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'openlabel-plugins-')); dirs.push(d); return d; };
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

const local = { remoteAddress: '127.0.0.1' };
const manifest = (over: Record<string, unknown> = {}) => ({
  id: 'acme.pack', version: '1.0.0', displayName: 'Acme Pack', engines: { openlabel: '>=0.3.0 <1.0.0' }, apiVersion: 1,
  contributes: {
    stockPresets: [{ id: 'roll-58x40', group: 'Thermal roll', label: 'Acme 58 × 40 mm', width: 58, height: 40, margin: { top: 0, right: 1.3, bottom: 0, left: 1.3 } }],
    templates: [{ id: 'shipping', name: 'Acme shipping', file: 'templates/shipping.json' }],
    phrases: [{ id: 'hi', lang: 'hi', label: 'हिन्दी', strings: { Print: 'प्रिंट' } }],
    themes: [{ id: 'forest', label: 'Forest', base: 'light', colors: { '--accent': '#1b7f3b', '--accent-2': 'rgb(20, 100, 50)' } }],
  },
  ...over,
});
const zip = (files: Record<string, unknown>, wrap = '') => Buffer.from(zipSync(Object.fromEntries(
  Object.entries(files).map(([k, v]) => [`${wrap}${k}`, strToU8(typeof v === 'string' ? v : JSON.stringify(v))]),
)));
const packZip = (over: Record<string, unknown> = {}, wrap = '') => zip({ 'plugin.json': manifest(over), 'templates/shipping.json': { ...sampleLabel(), name: 'Shipping' } }, wrap);

function server(dataDir = tmp(), extra: Record<string, unknown> = {}) {
  let restarts = 0;
  const app = buildServer({ dataDir, restart: () => { restarts++; }, ...extra });
  const call = (method: 'GET' | 'POST', url: string, payload?: unknown) => app.inject({ method, url, payload: payload as never, ...local });
  const install = (bytes: Buffer, name = 'acme.olplugin', replace?: boolean) => call('POST', '/api/plugins/install', { name, content: bytes.toString('base64'), replace });
  return { app, call, install, dataDir, restarts: () => restarts };
}

describe('plugins: install → restart → contributions', () => {
  it('installs a zip, marks it pending, and applies it only after a restart', async () => {
    const s = server();
    const res = await s.install(packZip(), 'acme.zip');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ id: 'acme.pack', version: '1.0.0', status: 'active', pending: 'install', contributes: ['1 stock preset', '1 template', '1 translation', '1 theme'] });
    const list = (await s.call('GET', '/api/plugins')).json();
    expect(list).toMatchObject({ restartRequired: true, canRestart: true, safeMode: false });
    // Not applied to the running server yet.
    expect((await s.call('GET', '/api/stock')).json().some((p: { id: string }) => p.id === 'acme.pack:roll-58x40')).toBe(false);
    await s.app.close();

    // "Restart": a fresh server on the same data directory loads the snapshot.
    const s2 = server(s.dataDir);
    expect((await s2.call('GET', '/api/plugins')).json()).toMatchObject({ restartRequired: false, plugins: [{ id: 'acme.pack', status: 'active' }] });
    const stock = (await s2.call('GET', '/api/stock')).json() as { id: string; pluginId?: string; margin?: unknown }[];
    expect(stock.find((p) => p.id === 'acme.pack:roll-58x40')).toMatchObject({ pluginId: 'acme.pack', width: 58, margin: { left: 1.3 } });
    expect(stock.length).toBeGreaterThan(10); // built-ins kept
    const templates = (await s2.call('GET', '/api/templates')).json() as { id: string }[];
    expect(templates.map((t) => t.id)).toContain('plugin:acme.pack:shipping');
    const doc = (await s2.call('GET', `/api/templates/${encodeURIComponent('plugin:acme.pack:shipping')}`)).json();
    expect(doc.name).toBe('Shipping');
    const contrib = (await s2.call('GET', '/api/plugins/contributions')).json();
    expect(contrib.phrases[0]).toMatchObject({ lang: 'hi', strings: { Print: 'प्रिंट' } });
    expect(contrib.themes[0]).toMatchObject({ id: 'acme.pack:forest', base: 'light', colors: { '--accent': '#1b7f3b' } });
    await s2.app.close();
  });

  it('the shipped example pack (fixtures/plugins/openlabel.sample-pack) installs and loads', async () => {
    const root = new URL('../../../fixtures/plugins/openlabel.sample-pack/', import.meta.url);
    const files = ['plugin.json', 'templates/carton.json'];
    const bytes = Buffer.from(zipSync(Object.fromEntries(files.map((f) => [f, new Uint8Array(readFileSync(new URL(f, root)))]))));
    const s = server();
    const r = await s.install(bytes, 'sample-pack.zip');
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toMatchObject({ id: 'openlabel.sample-pack', errors: [], warnings: [] });
    await s.app.close();
    const s2 = server(s.dataDir);
    const doc = (await s2.call('GET', `/api/templates/${encodeURIComponent('plugin:openlabel.sample-pack:carton')}`)).json();
    expect(doc.objects.map((o: { id: string }) => o.id)).toEqual(['sku', 'qty', 'bc']);
    const render = await s2.call('POST', '/api/render', { document: doc, format: 'tspl' });
    expect(render.statusCode).toBe(200);
  });

  it('accepts archives wrapped in one folder and a bare plugin.json with an inline template', async () => {
    const s = server();
    expect((await s.install(packZip({}, 'acme-pack/'))).statusCode).toBe(200);
    const inline = manifest({ id: 'acme.solo', displayName: 'Solo', contributes: { templates: [{ id: 't', name: 'Inline', document: sampleLabel() }] } });
    const r = await s.install(Buffer.from(JSON.stringify(inline)), 'plugin.json');
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toMatchObject({ id: 'acme.solo', contributes: ['1 template'] });
  });

  it('asks before replacing, then updates in place', async () => {
    const s = server();
    await s.install(packZip());
    await s.app.close();
    const s2 = server(s.dataDir);
    const again = await s2.install(packZip({ version: '1.1.0' }));
    expect(again.statusCode).toBe(409);
    expect(again.json()).toMatchObject({ code: 'PLUGIN_EXISTS', installed: '1.0.0', incoming: '1.1.0' });
    const ok = await s2.install(packZip({ version: '1.1.0' }), 'acme.zip', true);
    expect(ok.json()).toMatchObject({ version: '1.1.0', pending: 'update', loadedVersion: '1.0.0' });
    expect(readdirSync(join(s.dataDir, 'plugins')).filter((d) => d.startsWith('.'))).toEqual([]); // no staging/trash left
  });

  it('disables, re-enables and uninstalls (each pending until restart)', async () => {
    const s = server();
    await s.install(packZip());
    await s.app.close();
    const s2 = server(s.dataDir);
    expect((await s2.call('POST', '/api/plugins/enable', { id: 'acme.pack', enabled: false })).json()).toMatchObject({ status: 'disabled', pending: 'disable' });
    await s2.app.close();
    const s3 = server(s.dataDir);
    expect((await s3.call('GET', '/api/stock')).json().some((p: { id: string }) => p.id.startsWith('acme.pack:'))).toBe(false);
    expect((await s3.call('POST', '/api/plugins/enable', { id: 'acme.pack', enabled: true })).json()).toMatchObject({ status: 'active', pending: 'enable' });
    expect((await s3.call('POST', '/api/plugins/uninstall', { id: 'acme.pack' })).statusCode).toBe(200);
    expect(existsSync(join(s.dataDir, 'plugins', 'acme.pack'))).toBe(false);
    expect((await s3.call('POST', '/api/plugins/uninstall', { id: 'acme.pack' })).statusCode).toBe(404);
  });

  it('rejects invalid, unsafe and oversized uploads without touching the plugins folder', async () => {
    const s = server();
    const bad = await s.install(zip({ 'plugin.json': manifest({ contributes: { themes: [{ id: 'x', label: 'X', base: 'light', colors: { '--accent': 'url(https://evil/x)' } }] } }) }));
    expect(bad.statusCode).toBe(422);
    expect(bad.json().error).toMatch(/must be a colour/);
    const missingTemplate = await s.install(zip({ 'plugin.json': manifest() }));
    expect(missingTemplate.json().error).toMatch(/file not found: templates\/shipping\.json/);
    const traversal = await s.install(zip({ 'plugin.json': manifest(), '../evil.txt': 'x' }));
    expect(traversal.statusCode).toBe(400);
    expect(traversal.json().error).toMatch(/Unsafe path/);
    expect((await s.install(zip({ 'readme.txt': 'hi' }))).json().error).toMatch(/no plugin\.json/);
    expect((await s.install(Buffer.from('not json'), 'notes.txt')).statusCode).toBe(400);
    const incompatible = await s.install(packZip({ engines: { openlabel: '^2.0.0' } }));
    expect(incompatible.json().error).toMatch(/needs OpenLabel \^2\.0\.0/);
    expect(readdirSync(join(s.dataDir, 'plugins')).filter((d) => d !== 'state.json')).toEqual([]);
    expect(existsSync(join(s.dataDir, 'evil.txt'))).toBe(false);
  });

  it('a broken plugin on disk is reported and skipped; the others still load', async () => {
    const dataDir = tmp();
    mkdirSync(join(dataDir, 'plugins', 'acme.broken'), { recursive: true });
    writeFileSync(join(dataDir, 'plugins', 'acme.broken', 'plugin.json'), '{ nope');
    mkdirSync(join(dataDir, 'plugins', 'wrong-folder'), { recursive: true });
    writeFileSync(join(dataDir, 'plugins', 'wrong-folder', 'plugin.json'), JSON.stringify(manifest({ id: 'acme.other', contributes: {} })));
    mkdirSync(join(dataDir, 'plugins', 'acme.needs'), { recursive: true });
    writeFileSync(join(dataDir, 'plugins', 'acme.needs', 'plugin.json'), JSON.stringify(manifest({ id: 'acme.needs', contributes: {}, dependencies: { 'acme.missing': '^1' } })));
    const s = server(dataDir);
    await s.install(packZip());
    await s.app.close();
    const s2 = server(dataDir);
    const list = (await s2.call('GET', '/api/plugins')).json().plugins as { id: string; status: string; errors: string[] }[];
    const by = Object.fromEntries(list.map((p) => [p.id, p]));
    expect(by['acme.broken']).toMatchObject({ status: 'error' });
    expect(by['acme.broken']!.errors.join()).toMatch(/not valid JSON/);
    expect(by['acme.other']!.errors.join()).toMatch(/folder name "wrong-folder"/);
    expect(by['acme.needs']!.errors.join()).toMatch(/requires plugin acme\.missing/);
    expect(by['acme.pack']).toMatchObject({ status: 'active' });
    expect((await s2.call('GET', '/api/stock')).json().some((p: { id: string }) => p.id === 'acme.pack:roll-58x40')).toBe(true);
  });

  it('safe mode loads nothing but still lists and manages plugins', async () => {
    const s = server();
    await s.install(packZip());
    await s.app.close();
    const safe = server(s.dataDir, { plugins: false });
    const res = (await safe.call('GET', '/api/plugins')).json();
    expect(res).toMatchObject({ safeMode: true, plugins: [{ id: 'acme.pack' }] });
    expect((await safe.call('GET', '/api/plugins/contributions')).json().stockPresets).toEqual([]);
  });

  it('plugin management and restart are admin-only; restart needs a restartable host', async () => {
    const dataDir = tmp();
    const app = buildServer({ dataDir, tokens: { op: 'operator', ad: 'admin' }, restart: () => undefined });
    const as = (token: string, url: string, payload: unknown) => app.inject({ method: 'POST', url, payload: payload as never, headers: { authorization: `Bearer ${token}` } });
    expect((await as('op', '/api/plugins/install', { name: 'p.zip', content: packZip().toString('base64') })).statusCode).toBe(403);
    expect((await as('op', '/api/server/restart', {})).statusCode).toBe(403);
    expect((await as('ad', '/api/server/restart', {})).json()).toEqual({ restarting: true });
    const plain = buildServer({ dataDir: tmp() });
    expect((await plain.inject({ method: 'POST', url: '/api/server/restart', ...local })).statusCode).toBe(501);
  });
});

/** Like a browser: a request that lands on a keep-alive socket the restart just closed is retried once. */
async function get(url: string): Promise<Response> {
  try { return await fetch(url); } catch { return fetch(url); }
}

describe('in-process restart', () => {
  it('restarts on the same port and picks up newly installed plugins', async () => {
    const dataDir = tmp();
    const srv = await startServer({ port: 0, host: '127.0.0.1', dataDir });
    try {
      const base = srv.url;
      const install = await fetch(`${base}/api/plugins/install`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'acme.zip', content: packZip().toString('base64') }),
      });
      expect(install.status).toBe(200);
      const first = srv.app;
      const r = await fetch(`${base}/api/server/restart`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      expect(await r.json()).toEqual({ restarting: true });
      // Wait for the new instance to answer on the same URL.
      let stock: { id: string }[] = [];
      for (let i = 0; i < 60; i++) {
        await new Promise((res) => setTimeout(res, 100));
        if (srv.app === first) continue;
        try { stock = await (await get(`${base}/api/stock`)).json() as { id: string }[]; break; } catch { /* not up yet */ }
      }
      expect(srv.app).not.toBe(first);
      expect(stock.some((p) => p.id === 'acme.pack:roll-58x40')).toBe(true);
      expect((await (await get(`${base}/api/plugins`)).json()).restartRequired).toBe(false);
      // A second restart works too (no leaked handles holding the port).
      await srv.restart();
      expect((await get(`${base}/health`)).status).toBe(200);
    } finally {
      await srv.app.close();
    }
  }, 30_000);
});
