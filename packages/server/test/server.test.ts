import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { sampleLabel } from '@openlabel/core';
import { buildServer } from '../src/index.js';

const dataDir = mkdtempSync(join(tmpdir(), 'openlabel-test-'));
afterAll(() => rmSync(dataDir, { recursive: true, force: true }));

const local = { remoteAddress: '127.0.0.1' };
const remote = { remoteAddress: '10.0.0.9' };

describe('server', () => {
  const app = buildServer({ dataDir });

  it('serves health publicly', async () => {
    const res = await app.inject({ url: '/health?x=1', ...remote });
    expect(res.statusCode).toBe(200);
  });

  it('rejects remote API calls when no tokens are configured', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/render', payload: { document: sampleLabel() }, ...remote });
    expect(res.statusCode).toBe(401);
  });

  it('renders SVG and PNG locally', async () => {
    const svg = await app.inject({ method: 'POST', url: '/api/render', payload: { document: sampleLabel(), format: 'svg' }, ...local });
    expect(svg.statusCode).toBe(200);
    expect(svg.body.startsWith('<svg')).toBe(true);
    const png = await app.inject({ method: 'POST', url: '/api/render', payload: { document: sampleLabel(), format: 'png' }, ...local });
    expect(png.headers['content-type']).toContain('image/png');
  });

  it('returns 400 for invalid documents, not 500', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/render', payload: { document: { schema: 'x' } }, ...local });
    expect(res.statusCode).toBe(400);
  });

  it('keeps print-to-file inside the output folder', async () => {
    const bad = await app.inject({ method: 'POST', url: '/api/print', payload: { document: sampleLabel(), transport: 'file', path: '../../escape.zpl' }, ...local });
    expect(bad.statusCode).toBeGreaterThanOrEqual(400);
    expect(existsSync(join(dataDir, '..', 'escape.zpl'))).toBe(false);
    const ok = await app.inject({ method: 'POST', url: '/api/print', payload: { document: sampleLabel(), transport: 'file', path: 'job.zpl', copies: 2, records: [{ sku: 'A' }, { sku: 'B' }] }, ...local });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().labels).toBe(4);
    const zpl = readFileSync(join(dataDir, 'output', 'job.zpl'), 'utf8');
    expect(zpl.match(/\^XA/g)?.length).toBe(2);
    expect(zpl).toContain('^PQ2');
  });

  it('refuses data-source paths outside the data folder', async () => {
    const doc = { ...sampleLabel(), data: { kind: 'csv' as const, path: '/etc/passwd' } };
    const res = await app.inject({ method: 'POST', url: '/api/data/query', payload: { document: doc }, ...local });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/outside the allowed directory/);
  });

  it('persists documents with revisions across restarts', async () => {
    const doc = sampleLabel();
    await app.inject({ method: 'POST', url: '/api/documents', payload: { document: doc }, ...local });
    await app.inject({ method: 'POST', url: '/api/documents', payload: { document: { ...doc, name: 'v2' } }, ...local });
    const again = buildServer({ dataDir });
    const res = await again.inject({ url: `/api/documents/${doc.id}`, ...local });
    expect(res.json().document.name).toBe('v2');
    expect(res.json().revisions).toHaveLength(2);
  });

  it('reprints a stored job', async () => {
    const jobs = (await app.inject({ url: '/api/reprints', ...local })).json() as { id: string }[];
    const res = await app.inject({ method: 'POST', url: `/api/reprints/${jobs[0]!.id}`, ...local });
    expect(res.statusCode).toBe(200);
  });

  it('enforces token roles', async () => {
    const secured = buildServer({ dataDir, tokens: { op: 'operator', adm: 'admin' } });
    const noTok = await secured.inject({ url: '/api/documents', ...remote });
    expect(noTok.statusCode).toBe(401);
    const op = await secured.inject({ method: 'DELETE', url: '/api/documents/x', headers: { authorization: 'Bearer op' }, ...remote });
    expect(op.statusCode).toBe(403);
    const adm = await secured.inject({ method: 'DELETE', url: '/api/documents/x', headers: { authorization: 'Bearer adm' }, ...remote });
    expect(adm.statusCode).toBe(200);
  });
});
