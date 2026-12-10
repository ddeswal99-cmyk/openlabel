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
  /** A stored label was saved, signed, synced or deleted. */
  'document:changed': { documentId: string; rev?: number; status?: string; user?: string };
  'print:before': { documentId: string; format: string; records: number; user?: string };
  /** `reprint` is true when the job replays an earlier one (Reprint list). */
  'print:after': { documentId: string; jobId: string; labels: number; format: string; target?: string; user?: string; reprint?: boolean };
  'print:failed': { documentId: string; error: string; format: string; user?: string };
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
 * not block printing. `baseline` names when the recorded set was taken ("approval" for an
 * approval signature, "the original print" for a reprint) and words the messages.
 */
export function pluginDrift(approved: PluginFingerprint[], current: PluginFingerprint[], required: string[], baseline = 'approval'): string[] {
  const a = new Map(approved.map((p) => [p.id, p]));
  const c = new Map(current.map((p) => [p.id, p]));
  const out: string[] = [];
  for (const id of [...new Set(required)].sort()) {
    const was = a.get(id), now = c.get(id);
    if (!now && was) out.push(`${id} ${was.version} was recorded at ${baseline} but is not loaded now`);
    else if (now && !was) out.push(`${id} ${now.version} is loaded but was not recorded at ${baseline}`);
    else if (now && was && (now.version !== was.version || now.sha256 !== was.sha256)) {
      out.push(now.version !== was.version ? `${id} changed from ${was.version} to ${now.version} since ${baseline}` : `${id} ${now.version} code changed since ${baseline}`);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Server runtime (Phase 3): what a plugin's `main.server` entry gets in `activate(ctx)`.
// Server plugin code runs in the OpenLabel process with full access (isolation is Phase 7);
// these services are the supported surface, and everything registered through them is removed
// when the plugin is disabled, fails, or the server restarts.
// ---------------------------------------------------------------------------------------------

export type HostRole = 'viewer' | 'operator' | 'designer' | 'admin';

export interface ServerRouteRequest {
  params: Record<string, string>;
  query: Record<string, unknown>;
  body: unknown;
  /** Request headers without credentials (authorization and cookie are removed). */
  headers: Record<string, string | string[] | undefined>;
  /** Role and user of the caller (already authenticated by OpenLabel). */
  role: HostRole;
  user?: string;
}

/** Minimal reply: set a status/headers, or just return a value (sent as JSON, or as-is for strings/buffers). */
export interface ServerRouteReply {
  code(status: number): ServerRouteReply;
  header(name: string, value: string): ServerRouteReply;
  type(contentType: string): ServerRouteReply;
}

export interface ServerRoute {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  /** Relative to `/api/plugins/<pluginId>`, e.g. `/orders/:id`. */
  path: string;
  /** Minimum role; default `viewer` for GET and `operator` otherwise. */
  role?: HostRole;
  handler(req: ServerRouteRequest, reply: ServerRouteReply): unknown;
}

export interface ServerPluginContext {
  readonly pluginId: string;
  readonly version: string;
  readonly runtime: 'server';
  readonly host: { version: string; apiVersion: number; runtime: 'server' };
  readonly subscriptions: DisposableStore;
  readonly logger: PluginLogger;
  /** A private folder for this plugin's files (`<data-dir>/plugin-data/<id>`), kept across updates. */
  readonly dataDir: string;
  /** Settings declared in `configuration` (secrets included: server-side only). */
  readonly config: {
    get<T = unknown>(key: string): T | undefined;
    all(): Record<string, unknown>;
    onChange(fn: (key: string) => void): Disposable;
  };
  /** HTTP routes under `/api/plugins/<pluginId>/…` (needs the `server.routes` permission declared). */
  readonly routes: { register(routes: ServerRoute[]): Disposable };
  readonly events: { on<K extends keyof HostEvents>(name: K, fn: (e: HostEvents[K]) => void | Promise<void>): Disposable };
  /** Inter-plugin services: one owner per name. */
  readonly services: { register<T>(name: string, api: T): Disposable; get<T>(name: string): T | undefined };
  /** Read-only access to stored labels. */
  readonly documents: {
    get(id: string): { id: string; rev: number; status: string; document: unknown } | undefined;
    list(): { id: string; name: string; rev: number; status: string }[];
  };
  /** Write an entry to OpenLabel's audit log (action is prefixed `plugin:<id>:`). */
  readonly audit: { record(action: string, detail?: string, documentId?: string): void };
  /** An error a route handler can throw to answer with that HTTP status. */
  error(status: number, message: string): Error;
}

export interface ServerPluginModule {
  activate?(ctx: ServerPluginContext): void | Promise<void>;
  deactivate?(): void | Promise<void>;
}
