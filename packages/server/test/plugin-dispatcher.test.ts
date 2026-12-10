/** Phase 0 spike: plugin routes can be mounted/unmounted while the server runs, through one
 * catch-all route, because Fastify itself refuses new routes after ready (proved below). */
import { afterEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { PluginRouteTable } from '../src/plugins/dispatcher.js';

let app: FastifyInstance | undefined;
afterEach(async () => { await app?.close(); app = undefined; });

async function boot() {
  app = Fastify();
  // Stand-in for the real auth hook: role comes from a header (the real one uses bearer tokens).
  app.decorateRequest('role', 'viewer');
  app.addHook('onRequest', async (req) => { req.role = (req.headers['x-role'] as never) ?? 'viewer'; req.user = 'tester'; });
  const table = new PluginRouteTable();
  table.register(app);
  await app.listen({ port: 0, host: '127.0.0.1' });
  return { app, table };
}

describe('plugin route dispatcher', () => {
  it('Fastify refuses to add routes after listen (why the dispatcher exists)', async () => {
    const { app } = await boot();
    expect(() => app.get('/api/late', async () => 'x')).toThrow();
  });

  it('mounts, reloads and unmounts plugin routes on a running server', async () => {
    const { app, table } = await boot();
    const get = (url: string, role = 'viewer') => app.inject({ method: 'GET', url, headers: { 'x-role': role } });
    expect((await get('/api/plugins/acme.erp/orders/7')).statusCode).toBe(404);

    const v1 = table.mount('acme.erp', [
      { method: 'GET', path: '/orders/:id', handler: (req) => ({ v: 1, id: req.params.id, user: req.user }) },
      { method: 'POST', path: '/sync', handler: (req) => ({ synced: req.body }) },
      { method: 'DELETE', path: '/cache', role: 'admin', handler: () => ({ cleared: true }) },
    ]);
    expect((await get('/api/plugins/acme.erp/orders/7')).json()).toEqual({ v: 1, id: '7', user: 'tester' });
    // Role checks per route: POST defaults to operator, the admin route needs admin.
    const post = (role: string) => app.inject({ method: 'POST', url: '/api/plugins/acme.erp/sync', headers: { 'x-role': role }, payload: { n: 1 } });
    expect((await post('viewer')).statusCode).toBe(403);
    expect((await post('operator')).json()).toEqual({ synced: { n: 1 } });
    expect((await app.inject({ method: 'DELETE', url: '/api/plugins/acme.erp/cache', headers: { 'x-role': 'designer' } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'DELETE', url: '/api/plugins/acme.erp/cache', headers: { 'x-role': 'admin' } })).statusCode).toBe(200);
    expect((await get('/api/plugins/acme.erp/missing')).statusCode).toBe(404);

    // Reload: the new mount replaces the old one; disposing the stale handle is harmless.
    const v2 = table.mount('acme.erp', [{ method: 'GET', path: '/orders/:id', handler: (req) => ({ v: 2, id: req.params.id }) }]);
    v1.dispose();
    expect((await get('/api/plugins/acme.erp/orders/9')).json()).toEqual({ v: 2, id: '9' });
    v2.dispose();
    expect((await get('/api/plugins/acme.erp/orders/9')).statusCode).toBe(404);
    expect(table.has('acme.erp')).toBe(false);
  });

  it('isolates plugins and rejects bad mounts at mount time', async () => {
    const { app, table } = await boot();
    table.mount('acme.a', [{ method: 'GET', path: '/x', handler: () => 'a' }]);
    table.mount('acme.b', [{ method: 'GET', path: '/x', handler: () => 'b' }]);
    expect((await app.inject('/api/plugins/acme.b/x')).body).toBe('b');
    expect(() => table.mount('Bad Id', [])).toThrow(/invalid plugin id/);
    expect(() => table.mount('acme.c', [{ method: 'GET', path: 'x', handler: () => 1 }])).toThrow(/must start with/);
    expect(() => table.mount('acme.c', [{ method: 'GET', path: '/d', handler: () => 1 }, { method: 'GET', path: '/d', handler: () => 2 }])).toThrow();
  });
});
