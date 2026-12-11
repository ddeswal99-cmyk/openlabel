/** Regression tests for recheck round 3 (server side). */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { sampleLabel, type LabelDocument } from '@openlabel/core';
import { buildServer, syncDocuments } from '../src/index.js';
import { Monitors } from '../src/monitors.js';
import { DocumentStore, PersistentPrintHistory, type StoredDocument } from '../src/store.js';

const dirs: string[] = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'ol-r3srv-')); dirs.push(d); return d; };
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

const ADMIN_PW = 'initial-admin-password';
const TOKENS = { a: { role: 'admin', name: 'ada' } } as const;
type App = ReturnType<typeof buildServer>;
interface Session { cookie: string; csrf: string }
const server = (dataDir = tmp()) => buildServer({ dataDir, auth: true, adminPassword: ADMIN_PW, restart: () => undefined });
async function login(app: App, username: string, password: string): Promise<Session> {
  const res = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password } });
  expect(res.statusCode, res.body).toBe(200);
  const m = /openlabel_session=([^;]*)/.exec(String([res.headers['set-cookie']].flat().find((c) => String(c).startsWith('openlabel_session='))));
  return { cookie: m![1]!, csrf: res.json().csrfToken };
}
const call = (app: App, s: Session, method: string, url: string, payload?: unknown) =>
  app.inject({ method: method as never, url, payload: payload as never, headers: { cookie: `openlabel_session=${s.cookie}`, 'x-csrf-token': s.csrf } });
const storedDoc = (over: Partial<StoredDocument> = {}): StoredDocument => ({
  id: 'sync-doc', document: { ...sampleLabel(), id: 'sync-doc' } as LabelDocument,
  rev: 1, updatedAt: '2026-06-01T00:00:00.000Z', status: 'draft', signatures: [], revisions: [], ...over,
});
async function listen(app: App): Promise<string> {
  await app.listen({ port: 0, host: '127.0.0.1' });
  return `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
}
const waitFor = async (cond: () => boolean, ms = 5000) => {
  const t0 = Date.now();
  while (!cond() && Date.now() - t0 < ms) await new Promise((r) => setTimeout(r, 25));
};

describe('putSynced ordering and tombstones', () => {
  it('a stale rev with a future timestamp cannot overwrite a newer approved rev', () => {
    const store = new DocumentStore(tmp());
    const v1 = store.put({ ...sampleLabel(), id: 'rev-doc' }, { updatedAt: '2026-01-01T00:00:00.000Z' });
    store.put({ ...v1.document, name: 'Rev2' }, { updatedAt: '2026-01-02T00:00:00.000Z' });
    store.transition('rev-doc', 'submit', 'des', 'ready');
    store.transition('rev-doc', 'approve', 'ada', 'checked');
    expect(store.get('rev-doc')).toMatchObject({ rev: 2, status: 'approved' });
    const stale = { ...v1, updatedAt: new Date(Date.now() + 86_400_000).toISOString() };
    expect(store.putSynced(stale)).toBe(false);
    expect(store.get('rev-doc')).toMatchObject({ rev: 2, status: 'approved' });
  });

  it('recreating a deleted id actually clears its tombstone (disk included)', () => {
    const dir = tmp();
    const store = new DocumentStore(dir);
    store.put({ ...sampleLabel(), id: 'tomb-doc' });
    expect(store.delete('tomb-doc', 'ada')).toBe(true);
    expect(store.tombstone('tomb-doc')).toBeDefined();
    store.put({ ...sampleLabel(), id: 'tomb-doc' });
    expect(store.tombstone('tomb-doc')).toBeUndefined();
    expect(readFileSync(join(dir, 'deleted.json'), 'utf8')).not.toContain('tomb-doc');
    expect(new DocumentStore(dir).tombstone('tomb-doc')).toBeUndefined();
  });

  it('a future-dated copy cannot resurrect a deleted document', () => {
    const store = new DocumentStore(tmp());
    store.put({ ...sampleLabel(), id: 'gone-doc' });
    const saved = store.get('gone-doc')!;
    store.delete('gone-doc', 'ada');
    expect(store.putSynced({ ...saved, updatedAt: new Date(Date.now() + 86_400_000).toISOString() })).toBe(false);
    expect(store.get('gone-doc')).toBeUndefined();
  });

  it('sync receive does not import the sender\u2019s embedded revision copies', () => {
    const store = new DocumentStore(tmp());
    store.put({ ...sampleLabel(), id: 'hist-doc' });
    const before = store.get('hist-doc')!.revisions.length;
    const fakeRevisions = Array.from({ length: 25 }, () => ({ at: '2026-01-01T00:00:00.000Z', document: sampleLabel() })) as never;
    const incoming = storedDoc({
      id: 'hist-doc', document: { ...sampleLabel(), id: 'hist-doc' } as LabelDocument,
      rev: 5, updatedAt: new Date(Date.now() + 60_000).toISOString(), revisions: fakeRevisions,
    });
    expect(store.putSynced(incoming)).toBe(true);
    expect(store.get('hist-doc')!.revisions.length).toBe(before);
  });
});

describe('audit head checkpoint', () => {
  it('a tail-truncated audit log resumes sequence numbers instead of reusing them', () => {
    const dir = tmp();
    const first = new DocumentStore(dir);
    first.put({ ...sampleLabel(), id: 'a1' });
    first.put({ ...sampleLabel(), id: 'a2' });
    const head = JSON.parse(readFileSync(join(dir, 'audit-head.json'), 'utf8')) as { seq: number; hash: string };
    expect(head.seq).toBeGreaterThanOrEqual(2);
    const lines = readFileSync(join(dir, 'audit.jsonl'), 'utf8').trim().split('\n');
    writeFileSync(join(dir, 'audit.jsonl'), `${lines[0]}\n`); // keep only seq 1
    const second = new DocumentStore(dir);
    const rec = second.auditLog().record({ action: 'after-truncation' });
    expect(rec.seq).toBe(head.seq + 1);
    expect(second.auditLog().verify().ok).toBe(false); // the broken link is detectable, not silent
  });
});

describe('print-history compaction', () => {
  it('compaction merges jobs another process appended instead of dropping them', () => {
    const file = join(tmp(), 'print-history.jsonl');
    const job = (id: string, at: string) => ({ id, at }) as never;
    const a = new PersistentPrintHistory(file, 5);
    const b = new PersistentPrintHistory(file, 5);
    b.add(job('B1', '2026-01-03T00:00:01.000Z'));
    b.add(job('B2', '2026-01-03T00:00:02.000Z'));
    b.add(job('B3', '2026-01-03T00:00:03.000Z'));
    for (let i = 1; i <= 11; i++) a.add(job(`A${i}`, `2026-01-01T00:00:${String(i).padStart(2, '0')}.000Z`));
    const ids = readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l).id);
    expect(ids).toHaveLength(5);
    expect(ids).toContain('B3');
    expect(ids).toContain('A11');
  });
});

describe('monitors', () => {
  it('a replacement generation does not reprint rows the old generation is printing', async () => {
    const handled: string[][] = [];
    let releaseHandle!: () => void;
    const m = new Monitors(join(tmp(), 'monitors.json'),
      async () => [{ id: 'r4' }],
      async (_c, rows) => {
        handled.push(rows.map((r) => String(r.id)));
        if (handled.length === 1) await new Promise<void>((r) => { releaseHandle = r; });
      });
    const cfg = { id: 'm1', documentId: 'doc', keyField: 'id', intervalSec: 3600, printExisting: true };
    const first = m.start(cfg);
    await waitFor(() => handled.length === 1);
    const second = m.start(cfg); // replacement while gen1 is blocked in handle()
    await second;
    expect(handled).toEqual([['r4']]);
    releaseHandle();
    await first;
    expect(await m.poll('m1')).toBe(0);
    expect(handled).toEqual([['r4']]);
    await m.stopAll();
  });
});

describe('sync tombstone propagation (remote → local)', () => {
  it('pull applies the peer\u2019s deletions, and both-directions sync does not resurrect', async () => {
    const remoteApp = buildServer({ dataDir: tmp(), tokens: TOKENS as never });
    const url = await listen(remoteApp);
    try {
      const seed = storedDoc();
      const recv = await remoteApp.inject({ method: 'POST', url: '/api/sync/receive', payload: { stored: seed }, headers: { authorization: 'Bearer a' } });
      expect(recv.statusCode).toBe(200);
      const local = new DocumentStore(tmp());
      expect(local.putSynced(seed)).toBe(true);
      const del = await remoteApp.inject({ method: 'DELETE', url: '/api/documents/sync-doc', headers: { authorization: 'Bearer a' } });
      expect(del.statusCode).toBe(200);
      const pulled = await syncDocuments(local, url, 'a', 'pull');
      expect(local.get('sync-doc')).toBeUndefined();
      expect(pulled.pulled).toContain('sync-doc');

      const local2 = new DocumentStore(tmp());
      expect(local2.putSynced(seed)).toBe(true);
      await syncDocuments(local2, url, 'a', 'both');
      expect(local2.get('sync-doc')).toBeUndefined();
      const after = await remoteApp.inject({ method: 'GET', url: '/api/documents/sync-doc', headers: { authorization: 'Bearer a' } });
      expect(after.statusCode).toBe(404);
    } finally { await remoteApp.close(); }
  });
});

describe('reprint password gate', () => {
  it('reprints are gated on the job snapshot\u2019s password, not the current stored document', async () => {
    const app = server();
    const admin = await login(app, 'admin', ADMIN_PW);
    const pwHash = (await call(app, admin, 'POST', '/api/security/hash', { password: 'pw-123456' })).json().hash as string;
    const doc = { ...sampleLabel(), id: 'pw-doc', security: { printPassword: pwHash } };
    const job = (await call(app, admin, 'POST', '/api/print', { document: doc, format: 'zpl', transport: 'download', records: [{}], printPassword: 'pw-123456' })).json();
    expect(job.id).toBeTruthy();
    // Stored copy edited to remove the password: reprint must STILL demand it.
    await call(app, admin, 'POST', '/api/documents', { document: { ...sampleLabel(), id: 'pw-doc' } });
    expect((await call(app, admin, 'POST', `/api/reprints/${job.id}`, {})).statusCode).toBe(403);
    expect((await call(app, admin, 'POST', `/api/reprints/${job.id}`, { printPassword: 'pw-123456' })).statusCode).toBe(200);
    await app.close();
  });

  it('a legacy job (username only, no userId) is visible to that account holder', async () => {
    const dir = tmp();
    const legacy = {
      id: 'legacy-1', at: new Date().toISOString(), documentId: 'legacy-doc', documentName: 'L',
      format: 'zpl', transport: 'download', target: 'download', copies: 1, labels: 1, records: [{}],
      document: { ...sampleLabel(), id: 'legacy-doc' }, targetSpec: { transport: 'download' }, user: 'alice',
    };
    writeFileSync(join(dir, 'print-history.jsonl'), `${JSON.stringify(legacy)}\n`);
    const app = server(dir);
    const admin = await login(app, 'admin', ADMIN_PW);
    await call(app, admin, 'POST', '/api/users', { username: 'alice', password: 'alice-password-1', role: 'operator' });
    const alice = await login(app, 'alice', 'alice-password-1');
    const ids = (await call(app, alice, 'GET', '/api/reprints')).json().map((j: { id: string }) => j.id);
    expect(ids).toContain('legacy-1');
    await app.close();
  });
});

describe('fonts', () => {
  it('a font still referenced by a stored document cannot be deleted', async () => {
    const candidates = [
      '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
      '/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf',
    ];
    const fontPath = candidates.find((f) => existsSync(f));
    if (!fontPath) return; // no system font on this host to upload
    const app = server();
    const admin = await login(app, 'admin', ADMIN_PW);
    const up = await call(app, admin, 'POST', '/api/fonts', { name: 'CustomSans.ttf', content: readFileSync(fontPath).toString('base64') });
    expect(up.statusCode, up.body).toBe(200);
    const family = up.json().family as string;
    const doc = {
      ...sampleLabel(), id: 'font-doc',
      objects: sampleLabel().objects.map((o) => (o.type === 'text' ? { ...o, fontFamily: family } : o)),
    };
    await call(app, admin, 'POST', '/api/documents', { document: doc });
    expect((await call(app, admin, 'DELETE', '/api/fonts/CustomSans.ttf')).statusCode).toBe(409);
    // Cleanup: retarget the document, then the delete succeeds.
    await call(app, admin, 'POST', '/api/documents', {
      document: { ...doc, objects: doc.objects.map((o) => (o.type === 'text' ? { ...o, fontFamily: 'Arial' } : o)) },
    });
    expect((await call(app, admin, 'DELETE', '/api/fonts/CustomSans.ttf')).statusCode).toBe(200);
    await app.close();
  });
});
