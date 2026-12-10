/**
 * Server-to-server synchronisation (e.g. an on-prem OpenLabel and a hosted one).
 * Last-writer-wins by (updatedAt, rev, status rank) — transitions bump updatedAt, so an
 * approval is "newer" than a draft saved earlier elsewhere. Signatures and approval
 * status travel with the document. Deletions propagate via tombstones.
 */
import { assertDocument } from '@openlabel/core';
import type { DocumentStore, StoredDocument } from './store.js';

export interface SyncResult { pushed: string[]; pulled: string[]; skipped: number; errors: string[] }

interface Listed { id: string; updatedAt: string; rev: number; status?: string }

async function call<T>(base: string, token: string | undefined, path: string, body?: unknown, method?: string): Promise<T> {
  const res = await fetch(new URL(path, base), {
    method: method ?? (body === undefined ? 'GET' : 'POST'),
    headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`${path}: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
  const buf = await res.arrayBuffer();
  if (buf.byteLength > 50 * 1024 * 1024) throw new Error(`${path}: response exceeds 50 MB`);
  return JSON.parse(new TextDecoder().decode(buf)) as T;
}

const statusRank = (s?: string): number => (s === 'approved' ? 3 : s === 'review' ? 2 : s === 'retired' ? 1 : 0);

/** Compare two listings: updatedAt first, then revision, then workflow status. */
function cmpListed(a: Listed, b: Listed): number {
  if (a.updatedAt !== b.updatedAt) return a.updatedAt < b.updatedAt ? -1 : 1;
  if (a.rev !== b.rev) return a.rev - b.rev;
  return statusRank(a.status) - statusRank(b.status);
}

export async function syncDocuments(
  store: DocumentStore, remote: string, token: string | undefined, direction: 'push' | 'pull' | 'both', by = 'sync',
): Promise<SyncResult> {
  const result: SyncResult = { pushed: [], pulled: [], skipped: 0, errors: [] };
  const remoteList = await call<Listed[]>(remote, token, '/api/documents');
  const remoteById = new Map(remoteList.map((d) => [d.id, d]));
  const localById = new Map(store.list().map((d) => [d.id, d]));
  const tombstones = new Map(store.listTombstones?.() ?? []);

  if (direction !== 'pull') {
    // Propagate local deletions newer than the remote copy.
    for (const [id, at] of tombstones) {
      const r = remoteById.get(id);
      if (!r || at < r.updatedAt) continue;
      try {
        await call(remote, token, `/api/documents/${encodeURIComponent(id)}`, undefined, 'DELETE');
        result.pushed.push(id);
      } catch (e) { result.errors.push(`delete ${id}: ${(e as Error).message}`); }
    }
    for (const [id, local] of localById) {
      const r = remoteById.get(id);
      if (r && cmpListed(r, local) >= 0) { if (cmpListed(r, local) === 0) result.skipped++; continue; }
      try {
        const res = await call<{ ok?: boolean }>(remote, token, '/api/sync/receive', { stored: store.get(id) });
        if (res?.ok === false) result.skipped++; // receiver kept it deleted (tombstone)
        else result.pushed.push(id);
      } catch (e) { result.errors.push(`push ${id}: ${(e as Error).message}`); }
    }
  }
  if (direction !== 'push') {
    for (const [id, r] of remoteById) {
      const tomb = tombstones.get(id);
      if (tomb !== undefined && tomb >= r.updatedAt) { result.skipped++; continue; }
      const local = localById.get(id);
      if (local && cmpListed(local, r) >= 0) { if (cmpListed(local, r) === 0 && direction === 'pull') result.skipped++; continue; }
      try {
        const full = await call<StoredDocument>(remote, token, `/api/documents/${encodeURIComponent(id)}?full=1`);
        assertDocument(full.document);
        // Re-check right before overwriting: a designer may have saved locally while
        // this sync was fetching earlier documents. Never clobber that edit.
        const now = store.get(id);
        if (now && !local) {
          result.errors.push(`pull ${id}: created locally during sync; skipped`);
          continue;
        }
        if (now && local && (now.rev !== local.rev || now.updatedAt !== local.updatedAt)) {
          result.errors.push(`pull ${id}: changed locally during sync; skipped`);
          continue;
        }
        if (now && cmpListed({ id, updatedAt: now.updatedAt, rev: now.rev, status: now.status }, full) > 0) {
          result.errors.push(`pull ${id}: a newer local version exists; skipped`);
          continue;
        }
        if (store.putSynced(full, by)) result.pulled.push(id);
        else result.skipped++; // deleted locally during sync: putSynced kept it deleted
      } catch (e) { result.errors.push(`pull ${id}: ${(e as Error).message}`); }
    }
  }
  return result;
}
