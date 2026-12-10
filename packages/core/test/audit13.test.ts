/** Native linear barcodes are sized like the designer draws them. The canvas fits the encoded
 * barcode inside the object box with its aspect kept; printer output used a fixed 2-dot module
 * and the full box height, so on a real TSC TE244 two stacked 69×27 mm Code 128 boxes printed
 * as narrow, 24 mm-tall barcodes overlapping each other. */
import { describe, expect, it } from 'vitest';
import { barcodeFits, sampleLabel, toTSPL, type LabelDocument } from '../src/index.js';
import { render } from '../src/node.js';

const doc = (): LabelDocument => {
  const d = sampleLabel();
  d.page = { ...d.page, width: 76.2, height: 127, unit: 'mm', columns: 1, rows: 1, margin: { top: 0, right: 0, bottom: 0, left: 0 } };
  const b = (id: string, y: number) => ({ id, type: 'barcode', name: id, symbology: 'code128', data: 'Disconnect', x: 3.1, y, width: 69, height: 27, unit: 'mm', humanReadable: true });
  d.objects = [b('a', 0), b('b', 21)] as LabelDocument['objects'];
  return d;
};
const barcodes = (s: string) => [...s.matchAll(/^BARCODE (\d+),(\d+),"128",(\d+),2,0,(\d+),(\d+),/gm)].map((m) => m.slice(1).map(Number));

describe('native barcode sizing follows the canvas fit', () => {
  it('barcodeFits reports module count and drawing size for linear and 2D barcodes', () => {
    const d = doc();
    d.objects.push({ id: 'q', type: 'barcode', symbology: 'qr', data: 'x', x: 0, y: 60, width: 20, height: 20, unit: 'mm' } as never);
    const fits = barcodeFits(d);
    expect(Object.keys(fits).sort()).toEqual(['a', 'b', 'q']);
    expect(fits.q!.modules).toBeGreaterThan(0); // QR fit drives 2D magnification in generators
    expect(fits.a!.modules).toBe(145); // Code 128 "Disconnect": start + 10 chars + check (11 each) + stop (13)
    expect(fits.a!.viewHeight).toBeGreaterThan(fits.a!.barsHeight); // includes the human-readable text
  });

  it('TSPL: bars fit the box width, height follows the fitted drawing, stacked boxes no longer overlap', async () => {
    const out = (await render(doc(), 'tspl')).toString('latin1');
    const [[x1, y1, h1, m1], [, y2]] = barcodes(out) as number[][];
    const boxW = Math.round((69 / 25.4) * 203);
    expect(m1).toBe(3); // 4 dots would make 145 modules (580 dots) wider than the 552-dot box
    expect(145 * m1!).toBeLessThanOrEqual(boxW);
    expect(x1).toBe(25 + Math.round((boxW - 145 * m1!) / 2)); // centred like the canvas
    expect(h1).toBeGreaterThan(100); expect(h1).toBeLessThan(120); // ~13.8 mm, not the full 27 mm box
    expect(y1! + h1! + 24).toBeLessThan(y2!); // bars + human-readable line end before the next barcode
  });

  it('ZPL and EPL use the same module and bar height', async () => {
    const z = String(await render(doc(), 'zpl'));
    expect(z).toMatch(/\^BY3,3,1\d\d\n\^FO83,41\^BCN,1\d\d,Y/);
    const e = (await render(doc(), 'epl')).toString('latin1');
    expect(e).toMatch(/^B83,41,0,1,3,9,1\d\d,B,"Disconnect"$/m);
  });

  it('direct generator calls without fits keep the previous fixed sizing', () => {
    expect(barcodes(toTSPL(doc()))[0]).toEqual([25, 0, 192, 2, 4]);
  });
});
