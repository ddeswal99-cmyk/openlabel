/**
 * Server plugin runtime (Phase 3): runs `main.server` entries in-process with a `ctx` of host
 * services — routes (through the dispatcher), events, settings/secrets, a private data folder,
 * read-only documents, audit, services and a per-plugin log.
 *
 * Code runs with full access (no isolation until Phase 7); what this host guarantees is
 * lifecycle hygiene: a plugin that fails to activate, times out, or throws later is contained,
 * logged and rolled back, and everything it registered is disposed with it.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import {
  DisposableStore, toDisposable,
  type ConfigProperty, type Disposable, type HostEvents, type PluginManifest, type ServerPluginContext, type ServerPluginModule, type ServerRoute,
} from '@openlabel/plugin-api';
import type { PluginRoute, PluginRouteTable } from './dispatcher.js';

export const SERVER_ACTIVATION_TIMEOUT_MS = 5000;
const LOG_LINES = 300;

export function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    p.finally(() => clearTimeout(timer)),
    new Promise<T>((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} did not finish within ${ms / 1000} s`)), ms); }),
  ]);
}

// ------------------------------------------------------------------ logs ----------

export interface PluginLogLine { at: string; level: 'info' | 'warn' | 'error'; message: string }

/** Last lines logged by each plugin (core and server code, activation, route and event errors). */
export class PluginLogs {
  private lines = new Map<string, PluginLogLine[]>();
  /** `echo` also receives the level, plugin id and bare message (the server routes it into its log). */
  constructor(private echo: (line: string, level: PluginLogLine['level'], id: string, message: string) => void = (l) => console.warn(l)) {}
  write(id: string, level: PluginLogLine['level'], message: string): void {
    const list = this.lines.get(id) ?? [];
    list.push({ at: new Date().toISOString(), level, message: message.slice(0, 4000) });
    if (list.length > LOG_LINES) list.splice(0, list.length - LOG_LINES);
    this.lines.set(id, list);
    this.echo(`[plugin ${id}] ${level === 'info' ? '' : `${level}: `}${message}`, level, id, message);
  }
  get(id: string): PluginLogLine[] { return [...(this.lines.get(id) ?? [])]; }
  logger(id: string) {
    return {
      info: (m: string) => this.write(id, 'info', String(m)),
      warn: (m: string) => this.write(id, 'warn', String(m)),
      error: (m: string | Error) => this.write(id, 'error', m instanceof Error ? m.stack ?? m.message : String(m)),
    };
  }
}

// ------------------------------------------------------------------ settings ----------

export class ConfigError extends Error { readonly statusCode = 400; }

type Values = Record<string, string | number | boolean>;

/**
 * Plugin settings in `<plugins>/config.json` (mode 0600). Secrets live here too and are only
 * ever read by server code: the API reports whether a secret is set, never its value.
 */
export class PluginConfigStore {
  private data: Record<string, Values> = {};
  private listeners = new Map<string, Set<(key: string) => void>>();
  constructor(private file: string) {
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8')) as unknown;
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        // Keep only well-shaped entries: a hand-edited or damaged file must not put
        // objects/arrays where settings expect primitives.
        for (const [id, vals] of Object.entries(raw)) {
          if (!vals || typeof vals !== 'object' || Array.isArray(vals)) continue;
          this.data[id] = Object.fromEntries(
            Object.entries(vals).filter(([, v]) => ['string', 'number', 'boolean'].includes(typeof v)),
          ) as Values;
        }
      }
    } catch { /* none yet */ }
  }

  /** Effective values: stored, else the declared default. */
  values(manifest: PluginManifest): Record<string, unknown> {
    const props = manifest.configuration?.properties ?? {};
    const stored = this.data[manifest.id] ?? {};
    return Object.fromEntries(Object.entries(props).map(([k, p]) => [k, stored[k] ?? p.default]));
  }

  /** For the browser: non-secret values, and for secrets only whether they are set. */
  view(manifest: PluginManifest): { values: Record<string, unknown>; secretsSet: string[] } {
    const props = manifest.configuration?.properties ?? {};
    const all = this.values(manifest);
    return {
      values: Object.fromEntries(Object.entries(all).filter(([k]) => !props[k]!.secret)),
      secretsSet: Object.entries(props).filter(([k, p]) => p.secret && this.data[manifest.id]?.[k] !== undefined).map(([k]) => k),
    };
  }

  /**
   * Apply changes: a value sets the key, `null` resets it (to the default, or clears a secret);
   * keys not given are left alone. Validated against the declared schema.
   */
  update(manifest: PluginManifest, changes: Record<string, unknown>): string[] {
    const props = manifest.configuration?.properties ?? {};
    const errors: string[] = [];
    const next: Values = { ...(this.data[manifest.id] ?? {}) };
    const changed: string[] = [];
    for (const [k, v] of Object.entries(changes)) {
      const p = props[k];
      if (!p) { errors.push(`${k} is not a setting of ${manifest.id}`); continue; }
      if (v === null) { if (k in next) { delete next[k]; changed.push(k); } continue; }
      const e = checkValue(k, p, v);
      if (e) { errors.push(e); continue; }
      if (next[k] !== v) { next[k] = v as string | number | boolean; changed.push(k); }
    }
    if (errors.length) throw new ConfigError(errors.join('; '));
    if (!changed.length) return [];
    // Persist first, commit in memory only once the new values are on disk: a failed write
    // must leave the effective settings (and listeners) untouched, not silently diverge.
    const data = { ...this.data, [manifest.id]: next };
    if (!Object.keys(next).length) delete data[manifest.id];
    const tmp = `${this.file}.${randomBytes(4).toString('hex')}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
      renameSync(tmp, this.file);
    } catch (e) {
      try { rmSync(tmp, { force: true }); } catch { /* ignore */ }
      throw e;
    }
    try { chmodSync(this.file, 0o600); } catch { /* not supported (Windows) */ }
    this.data = data;
    for (const k of changed) for (const fn of [...(this.listeners.get(manifest.id) ?? [])]) { try { fn(k); } catch { /* listener errors are the plugin's */ } }
    return changed;
  }

  onChange(id: string, fn: (key: string) => void): Disposable {
    const set = this.listeners.get(id) ?? new Set();
    set.add(fn);
    this.listeners.set(id, set);
    return toDisposable(() => set.delete(fn));
  }
}

function checkValue(k: string, p: ConfigProperty, v: unknown): string | undefined {
  const ok = p.type === 'boolean' ? typeof v === 'boolean'
    : p.type === 'string' ? typeof v === 'string' && v.length <= 10_000
      : typeof v === 'number' && Number.isFinite(v) && (p.type === 'number' || Number.isInteger(v));
  if (!ok) return `${k} must be ${p.type === 'integer' ? 'a whole number' : p.type === 'string' ? 'text' : `a ${p.type}`}`;
  if (p.enum && !p.enum.includes(v as string | number)) return `${k} must be one of ${p.enum.join(', ')}`;
  if (typeof v === 'number' && ((p.minimum !== undefined && v < p.minimum) || (p.maximum !== undefined && v > p.maximum))) {
    return `${k} must be between ${p.minimum ?? '-∞'} and ${p.maximum ?? '∞'}`;
  }
  return undefined;
}

// ------------------------------------------------------------------ events / services ----------

const HOST_EVENT_NAMES = new Set<string>(['document:opened', 'document:changed', 'print:before', 'print:after', 'print:failed']);

/** Host events to plugin listeners. A listener that throws (or rejects) is logged, never propagated. */
export class HostEventBus {
  private listeners = new Map<keyof HostEvents, Set<{ id: string; fn: (e: never) => unknown }>>();
  constructor(private logs: PluginLogs) {}
  on<K extends keyof HostEvents>(id: string, name: K, fn: (e: HostEvents[K]) => unknown): Disposable {
    // A mistyped event name must fail loudly at activation, not silently never fire.
    if (!HOST_EVENT_NAMES.has(name)) throw new Error(`unknown host event "${String(name)}" (use one of: ${[...HOST_EVENT_NAMES].join(', ')})`);
    const set = this.listeners.get(name) ?? new Set();
    const entry = { id, fn: fn as (e: never) => unknown };
    set.add(entry);
    this.listeners.set(name, set);
    return toDisposable(() => set.delete(entry));
  }
  emit<K extends keyof HostEvents>(name: K, payload: HostEvents[K]): void {
    for (const { id, fn } of [...(this.listeners.get(name) ?? [])]) {
      try {
        const r = (fn as (e: HostEvents[K]) => unknown)(Object.freeze({ ...payload }) as HostEvents[K]);
        if (r && typeof (r as Promise<unknown>).catch === 'function') (r as Promise<unknown>).catch((e: unknown) => this.logs.write(id, 'error', `${name} listener failed: ${(e as Error)?.message ?? e}`));
      } catch (e) { this.logs.write(id, 'error', `${name} listener failed: ${(e as Error)?.message ?? e}`); }
    }
  }
}

export class ServiceRegistry {
  private services = new Map<string, { owner: string; api: unknown }>();
  register(owner: string, name: string, api: unknown): Disposable {
    if (typeof name !== 'string' || !name) throw new Error('service name is required');
    const cur = this.services.get(name);
    if (cur && cur.owner !== owner) throw new Error(`service "${name}" is already provided by ${cur.owner}`);
    const entry = { owner, api };
    this.services.set(name, entry);
    return toDisposable(() => { if (this.services.get(name) === entry) this.services.delete(name); });
  }
  get<T>(name: string): T | undefined { return this.services.get(name)?.api as T | undefined; }
}

// ------------------------------------------------------------------ host ----------

export interface ServerHostDeps {
  routes: PluginRouteTable;
  events: HostEventBus;
  services: ServiceRegistry;
  config: PluginConfigStore;
  logs: PluginLogs;
  host: { version: string; apiVersion: number };
  dataRoot: string;
  documents: ServerPluginContext['documents'];
  audit(entry: { action: string; detail?: string; documentId?: string }): void;
}

class PluginHttpError extends Error {
  constructor(public statusCode: number, message: string) { super(message); }
}

const ROLES = ['viewer', 'operator', 'designer', 'admin'];

export class ServerPluginHost {
  private active = new Map<string, { store: DisposableStore; module: ServerPluginModule }>();
  constructor(private deps: ServerHostDeps) {}

  isActive(id: string): boolean { return this.active.has(id); }

  /** Import and activate one plugin's server entry; on failure everything it registered is rolled back. */
  async load(manifest: PluginManifest, importCode: () => Promise<unknown>, timeoutMs = SERVER_ACTIVATION_TIMEOUT_MS): Promise<void> {
    const id = manifest.id;
    if (this.active.has(id)) return;
    const d = this.deps;
    const store = new DisposableStore();
    const logger = d.logs.logger(id);
    const dataDir = join(d.dataRoot, id);
    try {
      const module = await withTimeout(importCode(), timeoutMs, `Loading ${id} (server)`) as ServerPluginModule;
      if (typeof module?.activate !== 'function') throw new Error('its server entry does not export an activate(ctx) function');
      const canRoute = (manifest.permissions ?? []).includes('server.routes');
      // Routes accumulate across register() calls: each call adds a batch (its Disposable
      // removes just that batch), instead of replacing the plugin's earlier routes.
      const routeBatches = new Map<object, PluginRoute[]>();
      let mountedRoutes: Disposable | undefined;
      const remountRoutes = (): void => {
        // Per method+path stacks: a later batch overrides an earlier registration of
        // the same route (re-registering a handler updates it), and disposing the later
        // batch restores the earlier one instead of losing the route or failing to mount.
        const stacks = new Map<string, PluginRoute[]>();
        // Normalise the stack key the way find-my-way sees routes: a renamed param
        // (/x/:id → /x/:orderId) or a trailing slash is the SAME route to the router,
        // so re-registering either must override rather than fail the mount as a duplicate.
        const routeKey = (r: PluginRoute): string => {
          // Only PLAIN params merge (/x/:id ≡ /x/:orderId): a regex-constrained param
          // (/x/:id(\d+)) coexists with the plain one in find-my-way and must not merge.
          const p = (r.path.replace(/\/+$/, '') || '/').split('/').map((s) => (/^:[A-Za-z0-9_]+$/.test(s) ? ':' : s)).join('/');
          return `${r.method} ${p}`;
        };
        for (const batch of routeBatches.values()) {
          for (const r of batch) {
            const key = routeKey(r);
            const stack = stacks.get(key) ?? [];
            stack.push(r);
            stacks.set(key, stack);
          }
        }
        const all = [...stacks.values()].map((s) => s[s.length - 1]!);
        const next = all.length ? d.routes.mount(id, all) : undefined;
        mountedRoutes?.dispose();
        mountedRoutes = next;
      };
      const ctx: ServerPluginContext = {
        pluginId: id, version: manifest.version, runtime: 'server',
        host: { ...d.host, runtime: 'server' }, subscriptions: store, logger,
        get dataDir() { if (!existsSync(dataDir)) mkdirSync(dataDir, { recursive: true }); return dataDir; },
        config: {
          get: <T,>(key: string) => d.config.values(manifest)[key] as T | undefined,
          all: () => d.config.values(manifest),
          onChange: (fn) => store.add(d.config.onChange(id, fn)),
        },
        routes: {
          register: (routes: ServerRoute[]) => {
            if (!canRoute) throw new Error('routes need the "server.routes" permission in plugin.json');
            if (!Array.isArray(routes)) throw new Error('routes.register takes a list of routes');
            for (const r of routes) {
              if (!r || typeof r.handler !== 'function') throw new Error(`route ${r?.method} ${r?.path}: each route needs a handler function`);
              if (r.role !== undefined && !ROLES.includes(r.role)) throw new Error(`route ${r.method} ${r.path}: role must be one of ${ROLES.join(', ')}`);
            }
            const batch = {};
            routeBatches.set(batch, routes.map((r) => ({
              method: r.method, path: r.path, role: r.role,
              handler: async (req: Parameters<PluginRoute['handler']>[0], reply: Parameters<PluginRoute['handler']>[1]) => {
                try {
                  return await r.handler({ ...req, headers: stripCredentials(req.headers) }, reply as never);
                } catch (e) {
                  if (e instanceof PluginHttpError) throw e;
                  logger.error(`${r.method} ${r.path} failed: ${(e as Error)?.stack ?? e}`);
                  throw new PluginHttpError(500, `Plugin ${id} failed: ${(e as Error)?.message ?? e}`);
                }
              },
            })));
            try { remountRoutes(); } catch (e) { routeBatches.delete(batch); throw e; }
            return store.add(toDisposable(() => { if (routeBatches.delete(batch)) remountRoutes(); }));
          },
        },
        events: { on: (name, fn) => store.add(d.events.on(id, name, fn)) },
        services: {
          register: (name, api) => store.add(d.services.register(id, name, api)),
          get: (name) => d.services.get(name),
        },
        documents: d.documents,
        audit: { record: (action, detail, documentId) => d.audit({ action: `plugin:${id}:${String(action).slice(0, 80)}`, detail: detail?.slice(0, 500), documentId }) },
        error: (status, message) => new PluginHttpError(Number.isInteger(status) && status >= 400 && status <= 599 ? status : 500, String(message)),
      };
      await withTimeout(Promise.resolve(module.activate(ctx)), timeoutMs, `Activating ${id} (server)`);
      this.active.set(id, { store, module });
    } catch (e) {
      store.dispose();
      throw e;
    }
  }

  async unload(id?: string): Promise<void> {
    for (const pid of id ? [id] : [...this.active.keys()].reverse()) {
      const a = this.active.get(pid);
      if (!a) continue;
      this.active.delete(pid);
      try { await withTimeout(Promise.resolve(a.module.deactivate?.()), SERVER_ACTIVATION_TIMEOUT_MS, `Deactivating ${pid}`); }
      catch (e) { this.deps.logs.write(pid, 'error', (e as Error).message); }
      a.store.dispose();
    }
  }
}

function stripCredentials(h: Record<string, string | string[] | undefined>): Record<string, string | string[] | undefined> {
  const out = { ...h };
  delete out.authorization;
  delete out.cookie;
  delete out['x-openlabel-csrf'];
  delete out['x-csrf-token'];
  return out;
}
