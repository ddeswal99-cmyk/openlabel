import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  DisposableStore, PLUGIN_API_VERSION, compatibilityErrors, declarativeErrors, isSafeRelativePath, pluginDrift, resolveLoadOrder,
  satisfies, isValidRange, toDisposable, validateManifest, type PluginManifest,
} from '../src/index.js';

const host = { version: '0.3.0', apiVersion: PLUGIN_API_VERSION };
const base = (over: Record<string, unknown> = {}) => ({
  id: 'acme.seal', version: '1.0.0', displayName: 'Acme Seal', engines: { openlabel: '>=0.3.0 <1.0.0' }, apiVersion: 1, ...over,
});
const ok = (over: Record<string, unknown> = {}) => {
  const r = validateManifest(base(over));
  expect(r.errors).toEqual([]);
  return r.manifest!;
};
const errs = (over: Record<string, unknown>) => validateManifest(base(over)).errors.join(' | ');

describe('semver', () => {
  it.each([
    ['1.2.3', '^1.2.0', true], ['2.0.0', '^1.2.0', false], ['0.3.5', '^0.3.0', true], ['0.4.0', '^0.3.0', false],
    ['0.0.3', '^0.0.3', true], ['0.0.4', '^0.0.3', false], ['1.2.9', '~1.2.3', true], ['1.3.0', '~1.2.3', false],
    ['0.3.0', '>=0.3.0 <1.0.0', true], ['1.0.0', '>=0.3.0 <1.0.0', false], ['1.5.0', '1.x', true], ['2.0.0', '1', false],
    ['1.2.7', '1.2', true], ['5.0.0', '*', true], ['1.0.0', '<1 || >=3', false], ['3.1.0', '<1 || >=3', true],
    ['1.0.0-beta.1', '^1.0.0', false], ['1.0.0-beta.2', '>=1.0.0-beta.1 <2', true], ['1.0.0', '>=1.0.0-beta.1', true],
    ['1.3.0', '>1.2', true], ['1.2.9', '>1.2', false], ['1.2.9', '<=1.2', true], ['1.3.0', '<=1.2', false],
    ['1.0.0', '>= 1.0.0', true],
  ])('%s satisfies %s → %s', (v, r, want) => expect(satisfies(v, r)).toBe(want));
  it('rejects malformed input and hyphen ranges instead of guessing', () => {
    expect(isValidRange('1.0.0 - 2.0.0')).toBe(false);
    expect(isValidRange('>=abc')).toBe(false);
    expect(satisfies('not-a-version', '*')).toBe(false);
    expect(satisfies('1.0.0', 'garbage')).toBe(false);
  });
});

describe('validateManifest', () => {
  it('accepts a minimal declarative manifest', () => {
    const m = ok({ contributes: { stockPresets: [{ id: 'roll-58x40', width: 58, height: 40 }] } });
    expect(m.id).toBe('acme.seal');
    expect(validateManifest(base()).warnings).toEqual([]);
  });
  it('rejects bad identity fields', () => {
    expect(errs({ id: 'Seal' })).toMatch(/id must be/);
    expect(errs({ id: 'acme.seal:x' })).toMatch(/id must be/);
    expect(errs({ version: '1.0' })).toMatch(/version/);
    expect(errs({ displayName: '' })).toMatch(/displayName/);
    expect(errs({ publisher: 'other' })).toMatch(/publisher/);
  });
  it('requires a real engines range and an api version', () => {
    expect(errs({ engines: {} })).toMatch(/engines\.openlabel/);
    expect(errs({ engines: { openlabel: '*' } })).toMatch(/cannot be "\*"/);
    expect(errs({ apiVersion: 0 })).toMatch(/apiVersion/);
  });
  it('confines every path to the plugin folder', () => {
    for (const p of ['../x.js', '/abs.js', 'C:/x.js', 'a\\b.js', 'https://cdn/x.js', 'a/../../x.js', 'dist//x.js', 'x.ts']) {
      expect(errs({ main: { web: p } }), p).toMatch(/main\.web/);
    }
    expect(isSafeRelativePath('./dist/web.js', ['.js'])).toBe(true);
    expect(errs({ main: { gpu: 'x.js' } })).toMatch(/not a runtime/);
    expect(errs({ icon: '../icon.svg' })).toMatch(/icon/);
  });
  it('validates permissions and activation events', () => {
    ok({ main: { server: 'dist/server.js' }, activationEvents: ['onStartup', 'onDataSource:erp'], permissions: ['network.http:erp.acme.com', 'database:erp', 'document.read'] });
    expect(errs({ permissions: ['root'] })).toMatch(/unknown permission "root"/);
    expect(errs({ permissions: ['document.read:x'] })).toMatch(/unknown permission/);
    expect(errs({ activationEvents: ['onCommand:'] })).toMatch(/unknown activation event/);
    expect(errs({ activationEvents: ['*'] })).toMatch(/unknown activation event/);
  });
  it('validates dependencies', () => {
    ok({ dependencies: { 'acme.gs1-pack': '^2.0.0', 'acme.extra?': '>=1' } });
    expect(errs({ dependencies: { 'acme.seal': '^1' } })).toMatch(/itself/);
    expect(errs({ dependencies: { 'acme.x': 'nope' } })).toMatch(/valid semver range/);
  });
  it('validates configuration defaults against type, enum and bounds; secrets stay server-side', () => {
    ok({ configuration: { properties: { host: { type: 'string', default: 'erp' }, port: { type: 'integer', default: 443, minimum: 1, maximum: 65535 }, apiKey: { type: 'string', secret: true } } } });
    expect(errs({ configuration: { properties: { port: { type: 'integer', default: 1.5 } } } })).toMatch(/does not match/);
    expect(errs({ configuration: { properties: { mode: { type: 'string', enum: ['a', 'b'], default: 'c' } } } })).toMatch(/enum/);
    expect(errs({ configuration: { properties: { n: { type: 'number', default: 0, minimum: 1 } } } })).toMatch(/outside/);
    expect(errs({ configuration: { properties: { k: { type: 'string', secret: true, scope: 'browser' } } } })).toMatch(/secret cannot have browser scope/);
    expect(errs({ configuration: { properties: { k: { type: 'string', secret: true, default: 'x' } } } })).toMatch(/secret cannot have a default/);
    // The settings UI collects secrets in a password field (text), so a non-string secret could never be entered.
    expect(errs({ configuration: { properties: { pin: { type: 'integer', secret: true } } } })).toMatch(/secret must be a string/);
    expect(errs({ configuration: { properties: { flag: { type: 'boolean', secret: true } } } })).toMatch(/secret must be a string/);
  });
  it('object type property defaults must satisfy their own enum, bounds and length', () => {
    const man = base({ main: { core: 'c.mjs' }, contributes: { objectTypes: [{ id: 't', label: 'T', width: 10, height: 10, properties: {
      count: { type: 'integer', minimum: 5, default: 2 },
      mode: { type: 'string', enum: ['a', 'b'], default: 'c' },
      name: { type: 'string', maxLength: 3, default: 'toolong' },
      fine: { type: 'string', enum: ['a'], default: 'a' },
    } }] } });
    const errs = declarativeErrors(man as never).join(' | ');
    expect(errs).toMatch(/count\.default is below minimum 5/);
    expect(errs).toMatch(/mode\.default is not one of its enum values/);
    expect(errs).toMatch(/name\.default is longer than maxLength 3/);
    expect(errs).not.toMatch(/fine\.default/);
  });
  it('code contributions need the matching runtime entry', () => {
    expect(errs({ contributes: { objectTypes: [{ id: 'seal' }] } })).toMatch(/needs main\.core/);
    expect(errs({ contributes: { tools: [{ id: 'seal' }] } })).toMatch(/needs main\.web/);
    expect(errs({ contributes: { dataSources: [{ id: 'erp', runtime: 'server' }] }, main: { core: 'c.js' } })).toMatch(/needs main\.server/);
    ok({ main: { core: 'dist/core.js' }, activationEvents: ['onObjectType:seal'], contributes: { objectTypes: [{ id: 'seal', print: { tspl: 'bitmap', zpl: 'native' } }] } });
    expect(errs({ main: { core: 'c.js' }, contributes: { objectTypes: [{ id: 'seal', print: { tspl: 'maybe' } }] } })).toMatch(/native, bitmap or refuse/);
    // A command backed by a server route needs no web code.
    ok({ main: { server: 's.js' }, activationEvents: ['onStartup'], contributes: { commands: [{ id: 'sync', title: 'Sync ERP', route: 'sync' }] } });
  });
  it('rejects duplicate local ids, colons, and dangling menu commands', () => {
    expect(errs({ contributes: { stockPresets: [{ id: 'a' }, { id: 'a' }] } })).toMatch(/duplicate id "a"/);
    expect(errs({ contributes: { stockPresets: [{ id: 'x:y' }] } })).toMatch(/local id/);
    expect(errs({ main: { web: 'w.js' }, contributes: { commands: [{ id: 'go' }], menus: [{ id: 'm', command: 'gone' }] } })).toMatch(/"gone" is not contributed/);
    ok({ main: { web: 'w.js' }, activationEvents: ['onStartup'], contributes: { menus: [{ id: 'm', command: 'other.plugin:go' }] } });
  });
  it('warns (not fails) on unknown fields, for forward compatibility', () => {
    const r = validateManifest(base({ futureThing: 1, contributes: { hologram: [] } }));
    expect(r.errors).toEqual([]);
    expect(r.warnings.join()).toMatch(/futureThing.*hologram/);
  });
  it('never throws on hostile input', () => {
    for (const v of [null, 1, 'x', [], { id: { toString: null } }, { contributes: { tools: 'x' } }]) expect(() => validateManifest(v)).not.toThrow();
  });
  it('checks host compatibility', () => {
    const m = ok({ engines: { openlabel: '^0.4.0' }, apiVersion: 2 });
    expect(compatibilityErrors(m, host).join()).toMatch(/needs OpenLabel \^0\.4\.0.*plugin API 2/);
  });
  it('plugin.schema.json lists exactly the fields the validator knows', () => {
    const schema = JSON.parse(readFileSync(new URL('../plugin.schema.json', import.meta.url), 'utf8'));
    const props = Object.keys(schema.properties).sort();
    const r = validateManifest(Object.fromEntries(props.map((k) => [k, undefined])));
    expect(r.warnings.filter((w) => w.includes('unknown field'))).toEqual([]);
    expect(schema.required.sort()).toEqual(['apiVersion', 'displayName', 'engines', 'id', 'version']);
    expect(Object.keys(schema.properties.contributes.properties).length).toBeGreaterThan(30);
  });
});

describe('resolveLoadOrder', () => {
  const m = (id: string, version = '1.0.0', dependencies?: Record<string, string>, engines = '>=0.3.0 <1.0.0') =>
    ({ id, version, displayName: id, engines: { openlabel: engines }, apiVersion: 1, dependencies }) as PluginManifest;
  it('orders dependencies first, deterministically', () => {
    const r = resolveLoadOrder([m('z.app', '1.0.0', { 'a.lib': '^1' }), m('a.lib'), m('b.other')], host);
    expect(r.order).toEqual(['a.lib', 'b.other', 'z.app']);
    expect(r.disabled).toEqual([]);
  });
  it('a dependency listed as both required and optional still loads (and is not lost)', () => {
    const r = resolveLoadOrder([m('z.app', '1.0.0', { 'a.lib': '^1', 'a.lib?': '^1' }), m('a.lib')], host);
    expect(r.order).toEqual(['a.lib', 'z.app']);
    expect(r.disabled).toEqual([]);
  });
  it('disables missing/mismatched/incompatible plugins and cascades to dependents', () => {
    const r = resolveLoadOrder([
      m('a.app', '1.0.0', { 'b.lib': '^2' }), m('b.lib', '1.4.0'),
      m('c.app', '1.0.0', { 'x.missing': '^1' }), m('d.app', '1.0.0', { 'c.app': '^1' }),
      m('e.old', '1.0.0', undefined, '^0.2.0'), m('f.opt', '1.0.0', { 'x.missing?': '^1' }),
    ], host);
    expect(r.order).toEqual(['b.lib', 'f.opt']);
    const why = Object.fromEntries(r.disabled.map((d) => [d.id, d.reasons.join()]));
    expect(why['a.app']).toMatch(/requires b\.lib \^2, but 1\.4\.0/);
    expect(why['c.app']).toMatch(/x\.missing/);
    expect(why['d.app']).toMatch(/depends on c\.app/);
    expect(why['e.old']).toMatch(/needs OpenLabel/);
  });
  it('disables every plugin on a cycle and duplicates', () => {
    const r = resolveLoadOrder([m('a.x', '1.0.0', { 'b.x': '*' }), m('b.x', '1.0.0', { 'a.x': '*' }), m('c.x'), m('c.x')], host);
    expect(r.order).toEqual([]);
    expect(r.disabled.map((d) => d.id)).toEqual(['a.x', 'b.x', 'c.x']);
    expect(r.disabled[0]!.reasons.join()).toMatch(/cycle/);
  });
});

describe('disposables and drift', () => {
  it('disposes in reverse order, once, collecting errors', () => {
    const log: string[] = [];
    const s = new DisposableStore();
    s.add(toDisposable(() => log.push('a')));
    s.add({ dispose: () => { throw new Error('boom'); } });
    s.add(toDisposable(() => log.push('c')));
    s.dispose(); s.dispose();
    expect(log).toEqual(['c', 'a']);
    expect(s.errors).toHaveLength(1);
    s.add(toDisposable(() => log.push('late')));
    expect(log).toContain('late'); // adding after dispose disposes immediately
  });
  it('reports plugin drift only for plugins the document requires', () => {
    const a = [{ id: 'acme.seal', version: '1.0.0', sha256: 'aa' }, { id: 'acme.other', version: '1.0.0', sha256: 'bb' }];
    expect(pluginDrift(a, a, ['acme.seal'])).toEqual([]);
    expect(pluginDrift(a, [{ id: 'acme.seal', version: '1.1.0', sha256: 'cc' }], ['acme.seal'])).toEqual(['acme.seal changed from 1.0.0 to 1.1.0 since approval']);
    expect(pluginDrift(a, [{ id: 'acme.seal', version: '1.0.0', sha256: 'zz' }], ['acme.seal'])[0]).toMatch(/code changed/);
    expect(pluginDrift(a, [], ['acme.seal'])[0]).toMatch(/not loaded now/);
    expect(pluginDrift(a, [], ['acme.other', 'acme.unused']).length).toBe(1);
  });
});
