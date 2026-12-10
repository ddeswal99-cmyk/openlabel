/** Regression: bwip QR-family modules are 2*scale viewBox units wide (pitch 8 at scale 4),
 *  not `scale`. Dividing by scale alone doubled the module count and halved every native
 *  2D magnification — printed QR/DataMatrix/Aztec came out at half the canvas size. */
import { describe, expect, it } from 'vitest';
import { barcodeFits, sampleLabel, toEPL, toTSPL2, toZPL, type LabelDocument } from '../src/index.js';

const qrDoc = (width = 25, height = 25): LabelDocument => {
  const doc = sampleLabel();
  doc.objects = [{ id: 'qr1', type: 'barcode', symbology: 'qr', data: 'https://example.com', x: 10, y: 10, width, height, unit: 'mm' } as LabelDocument['objects'][number]];
  doc.page = { ...doc.page, width: 70, height: 120, columns: 1, rows: 1 };
  return doc;
};

describe('2D module pitch (bwip viewBox units per module)', () => {
  it('counts true QR modules (25 for https://example.com at eclevel M), not doubled', () => {
    const fit = barcodeFits(qrDoc(), { dpi: 203 })['qr1']!;
    expect(fit.modules).toBe(25);
    expect(fit.barsWidth).toBe(200); // 25 modules * 8 units (pitch at scale 4)
  });

  it('sizes TSPL2 QRCODE magnification to fill the box (was half)', () => {
    const doc = qrDoc();
    const out = toTSPL2(doc, { dpi: 203, barcodeFits: barcodeFits(doc, { dpi: 203 }) });
    // 25mm @203dpi = 200 dots; 200/25 modules = 8 dots per module.
    expect(out).toContain('QRCODE 80,80,M,8,A,0,"https://example.com"');
  });

  it('centres the TSPL2 QR in the box slack, like the canvas meet-fit', () => {
    const doc = qrDoc(30, 25); // 240x200 dots box, symbol 200x200 at mag 8
    const out = toTSPL2(doc, { dpi: 203, barcodeFits: barcodeFits(doc, { dpi: 203 }) });
    expect(out).toContain('QRCODE 100,80,M,8,A,0,"https://example.com"');
  });

  it('sizes ZPL ^BQ and EPL s to the same corrected magnification', () => {
    const doc = qrDoc();
    const fits = barcodeFits(doc, { dpi: 203 });
    expect(toZPL(doc, { dpi: 203, barcodeFits: fits })).toContain('^FO80,80^BQN,2,8,M');
    expect(toEPL(doc, { dpi: 203, barcodeFits: fits })).toContain('b80,80,Q,m2,s8,"https://example.com"');
  });

  it('counts Data Matrix modules at pitch 8 too (EPL c/r and ZPL ^BX module size)', () => {
    const doc = sampleLabel();
    doc.objects = [{ id: 'dm1', type: 'barcode', symbology: 'datamatrix', data: '123456789', x: 10, y: 40, width: 25, height: 25, unit: 'mm' } as LabelDocument['objects'][number]];
    doc.page = { ...doc.page, width: 70, height: 120, columns: 1, rows: 1 };
    const fits = barcodeFits(doc, { dpi: 203 });
    expect(fits['dm1']!.modules).toBe(12);
    // 200 dots / 12 modules = 16 (capped at 40 for EPL h): symbol 192 dots, centred by 4.
    expect(toEPL(doc, { dpi: 203, barcodeFits: fits })).toContain('b84,324,D,h16,c12,r12,"123456789"');
    expect(toZPL(doc, { dpi: 203, barcodeFits: fits })).toContain('^FO84,324^BXN,16,200');
  });
});
