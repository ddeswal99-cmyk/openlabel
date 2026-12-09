/** EPL/TSPL coverage for tables, RFID, images, symbols and preset shapes (audit #2 feature). */
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  bitmapToEplGW, bitmapToTsplBitmap, needsBitmapFor, printerBytes, printerLanguageGaps,
  sampleLabel, toEPL, toTSPL, type Bitmap1, type LabelDocument,
} from '../src/index.js';
import { buildBitmaps, printLabel, renderBatch } from '../src/node.js';

const withObjects = (objects: unknown[]): LabelDocument => ({ ...sampleLabel(), objects: objects as LabelDocument['objects'] });

const table = { id: 'tb', type: 'table', name: 'Tb', x: 2, y: 2, width: 60, height: 20, unit: 'mm', columns: 2, rows: 2, cells: [['a', '{sku}'], ['c', 'd']] };
const rfid = (extra: object = {}) => ({ id: 'rf', type: 'rfid', name: 'RF', x: 2, y: 25, width: 20, height: 8, unit: 'mm', data: 'E28011700000000000000001', bank: 'epc', ...extra });
const symbol = { id: 'sy', type: 'symbol', name: 'Warn', x: 65, y: 2, width: 12, height: 12, unit: 'mm', symbol: 'warning' };

/** Extract `count` raw payload bytes after a GW/BITMAP header in a byte-string job. */
function payload(job: Uint8Array, headerRe: RegExp): { header: RegExpExecArray; bytes: Uint8Array } {
  const s = [...job].map((b) => String.fromCharCode(b)).join('');
  const m = headerRe.exec(s);
  if (!m) throw new Error('bitmap header not found');
  const rowBytes = Number(m[3]), height = Number(m[4]);
  const start = m.index + m[0].length;
  return { header: m, bytes: printerBytes(s.slice(start, start + rowBytes * height)) };
}

describe('bitmap encoders', () => {
  // 16x16: black border, white inside (Bitmap1: 1 = black). EPL/TSPL want 1 = white, 0 = black.
  const bm: Bitmap1 = { width: 16, height: 16, bytes: new Uint8Array(32).fill(0) };
  for (let y = 0; y < 16; y++) for (let x = 0; x < 16; x++) {
    if (x === 0 || y === 0 || x === 15 || y === 15) bm.bytes[y * 2 + (x >> 3)]! |= 0x80 >> (x & 7);
  }
  it('GW and BITMAP invert polarity and carry exact byte counts', () => {
    const gw = bitmapToEplGW(bm, 10, 20);
    expect(gw.startsWith('GW10,20,2,16,')).toBe(true);
    const gwb = printerBytes(gw.slice('GW10,20,2,16,'.length));
    expect(gwb.length).toBe(32);
    expect(gwb[0]).toBe(bm.bytes[0]! ^ 0xff); // 0x80 -> 0x7f: first dot black
    expect(gwb[2]).toBe(0x7f); // row 2 byte 0: left border dot black (0), rest white (1)
    expect(gwb[3]).toBe(0xfe); // row 2 byte 1: right border dot is the low bit
    const tb = bitmapToTsplBitmap(bm, 10, 20);
    expect(tb.startsWith('BITMAP 10,20,2,16,0,')).toBe(true);
    expect(printerBytes(tb.slice('BITMAP 10,20,2,16,0,'.length))).toEqual(gwb);
  });
  it('toEPL/toTSPL emit the caller-supplied bitmaps', () => {
    const d = withObjects([symbol]);
    expect(toEPL(d, { dpi: 203, bitmaps: { sy: bm } })).toContain('GW519,16,2,16,');
    expect(toTSPL(d, { dpi: 203, bitmaps: { sy: bm } })).toContain('BITMAP 519,16,2,16,0,');
  });
});

describe('tables in EPL and TSPL', () => {
  it('draws a box and text per cell, with record bindings', async () => {
    const d = withObjects([table]);
    const epl = Buffer.from(await renderBatch(d, 'epl', [{ sku: 'SKU1' }]) as Buffer).toString('latin1');
    expect(epl.match(/\nX\d+,\d+,\d+,\d+,\d+/g)?.length).toBe(4);
    expect(epl).toContain('"SKU1"');
    const tspl = Buffer.from(await renderBatch(d, 'tspl', [{ sku: 'SKU1' }]) as Buffer).toString('latin1');
    expect(tspl.match(/^BOX \d+,\d+,\d+,\d+,\d+$/gm)?.length).toBe(4);
    expect(tspl).toContain('"SKU1"');
    expect(printerLanguageGaps(d, 'epl')).toEqual([]);
    expect(printerLanguageGaps(d, 'tspl')).toEqual([]);
  });
});

describe('RFID', () => {
  it('TSPL writes EPC and USR banks with the hex-char size', () => {
    expect(toTSPL(withObjects([rfid()]))).toContain('RFID WRITE,0,H,0,24,EPC,"E28011700000000000000001"');
    expect(toTSPL(withObjects([rfid({ bank: 'user', data: 'AABB' })]))).toContain('RFID WRITE,0,H,0,4,USR,"AABB"');
    expect(toTSPL(withObjects([rfid({ data: '{epc}' })]), { record: { epc: 'aabb' } })).toContain('RFID WRITE,0,H,0,4,EPC,"AABB"');
  });
  it('EPL RFID and TSPL TID writes stay refused with a clear reason', async () => {
    expect(printerLanguageGaps(withObjects([rfid()]), 'epl')[0]).toMatch(/no RFID encoding command/);
    expect(printerLanguageGaps(withObjects([rfid({ bank: 'tid' })]), 'tspl')[0]).toMatch(/TID bank/);
    await expect(printLabel(withObjects([rfid()]), 'epl', { transport: 'file', path: 'x.epl', fileRoot: '/nonexistent-root' })).rejects.toThrow(/Cannot print as EPL/);
  });
});

describe('rasterised objects in EPL and TSPL', () => {
  it('symbols, images and filled ellipses arrive as GW/BITMAP payloads of the exact size', async () => {
    const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=';
    const d = withObjects([
      symbol,
      { id: 'im', type: 'image', name: 'Img', x: 65, y: 18, width: 20, height: 10, unit: 'mm', src: png },
      { id: 'el', type: 'shape', name: 'El', x: 2, y: 38, width: 20, height: 10, unit: 'mm', shape: 'ellipse', fill: '#000000' },
    ]);
    const epl = await renderBatch(d, 'epl', [{}]) as Buffer;
    expect(Buffer.isBuffer(epl)).toBe(true);
    const { bytes } = payload(epl, /GW(\d+),(\d+),(\d+),(\d+),/);
    expect(bytes.length).toBe(12 * 96); // 12 mm symbol at 203 dpi: 96 dots wide (12 bytes) x 96 high
    // Polarity: re-inverting the payload reproduces the Node bitmap.
    const bitmaps = await buildBitmaps(d, { dpi: 203 }, 'epl');
    expect([...bytes].slice(0, 12)).toEqual([...bitmaps.sy!.bytes.slice(0, 12)].map((b) => b ^ 0xff));
    expect(epl.toString('latin1').match(/GW\d+,\d+,\d+,\d+,/g)?.length).toBe(3);
    const tspl = await renderBatch(d, 'tspl', [{}]) as Buffer;
    expect(tspl.toString('latin1').match(/BITMAP \d+,\d+,\d+,\d+,0,/g)?.length).toBe(3);
  });
  it('a printed EPL file carries the bitmap bytes uncorrupted', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ol-a6-'));
    const d = withObjects([symbol, table]);
    await printLabel(d, 'epl', { transport: 'file', path: 'label.epl', fileRoot: dir });
    const bytes = readFileSync(join(dir, 'label.epl'));
    const { bytes: raw } = payload(bytes, /GW(\d+),(\d+),(\d+),(\d+),/);
    expect(raw.length).toBe(12 * 96);
    expect(bytes.toString('latin1')).toContain('"a"'); // table cell text survived too
  });
  it('needsBitmapFor is format-aware', () => {
    const ellipse = (fill?: string) => ({ id: 'e', type: 'shape', x: 0, y: 0, width: 5, height: 5, unit: 'mm', shape: 'ellipse', fill } as never);
    expect(needsBitmapFor(ellipse(), 'epl')).toBe(true);
    expect(needsBitmapFor(ellipse(), 'tspl')).toBe(false); // ELLIPSE outline
    expect(needsBitmapFor(ellipse('#000000'), 'tspl')).toBe(true); // filled: TSPL cannot fill
    expect(needsBitmapFor(ellipse('#000000'), 'zpl')).toBe(false); // ^GE fills
    expect(needsBitmapFor({ id: 'r', type: 'shape', x: 0, y: 0, width: 5, height: 5, unit: 'mm', shape: 'rect', radius: 2 } as never, 'epl')).toBe(true);
    expect(needsBitmapFor({ id: 'r', type: 'shape', x: 0, y: 0, width: 5, height: 5, unit: 'mm', shape: 'rect', radius: 2 } as never, 'tspl')).toBe(false);
  });
  it('non-ASCII text is UTF-8 byte-encoded in EPL/TSPL jobs', async () => {
    const d = withObjects([{ id: 't', type: 'text', name: 'T', x: 1, y: 1, width: 40, height: 6, unit: 'mm', text: 'café' }]);
    for (const f of ['epl', 'tspl'] as const) {
      const out = await renderBatch(d, f, [{}]) as Buffer;
      expect(out.includes(Buffer.from('café', 'utf8')), f).toBe(true);
    }
  });
});
