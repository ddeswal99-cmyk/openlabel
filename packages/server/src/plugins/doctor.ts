/**
 * `openlabel plugin doctor`: checks a plugin folder before it is installed (or an installed one)
 * — manifest, contributions, templates, entry files and their imports — and optionally runs it:
 * activates the core entry and renders every object type, and activates the server entry
 * against stub services. Running executes the plugin's code in this process.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  collectDeclarative, compatibilityErrors, declarativeErrors, validateManifest,
  type HostInfo, type PluginManifest, type PluginTemplate,
} from '@openlabel/plugin-api';
import { CorePluginHost, assertDocument, corePluginData, emptyDocument, objectTypeDefaults, renderSVG, resetRegistries, type LabelObject } from '@openlabel/core';
import { PluginRouteTable } from './dispatcher.js';
import { HostEventBus, PluginConfigStore, PluginLogs, ServerPluginHost, ServiceRegistry } from './server-host.js';

export interface DoctorReport { dir: string; id?: string; version?: string; errors: string[]; warnings: string[]; notes: string[] }

/** Bare (non-relative) module specifiers imported by a source file. */
export function bareImports(src: string): string[] {
  const out = new Set<string>();
  const re = /\bimport\s*(?:[\w$*{}\s,]+?\s*from\s*)?["']([^"']+)["']|\bimport\s*\(\s*["']([^"']+)["']\s*\)|\brequire\s*\(\s*["']([^"']+)["']\s*\)|\bexport\s*[\w$*{}\s,]*?\s*from\s*["']([^"']+)["']/g;
  for (const m of src.matchAll(re)) {
    const spec = m[1] ?? m[2] ?? m[3] ?? m[4] ?? '';
    if (spec && !spec.startsWith('.') && !spec.startsWith('/')) out.add(spec);
  }
  return [...out].sort();
}

/** Heuristic: a minified/bundled copy of Preact (its private option hooks and vnode fields). */
export const looksLikeBundledPreact = (src: string): boolean =>
  /\.__H\b/.test(src) && /\.__[bek]\b/.test(src) && /(__v|__c|__P)\b/.test(src);

const inside = (dir: string, rel: string) => {
  const full = resolve(dir, rel);
  return full.startsWith(resolve(dir) + sep) ? full : undefined;
};

export async function doctorPlugin(dir: string, host: HostInfo, opts: { run?: boolean } = {}): Promise<DoctorReport> {
  const r: DoctorReport = { dir, errors: [], warnings: [], notes: [] };
  const file = join(dir, 'plugin.json');
  if (!existsSync(file)) { r.errors.push('plugin.json is missing'); return r; }
  let json: unknown;
  try { json = JSON.parse(readFileSync(file, 'utf8')); } catch (e) { r.errors.push(`plugin.json is not valid JSON (${(e as Error).message})`); return r; }
  const v = validateManifest(json);
  r.warnings.push(...v.warnings);
  if (!v.manifest) { r.errors.push(...v.errors); return r; }
  const m: PluginManifest = v.manifest;
  r.id = m.id; r.version = m.version;
  r.errors.push(...declarativeErrors(m), ...compatibilityErrors(m, host));

  for (const t of (m.contributes?.templates ?? []) as unknown as PluginTemplate[]) {
    try {
      const raw = t.file ? JSON.parse(readFileSync(inside(dir, t.file) ?? '', 'utf8')) : t.document;
      assertDocument(raw);
    } catch (e) { r.errors.push(`template "${t.id}": ${(e as Error).message}`); }
  }

  const entries = Object.entries(m.main ?? {}) as ['core' | 'web' | 'server', string][];
  for (const [rt, rel] of entries) {
    const full = inside(dir, rel);
    if (!full || !existsSync(full)) { r.errors.push(`main.${rt}: ${rel} not found`); continue; }
    const src = readFileSync(full, 'utf8');
    const kb = Math.round(statSync(full).size / 1024);
    r.notes.push(`main.${rt}: ${rel} (${kb} kB)`);
    if (kb > 2048) r.warnings.push(`main.${rt} is ${kb} kB; large entries slow down loading`);
    if (rel.endsWith('.js') && rt !== 'web') r.warnings.push(`main.${rt} is a .js file: name it .mjs so Node loads it as an ES module without a package.json`);
    const bare = bareImports(src);
    const node = bare.filter((s) => s.startsWith('node:'));
    const other = bare.filter((s) => !s.startsWith('node:'));
    if (rt === 'core' && bare.length) r.errors.push(`main.core imports ${bare.join(', ')}: core code must be self-contained and browser-safe (reach OpenLabel through ctx; bundle anything else)`);
    if (rt === 'server' && other.length) r.errors.push(`main.server imports ${other.join(', ')}: plugins cannot import packages at run time (the OpenLabel binary has no node_modules) — bundle them, and reach OpenLabel through ctx`);
    if (rt === 'server' && node.length) r.notes.push(`main.server uses ${node.join(', ')} (allowed; such access is not mediated by ctx)`);
    if (rt === 'web' && other.some((s) => !/^(preact|preact\/hooks|preact\/jsx-runtime)$/.test(s))) r.errors.push(`main.web imports ${other.join(', ')}: only preact, preact/hooks and preact/jsx-runtime are provided by the host`);
    if (looksLikeBundledPreact(src)) r.warnings.push(`main.${rt} appears to contain its own copy of Preact: mark preact, preact/hooks and preact/jsx-runtime as external so the host's single instance is used`);
  }

  if (opts.run && !r.errors.length) await trialRun(dir, m, host, r);
  return r;
}

async function trialRun(dir: string, m: PluginManifest, host: HostInfo, r: DoctorReport): Promise<void> {
  const url = (rel: string) => `${pathToFileURL(inside(dir, rel)!).href}?doctor=${Date.now()}`;
  const logs = new PluginLogs(() => undefined);
  const core = new CorePluginHost({ ...host, runtime: 'cli' }, (id) => logs.logger(id));
  const tmp = mkdtempSync(join(tmpdir(), 'openlabel-doctor-'));
  let server: ServerPluginHost | undefined;
  try {
    const contrib = collectDeclarative(m);
    const [data] = corePluginData(contrib, [m.id], { [m.id]: { version: m.version, name: m.displayName, hasCode: !!m.main?.core } });
    try {
      await core.load(data!, m.main?.core ? () => import(url(m.main!.core!)) : undefined);
      if (m.main?.core) r.notes.push('core entry activated');
    } catch (e) { r.errors.push(`core entry failed to activate: ${(e as Error).message}`); return; }
    for (const o of data!.objectTypes) {
      const doc = emptyDocument('doctor');
      doc.page = { ...doc.page, width: o.width + 4, height: o.height + 4, unit: 'mm' };
      doc.objects = [{ id: 'o', type: o.type, x: 2, y: 2, width: o.width, height: o.height, unit: 'mm', ...objectTypeDefaults(o.type) } as unknown as LabelObject];
      const inner = /<g id="o"[^>]*>([^]*)<\/g>/.exec(renderSVG(doc))?.[1] ?? '';
      if (/render failed/.test(inner)) r.errors.push(`object type ${o.type}: render threw with its default properties`);
      else if (!inner.trim()) r.warnings.push(`object type ${o.type}: drew nothing with its default properties (or registered no renderer)`);
      else r.notes.push(`object type ${o.type}: renders`);
    }
    if (m.main?.server) {
      const routes = new PluginRouteTable();
      server = new ServerPluginHost({
        routes, events: new HostEventBus(logs), services: new ServiceRegistry(), config: new PluginConfigStore(join(tmp, 'config.json')), logs,
        host, dataRoot: join(tmp, 'data'), documents: { get: () => undefined, list: () => [] }, audit: () => undefined,
      });
      try {
        await server.load(m, () => import(url(m.main!.server!)));
        r.notes.push(`server entry activated${routes.has(m.id) ? ' (routes mounted under /api/plugins/' + m.id + '/)' : ''}`);
      } catch (e) { r.errors.push(`server entry failed to activate: ${(e as Error).message}`); }
    }
    for (const l of logs.get(m.id)) if (l.level !== 'info') r.warnings.push(`log ${l.level}: ${l.message.split('\n')[0]}`);
  } finally {
    await server?.unload().catch(() => undefined);
    await core.unload().catch(() => undefined);
    resetRegistries();
    rmSync(tmp, { recursive: true, force: true });
  }
}
