/** Server regressions for the fifth bug audit. */
import { mkdtempSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { sampleLabel } from '@openlabel/core';
import { buildServer, DocumentStore } from '../src/index.js';
import { Mailer } from '../src/mail.js';

const apps: { close: () => Promise<unknown> }[] = [];
afterAll(async () => { await Promise.all(apps.map((a) => a.close())); });
const tmp = () => mkdtempSync(join(tmpdir(), 'ol-a5-'));
const H = { authorization: 'Bearer secrettoken123' };

describe('authentication cannot be skipped with an encoded path', () => {
  it('rejects %61pi/… without a token and still serves it with one', async () => {
    const app = buildServer({ dataDir: tmp(), tokens: { secrettoken123: 'admin' } });
    apps.push(app);
    for (const url of ['/api/documents', '/%61pi/documents', '/%61%70%69/documents', '/%61pi/printers']) {
      expect((await app.inject({ method: 'GET', url })).statusCode, url).toBe(401);
    }
    expect((await app.inject({ method: 'GET', url: '/%61pi/documents', headers: H })).statusCode).toBe(200);
  });
  it('encoded paths are also refused from a remote address when no tokens are set', async () => {
    const app = buildServer({ dataDir: tmp() });
    apps.push(app);
    const res = await app.inject({ method: 'GET', url: '/%61pi/documents', remoteAddress: '10.1.2.3' });
    expect(res.statusCode).toBe(401);
  });
});

describe('endpoint validation', () => {
  it('gs1 parse/encode and monitor interval answer 400 on bad input', async () => {
    const app = buildServer({ dataDir: tmp(), tokens: { secrettoken123: 'admin' } });
    apps.push(app);
    const post = (url: string, payload: object) => app.inject({ method: 'POST', url, payload, headers: H });
    expect((await post('/api/gs1/parse', { data: 123 })).statusCode).toBe(400);
    expect((await post('/api/gs1/encode', { values: { '01': '123' } })).statusCode).toBe(400);
    expect((await post('/api/gs1/parse', { data: '01095011015300033103000123' })).json().values['3103']).toBe('000123');
    const doc = { ...sampleLabel(), id: 'm-doc' };
    await post('/api/documents', { document: doc });
    expect((await post('/api/monitors/start', { id: 'm1', documentId: 'm-doc', keyField: 'sku', intervalSec: 1e12 })).statusCode).toBe(400);
  });
});

describe('robustness', () => {
  it('a corrupt counters.json does not stop the store', () => {
    const dir = tmp();
    writeFileSync(join(dir, 'counters.json'), '{broken json');
    expect(() => new DocumentStore(dir)).not.toThrow();
    expect(existsSync(join(dir, 'counters.json.corrupt'))).toBe(true);
  });
  it('Mailer.close() does not throw after a failed send', async () => {
    const m = new Mailer({ url: 'not-a-url', from: 'a@b.c' } as never);
    await m.send({ to: 'x@y.z', subject: 's', text: 't' }).catch(() => undefined);
    await expect(m.close()).resolves.toBeUndefined();
  });
});
