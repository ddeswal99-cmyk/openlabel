/** TSPL2 format regressions: Code 39 39S/39 split and native CODABLOCK (TSC TSPL/TSPL2 manual). */
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  printerLanguageGaps, sampleLabel, toTSPL, toTSPL2, type LabelDocument,
} from '../src/index.js';
import { printLabel, render, renderBatch } from '../src/node.js';

const withObjects = (objects: unknown[]): LabelDocument => ({ ...sampleLabel(), objects: objects as LabelDocument['objects'] });
const bc = (symbology: string, data: string, extra: object = {}) =>
  ({ id: 'b', type: 'barcode', name: 'B', x: 5, y: 5, width: 50, height: 20, unit: 'mm', symbology, data, ...extra });

describe('TSPL2 Code 39 (manual: "39" is standard on TSPL, full ASCII on TSPL2; standard is "39S")', () => {
  it('standard Code 39 is "39" in TSPL and "39S" in TSPL2', () => {
    expect(toTSPL(withObjects([bc('code39', 'ABC-123')]))).toContain('BARCODE 40,40,"39",160,');
    expect(toTSPL2(withObjects([bc('code39', 'ABC-123')]))).toContain('BARCODE 40,40,"39S",160,');
  });
  it('Code 39 extended (full ASCII) is "39" in TSPL2', () => {
    expect(toTSPL2(withObjects([bc('code39ext', 'Abc-123')]))).toContain('BARCODE 40,40,"39",160,');
  });
});

describe('TSPL2 native CODABLOCK F', () => {
  const doc = withObjects([bc('codablockf', 'CODABLOCK F sample text')]);
  it('emits the CODABLOCK command (x,y,rotation,row height,module width,content)', () => {
    expect(toTSPL2(doc)).toContain('CODABLOCK 40,40,0,8,2,"CODABLOCK F sample text"');
  });
  it('is a gap in TSPL but not in TSPL2', () => {
    expect(printerLanguageGaps(doc, 'tspl')[0]).toMatch(/no native TSPL command/);
    expect(printerLanguageGaps(doc, 'tspl2')).toEqual([]);
  });
  it('prints to a file as TSPL2', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ol-tspl2-'));
    const path = join(dir, 'label.tspl2');
    const job = await printLabel(doc, 'tspl2', { transport: 'file', path });
    expect(job.format).toBe('tspl2');
    expect(readFileSync(path, 'latin1')).toContain('CODABLOCK 40,40,0,8,2,"CODABLOCK F sample text"');
  });
});

describe('TSPL2 shared behaviour', () => {
  it('a document with no TSPL2 differences renders identically to TSPL', () => {
    expect(toTSPL2(sampleLabel())).toBe(toTSPL(sampleLabel()));
  });
  it('render and renderBatch return a binary Buffer for tspl2, like tspl', async () => {
    const doc = withObjects([bc('codablockf', 'CODABLOCK F sample text')]);
    expect(Buffer.isBuffer(await render(doc, 'tspl2'))).toBe(true);
    const batch = await renderBatch(doc, 'tspl2', [{}]);
    expect(Buffer.isBuffer(batch)).toBe(true);
    expect(Buffer.from(batch as Buffer).toString('latin1')).toContain('CODABLOCK');
  });
  it('GS1 DataBar is still refused in TSPL2 rather than mis-encoded via RSS', async () => {
    const doc = withObjects([bc('gs1-databar', '(01)09501101530003')]);
    expect(printerLanguageGaps(doc, 'tspl2')[0]).toMatch(/no native TSPL2 command/);
    await expect(printLabel(doc, 'tspl2', { transport: 'file', path: 'x.tspl2', fileRoot: '/nonexistent-root' }))
      .rejects.toThrow(/no native TSPL2 command/);
  });
  it('MaxiCode rotation is reported for TSPL2', () => {
    expect(printerLanguageGaps(withObjects([bc('maxicode', 'hello', { rotation: 90 })]), 'tspl2')[0])
      .toMatch(/rotation is not supported by TSPL2 MAXICODE/);
  });
});
