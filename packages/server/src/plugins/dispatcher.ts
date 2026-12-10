/**
 * Plugin route dispatcher (Phase 0 spike; used by the Phase 3 server plugin host).
 *
 * Fastify cannot add or remove routes once the server is ready, so plugins never call
 * `app.get(...)`. Instead one catch-all route, registered at boot, forwards
 * `/api/plugins/<pluginId>/<path>` to a router the plugin owns. Mounting and unmounting is a
 * map update, so enabling, disabling and reloading a plugin needs no restart. The global
 * `onRequest` auth hook has already run when the dispatcher sees a request; each plugin
 * route additionally declares the minimum role it needs.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import findMyWay, { type HTTPMethod } from 'find-my-way';
import type { Disposable } from '@openlabel/plugin-api';
import { hasPermission, type Role } from '@openlabel/core/node';

export type PluginRouteMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export interface PluginRouteRequest {
  params: Record<string, string>;
  query: Record<string, unknown>;
  body: unknown;
  headers: FastifyRequest['headers'];
  role: Role;
  user?: string;
}

export interface PluginRoute {
  method: PluginRouteMethod;
  /** Path relative to the plugin prefix, e.g. `/orders/:id`. */
  path: string;
  /** Minimum role (default `operator`; GET routes default to `viewer`). */
  role?: Role;
  handler: (req: PluginRouteRequest, reply: FastifyReply) => unknown;
}

const METHODS: PluginRouteMethod[] = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];
const PLUGIN_ID = /^[a-z0-9][a-z0-9-]{0,48}\.[a-z0-9][a-z0-9-]{0,48}$/;

class RouteError extends Error {
  constructor(public statusCode: number, message: string) { super(message); }
}

type Handle = { route: PluginRoute; role: Role };

export class PluginRouteTable {
  private routers = new Map<string, ReturnType<typeof findMyWay<findMyWay.HTTPVersion.V1>>>();

  /** Mount a plugin's routes. Replaces any previous mount (reload); dispose to unmount. */
  mount(pluginId: string, routes: PluginRoute[]): Disposable {
    if (!PLUGIN_ID.test(pluginId)) throw new Error(`invalid plugin id: ${pluginId}`);
    const router = findMyWay({ ignoreTrailingSlash: true, caseSensitive: true });
    for (const r of routes) {
      if (!METHODS.includes(r.method)) throw new Error(`${pluginId}: unsupported method ${r.method}`);
      if (typeof r.path !== 'string' || !r.path.startsWith('/') || r.path.includes('..')) throw new Error(`${pluginId}: route path must start with / (got ${r.path})`);
      const handle: Handle = { route: r, role: r.role ?? (r.method === 'GET' ? 'viewer' : 'operator') };
      // find-my-way throws on duplicate method+path: a plugin bug surfaces at mount, not at request time.
      router.on(r.method as HTTPMethod, r.path, () => undefined, handle);
    }
    this.routers.set(pluginId, router);
    return { dispose: () => { if (this.routers.get(pluginId) === router) this.routers.delete(pluginId); } };
  }

  has(pluginId: string): boolean { return this.routers.has(pluginId); }

  /** Register the single catch-all route. Call once, before `listen()`. `canUsePlugins`
   *  is the host's per-account gate (false = plugins are off for the caller, or this plugin
   *  is not on the account's allow-list). */
  register(app: FastifyInstance, canUsePlugins?: (req: FastifyRequest, pluginId: string) => boolean): void {
    app.route({
      method: METHODS,
      url: '/api/plugins/:pluginId/*',
      handler: async (req, reply) => {
        const { pluginId, '*': rest } = req.params as { pluginId: string; '*': string };
        // Gate before routing: a refused account must not learn which plugin routes exist.
        if (canUsePlugins && !canUsePlugins(req, pluginId)) throw new RouteError(403, 'This plugin is not enabled for your account');
        const router = this.routers.get(pluginId);
        if (!router) throw new RouteError(404, `Plugin not active: ${pluginId}`);
        const found = router.find(req.method as HTTPMethod, `/${rest}`);
        if (!found) throw new RouteError(404, `No route ${req.method} /${rest} in plugin ${pluginId}`);
        const { route, role } = found.store as Handle;
        if (!hasPermission(req.role, role)) throw new RouteError(403, `Requires ${role} role`);
        const out = await route.handler({
          params: { ...(found.params as Record<string, string>) },
          query: (req.query ?? {}) as Record<string, unknown>,
          body: req.body, headers: req.headers, role: req.role, user: req.user,
        }, reply);
        // A handler that returns nothing (and did not send) answers 204 instead of hanging.
        if (out === undefined && !reply.sent) return reply.code(reply.statusCode === 200 ? 204 : reply.statusCode).send();
        return out;
      },
    });
  }
}
