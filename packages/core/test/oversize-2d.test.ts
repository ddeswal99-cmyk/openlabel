/** Regression: native 2D magnification is capped (TSPL QRCODE / ZPL ^BQ cell 1–10, TSPL
 *  DMATRIX x#, ZPL ^B0 1–10…). A QR larger than ~30 mm at 203 dpi printed at 35–70% of its
 *  box. Above the cap the symbol is sent as a whole-dot bitmap of the canvas's own module
 *  grid; TSPL DMATRIX also pins its module size (it printed at the firmware default). */
import { describe, expect, it } from 'vitest';
import { barcodeFits, sampleLabel, toEPL, toTSPL2, toZPL, type LabelDocument } from '../src/index.js';

const doc2d = (symbology: string, mm: number, data = 'https://example.com', rotation = 0): LabelDocument => {
  const doc = sampleLabel();
  doc.objects = [{ id: 'b', type: 'barcode', symbology, data, x: 0, y: 0, width: mm, height: mm, unit: 'mm', rotation } as LabelDocument['objects'][number]];
  doc.page = { ...doc.page, width: mm, height: mm, columns: 1, rows: 1, margin: { top: 0, right: 0, bottom: 0, left: 0 } };
  return doc;
};

/** Decode a TSPL BITMAP payload (1 = white) back to dark-module samples. */
function tsplBitmap(out: string) {
  const line = out.split('\r\n').find((l) => l.startsWith('BITMAP '))!;
  const m = /^BITMAP (\d+),(\d+),(\d+),(\d+),0,/.exec(line)!;
  const wb = +m[3]!, h = +m[4]!;
  const payload = line.slice(m[0].length);
  return { x: +m[1]!, y: +m[2]!, width: wb * 8, height: h, dark: (x: number, y: number) => ((payload.charCodeAt(y * wb + (x >> 3)) >> (7 - (x & 7))) & 1) === 0 };
}

describe('oversized 2D symbols', () => {
  it('keeps native QRCODE while the fitted cell fits the 1–10 range', () => {
    const doc = doc2d('qr', 25);
    expect(toTSPL2(doc, { dpi: 203, barcodeFits: barcodeFits(doc, { dpi: 203 }) })).toMatch(/^QRCODE /m);
  });

  it('sends a 50 mm QR as a full-size bitmap whose modules match the encoded grid', () => {
    const doc = doc2d('qr', 50);
    const fits = barcodeFits(doc, { dpi: 203 });
    const grid = fits['b']!.matrix!;
    expect(grid.cols).toBe(25);
    const out = toTSPL2(doc, { dpi: 203, barcodeFits: fits });
    expect(out).not.toMatch(/^QRCODE /m);
    const bm = tsplBitmap(out);
    // 50 mm = 400 dots; 400/25 = 16 dots per module (was capped at 10 -> 250 dots, 63%).
    const mag = 16, off = Math.floor((400 - 25 * mag) / 2);
    let mismatches = 0;
    for (let r = 0; r < grid.rows; r++) {
      for (let c = 0; c < grid.cols; c++) {
        if (bm.dark(off + c * mag + 8, off + r * mag + 8) !== !!grid.cells[r * grid.cols + c]) mismatches++;
      }
    }
    expect(mismatches).toBe(0);
    // Finder pattern top-left corner spans the full printed size.
    expect(bm.dark(off, off)).toBe(true);
    expect(bm.dark(off + 25 * mag - 1, off)).toBe(true);
  });

  it('uses a ZPL ^GFA graphic and an EPL GW graphic above the cap too', () => {
    const doc = doc2d('qr', 50);
    const fits = barcodeFits(doc, { dpi: 203 });
    const zpl = toZPL(doc, { dpi: 203, barcodeFits: fits });
    expect(zpl).toContain('^GFA,');
    expect(zpl).not.toContain('^BQ');
    expect(toEPL(doc, { dpi: 203, barcodeFits: fits })).toMatch(/^GW0,0,50,400,/m);
  });

  it('pins the TSPL DMATRIX module size (x#) so it fills the box instead of the firmware default', () => {
    const doc = doc2d('datamatrix', 20);
    const out = toTSPL2(doc, { dpi: 203, barcodeFits: barcodeFits(doc, { dpi: 203 }) });
    // 18x18 symbol for https://example.com; 160 dots / 18 = 8.
    expect(out).toMatch(/^DMATRIX 8,8,152,152,x8,"https:\/\/example\.com"/m);
  });

  it('counts GS1 Data Matrix modules from the encoded grid (was doubled)', () => {
    const doc = doc2d('gs1datamatrix', 20, '(01)09506000134352(10)ABC');
    const fit = barcodeFits(doc, { dpi: 203 })['b']!;
    expect(fit.modules).toBe(fit.matrix!.cols);
    expect(fit.modules).toBeLessThan(30);
  });

  it('rotates the oversize bitmap with the object', () => {
    const doc = doc2d('qr', 50, 'HELLO', 90);
    const fits = barcodeFits(doc, { dpi: 300 });
    const grid = fits['b']!.matrix!;
    const bm = tsplBitmap(toTSPL2(doc, { dpi: 300, barcodeFits: fits }));
    const box = 591, mag = Math.floor(box / grid.cols), off = Math.floor((box - grid.cols * mag) / 2);
    // 90° clockwise: grid cell (r, c) lands at column (rows-1-r), row c.
    let mismatches = 0;
    for (let r = 0; r < grid.rows; r++) {
      for (let c = 0; c < grid.cols; c++) {
        const px = box - 1 - (off + r * mag + (mag >> 1)), py = off + c * mag + (mag >> 1);
        if (bm.dark(px, py) !== !!grid.cells[r * grid.cols + c]) mismatches++;
      }
    }
    expect(mismatches).toBe(0);
  });
});
