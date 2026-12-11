/**
 * Browser side of the core plugin runtime (Phase 2).
 *
 * The server lists what its plugins contribute (`/api/plugins/contributions`). Symbols and GS1
 * AIs are pure data and register at once; a plugin with a `main.core` entry (object type
 * renderers) is imported on demand — when a document that needs it is open, its tool is used,
 * or something renders/exports — through `ensurePluginsFor`, so no plugin code loads before
 * it is needed. `?safe=1` in the URL skips all plugin code (like the server's --safe-mode).
 */
import { CorePluginHost, corePluginData, ensurePluginsFor, missingPlugins, registryChanged, setPluginLoader, type CorePluginData } from '@openlabel/core';
import type { DeclarativeContributions } from '@openlabel/plugin-api';
import { useStore } from './store';

const browserSafeMode = (): boolean => new URLSearchParams(location.search).get('safe') === '1';

const host = new CorePluginHost({ version: 'web', apiVersion: 1, runtime: 'browser' }, (id) => ({
  info: (m) => console.info(`[plugin ${id}]`, m),
  warn: (m) => console.warn(`[plugin ${id}]`, m),
  error: (m) => console.error(`[plugin ${id}]`, m),
}));

let byId = new Map<string, { data: CorePluginData; url?: string }>();
const loading = new Map<string, Promise<void>>();
/** Load errors by plugin id, shown in the Plugins dialog and the inspector. */
export const pluginLoadErrors = new Map<string, string>();
const failedAt = new Map<string, number>();
/** Automatic retries wait this long after a failure (transient 404s heal; drags don't re-import per move). */
const FAILURE_COOLDOWN_MS = 30_000;

/** Load one plugin's core contributions (and code) into this page; resolves when done or failed. */
export function loadPlugin(id: string): Promise<void> {
  const entry = byId.get(id);
  if (!entry || host.isActive(id)) return Promise.resolve();
  let p = loading.get(id);
  // A settled failure stays cached only during the cooldown: once it has elapsed, a
  // later ensurePluginsFor (document change, render, …) must be able to retry.
  if (p && pluginLoadErrors.has(id) && Date.now() - (failedAt.get(id) ?? 0) >= FAILURE_COOLDOWN_MS) {
    loading.delete(id);
    p = undefined;
  }
  if (!p) {
    if (pluginLoadErrors.has(id) && Date.now() - (failedAt.get(id) ?? 0) < FAILURE_COOLDOWN_MS) return Promise.resolve();
    pluginLoadErrors.delete(id);
    failedAt.delete(id);
    p = host.load(entry.data, entry.url ? () => import(/* @vite-ignore */ new URL(entry.url!, location.href).href) : undefined)
      .then(() => { pluginLoadErrors.delete(id); failedAt.delete(id); })
      .catch((e: unknown) => {
        const msg = e instanceof Error ? e.message : String(e);
        pluginLoadErrors.set(id, msg);
        failedAt.set(id, Date.now());
        registryChanged(); // rerenders inspector/tool views so the failure (and Retry) replaces "Loading…"
        // Keep the settled promise cached during the cooldown: automatic retries on every
        // document change would re-import and re-toast per keystroke/drag. After the
        // cooldown (or via retryPluginLoad) loading is attempted again.
        useStore.getState().toast(`Plugin ${entry.data.name} could not load: ${msg}`, 'error');
      });
    loading.set(id, p);
  }
  return p;
}

/** Forget a failed load and try once more (the inspector's Retry button). */
export function retryPluginLoad(id: string): Promise<void> {
  loading.delete(id);
  pluginLoadErrors.delete(id);
  failedAt.delete(id);
  return loadPlugin(id);
}

/** Called once the contributions are known: registers data-only plugins, installs the loader. */
let runtimeIdentity: string | undefined;

/**
 * When the signed-in identity changes (or after sign-out), unload every plugin this
 * session activated: registries are per-user (allow-lists differ), and the previous
 * user's transports/renderers must not leak into the next user's designer.
 */
export async function resetPluginRuntimeForIdentity(identity: string | undefined): Promise<void> {
  if (identity === undefined) {
    if (runtimeIdentity === undefined) return;
    runtimeIdentity = undefined;
  } else {
    if (runtimeIdentity === identity) return;
    runtimeIdentity = identity;
  }
  try { await host.unload(); } catch { /* unload errors must not block sign-in */ }
  loading.clear();
  pluginLoadErrors.clear();
  failedAt.clear();
  pluginRuntimeInitialized = false;
  pluginRuntimeUnsubscribe?.();
  pluginRuntimeUnsubscribe = undefined;
  registryChanged();
}

let pluginRuntimeInitialized = false;
let pluginRuntimeUnsubscribe: (() => void) | undefined;

export function initPluginRuntime(c: DeclarativeContributions): void {
  if (browserSafeMode()) return;
  // Re-initialising (sign-out/in cycles, transports' own first use) must not stack another
  // store subscription each time: keep the first, refresh the registry data only.
  const already = pluginRuntimeInitialized;
  pluginRuntimeInitialized = true;
  const urls = new Map(c.coreModules.map((m) => [m.pluginId, m]));
  const ids = new Set<string>([...c.objectTypes, ...c.symbols, ...c.gs1Ais, ...(c.printTransports ?? [])].map((x) => x.pluginId));
  for (const m of c.coreModules) ids.add(m.pluginId);
  const names: Record<string, { version: string; name: string; hasCode: boolean }> = {};
  for (const id of ids) {
    const m = urls.get(id);
    const any = [...c.objectTypes, ...c.symbols, ...c.gs1Ais].find((x) => x.pluginId === id) as { pluginVersion?: string; pluginName?: string } | undefined;
    names[id] = { version: m?.version ?? any?.pluginVersion ?? '0.0.0', name: m?.name ?? any?.pluginName ?? id, hasCode: !!m };
  }
  byId = new Map(corePluginData(c, ids, names).map((d) => [d.id, { data: d, url: urls.get(d.id)?.url }]));
  setPluginLoader(async (wanted) => { await Promise.all(wanted.map(loadPlugin)); });
  // Data-only plugins (symbols, GS1 AIs) cost nothing: register them now.
  for (const [id, e] of byId) if (!e.url) void loadPlugin(id);
  // Whenever the open label needs a plugin that is not loaded yet, load it (opening a file,
  // undo, a template, a pasted object…). missingPlugins is a cheap synchronous scan.
  let last: unknown;
  const hasTemplatedSymbol = (d: Parameters<typeof missingPlugins>[0]): boolean => {
    const lists = [d.objects, ...((d.templates ?? []) as { objects?: unknown[] }[]).map((t) => t?.objects ?? [])];
    return lists.some((l) => Array.isArray(l) && l.some((o) => {
      const x = o as { type?: unknown; symbol?: unknown } | null;
      return !!x && x.type === 'symbol' && typeof x.symbol === 'string' && x.symbol.includes('{');
    }));
  };
  const check = (doc: Parameters<typeof missingPlugins>[0]) => {
    if (doc === last) return;
    last = doc;
    // A templated symbol id ({field}) names no plugin statically: load every known
    // plugin so the resolved symbol's owner is active whichever record supplies it.
    if (hasTemplatedSymbol(doc)) void Promise.all([...byId.entries()].filter(([, e]) => e.data.symbols.length > 0).map(([id]) => loadPlugin(id)));
    if (missingPlugins(doc).some((m) => byId.has(m.id) && !host.isActive(m.id))) void ensurePluginsFor(doc);
  };
  check(useStore.getState().doc);
  if (!already && !pluginRuntimeUnsubscribe) pluginRuntimeUnsubscribe = useStore.subscribe((s) => check(s.doc));
}
