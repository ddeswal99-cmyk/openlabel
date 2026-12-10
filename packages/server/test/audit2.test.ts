/** Server regressions for the second bug audit. */
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { afterAll, describe, expect, it } from 'vitest';
import { sampleLabel, type LabelDocument } from '@openlabel/core';
import { buildServer, DocumentStore } from '../src/index.js';
import { Connections, toPlaceholders } from '../src/db.js';
import { Monitors } from '../src/monitors.js';

const apps: { close: () => Promise<unknown> }[] = [];
afterAll(async () => { await Promise.all(apps.map((a) => a.close())); });

const tmp = (p: string) => mkdtempSync(join(tmpdir(), p));
const server = (opts: Parameters<typeof buildServer>[0] = {}) => {
  const app = buildServer({ dataDir: tmp('ol-a2-'), ...opts });
  apps.push(app);
  return app;
};
const post = (app: ReturnType<typeof buildServer>, url: string, payload: unknown, token?: string) =>
  app.inject({ method: 'POST', url, payload: payload as object, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) } });

describe('a malformed condition cannot take the server down', () => {
  it('render and validate answer normally', async () => {
    const app = server({ tokens: { v: 'viewer' } });
    const d = sampleLabel();
    d.objects[0]!.visible = '{sku} & 1';
    expect((await post(app, '/api/render', { document: d, format: 'svg' }, 'v')).statusCode).toBe(200);
    const v = (await post(app, '/api/validate', { document: d }, 'v')).json();
    expect(v.valid).toBe(false);
    expect(v.warnings.join()).toMatch(/Unexpected '&'/);
  });
  it('malformed documents get 4xx, never 500', async () => {
    const app = server();
    const bad = [
      { ...sampleLabel(), objects: [null] },
      { ...sampleLabel(), automations: {} },
      { ...sampleLabel(), page: { ...sampleLabel().page, columns: 1e9 } },
    ];
    for (const document of bad) {
      expect((await post(app, '/api/validate', { document })).json().valid).toBe(false);
      expect((await post(app, '/api/render', { document, format: 'svg' })).statusCode).toBe(400);
    }
  });
});

describe('data access needs the operator role', () => {
  it('a viewer cannot load SQL rows through /api/render', async () => {
    const dataDir = tmp('ol-a2-');
    const db = new DatabaseSync(join(dataDir, 'secret.db'));
    db.exec("CREATE TABLE salaries(name TEXT, salary INT); INSERT INTO salaries VALUES ('Alice', 123456)");
    db.close();
    const app = buildServer({ dataDir, tokens: { v: 'viewer', o: 'operator' }, connections: { secret: 'sqlite:secret.db' } });
    apps.push(app);
    const doc = { ...sampleLabel(), data: { kind: 'sql' as const, connection: 'secret', query: 'SELECT * FROM salaries' },
      objects: [{ id: 't', type: 'text' as const, text: '{name}={salary}', x: 1, y: 1, width: 50, height: 10, unit: 'mm' as const }] };
    expect((await post(app, '/api/render', { document: doc, format: 'svg', allRecords: true }, 'v')).statusCode).toBe(403);
    const ok = await post(app, '/api/render', { document: doc, format: 'svg', allRecords: true }, 'o');
    expect(ok.body).toContain('Alice=123456');
  });
});

describe('SQL connections', () => {
  it('SQLite loads are read-only, even through a CTE', async () => {
    const dataDir = tmp('ol-a2-');
    const db = new DatabaseSync(join(dataDir, 'x.db'));
    db.exec("CREATE TABLE items(id INT, note TEXT); INSERT INTO items VALUES (1, 'a'), (2, 'b')");
    db.close();
    const c = new Connections({}, dataDir, { x: 'sqlite:x.db' });
    await expect(c.select('x', 'WITH gone AS (SELECT 1) DELETE FROM items')).rejects.toThrow();
    expect(await c.select('x', 'SELECT id FROM items ORDER BY id')).toEqual([{ id: 1 }, { id: 2 }]);
    // Write-back still works, and the read-only handle sees it.
    await c.execute('x', 'UPDATE items SET note = ? WHERE id = ?', ['z', 1]);
    expect(await c.select('x', 'SELECT note FROM items WHERE id = 1')).toEqual([{ note: 'z' }]);
    await c.close();
  });
  it('placeholders inside literals, identifiers and comments are text', () => {
    expect(toPlaceholders("UPDATE t SET a = 'Why?' WHERE id = ?", 'postgres', 1)).toBe("UPDATE t SET a = 'Why?' WHERE id = $1");
    expect(toPlaceholders(`UPDATE "q?" SET a = 'it''s ?' /* ? */ WHERE b = ? -- ?\n AND c = ?`, 'postgres', 2))
      .toBe(`UPDATE "q?" SET a = 'it''s ?' /* ? */ WHERE b = $1 -- ?\n AND c = $2`);
    expect(toPlaceholders("UPDATE t SET a = 'x\\' ?' WHERE id = ?", 'mysql', 1)).toBe("UPDATE t SET a = 'x\\' ?' WHERE id = ?");
    expect(() => toPlaceholders('UPDATE t SET a = ?', 'sqlite', 2)).toThrow(/placeholder/);
  });
});

describe('empty batches print nothing', () => {
  it('allRecords with a filter that matches nothing is a 422 and writes no file', async () => {
    const dataDir = tmp('ol-a2-');
    const app = buildServer({ dataDir });
    apps.push(app);
    const doc = { ...sampleLabel(), data: { kind: 'inline' as const, records: [{ sku: 'A', qty: 0 }], filter: '{qty} > 0' } };
    const r = await post(app, '/api/print', { document: doc, allRecords: true, format: 'zpl', transport: 'file', path: 'out.zpl' });
    expect(r.statusCode).toBe(422);
    expect(r.json().code).toBe('NO_RECORDS');
    expect(readdirSync(join(dataDir, 'output'))).toEqual([]);
    expect((await post(app, '/api/print', { document: doc, records: [], format: 'zpl', transport: 'file', path: 'out.zpl' })).statusCode).toBe(422);
  });
});

describe('reprints are exact', () => {
  it('same serial numbers and dates as the original job', async () => {
    const dataDir = tmp('ol-a2-');
    const app = buildServer({ dataDir });
    apps.push(app);
    const base = sampleLabel();
    // Native printer text so the serials are readable in the job (TrueType text otherwise prints as a bitmap).
    const doc = { ...base, page: { ...base.page, printer: { nativeText: true } }, id: 'ser', name: 'Serial', objects: [{ id: 't', type: 'text' as const, text: 'SN={$serial[start=1;pad=4]} T={$now} S={stamp}', x: 1, y: 1, width: 80, height: 10, unit: 'mm' as const }],
      automations: [{ on: 'beforePrint' as const, actions: [{ type: 'set' as const, field: 'stamp', value: '{$now}' }] }] };
    const job = (await post(app, '/api/print', { document: doc, records: [{}, {}], format: 'zpl', transport: 'file', path: 'one.zpl' })).json();
    const original = readFileSync(join(dataDir, 'output', 'one.zpl'), 'utf8');
    // A later job advances the counter; the reprint must not.
    await post(app, '/api/print', { document: doc, records: [{}], format: 'zpl', transport: 'file', path: 'other.zpl' });
    await new Promise((r) => setTimeout(r, 1100));
    expect((await post(app, `/api/reprints/${job.id}`, {})).statusCode).toBe(200);
    const again = readFileSync(join(dataDir, 'output', 'one.zpl'), 'utf8');
    expect(again).toBe(original);
    expect(original).toContain('SN=0001');
    expect(original).toContain('SN=0002');
  });
});

describe('monitors', () => {
  it('rows whose print failed are retried on the next poll', async () => {
    const file = join(tmp('ol-mon-'), 'seen.json');
    let fail = true;
    const printed: unknown[] = [];
    const m = new Monitors(file, async () => [{ id: 1 }, { id: 2 }], async (_c, rows) => {
      if (fail) throw new Error('printer offline');
      printed.push(...rows);
    });
    const st = await m.start({ id: 'm', documentId: 'd', keyField: 'id', intervalSec: 3600, printExisting: true });
    expect(st.lastError).toBe('printer offline');
    fail = false;
    expect(await m.poll('m')).toBe(2);
    expect(printed).toHaveLength(2);
    expect(await m.poll('m')).toBe(0);
    m.stopAll();
  });
  it('a baseline run without printExisting prints nothing and later only new rows', async () => {
    const file = join(tmp('ol-mon-'), 'seen.json');
    let rows = [{ id: 1 }];
    const m = new Monitors(file, async () => rows, async () => undefined);
    await m.start({ id: 'm', documentId: 'd', keyField: 'id', intervalSec: 3600 });
    rows = [{ id: 1 }, { id: 2 }];
    expect(await m.poll('m')).toBe(1);
    m.stopAll();
  });
});

describe('document ids map to distinct files', () => {
  const doc = (id: string, name: string): LabelDocument => ({ ...sampleLabel(), id, name });
  it('ids that used to collide stay separate', () => {
    const s = new DocumentStore(tmp('ol-store-'));
    s.put(doc('a/b', 'first'));
    s.put(doc('a?b', 'second'));
    s.put(doc('A_B', 'third'));
    s.put(doc('a_b', 'fourth'));
    expect(s.get('a/b')?.document.name).toBe('first');
    expect(s.get('a?b')?.document.name).toBe('second');
    expect(s.get('A_B')?.document.name).toBe('third');
    expect(s.get('a_b')?.document.name).toBe('fourth');
    s.delete('a/b');
    expect(s.get('a?b')?.document.name).toBe('second');
  });
  it('files written under the old naming are found after an upgrade', () => {
    const dataDir = tmp('ol-store-');
    const s = new DocumentStore(dataDir);
    s.put(doc('Order/7', 'legacy'));
    const docs = join(dataDir, 'documents');
    const [current] = readdirSync(docs).filter((f) => f.endsWith('.json'));
    // Simulate the old lossy name.
    writeFileSync(join(docs, 'Order_7.json'), readFileSync(join(docs, current!)));
    rmSync(join(docs, current!));
    const reopened = new DocumentStore(dataDir);
    expect(reopened.get('Order/7')?.document.name).toBe('legacy');
  });
});

describe('BTW / BTXML import errors are client errors', () => {
  it('a damaged .btw or malformed BTXML is a 400, not a 500', async () => {
    const app = server();
    const btw = readFileSync(join(__dirname, '../../../fixtures/btw/Sample_Doc1.btw'));
    const truncated = btw.subarray(0, 200).toString('base64');
    for (const url of ['/api/import', '/api/btw/inspect']) {
      expect((await post(app, url, { content: truncated })).statusCode).toBe(400);
    }
    expect((await post(app, '/api/import', { content: Buffer.from('<XMLScript><Command>').toString('base64') })).statusCode).toBe(400);
    expect((await post(app, '/api/import', { content: btw.toString('base64'), name: 'S' })).statusCode).toBe(200);
  });
});

describe('file printing through a failover target', () => {
  it('uses the server default file name when the target has no path', async () => {
    const app = server();
    const r = await post(app, '/api/print', { document: sampleLabel(), format: 'zpl', failover: [{ transport: 'file' }], records: [{}] });
    expect(r.statusCode).toBe(200);
    expect(r.json().labels).toBe(1);
  });
});

describe('malformed request bodies stay 4xx', () => {
  it('wrong-typed content, passwords, TMX, printer ports and formats', async () => {
    const app = server();
    const d = sampleLabel();
    const status = async (url: string, payload: unknown) => (await post(app, url, payload)).statusCode;
    expect(await status('/api/import', { content: 123 })).toBe(400);
    expect(await status('/api/btw/inspect', { content: 123 })).toBe(400);
    expect(await status('/api/security/hash', { password: 123 })).toBe(400);
    expect(await status('/api/documents/encrypt', { document: d, password: 123 })).toBe(400);
    expect(await status('/api/documents/decrypt', { payload: 123, password: 'x' })).toBe(400);
    expect(await status('/api/i18n/import', { tmx: 5 })).toBe(400);
    expect(await status('/api/printers/status', { host: '127.0.0.1', port: {} })).toBe(400);
    expect(await status('/api/render', { document: d, format: '__proto__' })).toBe(400);
    expect(await status('/api/render', { document: d, format: 'png', dpi: 1_000_000_000 })).toBe(400);
    expect(await status('/api/forms/validate', { form: { fields: 'x' } })).toBe(400);
    expect(await status('/api/sync', { url: 'not a url' })).toBe(400);
    expect(await status('/api/sync', { url: 'http://127.0.0.1:1', direction: 'sideways' })).toBe(400);
    expect(await status('/api/templates', { id: 5, document: d })).toBe(400);
    expect(await status('/api/documents/x/transition', { action: 'submit', reason: 5 })).toBe(400);
    const badBarcode = { ...d, objects: [{ ...d.objects[0]!, id: 'b', type: 'barcode', symbology: 5, data: '1' }] };
    const v = await post(app, '/api/validate', { document: badBarcode });
    expect(v.statusCode).toBe(200);
    expect(v.json().valid).toBe(false);
  });

  it('a numeric content type does not become a 500 and a real BTW still imports', async () => {
    const app = server();
    expect((await post(app, '/api/import', { content: 123 })).statusCode).toBe(400);
    const btw = readFileSync(join(__dirname, '../../../fixtures/btw/Sample_Doc1.btw'));
    expect((await post(app, '/api/import', { content: btw.toString('base64') })).statusCode).toBe(200);
  });
});

describe('watch directories are confined with a path boundary', () => {
  it('a sibling directory such as data-evil is refused, the data dir itself is allowed', async () => {
    const app = server();
    const d = sampleLabel();
    expect((await post(app, '/api/documents', { document: d })).statusCode).toBe(200);
    expect((await post(app, '/api/watch/start', { documentId: d.id, directory: '../audit-evil' })).statusCode).toBe(400);
    expect((await post(app, '/api/watch/start', { documentId: d.id, directory: '.' })).statusCode).toBe(200);
  });
});

describe('a bad monitor interval cannot become a 1 ms polling loop', () => {
  it('a non-numeric interval falls back to 30 s', async () => {
    const file = join(tmp('ol-mon-'), 'seen.json');
    let polls = 0;
    const m = new Monitors(file, async () => { polls++; return [{ id: 1 }]; }, async () => undefined);
    await m.start({ id: 'm', documentId: 'd', keyField: 'id', intervalSec: Number.NaN });
    const afterStart = polls;
    await new Promise((r) => setTimeout(r, 60));
    expect(polls).toBe(afterStart);
    m.stopAll();
  });
});

describe('watch/socket/monitor bodies are type checked', () => {
  it('a non-string directory/documentId and a non-numeric port are 400', async () => {
    const app = server();
    const d = sampleLabel();
    await post(app, '/api/documents', { document: d });
    expect((await post(app, '/api/watch/start', { documentId: d.id, directory: 5 })).statusCode).toBe(400);
    expect((await post(app, '/api/watch/start', { documentId: {}, directory: 'drop' })).statusCode).toBe(400);
    expect((await post(app, '/api/socket/start', { port: {} })).statusCode).toBe(400);
    expect((await post(app, '/api/monitors/start', { id: 'm', documentId: d.id, keyField: 'id', intervalSec: {} })).statusCode).toBe(400);
  });
});

describe('socket trigger start failures are reported, not fatal', () => {
  it('a port already in use is a 400 and the API still answers', async () => {
    const blocker = createServer();
    await new Promise<void>((r) => blocker.listen(0, '127.0.0.1', () => r()));
    const port = (blocker.address() as AddressInfo).port;
    try {
      const app = server();
      expect((await post(app, '/api/socket/start', { port })).statusCode).toBe(400);
      expect((await app.inject({ method: 'GET', url: '/health' })).statusCode).toBe(200);
      expect((await post(app, '/api/socket/stop', {})).statusCode).toBe(200);
    } finally { blocker.close(); }
  });
});

describe('malformed print input is refused, never printed as a defaults-only label', () => {
  it('records/record/formValues/transport/failover/gs1 shapes are 400', async () => {
    const app = server();
    const d = sampleLabel();
    const base = { document: d, format: 'zpl', transport: 'file', path: 'x.zpl' };
    for (const extra of [{ records: 'x' }, { records: [null] }, { record: 'x' }, { formValues: 'x' }, { transport: 'bogus' }, { failover: 'x' }, { failover: [null] }, { failover: [{ transport: 'nope' }] }]) {
      expect((await post(app, '/api/print', { ...base, ...extra })).statusCode, JSON.stringify(extra)).toBe(400);
    }
    expect((await post(app, '/api/render', { document: d, format: 'svg', records: 'x' })).statusCode).toBe(400);
    expect((await post(app, '/api/gs1/encode', { values: { '01': {} } })).statusCode).toBe(400);
    expect((await post(app, '/api/print', { ...base, records: [{ sku: 'A' }] })).statusCode).toBe(200);
  });
});

describe('malformed form definitions and sync metadata are refused', () => {
  it('a null form field is a 400, not a 500', async () => {
    const app = server();
    expect((await post(app, '/api/forms/validate', { form: { fields: [null] }, values: {} })).statusCode).toBe(400);
    expect((await post(app, '/api/forms/validate', { form: { fields: ['x'] }, values: {} })).statusCode).toBe(400);
    expect((await post(app, '/api/forms/validate', { form: { fields: [{ name: 'a', type: 'text' }] }, values: 'x' })).statusCode).toBe(400);
    expect((await post(app, '/api/forms/validate', { form: { fields: [{ name: 'a', type: 'text' }] }, values: {} })).statusCode).toBe(200);
  });

  it('sync cannot poison the local store', async () => {
    const app = server();
    const d = sampleLabel();
    const base = { id: d.id, document: d, rev: 1, updatedAt: new Date().toISOString(), status: 'draft', signatures: [], revisions: [] };
    for (const bad of [
      { ...base, status: 'bogus' },
      { ...base, rev: 'x' },
      { ...base, rev: -1 },
      { ...base, signatures: [null] },
      { ...base, revisions: 'x' },
      { ...base, id: 'different' },
    ]) {
      expect((await post(app, '/api/sync/receive', { stored: bad })).statusCode, JSON.stringify(bad)).toBe(400);
    }
    expect((await post(app, '/api/sync/receive', { stored: base })).statusCode).toBe(200);
    expect((await post(app, `/api/documents/${d.id}/transition`, { action: 'submit', reason: 'go' })).statusCode).toBe(200);
    expect((await post(app, '/api/documents', { document: d })).json().rev).toBe(2);
  });
});
