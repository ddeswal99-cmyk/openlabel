/** Print fidelity: TrueType text prints as a bitmap of the canvas rendering (it printed
 *  smaller with the printer's substitute font); stretched linear barcodes widen bars and
 *  spaces in whole dots; two-width ratios match the canvas; 2D codes get a human-readable
 *  caption on the canvas and in every printer language. */
import { describe, expect, it } from 'vitest';
import {
  barcodeFits, contextFor, effectiveObjects, needsBitmapFor, printerLanguageGaps, renderSVG, sampleLabel,
  textAsBitmap, toBitmap1, toZPL, type LabelDocument, type LabelObject,
} from '../src/index.js';
import { render, renderRaster, renderText } from '../src/output.js';

const doc = (objects: unknown[], printer?: Record<string, unknown>): LabelDocument => {
  const d = sampleLabel();
  return {
    ...d, templates: undefined, objects: objects as LabelObject[],
    page: { ...d.page, width: 60, height: 40, margin: { top: 0, right: 0, bottom: 0, left: 0 }, columns: 1, rows: 1, ...(printer ? { printer } : {}) },
  };
};
const text = { id: 't', type: 'text', name: 'T', x: 10, y: 20, width: 20, height: 8, unit: 'mm', text: 'ABCD', fontFamily: 'Arial', fontSize: 14, align: 'center' };

/** Dark-ink bounding box of a 1-bit raster (1 = black) or a TSPL payload (0 = black). */
function inkBox(width: number, height: number, dark: (x: number, y: number) => boolean) {
  let x0 = Infinity, y0 = Infinity, x1 = -1, y1 = -1;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) if (dark(x, y)) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
  return { x0, y0, w: x1 - x0 + 1, h: y1 - y0 + 1 };
}

describe('TrueType text prints as the designer draws it', () => {
  it('rasterises TrueType text and tables, keeps printer fonts native, honours nativeText', () => {
    expect(textAsBitmap(text as LabelObject)).toBe(true);
    expect(needsBitmapFor(text as LabelObject, 'tspl2')).toBe(true);
    expect(textAsBitmap({ ...text, fontFamily: 'Zebra Font 0' } as LabelObject)).toBe(false);
    expect(textAsBitmap(text as LabelObject, doc([], { nativeText: true }).page)).toBe(false);
    const table = { id: 'tb', type: 'table', x: 0, y: 0, width: 30, height: 10, unit: 'mm', columns: 1, rows: 1, cells: [['a']], fontFamily: 'TSC Font 3' } as LabelObject;
    expect(textAsBitmap(table)).toBe(false);
    expect(textAsBitmap({ ...table, cellStyles: { '0,0': { fontFamily: 'Arial' } } } as LabelObject)).toBe(true);
  });

  it('places the printed text ink exactly where the canvas draws it', async () => {
    const d = doc([text]);
    const job = (await render(d, 'tspl2', { dpi: 203 }) as Buffer).toString('latin1');
    expect(job).not.toMatch(/^TEXT /m);
    const line = job.split('\r\n').find((l) => l.startsWith('BITMAP '))!;
    const m = /^BITMAP (\d+),(\d+),(\d+),(\d+),0,/.exec(line)!;
    const wb = +m[3]!, h = +m[4]!, pl = line.slice(m[0].length);
    const printed = inkBox(wb * 8, h, (x, y) => ((pl.charCodeAt(y * wb + (x >> 3)) >> (7 - (x & 7))) & 1) === 0);
    const img = await renderRaster(d, { dpi: 203 });
    const bm = toBitmap1({ width: img.width, height: img.height, rgba: new Uint8Array((img as { rgba: Uint8Array }).rgba) }, false);
    const rb = Math.ceil(bm.width / 8);
    const canvas = inkBox(bm.width, bm.height, (x, y) => ((bm.bytes[y * rb + (x >> 3)]! >> (7 - (x & 7))) & 1) === 1);
    expect({ x0: printed.x0 + +m[1]!, y0: printed.y0 + +m[2]!, w: printed.w, h: printed.h }).toEqual(canvas);
  });

  it('drops native-text refusals for bitmap text (any alignment/angle prints)', () => {
    const d = doc([{ ...text, align: 'right', wrap: true, rotation: 45 }]);
    expect(printerLanguageGaps(d, 'epl')).toEqual([]);
    expect(printerLanguageGaps(doc([{ ...text, align: 'right' }], { nativeText: true }), 'epl')[0]).toMatch(/alignment/);
  });
});

describe('stretched linear barcodes', () => {
  const bc = (width: number, extra: Record<string, unknown> = {}) => ({ id: 'b', type: 'barcode', name: 'B', x: 2, y: 2, width, height: 15, unit: 'mm', symbology: 'code128', data: 'ABC-12345', humanReadable: true, stretch: true, ...extra });

  it('widens the X dimension in whole dots as the box widens (bars and spaces together)', () => {
    const mods = (w: number) => {
      const d = doc([bc(w)]);
      const out = renderText(d, 'tspl2', { dpi: 203 });
      return Number(/^BARCODE \d+,\d+,"128",\d+,2,0,(\d+),/m.exec(out)![1]);
    };
    const modules = barcodeFits(doc([bc(30)]), { dpi: 203 })['b']!.modules;
    expect(mods(30)).toBe(Math.floor(240 / modules));
    expect(mods(45)).toBeGreaterThan(mods(30));
    expect(mods(56)).toBeGreaterThan(mods(45));
  });

  it('gives the bars the box height above the caption band', () => {
    const out = renderText(doc([bc(45)]), 'zpl', { dpi: 203 });
    // 15 mm = 120 dots minus an 8 pt band (28 dots) = 92.
    expect(out).toMatch(/\^BY2,3,92/);
  });

  it('previews the same whole-dot width on the canvas, at the page printer dpi', () => {
    const svg = renderSVG(doc([bc(45)]), { dpi: 96 });
    const modules = barcodeFits(doc([bc(45)]), { dpi: 203 })['b']!.modules;
    const bars = /<svg x="[\d.]+" y="[\d.]+" width="([\d.]+)" height="[\d.]+" viewBox="[^"]+" preserveAspectRatio="none">/.exec(svg);
    expect(bars).not.toBeNull();
    const expectPx = ((modules * 2) / 203) * 96; // module 2 dots at 203 dpi, in 96-dpi px
    expect(Number(bars![1])).toBeCloseTo(expectPx, 1);
  });
});

describe('two-width ratio matches the canvas', () => {
  it('uses bwip\'s 3:1 for Code 39 on TSPL and 2:1 for ITF on ZPL/EPL', () => {
    const c39 = doc([{ id: 'b', type: 'barcode', x: 2, y: 2, width: 50, height: 15, unit: 'mm', symbology: 'code39', data: 'AB12' }]);
    expect(renderText(c39, 'tspl2', { dpi: 203 })).toMatch(/^BARCODE \d+,\d+,"39S",\d+,0,0,(\d+),(\d+),/m);
    const [, n, w] = /^BARCODE \d+,\d+,"39S",\d+,0,0,(\d+),(\d+),/m.exec(renderText(c39, 'tspl2', { dpi: 203 }))!;
    expect(Number(w)).toBe(Number(n) * 3);
    const itf = doc([{ id: 'b', type: 'barcode', x: 2, y: 2, width: 50, height: 15, unit: 'mm', symbology: 'interleaved2of5', data: '123456' }]);
    expect(renderText(itf, 'zpl', { dpi: 203 })).toMatch(/\^BY\d+,2,/);
  });
});

describe('human-readable text on 2D codes', () => {
  const qr = { id: 'q', type: 'barcode', name: 'Q', x: 20, y: 5, width: 20, height: 25, unit: 'mm', symbology: 'qr', data: 'HELLO-{n}', humanReadable: true, fontSize: 9 };

  it('expands into the symbol above and a centred caption with the interpolated data', () => {
    const d = doc([qr]);
    const objs = effectiveObjects(d, contextFor(d, { record: { n: 42 } }));
    expect(objs.map((o) => o.id)).toEqual(['q', 'q~hr']);
    const [sym, cap] = objs as [LabelObject, LabelObject & { text: string }];
    expect(sym.y).toBe(5);
    expect(sym.y + sym.height).toBeCloseTo(cap.y, 6);
    expect(cap.y + cap.height).toBeCloseTo(30, 6);
    expect(cap.text).toBe('HELLO-{n}');
    expect(renderSVG(d, { record: { n: 42 } })).toContain('HELLO-42');
  });

  it('prints the caption in every printer language beside the native symbol', async () => {
    const d = doc([qr]);
    const zpl = String(await render(d, 'zpl', { dpi: 203, record: { n: 1 } }));
    expect(zpl).toMatch(/\^BQN,2,\d+,M/);
    expect(zpl).toContain('^GFA'); // caption (TrueType) as a graphic
    // A printer-font caption prints natively.
    const native = toZPL(doc([{ ...qr, fontFamily: 'Zebra Font 0' }]), { dpi: 203, record: { n: 7 } });
    expect(native).toContain('HELLO-7');
  });

  it('keeps the caption under the symbol when rotated', () => {
    const d = doc([{ ...qr, rotation: 90 }]);
    const [sym, cap] = effectiveObjects(d, contextFor(d, {}));
    // 90° clockwise: the bottom band moves to the left of the symbol.
    expect(cap!.x + cap!.width / 2).toBeLessThan(sym!.x + sym!.width / 2);
    expect(cap!.rotation).toBe(90);
  });
});
