/** TSPL2 format coverage over HTTP: render and print. */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { sampleLabel, type LabelDocument } from '@openlabel/core';
import { buildServer } from '../src/index.js';

const apps: { close: () => Promise<unknown> }[] = [];
afterAll(async () => { await Promise.all(apps.map((a) => a.close())); });
const H = { authorization: 'Bearer secrettoken123' };
const server = () => {
  const app = buildServer({ dataDir: mkdtempSync(join(tmpdir(), 'ol-a7s-')), tokens: { secrettoken123: 'admin' } });
  apps.push(app);
  return app;
};
const codablockDoc: LabelDocument = {
  ...sampleLabel(), id: 'a7-doc',
  objects: [{ id: 'b', type: 'barcode', name: 'B', x: 5, y: 5, width: 50, height: 20, unit: 'mm', symbology: 'codablockf', data: 'CODABLOCK F sample text' }] as LabelDocument['objects'],
};

describe('TSPL2 over HTTP', () => {
  it('POST /api/render accepts tspl2 and returns the same job as toTSPL2', async () => {
    const app = server();
    const r = await app.inject({ method: 'POST', url: '/api/render', payload: { document: codablockDoc, format: 'tspl2' }, headers: H });
    expect(r.statusCode).toBe(200);
    expect(r.payload).toContain('CODABLOCK 40,40,0,8,2,"CODABLOCK F sample text"');
    expect(r.payload).toContain('PRINT 1,1');
    expect(r.payload).not.toContain('BARCODE');
  });

  it('POST /api/print accepts tspl2 (file transport)', async () => {
    const app = server();
    const r = await app.inject({ method: 'POST', url: '/api/print', payload: { document: codablockDoc, format: 'tspl2', transport: 'file', path: 'label.tspl2' }, headers: H });
    expect(r.statusCode).toBe(200);
    expect(r.json().format).toBe('tspl2');
  });

  it('POST /api/render still rejects an unknown format', async () => {
    const app = server();
    const r = await app.inject({ method: 'POST', url: '/api/render', payload: { document: codablockDoc, format: 'tspl3' }, headers: H });
    expect(r.statusCode).toBe(400);
  });
});
