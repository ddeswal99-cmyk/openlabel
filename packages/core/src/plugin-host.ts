/**
 * Core plugin host, shared by the server (all plugins at startup) and the browser (on demand):
 * registers a plugin's data contributions (object type declarations, symbols, GS1 AIs) and
 * runs its `main.core` entry with a `ctx` limited to core services.
 *
 * Plugins reach the host only through `ctx` (no imports of host packages), and every
 * registration goes into `ctx.subscriptions`, so unloading a plugin removes all of it.
 */
import { DisposableStore, type DeclarativeContributions } from '@openlabel/plugin-api';
import { registerGs1Ais } from './gs1.js';
import { registerSymbols } from './shapes.js';
import {
  defineObjectType, getObjectType, getPrintTransport, markPluginLoaded, registerPrintTransport, setObjectTypeRenderer,
  type Disposable, type ObjectTypeRenderer, type PrintTransportDef, type PropertySchema,
} from './registry.js';

/** One plugin's core-relevant contributions (as served by `/api/plugins/contributions`). */
export interface CorePluginData {
  id: string;
  version: string;
  name: string;
  objectTypes: DeclarativeContributions['objectTypes'];
  symbols: DeclarativeContributions['symbols'];
  gs1Ais: DeclarativeContributions['gs1Ais'];
  printTransports: DeclarativeContributions['printTransports'];
  /** Whether the plugin has a `main.core` entry to activate. */
  hasCode: boolean;
}

/** Split all contributions into per-plugin core data. */
export function corePluginData(c: DeclarativeContributions, ids: Iterable<string>, names: Record<string, { version: string; name: string; hasCode: boolean }>): CorePluginData[] {
  return [...ids].map((id) => ({
    id, version: names[id]!.version, name: names[id]!.name, hasCode: names[id]!.hasCode,
    objectTypes: c.objectTypes.filter((o) => o.pluginId === id),
    symbols: c.symbols.filter((s) => s.pluginId === id),
    gs1Ais: c.gs1Ais.filter((a) => a.pluginId === id),
    printTransports: c.printTransports?.filter((tr) => tr.pluginId === id) ?? [],
  }));
}

export interface CoreLogger { info(msg: string): void; warn(msg: string): void; error(msg: string | Error): void }

/** What a plugin's core entry receives in `activate(ctx)` (apiVersion 1, core runtime). */
export interface CorePluginContext {
  readonly pluginId: string;
  readonly version: string;
  readonly runtime: 'core';
  readonly host: { version: string; apiVersion: number; runtime: 'server' | 'browser' | 'cli' };
  readonly subscriptions: DisposableStore;
  readonly logger: CoreLogger;
  readonly objectTypes: {
    /** Attach the renderer for an object type declared in plugin.json (`contributes.objectTypes[].id`). */
    register(localId: string, renderer: ObjectTypeRenderer): Disposable;
  };
  readonly transports: {
    /** Register a browser print transport declared in plugin.json (`contributes.transports[].id`). */
    register(localId: string, def: PrintTransportDef): Disposable;
  };
}

export interface CorePluginModule {
  activate?(ctx: CorePluginContext): void | Promise<void>;
  deactivate?(): void | Promise<void>;
}

export const ACTIVATION_TIMEOUT_MS = 5000;

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    p.finally(() => clearTimeout(timer)),
    new Promise<T>((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} did not finish within ${ms / 1000} s`)), ms); }),
  ]);
}

interface Active { store: DisposableStore; module?: CorePluginModule; version: string }

export class CorePluginHost {
  private active = new Map<string, Active>();
  private inflight = new Map<string, { promise: Promise<void>; token: object }>();
  constructor(private host: CorePluginContext['host'], private logger: (pluginId: string) => CoreLogger) {}

  isActive(id: string): boolean { return this.active.has(id); }

  /**
   * Register a plugin's data and, when it has core code, import and activate it. On any error
   * the plugin's registrations are rolled back and the error is thrown (the caller reports it);
   * other plugins are unaffected. Concurrent loads of the same plugin share one activation;
   * loading a different version while one is active is an explicit error, never a silent no-op.
   */
  async load(data: CorePluginData, importCode?: () => Promise<unknown>, timeoutMs = ACTIVATION_TIMEOUT_MS): Promise<void> {
    const active = this.active.get(data.id);
    if (active) {
      if (active.version !== data.version) throw new Error(`Plugin ${data.id} is already loaded at version ${active.version} (requested ${data.version})`);
      return;
    }
    const running = this.inflight.get(data.id);
    if (running) return running.promise;
    const token = {};
    const promise = this.loadOnce(data, importCode, timeoutMs, token)
      .finally(() => { if (this.inflight.get(data.id)?.promise === promise) this.inflight.delete(data.id); });
    this.inflight.set(data.id, { promise, token });
    return promise;
  }

  private async loadOnce(data: CorePluginData, importCode: (() => Promise<unknown>) | undefined, timeoutMs: number, token: object): Promise<void> {
    const store = new DisposableStore();
    try {
      if (data.symbols.length) store.add(registerSymbols(data.id, data.symbols.map((s) => ({ id: s.id.slice(data.id.length + 1), label: s.label, d: s.d, solid: s.solid }))));
      if (data.gs1Ais.length) store.add(registerGs1Ais(data.id, data.gs1Ais.map((a) => ({ ai: a.ai, name: a.name, length: a.length, max: a.max, numeric: a.numeric }))));
      for (const o of data.objectTypes) {
        store.add(defineObjectType({
          type: o.type, pluginId: data.id, pluginVersion: data.version, pluginName: data.name, label: o.label, icon: o.icon,
          width: o.width, height: o.height, properties: o.properties as Record<string, PropertySchema>, print: o.print,
        }));
      }
      let module: CorePluginModule | undefined;
      if (data.hasCode && importCode) {
        module = await withTimeout(importCode(), timeoutMs, `Loading ${data.id}`) as CorePluginModule;
        if (typeof module?.activate !== 'function') throw new Error('its core entry does not export an activate(ctx) function');
        const declared = new Set(data.objectTypes.map((o) => o.type));
        const ctx: CorePluginContext = {
          pluginId: data.id, version: data.version, runtime: 'core', host: this.host, subscriptions: store, logger: this.logger(data.id),
          objectTypes: {
            register: (localId, renderer) => {
              const type = `${data.id}:${localId}`;
              if (!declared.has(type)) throw new Error(`object type "${localId}" is not declared in contributes.objectTypes`);
              return store.add(setObjectTypeRenderer(type, renderer));
            },
          },
          transports: {
            register: (localId, def) => {
              const qualified = `${data.id}:${localId}`;
              if (!data.printTransports.some((tr) => tr.id === qualified)) throw new Error(`print transport "${localId}" is not declared in contributes.printTransports`);
              return store.add(registerPrintTransport(data.id, localId, def));
            },
          },
        };
        await withTimeout(Promise.resolve(module.activate(ctx)), timeoutMs, `Activating ${data.id}`);
        const missing = data.objectTypes.filter((o) => !getObjectType(o.type)?.renderer).map((o) => o.type);
        if (missing.length) this.logger(data.id).warn(`declared object types without a renderer: ${missing.join(', ')}`);
        // Print transports register from the browser entry, so only a browser-runtime load
        // can judge them; server/cli loads would always false-alarm.
        if (this.host.runtime === 'browser') {
          const unregistered = data.printTransports.filter((tr) => !getPrintTransport(tr.id)).map((tr) => tr.id);
          if (unregistered.length) this.logger(data.id).warn(`declared print transports never registered: ${unregistered.join(', ')}`);
        }
      }
      store.add(markPluginLoaded(data.id, data.version, data.name));
      if (this.inflight.get(data.id)?.token !== token) { store.dispose(); return; } // unload() ran while this load was in flight
      this.active.set(data.id, { store, module, version: data.version });
    } catch (e) {
      store.dispose();
      throw e;
    }
  }

  /** Unload one plugin (or all): run `deactivate`, then dispose every registration. */
  async unload(id?: string): Promise<void> {
    if (id) this.inflight.delete(id); else this.inflight.clear();
    for (const pid of id ? [id] : [...this.active.keys()].reverse()) {
      const a = this.active.get(pid);
      if (!a) continue;
      this.active.delete(pid);
      try { await withTimeout(Promise.resolve(a.module?.deactivate?.()), ACTIVATION_TIMEOUT_MS, `Deactivating ${pid}`); }
      catch (e) { this.logger(pid).error(e as Error); }
      a.store.dispose();
    }
  }
}
