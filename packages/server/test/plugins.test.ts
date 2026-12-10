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
    const srv = await startServer({ port: 0, host: '127.0.0.1', dataDir, auth: false });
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

describe('plugins with core code (Phase 2: custom object types, symbols, GS1 AIs)', () => {
  const sealDir = new URL('../../../fixtures/plugins/openlabel.inspection-seal/', import.meta.url);
  const sealZip = () => Buffer.from(zipSync(Object.fromEntries(['plugin.json', 'core.mjs'].map((f) => [f, new Uint8Array(readFileSync(new URL(f, sealDir)))]))));
  const sealDoc = () => {
    const d = { ...sampleLabel(), objects: [] as unknown[], id: 'seal-doc', name: 'Seal doc' };
    d.objects = [
      { id: 'seal', name: 'QC seal', type: 'openlabel.inspection-seal:seal', x: 2, y: 2, width: 22, height: 22, unit: 'mm', caption: 'LOT {lot}', subcaption: 'OK', rings: 2, check: true, style: 'outline', color: '#000000' },
      { id: 'dry', type: 'symbol', symbol: 'openlabel.inspection-seal:inspected', x: 30, y: 2, width: 10, height: 10, unit: 'mm' },
    ];
    return d;
  };
  async function installed() {
    const s = server();
    expect((await s.install(sealZip(), 'seal.olplugin')).statusCode).toBe(200);
    await s.app.close();
    return server(s.dataDir);
  }

  it('activates the core entry: contributions, module URL and public code asset (data files stay private)', async () => {
    const s = await installed();
    const c = (await s.call('GET', '/api/plugins/contributions')).json();
    expect(c.objectTypes.map((o: { type: string }) => o.type)).toEqual(['openlabel.inspection-seal:seal']);
    expect(c.objectTypes[0]).toMatchObject({ pluginName: 'Inspection seal', print: { tspl: 'bitmap', epl: 'refuse' }, properties: { rings: { type: 'integer', default: 2 } } });
    expect(c.symbols.map((x: { id: string }) => x.id)).toEqual(['openlabel.inspection-seal:inspected', 'openlabel.inspection-seal:do-not-stack']);
    expect(c.gs1Ais).toMatchObject([{ ai: '7003', length: 10 }]);
    expect(c.coreModules).toHaveLength(1);
    const url: string = c.coreModules[0].url;
    expect(url).toMatch(/^\/plugin-assets\/openlabel\.inspection-seal\/core\.mjs\?v=[0-9a-f]{16}$/);
    // Fetched by a browser's import(): no token needed (like the web UI itself), served as JS.
    const js = await s.app.inject({ method: 'GET', url, remoteAddress: '10.0.0.9' });
    expect(js.statusCode).toBe(200);
    expect(js.headers['content-type']).toMatch(/text\/javascript/);
    expect(js.body).toContain('export function activate');
    for (const bad of ['plugin.json', '..%2Fstate.json', '..%2F..%2Fstate.json', 'nope.js']) {
      expect((await s.app.inject({ method: 'GET', url: `/plugin-assets/openlabel.inspection-seal/${bad}` })).statusCode, bad).toBe(404);
    }
    // A literal ../ is normalised away before routing: it never reaches the plugin folder.
    const dotdot = await s.app.inject({ method: 'GET', url: '/plugin-assets/openlabel.inspection-seal/../state.json' });
    expect(dotdot.body).not.toContain('"disabled"');
    const list = (await s.call('GET', '/api/plugins')).json().plugins;
    expect(list[0]).toMatchObject({ id: 'openlabel.inspection-seal', status: 'active', code: ['core'], errors: [] });
    await s.app.close();
  });

  it('renders and prints the plugin object: SVG/PDF, TSPL as a bitmap, EPL refused naming the plugin; saving records requires', async () => {
    const s = await installed();
    const doc = sealDoc();
    const svg = await s.call('POST', '/api/render', { document: doc, format: 'svg', record: { lot: 'A7' } });
    expect(svg.statusCode, svg.body).toBe(200);
    expect(svg.body).toContain('LOT A7');
    expect(svg.body).toContain('M12 3l7 3v5c0 4.5-3 8.3-7 10-4-1.7-7-5.5-7-10V6z'); // plugin symbol
    const pdf = await s.call('POST', '/api/render', { document: doc, format: 'pdf' });
    expect(pdf.statusCode).toBe(200);
    expect(pdf.rawPayload.subarray(0, 5).toString()).toBe('%PDF-');
    const tspl = await s.call('POST', '/api/render', { document: doc, format: 'tspl' });
    expect(tspl.statusCode, tspl.body).toBe(200);
    expect(tspl.rawPayload.toString('latin1')).toMatch(/BITMAP \d+,\d+,\d+,\d+,0,/);
    const epl = await s.call('POST', '/api/print', { document: doc, format: 'epl', transport: 'file', path: 'x.epl' });
    expect(epl.statusCode).toBe(422); // print refusals are client errors (422), printer outages are 502
    expect(epl.json().error).toMatch(/'QC seal' \(Seal from Inspection seal\) cannot be printed as EPL/);
    const saved = await s.call('POST', '/api/documents', { document: doc });
    expect(saved.statusCode, saved.body).toBe(200);
    expect((await s.call('GET', '/api/documents/seal-doc')).json().document.requires).toEqual({ 'openlabel.inspection-seal': '^1.0.0' });
    await s.app.close();
  });

  it('with the plugin disabled (or in safe mode) the label is refused at print, naming the plugin and version', async () => {
    const s = await installed();
    await s.call('POST', '/api/documents', { document: sealDoc() });
    await s.call('POST', '/api/plugins/enable', { id: 'openlabel.inspection-seal', enabled: false });
    await s.app.close();
    for (const s2 of [server(s.dataDir), server(s.dataDir, { plugins: false })]) {
      expect((await s2.call('GET', '/api/plugins/contributions')).json().objectTypes).toEqual([]);
      const r = await s2.call('POST', '/api/print', { documentId: 'seal-doc', format: 'pdf', transport: 'file', path: 'x.pdf' });
      expect(r.statusCode).toBe(422);
      expect(r.json().error).toContain("QC seal (object type 'openlabel.inspection-seal:seal') needs plugin openlabel.inspection-seal ^1.0.0, which is not installed or enabled");
      expect(r.json().error).toContain("symbol 'openlabel.inspection-seal:inspected'");
      const exp = await s2.call('POST', '/api/render', { documentId: 'seal-doc', format: 'pdf' });
      expect(exp.statusCode).toBe(422);
      expect(exp.json()).toMatchObject({ code: 'PLUGIN_MISSING' });
      expect(exp.json().error).toMatch(/^Cannot render: QC seal .* needs plugin openlabel\.inspection-seal \^1\.0\.0/);
      await s2.app.close();
    }
  });

  it('a plugin whose code throws is reported and rolled back; the server and other plugins keep working', async () => {
    const s = server();
    const bad = zip({
      'plugin.json': manifest({
        id: 'acme.broken', displayName: 'Broken', main: { core: 'core.js' },
        contributes: { objectTypes: [{ id: 'thing', label: 'Thing', width: 10, height: 10 }], symbols: [{ id: 's', label: 'S', d: 'M1 1h2' }] },
      }),
      'core.js': 'export function activate() { throw new Error("kaboom"); }',
    });
    expect((await s.install(bad, 'broken.zip')).statusCode).toBe(200);
    expect((await s.install(sealZip(), 'seal.olplugin')).statusCode).toBe(200);
    await s.app.close();
    const s2 = server(s.dataDir);
    const list = (await s2.call('GET', '/api/plugins')).json().plugins as { id: string; status: string; errors: string[] }[];
    expect(list.find((p) => p.id === 'acme.broken')).toMatchObject({ status: 'error', errors: ['could not load: kaboom'] });
    expect(list.find((p) => p.id === 'openlabel.inspection-seal')?.status).toBe('active');
    const c = (await s2.call('GET', '/api/plugins/contributions')).json();
    expect(c.symbols.some((x: { pluginId: string }) => x.pluginId === 'acme.broken')).toBe(false);
    expect(c.objectTypes.map((o: { type: string }) => o.type)).toEqual(['openlabel.inspection-seal:seal']);
    expect((await s2.call('GET', '/health')).statusCode).toBe(200);
    await s2.app.close();
  });

  it('rejects object types without main.core and invalid property schemas at install', async () => {
    const s = server();
    const r1 = await s.install(zip({ 'plugin.json': manifest({ contributes: { objectTypes: [{ id: 'x', label: 'X', width: 5, height: 5 }] } }) }));
    expect(r1.statusCode).toBe(422);
    expect(r1.json().error).toMatch(/needs main\.core/);
    const r2 = await s.install(zip({
      'plugin.json': manifest({ main: { core: 'core.js' }, contributes: { objectTypes: [{ id: 'x', label: 'X', width: 5, height: 5, properties: { x: { type: 'number' }, size: { type: 'colour' } } }] } }),
      'core.js': 'export function activate() {}',
    }));
    expect(r2.statusCode).toBe(422);
    expect(r2.json().errors).toEqual(expect.arrayContaining([
      'contributes.objectTypes[0].properties: "x" is a built-in object property',
      'contributes.objectTypes[0].properties.size.type must be one of string, number, integer, boolean',
    ]));
    await s.app.close();
  });
});
