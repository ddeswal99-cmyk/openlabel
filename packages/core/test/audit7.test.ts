/** Regressions from the post-RFID-removal bug sweep. */
import { describe, expect, it } from 'vitest';
import {
  lintDocument, printerLanguageGaps, renderSVG, rotateBitmap1, sampleLabel, toEPL, toTSPL, toZPL,
  unknownObjectTypes, validateDocument, type Bitmap1, type LabelDocument,
} from '../src/index.js';
import { buildBitmaps, printLabel, renderBatch } from '../src/node.js';

const withObjects = (objects: unknown[], extra: object = {}): LabelDocument =>
  ({ ...sampleLabel(), ...extra, objects: objects as LabelDocument['objects'] });

describe('unknown object types are never silently printed', () => {
  const bogus = { id: 'u', type: 'bogus', name: 'U', x: 1, y: 1, width: 10, height: 5, unit: 'mm', data: 'ABC' };
  it('lint warns, gaps report, and printLabel refuses in every format', async () => {
    const d = withObjects([bogus]);
    expect(lintDocument(d).warnings.map((w) => w.message).join(' ')).toMatch(/Unknown object type 'bogus'/);
    expect(unknownObjectTypes(d)[0]).toContain("unknown object type 'bogus'");
    expect(printerLanguageGaps(d, 'zpl')[0]).toMatch(/unknown object type/);
    for (const f of ['pdf', 'png', 'zpl', 'epl', 'tspl'] as const) {
      await expect(printLabel(d, f, { transport: 'file', path: `u.${f}`, fileRoot: '/nonexistent-root' }), f).rejects.toThrow(/unknown object type/);
    }
  });
  it('a legacy rfid object warns and refuses instead of vanishing', async () => {
    const d = withObjects([{ id: 'r', type: 'rfid', name: 'Old', x: 1, y: 1, width: 10, height: 5, unit: 'mm', data: 'E280' }]);
    expect(validateDocument(d)).toEqual([]); // structurally fine; it simply is not drawn
    expect(lintDocument(d).warnings.map((w) => w.message).join(' ')).toMatch(/Unknown object type 'rfid'/);
    await expect(printLabel(d, 'zpl', { transport: 'file', path: 'u.zpl', fileRoot: '/nonexistent-root' })).rejects.toThrow(/'rfid'/);
  });
});

describe('tables without cells', () => {
  it('validate passes missing cells and every renderer draws an empty grid instead of crashing', () => {
    const d = withObjects([{ id: 't', type: 'table', x: 1, y: 1, width: 20, height: 10, unit: 'mm', columns: 2, rows: 2 }]);
    expect(validateDocument(d)).toEqual([]);
    expect(() => renderSVG(d)).not.toThrow();
    expect(toZPL(d)).toContain('^GB');
    expect(toEPL(d)).toMatch(/\nX\d+,\d+,\d+,\d+,\d+/);
    expect(toTSPL(d)).toMatch(/^BOX /m);
  });
});

describe('page unit validation', () => {
  it('rejects an unknown page unit instead of treating it as mm', () => {
    const d = sampleLabel();
    d.page = { ...d.page, unit: 'cm' as never, width: 10, height: 5 };
    expect(validateDocument(d)).toContain('page.unit must be mm, in, pt or px');
    d.page.unit = 'mm';
    expect(validateDocument(d)).not.toContain('page.unit must be mm, in, pt or px');
  });
});

describe('rotated bitmap objects', () => {
  const centroid = (bm: Bitmap1): [number, number] => {
    const rb = Math.ceil(bm.width / 8);
    let n = 0, sx = 0, sy = 0;
    for (let y = 0; y < bm.height; y++) for (let x = 0; x < bm.width; x++) {
      if ((bm.bytes[y * rb + (x >> 3)]! >> (7 - (x & 7))) & 1) { n++; sx += x; sy += y; }
    }
    return [sx / n, sy / n];
  };
  it('rotateBitmap1 turns clockwise at cardinal angles', () => {
    const bytes = new Uint8Array(32);
    for (let y = 0; y < 4; y++) for (let x = 0; x < 4; x++) bytes[y * 2 + (x >> 3)]! |= 0x80 >> (x & 7);
    const bm: Bitmap1 = { width: 16, height: 16, bytes }; // block at top-left
    expect(centroid(rotateBitmap1(bm, 90))[0]).toBeGreaterThan(12); // -> top-right
    expect(centroid(rotateBitmap1(bm, 180))).toEqual([13.5, 13.5]); // -> bottom-right
    expect(centroid(rotateBitmap1(bm, 270))[1]).toBeGreaterThan(12); // -> bottom-left
  });
  it('rotateBitmap1 rotates arbitrary angles into the rotated bounding box', () => {
    const bytes = new Uint8Array(32);
    for (let y = 0; y < 4; y++) for (let x = 0; x < 4; x++) bytes[y * 2 + (x >> 3)]! |= 0x80 >> (x & 7);
    const bm: Bitmap1 = { width: 16, height: 16, bytes }; // block at top-left
    const r45 = rotateBitmap1(bm, 45);
    expect(r45).not.toBe(bm);
    expect([r45.width, r45.height]).toEqual([23, 23]); // ceil(16*cos45 + 16*sin45)
    const [cx, cy] = centroid(r45);
    expect(cx).toBeCloseTo(11, 0); // top-left corner swings clockwise to top-centre
    expect(cy).toBeLessThan(5);
    expect(rotateBitmap1(bm, 360)).toBe(bm);
  });
  it('a 90° symbol is rasterised rotated and placed centre-preserved', async () => {
    const d = withObjects([{ id: 'sy', type: 'symbol', name: 'W', x: 5, y: 5, width: 20, height: 10, unit: 'mm', symbol: 'warning', rotation: 90 }]);
    const bitmaps = await buildBitmaps(d, { dpi: 203 }, 'epl');
    expect([bitmaps.sy!.width, bitmaps.sy!.height]).toEqual([86, 166]); // 80x160 box + 3-dot stroke pad each side
    const epl = Buffer.from(await renderBatch(d, 'epl', [{}]) as Buffer).toString('latin1');
    expect(epl).toMatch(/GW77,0,11,166,/); // centre-preserved (80,0) minus 3-dot pad; y clamped at sheet edge
    expect(printerLanguageGaps(d, 'epl')).toEqual([]);
  });
});

describe('inverted bitmap objects', () => {
  const symbol = (extra: object = {}) => ({ id: 'sy', type: 'symbol', name: 'W', x: 5, y: 5, width: 10, height: 10, unit: 'mm', symbol: 'warning', ...extra });
  const darkBits = (bm: Bitmap1) => [...bm.bytes].reduce((n, b) => n + b.toString(2).split('1').length - 1, 0);
  it('the solo bitmap is canonical black-on-white regardless of invert', async () => {
    const plain = await buildBitmaps(withObjects([symbol()]), { dpi: 203 }, 'zpl');
    const inverted = await buildBitmaps(withObjects([symbol({ invert: true })]), { dpi: 203 }, 'zpl');
    expect(darkBits(inverted.sy!)).toBe(darkBits(plain.sy!));
    expect(darkBits(plain.sy!)).toBeGreaterThan(50);
  });
  it('EPL inverts the payload for an inverted page; TSPL for an inverted object', async () => {
    const payloadOf = async (doc: LabelDocument, format: 'epl' | 'tspl'): Promise<Uint8Array> => {
      const out = Buffer.from(await renderBatch(doc, format, [{}]) as Buffer);
      const latin = out.toString('latin1');
      const m = (format === 'epl' ? /GW\d+,\d+,(\d+),(\d+),/ : /BITMAP \d+,\d+,(\d+),(\d+),0,/).exec(latin)!;
      const start = m.index + m[0].length;
      return Uint8Array.from(latin.slice(start, start + Number(m[1]) * Number(m[2])), (c) => c.charCodeAt(0));
    };
    const plain = await payloadOf(withObjects([symbol()]), 'epl');
    const pageInv = withObjects([symbol()]); pageInv.page = { ...pageInv.page, invert: true };
    const invertedPayload = await payloadOf(pageInv, 'epl');
    expect([...invertedPayload]).toEqual([...plain].map((b) => b ^ 0xff));
    const tsplPlain = await payloadOf(withObjects([symbol()]), 'tspl');
    const tsplInv = await payloadOf(withObjects([symbol({ invert: true })]), 'tspl');
    expect([...tsplInv]).toEqual([...tsplPlain].map((b) => b ^ 0xff));
  });
});
