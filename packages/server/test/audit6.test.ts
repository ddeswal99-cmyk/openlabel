/** EPL/TSPL feature coverage over HTTP: bitmaps, tables, RFID refusal (audit #2). */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { sampleLabel, type LabelDocument } from '@openlabel/core';
import { buildServer } from '../src/index.js';

const apps: { close: () => Promise<unknown> }[] = [];
afterAll(async () => { await Promise.all(apps.map((a) => a.close())); });
const tmp = () => mkdtempSync(join(tmpdir(), 'ol-a6s-'));
const H = { authorization: 'Bearer secrettoken123' };
const server = () => {
  const app = buildServer({ dataDir: tmp(), tokens: { secrettoken123: 'admin' } });
  apps.push(app);
  return app;
};
const docWith = (objects: unknown[]): LabelDocument => ({ ...sampleLabel(), id: 'a6-doc', objects: objects as LabelDocument['objects'] });

const tableAndSymbol = docWith([
  { id: 'tb', type: 'table', name: 'Tb', x: 2, y: 2, width: 60, height: 20, unit: 'mm', columns: 2, rows: 1, cells: [['a', 'b']] },
  { id: 'sy', type: 'symbol', name: 'Warn', x: 65, y: 2, width: 12, height: 12, unit: 'mm', symbol: 'warning' },
]);

describe('POST /api/render', () => {
  it('EPL and TSPL renders include table boxes and raw bitmap payloads', async () => {
    const app = server();
    const render = (format: string) => app.inject({ method: 'POST', url: '/api/render', payload: { document: tableAndSymbol, format }, headers: H });
    const epl = await render('epl');
    expect(epl.statusCode).toBe(200);
    const eplBody = epl.rawPayload.toString('latin1');
    expect(eplBody).toMatch(/\nX\d+,\d+,\d+,\d+,\d+/); // table cell box
    expect(eplBody).toMatch(/GW\d+,\d+,12,96,/); // symbol bitmap at 203 dpi default
    const tspl = await render('tspl');
    expect(tspl.statusCode).toBe(200);
    const tsplBody = tspl.rawPayload.toString('latin1');
    expect(tsplBody).toMatch(/^BOX \d+,\d+,\d+,\d+,\d+$/m);
    expect(tsplBody).toMatch(/BITMAP \d+,\d+,12,96,0,/);
  });
  it('TSPL render encodes RFID; EPL print of an RFID label fails cleanly', async () => {
    const app = server();
    const rfidDoc = docWith([{ id: 'rf', type: 'rfid', name: 'RF', x: 2, y: 2, width: 20, height: 8, unit: 'mm', data: 'E28011700000000000000001', bank: 'epc' }]);
    const tspl = await app.inject({ method: 'POST', url: '/api/render', payload: { document: rfidDoc, format: 'tspl' }, headers: H });
    expect(tspl.statusCode).toBe(200);
    expect(tspl.payload).toContain('RFID WRITE,0,H,0,24,EPC,"E28011700000000000000001"');
    const printed = await app.inject({ method: 'POST', url: '/api/print', payload: { document: rfidDoc, format: 'epl', transport: 'file' }, headers: H });
    expect(printed.statusCode).toBe(502);
    expect(printed.payload).toContain('no RFID encoding command');
    const ok = await app.inject({ method: 'POST', url: '/api/print', payload: { document: tableAndSymbol, format: 'epl', transport: 'file' }, headers: H });
    expect(ok.statusCode).toBe(200);
  });
});
