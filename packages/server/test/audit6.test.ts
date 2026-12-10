/** EPL/TSPL feature coverage over HTTP: bitmaps and tables (audit #2). */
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
// Native printer text so the table's cell boxes/text are inspectable (TrueType text otherwise prints as a bitmap).
const docWith = (objects: unknown[]): LabelDocument => { const d = sampleLabel(); return { ...d, id: 'a6-doc', page: { ...d.page, printer: { nativeText: true } }, objects: objects as LabelDocument['objects'] }; };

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
    expect(eplBody).toMatch(/GW\d+,\d+,13,102,/); // symbol bitmap at 203 dpi: 96 dots + 3-dot stroke pad each side
    const tspl = await render('tspl');
    expect(tspl.statusCode).toBe(200);
    const tsplBody = tspl.rawPayload.toString('latin1');
    expect(tsplBody).toMatch(/^BOX \d+,\d+,\d+,\d+,\d+$/m);
    expect(tsplBody).toMatch(/BITMAP \d+,\d+,13,102,0,/);
  });

  it('validate rejects an unknown page unit; print refuses an unknown object type', async () => {
    const app = server();
    const badPage = docWith([]); badPage.page = { ...badPage.page, unit: 'cm' as never };
    const v = await app.inject({ method: 'POST', url: '/api/validate', payload: { document: badPage }, headers: H });
    expect(v.json().valid).toBe(false);
    expect(v.payload).toContain('page.unit');
    const legacy = docWith([{ id: 'r', type: 'rfid', name: 'Old', x: 1, y: 1, width: 10, height: 5, unit: 'mm', data: 'E280' }]);
    const p = await app.inject({ method: 'POST', url: '/api/print', payload: { document: legacy, format: 'zpl', transport: 'file' }, headers: H });
    expect(p.statusCode).toBe(422); // a document refusal is a client error, not a printer outage
    expect(p.payload).toContain("unknown object type 'rfid'");
  });
});
