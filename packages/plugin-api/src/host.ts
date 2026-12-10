/**
 * Host API surface handed to a plugin's `activate(ctx)`. Draft for apiVersion 1: the shape is
 * fixed here so the SDK and hosts agree; individual services land with the phase that needs
 * them (registries in Phase 2, server in 3, web in 4).
 *
 * Rules every runtime enforces:
 *  - plugins reach the host only through `ctx` (no bare imports of host packages; the Bun
 *    binary has no node_modules next to plugins and versions must never skew);
 *  - every registration returns a Disposable and is also tracked in `ctx.subscriptions`, so
 *    disabling a plugin removes all of its contributions;
 *  - document edits go through `ctx.documents.transact` (one undo step, validation, conflict
 *    detection) — never by mutating host state.
 */
import type { PluginManifest } from './manifest.js';

export interface Disposable { dispose(): void }

/** Collects disposables; disposing it disposes them all in reverse order, once, never throwing. */
export class DisposableStore implements Disposable {
  private items: Disposable[] = [];
  private disposed = false;
  readonly errors: unknown[] = [];
  add<T extends Disposable>(d: T): T {
    if (this.disposed) { try { d.dispose(); } catch (e) { this.errors.push(e); } return d; }
    this.items.push(d);
    return d;
  }
  get size(): number { return this.items.length; }
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const d of this.items.reverse()) { try { d.dispose(); } catch (e) { this.errors.push(e); } }
    this.items = [];
  }
}

export const toDisposable = (fn: () => void): Disposable => {
  let done = false;
  return { dispose: () => { if (!done) { done = true; fn(); } } };
};

export interface PluginLogger { info(msg: string): void; warn(msg: string): void; error(msg: string | Error): void }

/** Typed host events (WordPress-style actions). Filters are separate and priority-ordered. */
export interface HostEvents {
  'document:opened': { documentId: string };
  'document:changed': { documentId: string };
  'print:before': { documentId: string; format: string; records: number };
  'print:after': { documentId: string; jobId: string; labels: number };
  'print:failed': { documentId: string; error: string };
}

export interface PluginContextBase {
  readonly manifest: PluginManifest;
  readonly runtime: 'core' | 'web' | 'server';
  /** Host version and plugin API generation. */
  readonly host: { version: string; apiVersion: number };
  readonly subscriptions: DisposableStore;
  readonly logger: PluginLogger;
  readonly config: { get<T = unknown>(key: string): T | undefined; onChange(fn: (key: string) => void): Disposable };
  readonly events: { on<K extends keyof HostEvents>(name: K, fn: (e: HostEvents[K]) => void): Disposable };
  /** Inter-plugin services (extension points another plugin consumes). */
  readonly services: { register<T>(name: string, api: T): Disposable; get<T>(name: string): T | undefined };
}

/** One entry of the plugin set recorded with approvals and print jobs (plugin drift detection). */
export interface PluginFingerprint { id: string; version: string; sha256: string }

/**
 * Compare the plugin set recorded at approval with the current one. Only plugins the
 * document requires matter. Per the user decision, drift warns and is audited — it does
 * not block printing.
 */
export function pluginDrift(approved: PluginFingerprint[], current: PluginFingerprint[], required: string[]): string[] {
  const a = new Map(approved.map((p) => [p.id, p]));
  const c = new Map(current.map((p) => [p.id, p]));
  const out: string[] = [];
  for (const id of [...new Set(required)].sort()) {
    const was = a.get(id), now = c.get(id);
    if (!now && was) out.push(`${id} ${was.version} was used at approval but is not loaded now`);
    else if (now && !was) out.push(`${id} ${now.version} is loaded but was not part of the approval`);
    else if (now && was && (now.version !== was.version || now.sha256 !== was.sha256)) {
      out.push(now.version !== was.version ? `${id} changed from ${was.version} to ${now.version} since approval` : `${id} ${now.version} code changed since approval`);
    }
  }
  return out;
}
