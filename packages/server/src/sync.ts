/**
 * Server-to-server synchronisation (e.g. an on-prem OpenLabel and a hosted one).
 * Last-writer-wins by `updatedAt`; documents identical on both sides are skipped.
 * Signatures and approval status travel with the document.
 */
import type { DocumentStore, StoredDocument } from './store.js';

export interface SyncResult { pushed: string[]; pulled: string[]; skipped: number; errors: string[] }

interface Listed { id: string; updatedAt: string; rev: number }

async function call<T>(base: string, token: string | undefined, path: string, body?: unknown): Promise<T> {
  const res = await fetch(new URL(path, base), {
    method: body === undefined ? 'GET' : 'POST',
    headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`${path}: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
  return res.json() as Promise<T>;
}

export async function syncDocuments(
  store: DocumentStore, remote: string, token: string | undefined, direction: 'push' | 'pull' | 'both', by = 'sync',
): Promise<SyncResult> {
  const result: SyncResult = { pushed: [], pulled: [], skipped: 0, errors: [] };
  const remoteList = await call<Listed[]>(remote, token, '/api/documents');
  const remoteById = new Map(remoteList.map((d) => [d.id, d]));
  const localById = new Map(store.list().map((d) => [d.id, d]));

  if (direction !== 'pull') {
    for (const [id, local] of localById) {
      const r = remoteById.get(id);
      if (r && r.updatedAt >= local.updatedAt) { if (r.updatedAt === local.updatedAt) result.skipped++; continue; }
      try {
        await call(remote, token, '/api/sync/receive', { stored: store.get(id) });
        result.pushed.push(id);
      } catch (e) { result.errors.push(`push ${id}: ${(e as Error).message}`); }
    }
  }
  if (direction !== 'push') {
    for (const [id, r] of remoteById) {
      const local = localById.get(id);
      if (local && local.updatedAt >= r.updatedAt) { if (local.updatedAt === r.updatedAt && direction === 'pull') result.skipped++; continue; }
      try {
        const full = await call<StoredDocument>(remote, token, `/api/documents/${encodeURIComponent(id)}?full=1`);
        store.putSynced(full, by);
        result.pulled.push(id);
      } catch (e) { result.errors.push(`pull ${id}: ${(e as Error).message}`); }
    }
  }
  return result;
}
