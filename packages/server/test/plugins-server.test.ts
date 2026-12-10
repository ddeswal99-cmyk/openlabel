/** Phase 3: server plugin code — routes with roles, events, settings/secrets, containment, plugin drift, doctor. */
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { sampleLabel } from '@openlabel/core';
import { PLUGIN_API_VERSION } from '@openlabel/plugin-api';
import { OPENLABEL_VERSION, buildServer, doctorPlugin } from '../src/index.js';
import { ServerPluginHost, HostEventBus, PluginConfigStore, PluginLogs, ServiceRegistry } from '../src/plugins/server-host.js';
import { PluginRouteTable } from '../src/plugins/dispatcher.js';
import { bareImports, looksLikeBundledPreact } from '../src/plugins/doctor.js';

const dirs: string[] = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'openlabel-p3-')); dirs.push(d); return d; };
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

const FIX = new URL('../../../fixtures/plugins/', import.meta.url);
const host = { version: OPENLABEL_VERSION, apiVersion: PLUGIN_API_VERSION };
const TOKENS = { v: { role: 'viewer', name: 'vera' }, o: { role: 'operator', name: 'otto' }, a: { role: 'admin', name: 'ada' } } as const;

/** A data dir with the given fixture plugins copied in (as if installed). */
function dataDirWith(...fixtures: string[]): string {
  const d = tmp();
  for (const f of fixtures) cpSync(new URL(`${f}/`, FIX), join(d, 'plugins', f), { recursive: true });
  return d;
}
function writePlugin(dataDir: string, id: string, manifest: Record<string, unknown>, files: Record<string, string>): void {
  const dir = join(dataDir, 'plugins', id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'plugin.json'), JSON.stringify({ id, version: '1.0.0', displayName: id, engines: { openlabel: '>=0.3.0 <1.0.0' }, apiVersion: 1, ...manifest }));
  for (const [f, src] of Object.entries(files)) writeFileSync(join(dir, f), src);
}
function server(dataDir: string, extra: Record<string, unknown> = {}) {
  const app = buildServer({ dataDir, tokens: TOKENS as never, ...extra });
  const call = (method: 'GET' | 'POST', url: string, token = 'a', payload?: unknown) =>
    app.inject({ method, url, payload: payload as never, headers: { authorization: `Bearer ${token}` } });
  return { app, call };
}
const printDoc = (s: ReturnType<typeof server>, body: Record<string, unknown>) =>
  s.call('POST', '/api/print', 'o', { format: 'pdf', transport: 'file', path: 'out.pdf', ...body });

describe('server plugins: routes, roles, events, settings', () => {
  it('counts prints from events and serves them on role-checked routes; settings and secrets apply live', async () => {
    const s = server(dataDirWith('openlabel.print-stats'));
    const doc = { ...sampleLabel(), id: 'stats-doc' };
    expect((await printDoc(s, { document: doc, copies: 3 })).statusCode).toBe(200);
    const sum = await s.call('GET', '/api/plugins/openlabel.print-stats/summary', 'v');
    expect(sum.statusCode, sum.body).toBe(200);
    expect(sum.json()).toMatchObject({ title: 'Labels printed', total: 3, top: [['stats-doc', 3]] });

    // Roles: viewer may read, operator may not reset, admin may (and it is audited).
    expect((await s.call('POST', '/api/plugins/openlabel.print-stats/reset', 'o')).statusCode).toBe(403);
    expect((await s.call('POST', '/api/plugins/openlabel.print-stats/reset', 'a')).json()).toEqual({ reset: true });
    const audit = (await s.call('GET', '/api/audit', 'a')).json() as { action: string; user?: string }[];
    expect(audit.some((e) => e.action === 'plugin:openlabel.print-stats:reset')).toBe(true);
    expect((await s.call('GET', '/api/plugins/openlabel.print-stats/nope', 'v')).statusCode).toBe(404);
    expect((await s.call('GET', '/api/plugins/openlabel.print-stats/summary', 'bad')).statusCode).toBe(401);

    // Settings: schema-driven, secrets write-only, applied without a restart.
    const cfg = (await s.call('GET', '/api/plugins/config?id=openlabel.print-stats')).json();
    expect(cfg).toMatchObject({ title: 'Print stats', values: { title: 'Labels printed', countReprints: true, topN: 5 }, secretsSet: [] });
    expect(cfg.values).not.toHaveProperty('exportKey');
    expect((await s.call('GET', '/api/plugins/config?id=openlabel.print-stats', 'o')).statusCode).toBe(403);
    expect((await s.call('POST', '/api/plugins/config', 'a', { id: 'openlabel.print-stats', values: { topN: 99 } })).json().error).toMatch(/topN must be between 1 and 50/);
    expect((await s.call('GET', '/api/plugins/openlabel.print-stats/export?key=x', 'o')).statusCode).toBe(409);
    const saved = await s.call('POST', '/api/plugins/config', 'a', { id: 'openlabel.print-stats', values: { title: 'Printed today', exportKey: 's3cret' } });
    expect(saved.json()).toMatchObject({ changed: ['title', 'exportKey'], secretsSet: ['exportKey'] });
    expect(JSON.stringify(saved.json())).not.toContain('s3cret');
    expect((await s.call('GET', '/api/plugins/openlabel.print-stats/summary', 'v')).json().title).toBe('Printed today');
    expect((await s.call('GET', '/api/plugins/openlabel.print-stats/export?key=wrong', 'o')).statusCode).toBe(403);
    const csv = await s.call('GET', '/api/plugins/openlabel.print-stats/export?key=s3cret', 'o');
    expect(csv.headers['content-type']).toMatch(/text\/csv/);
    expect(csv.body).toBe('document,labels');
    const cfgAudit = (await s.call('GET', '/api/audit', 'a')).json() as { action: string; detail?: string }[];
    expect(cfgAudit.find((e) => e.action === 'plugin-config')?.detail).toBe('openlabel.print-stats: title, exportKey');
    // countReprints=false: a reprint is not counted.
    const job = (await printDoc(s, { document: doc })).json();
    const before = (await s.call('GET', '/api/plugins/openlabel.print-stats/summary', 'v')).json().total;
    await s.call('POST', '/api/plugins/config', 'a', { id: 'openlabel.print-stats', values: { countReprints: false } });
    expect((await s.call('POST', `/api/reprints/${job.id}`, 'o', {})).statusCode).toBe(200);
    expect((await s.call('GET', '/api/plugins/openlabel.print-stats/summary', 'v')).json().total).toBe(before);
    // Clearing a secret.
    expect((await s.call('POST', '/api/plugins/config', 'a', { id: 'openlabel.print-stats', values: { exportKey: null } })).json().secretsSet).toEqual([]);
    const logs = (await s.call('GET', '/api/plugins/logs?id=openlabel.print-stats')).json().lines as { message: string }[];
    expect(logs.map((l) => l.message)).toEqual(expect.arrayContaining(['loaded 1.0.0 (server code)', 'setting title changed']));
    await s.app.close();
  });

  it('keeps data across restarts in its data folder, and settings in plugins/config.json (0600)', async () => {
    const d = dataDirWith('openlabel.print-stats');
    const s1 = server(d);
    await printDoc(s1, { document: { ...sampleLabel(), id: 'keep' } });
    await s1.call('POST', '/api/plugins/config', 'a', { id: 'openlabel.print-stats', values: { exportKey: 'k' } });
    await s1.app.close();
    expect(JSON.parse(readFileSync(join(d, 'plugin-data', 'openlabel.print-stats', 'stats.json'), 'utf8')).total).toBe(1);
    if (process.platform !== 'win32') expect((await import('node:fs')).statSync(join(d, 'plugins', 'config.json')).mode & 0o777).toBe(0o600);
    const s2 = server(d);
    expect((await s2.call('GET', '/api/plugins/openlabel.print-stats/summary', 'v')).json().total).toBe(1);
    expect((await s2.call('GET', '/api/plugins/openlabel.print-stats/export?key=k', 'o')).statusCode).toBe(200);
    await s2.app.close();
  });

  it('safe mode boots without plugin code: no routes, settings still manageable', async () => {
    const s = server(dataDirWith('openlabel.print-stats'), { plugins: false });
    expect((await s.call('GET', '/api/plugins/openlabel.print-stats/summary', 'v')).statusCode).toBe(404);
    expect((await s.call('GET', '/api/plugins/config?id=openlabel.print-stats')).statusCode).toBe(200);
    expect((await printDoc(s, { document: sampleLabel() })).statusCode).toBe(200);
    await s.app.close();
  });
});

describe('server plugins: containment', () => {
  it('a plugin whose server code throws is rolled back as a whole (core too) and only it is disabled', async () => {
    const d = dataDirWith('openlabel.print-stats');
    writePlugin(d, 'acme.broken', {
      main: { core: 'core.mjs', server: 'server.mjs' }, permissions: ['server.routes'],
      contributes: { symbols: [{ id: 'x', label: 'X', d: 'M1 1h2' }] },
    }, {
      'core.mjs': 'export function activate() {}',
      'server.mjs': 'export function activate(ctx) { ctx.routes.register([{ method: "GET", path: "/hi", handler: () => "hi" }]); throw new Error("server kaboom"); }',
    });
    const s = server(d);
    const list = (await s.call('GET', '/api/plugins')).json().plugins as { id: string; status: string; errors: string[] }[];
    expect(list.find((p) => p.id === 'acme.broken')).toMatchObject({ status: 'error', errors: ['could not load: server kaboom'] });
    expect((await s.call('GET', '/api/plugins/acme.broken/hi', 'v')).json().error).toMatch(/Plugin not active/);
    expect((await s.call('GET', '/api/plugins/contributions')).json().symbols).toEqual([]);
    expect((await s.call('GET', '/api/plugins/openlabel.print-stats/summary', 'v')).statusCode).toBe(200);
    await s.app.close();
  });

  it('routes need the server.routes permission; a throwing handler answers 500 and is logged; a throwing listener never breaks printing', async () => {
    const d = tmp();
    writePlugin(d, 'acme.noperm', { main: { server: 'server.mjs' } }, { 'server.mjs': 'export function activate(ctx) { ctx.routes.register([{ method: "GET", path: "/x", handler: () => 1 }]); }' });
    writePlugin(d, 'acme.flaky', { main: { server: 'server.mjs' }, permissions: ['server.routes'] }, {
      'server.mjs': `export function activate(ctx) {
        ctx.routes.register([{ method: 'GET', path: '/boom', handler: () => { throw new Error('handler exploded'); } },
                             { method: 'POST', path: '/quiet', handler: () => undefined }]);
        ctx.events.on('print:before', () => { throw new Error('listener exploded'); });
        ctx.events.on('print:after', async () => { throw new Error('async listener exploded'); });
      }`,
    });
    const s = server(d);
    const list = (await s.call('GET', '/api/plugins')).json().plugins as { id: string; errors: string[] }[];
    expect(list.find((p) => p.id === 'acme.noperm')?.errors[0]).toMatch(/server\.routes/);
    const boom = await s.call('GET', '/api/plugins/acme.flaky/boom', 'v');
    expect(boom.statusCode).toBe(500);
    expect(boom.json().error).toBe('Plugin acme.flaky failed: handler exploded');
    expect((await s.call('POST', '/api/plugins/acme.flaky/quiet', 'o')).statusCode).toBe(204);
    expect((await printDoc(s, { document: sampleLabel() })).statusCode).toBe(200);
    await new Promise((r) => setTimeout(r, 20));
    const lines = (await s.call('GET', '/api/plugins/logs?id=acme.flaky')).json().lines.map((l: { message: string }) => l.message).join('\n');
    expect(lines).toMatch(/GET \/boom failed/);
    expect(lines).toMatch(/print:before listener failed: listener exploded/);
    expect(lines).toMatch(/print:after listener failed: async listener exploded/);
    await s.app.close();
  });

  it('activation that never finishes times out and everything it registered is disposed', async () => {
    const routes = new PluginRouteTable();
    const logs = new PluginLogs(() => undefined);
    const events = new HostEventBus(logs);
    const h = new ServerPluginHost({
      routes, events, services: new ServiceRegistry(), config: new PluginConfigStore(join(tmp(), 'c.json')), logs, host,
      dataRoot: tmp(), documents: { get: () => undefined, list: () => [] }, audit: () => undefined,
    });
    const manifest = { id: 'acme.slow', version: '1.0.0', displayName: 'Slow', engines: { openlabel: '*' }, apiVersion: 1, permissions: ['server.routes'] } as never;
    let fired = 0;
    await expect(h.load(manifest, async () => ({
      activate: (ctx: { routes: { register(r: unknown[]): void }; events: { on(n: string, f: () => void): void } }) => {
        ctx.routes.register([{ method: 'GET', path: '/x', handler: () => 1 }]);
        ctx.events.on('print:after', () => { fired++; });
        return new Promise(() => undefined);
      },
    }), 50)).rejects.toThrow(/did not finish within/);
    expect(routes.has('acme.slow')).toBe(false);
    events.emit('print:after', { documentId: 'd', jobId: 'j', labels: 1, format: 'pdf' });
    expect(fired).toBe(0);
    expect(h.isActive('acme.slow')).toBe(false);
  });
});

describe('plugin drift (approvals and reprints record the plugins a label used)', () => {
  it('warns and audits — without blocking — when a plugin changed since approval or since the original print', async () => {
    const d = dataDirWith('openlabel.inspection-seal');
    const s1 = server(d, { requireApproval: true });
    const doc = { ...sampleLabel(), id: 'sealed', objects: [{ id: 'seal', name: 'Seal', type: 'openlabel.inspection-seal:seal', x: 2, y: 2, width: 20, height: 20, unit: 'mm', caption: 'OK' }] };
    expect((await s1.call('POST', '/api/documents', 'a', { document: doc })).statusCode).toBe(200);
    await s1.call('POST', '/api/documents/sealed/transition', 'a', { action: 'submit', reason: 'ready' });
    const appr = await s1.call('POST', '/api/documents/sealed/transition', 'a', { action: 'approve', reason: 'checked' });
    expect(appr.json().signature.plugins).toEqual([{ id: 'openlabel.inspection-seal', version: '1.0.0', sha256: expect.stringMatching(/^[0-9a-f]{64}$/) }]);
    const first = await printDoc(s1, { documentId: 'sealed' });
    expect(first.statusCode, first.body).toBe(200);
    expect(first.json().pluginDrift).toBeUndefined();
    const jobId = first.json().id;
    await s1.app.close();

    // Update the plugin (new version, same id) as an admin would, then restart.
    const pj = join(d, 'plugins', 'openlabel.inspection-seal', 'plugin.json');
    writeFileSync(pj, readFileSync(pj, 'utf8').replace('"version": "1.0.0"', '"version": "1.0.1"'));
    const s2 = server(d, { requireApproval: true });
    const again = await printDoc(s2, { documentId: 'sealed' });
    expect(again.statusCode, again.body).toBe(200);
    expect(again.json().pluginDrift).toEqual(['openlabel.inspection-seal changed from 1.0.0 to 1.0.1 since approval']);
    const reprint = await s2.call('POST', `/api/reprints/${jobId}`, 'o', {});
    expect(reprint.statusCode, reprint.body).toBe(200);
    expect(reprint.json().pluginDrift).toEqual(['openlabel.inspection-seal changed from 1.0.0 to 1.0.1 since the original print']);
    const audit = (await s2.call('GET', '/api/audit', 'a')).json() as { action: string; detail?: string }[];
    const drift = audit.filter((e) => e.action === 'print:plugin-drift');
    expect(drift.map((e) => e.detail)).toEqual(expect.arrayContaining([
      'openlabel.inspection-seal changed from 1.0.0 to 1.0.1 since approval',
      'openlabel.inspection-seal changed from 1.0.0 to 1.0.1 since the original print',
    ]));
    const jobs = (await s2.call('GET', '/api/reprints', 'o')).json() as { plugins?: { version: string }[] }[];
    expect(jobs[0]!.plugins?.[0]?.version).toBe('1.0.1');
    await s2.app.close();
  });
});

describe('plugin doctor', () => {
  it('passes the shipped examples and runs them', async () => {
    for (const f of ['openlabel.inspection-seal', 'openlabel.print-stats', 'openlabel.sample-pack']) {
      const r = await doctorPlugin(new URL(`${f}/`, FIX).pathname, host, { run: true });
      expect(r.errors, f).toEqual([]);
      expect(r.warnings, f).toEqual([]);
    }
    const seal = await doctorPlugin(new URL('openlabel.inspection-seal/', FIX).pathname, host, { run: true });
    expect(seal.notes).toContain('object type openlabel.inspection-seal:seal: renders');
  });

  it('flags imports the runtime cannot resolve, a bundled Preact, missing entries and a throwing renderer', async () => {
    const d = tmp();
    writePlugin(d, 'acme.bad', {
      main: { core: 'core.mjs', server: 'server.js' }, permissions: ['server.routes'],
      contributes: { objectTypes: [{ id: 'thing', label: 'Thing', width: 10, height: 10 }] },
    }, {
      'core.mjs': 'export function activate(ctx) { ctx.objectTypes.register("thing", { render() { throw new Error("nope"); } }); }',
      'server.js': 'import express from "express";\nimport { readFileSync } from "node:fs";\nconst o={};o.__H=1;o.__b=2;o.__v=3;\nexport function activate() {}',
    });
    const dir = join(d, 'plugins', 'acme.bad');
    const r = await doctorPlugin(dir, host, { run: false });
    expect(r.errors).toEqual([expect.stringMatching(/main\.server imports express/)]);
    expect(r.warnings).toEqual(expect.arrayContaining([expect.stringMatching(/main\.server is a \.js file: name it \.mjs/), expect.stringMatching(/own copy of Preact/)]));
    writeFileSync(join(dir, 'server.js'), 'export function activate() {}');
    const run = await doctorPlugin(dir, host, { run: true });
    expect(run.errors).toEqual(['object type acme.bad:thing: render threw with its default properties']);
    writeFileSync(join(dir, 'core.mjs'), 'import x from "lodash"; export function activate() {}');
    expect((await doctorPlugin(dir, host)).errors[0]).toMatch(/main\.core imports lodash: core code must be self-contained/);
  });

  it('bareImports / looksLikeBundledPreact', () => {
    expect(bareImports(`import a from './a.js'; import { b } from "node:fs"; import * as c from 'c'; export { d } from 'd'; await import('e'); require('f'); import 'g';`))
      .toEqual(['c', 'd', 'e', 'f', 'g', 'node:fs']);
    expect(looksLikeBundledPreact('function h(){}; l.__H=[]; n.__b=1; n.__v=0')).toBe(true);
    expect(looksLikeBundledPreact('export function activate(ctx) {}')).toBe(false);
  });
});

describe('print history survives restarts (Reprint list)', () => {
  it('reloads jobs after a restart, ignores a torn last line and compacts the file', async () => {
    const { PersistentPrintHistory } = await import('../src/store.js');
    const d = tmp();
    const s1 = server(d);
    const job = (await printDoc(s1, { document: sampleLabel() })).json();
    await s1.app.close();
    const s2 = server(d);
    expect(((await s2.call('GET', '/api/reprints', 'o')).json() as { id: string }[]).map((j) => j.id)).toEqual([job.id]);
    expect((await s2.call('POST', `/api/reprints/${job.id}`, 'o', {})).statusCode).toBe(200);
    await s2.app.close();
    const file = join(d, 'print-history.jsonl');
    if (process.platform !== 'win32') expect((await import('node:fs')).statSync(file).mode & 0o777).toBe(0o600);
    writeFileSync(file, `${readFileSync(file, 'utf8')}{"id":"torn`);
    expect(new PersistentPrintHistory(file, 200).list(10)).toHaveLength(2);

    const f2 = join(tmp(), 'h.jsonl');
    const h = new PersistentPrintHistory(f2, 3);
    for (let i = 0; i < 8; i++) h.add({ id: `j${i}`, at: '', documentId: 'd', documentName: 'd', format: 'pdf', transport: 'file', copies: 1, labels: 1 });
    expect(readFileSync(f2, 'utf8').trim().split('\n').length).toBeLessThanOrEqual(6);
    expect(new PersistentPrintHistory(f2, 3).list(10).map((j) => j.id)).toEqual(['j7', 'j6', 'j5']);
  });
});

describe('recheck regressions', () => {
  it('a damaged config.json is sanitized on load (only primitive settings survive)', async () => {
    const file = join(tmp(), 'config.json');
    writeFileSync(file, JSON.stringify({ 'acme.x': { title: { nested: 1 }, count: 3, junk: [1] }, broken: 'oops' }));
    const store = new PluginConfigStore(file);
    const manifest = { id: 'acme.x', configuration: { properties: { title: { type: 'string', default: 'a' }, count: { type: 'integer', default: 1 } } } } as never;
    expect(store.values(manifest)).toEqual({ title: 'a', count: 3 });
    store.update(manifest, { title: 'b' });
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ 'acme.x': { count: 3, title: 'b' } });
  });

  it('a failed settings write leaves the effective values and listeners untouched', async () => {
    // Parent directory does not exist: persisting config.json must fail.
    const store = new PluginConfigStore(join(tmp(), 'missing', 'config.json'));
    const manifest = { id: 'acme.x', configuration: { properties: { title: { type: 'string', default: 'a' } } } } as never;
    let notified = 0;
    store.onChange('acme.x', () => { notified++; });
    expect(() => store.update(manifest, { title: 'b' })).toThrow();
    expect(store.values(manifest)).toEqual({ title: 'a' });
    expect(notified).toBe(0);
  });

  it('routes.register called twice keeps both batches; disposing one removes only its routes', async () => {
    const d = tmp();
    writePlugin(d, 'acme.tworoutes', { main: { server: 'server.mjs' }, permissions: ['server.routes'] }, {
      'server.mjs': `export function activate(ctx) {
        const first = ctx.routes.register([{ method: 'GET', path: '/a', handler: () => ({ a: 1 }) }]);
        ctx.routes.register([
          { method: 'GET', path: '/b', handler: () => ({ b: 2 }) },
          { method: 'GET', path: '/drop', handler: () => { first.dispose(); return { dropped: true }; } },
        ]);
      }`,
    });
    const s = server(d);
    expect((await s.call('GET', '/api/plugins/acme.tworoutes/a', 'v')).json()).toEqual({ a: 1 });
    expect((await s.call('GET', '/api/plugins/acme.tworoutes/b', 'v')).json()).toEqual({ b: 2 });
    expect((await s.call('GET', '/api/plugins/acme.tworoutes/drop', 'v')).json()).toEqual({ dropped: true });
    expect((await s.call('GET', '/api/plugins/acme.tworoutes/a', 'v')).statusCode).toBe(404);
    expect((await s.call('GET', '/api/plugins/acme.tworoutes/b', 'v')).json()).toEqual({ b: 2 });
    await s.app.close();
  });

  it('a route without a handler and an unknown event name fail activation instead of silently never working', async () => {
    const make = () => new ServerPluginHost({
      routes: new PluginRouteTable(), events: new HostEventBus(new PluginLogs(() => undefined)),
      services: new ServiceRegistry(), config: new PluginConfigStore(join(tmp(), 'c.json')),
      logs: new PluginLogs(() => undefined), host, dataRoot: tmp(),
      documents: { get: () => undefined, list: () => [] }, audit: () => undefined,
    });
    const m = (id: string) => ({ id, version: '1.0.0', displayName: id, engines: { openlabel: '*' }, apiVersion: 1, permissions: ['server.routes'] } as never);
    await expect(make().load(m('acme.nohandler'), async () => ({
      activate: (ctx: { routes: { register(r: unknown[]): void } }) => ctx.routes.register([{ method: 'GET', path: '/x' }]),
    }))).rejects.toThrow(/handler/);
    await expect(make().load(m('acme.badevent'), async () => ({
      activate: (ctx: { events: { on(n: string, f: () => void): void } }) => ctx.events.on('print:bogus', () => undefined),
    }))).rejects.toThrow(/unknown host event/);
  });

  it('the server entry file is not served as a browser asset, but core code still is', async () => {
    const s = server(dataDirWith('openlabel.print-stats', 'openlabel.inspection-seal'));
    const src = await s.app.inject({ method: 'GET', url: '/plugin-assets/openlabel.print-stats/server.mjs' });
    expect(src.statusCode).toBe(404);
    const core = await s.app.inject({ method: 'GET', url: '/plugin-assets/openlabel.inspection-seal/core.mjs' });
    expect(core.statusCode).toBe(200);
    expect(core.headers['content-type']).toMatch(/javascript/);
    await s.app.close();
  });

  it('print history tolerates an unreadable file and tightens its permissions on load', async () => {
    const { PersistentPrintHistory } = await import('../src/store.js');
    const dirAsFile = join(tmp(), 'history-dir');
    mkdirSync(dirAsFile);
    expect(() => new PersistentPrintHistory(dirAsFile, 200)).not.toThrow();
    expect(new PersistentPrintHistory(dirAsFile, 200).list(10)).toEqual([]);

    const f = join(tmp(), 'h.jsonl');
    writeFileSync(f, `${JSON.stringify({ id: 'j1', at: '', documentId: 'd', documentName: 'd', format: 'pdf', transport: 'file', copies: 1, labels: 1 })}\n`, { mode: 0o644 });
    const h = new PersistentPrintHistory(f, 200);
    expect(h.list(10).map((j) => j.id)).toEqual(['j1']);
    if (process.platform !== 'win32') expect((await import('node:fs')).statSync(f).mode & 0o777).toBe(0o600);
  });
});

describe('recheck regressions 2', () => {
  it('re-registering the same route path updates the handler instead of failing activation', async () => {
    const d = tmp();
    writePlugin(d, 'acme.reregister', { main: { server: 'server.mjs' }, permissions: ['server.routes'] }, {
      'server.mjs': `export function activate(ctx) {
        ctx.routes.register([{ method: 'GET', path: '/x', handler: () => ({ v: 1 }) }]);
        ctx.routes.register([{ method: 'GET', path: '/x', handler: () => ({ v: 2 }) }]);
      }`,
    });
    const s = server(d);
    const list = (await s.call('GET', '/api/plugins')).json().plugins as { id: string; status: string; errors: string[] }[];
    expect(list.find((p) => p.id === 'acme.reregister')).toMatchObject({ status: 'active' });
    expect((await s.call('GET', '/api/plugins/acme.reregister/x', 'v')).json()).toEqual({ v: 2 });
    await s.app.close();
  });

  it('a file declared as both core and server entry is served to the browser', async () => {
    const d = tmp();
    writePlugin(d, 'acme.shared', { main: { core: 'main.mjs', server: 'main.mjs' }, permissions: ['server.routes'] }, {
      'main.mjs': `export function activate(ctx) {
        if (ctx.runtime === 'server') ctx.routes.register([{ method: 'GET', path: '/hi', handler: () => 'hi' }]);
      }`,
    });
    const s = server(d);
    const asset = await s.app.inject({ method: 'GET', url: '/plugin-assets/acme.shared/main.mjs' });
    expect(asset.statusCode).toBe(200);
    expect((await s.call('GET', '/api/plugins/acme.shared/hi', 'v')).body).toBe('hi');
    await s.app.close();
  });
});
