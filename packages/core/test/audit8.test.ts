/** ZPL/TSPL manual-coverage regressions: text blocks, native symbologies, rotations, diagonals. */
import { describe, expect, it } from 'vitest';
import {
  printerLanguageGaps, sampleLabel, toEPL, toTSPL, toZPL, type LabelDocument,
} from '../src/index.js';
import { printLabel, renderBatch } from '../src/node.js';

const withObjects = (objects: unknown[]): LabelDocument => ({ ...sampleLabel(), objects: objects as LabelDocument['objects'] });
const bc = (symbology: string, data: string, extra: object = {}) =>
  ({ id: 'b', type: 'barcode', name: 'B', x: 5, y: 5, width: 50, height: 20, unit: 'mm', symbology, data, ...extra });
const txt = (extra: object = {}) => ({ id: 't', type: 'text', name: 'T', x: 10, y: 10, width: 40, height: 10, unit: 'mm', text: 'hello', ...extra });

describe('ZPL text blocks', () => {
  it('a single left-aligned unwrapped line is sent plain (no ^FB wrapping)', () => {
    const z = toZPL(withObjects([txt()]));
    expect(z).toContain('^FO80,106^A0N,28,28^FH^FDhello^FS'); // middle-anchored: 80 + (80-28)/2
    expect(z).not.toContain('^FB');
  });
  it('^FB carries line spacing from lineHeight, for multi-line and aligned text', () => {
    expect(toZPL(withObjects([txt({ text: 'one\ntwo', lineHeight: 2 })]))).toContain('^FB320,2,28,L,0^FH^FDone\\&two^FS');
    expect(toZPL(withObjects([txt({ align: 'center' })]))).toContain('^FB320,1,6,C,0');
  });
});

describe('ZPL native symbologies', () => {
  it('emits the documented command per symbology', () => {
    const z = (sym: string, data: string, extra: object = {}) => toZPL(withObjects([bc(sym, data, extra)]));
    expect(z('code11', '0123-4567')).toContain('^B1N,N,160,N,N');
    expect(z('plessey', '01234ABCD')).toContain('^BPN,160,N,N,N');
    expect(z('industrial2of5', '0123456789')).toContain('^BIN,160,N,N');
    expect(z('micropdf417', 'MicroPDF')).toContain('^BFN,8,0');
    expect(z('code49', 'CODE 49')).toContain('^B4N,160,N,0');
    expect(z('codablockf', 'CODABLOCK F')).toContain('^BBN,8,Y,,,F');
    expect(z('databaromni', '(01)09501101530003')).toContain('^BRN,1,2,1,160^FH^FD9501101530003');
    expect(z('databarexpanded', '(01)09501101530003(3103)000123')).toContain('^BRN,6,2,1,160,22^FH^FD[01]09501101530003[3103]000123');
    expect(z('isbn', '978-1-56581-231-4')).toContain('^BEN,160,N,N^FH^FD9781565812314');
    expect(z('datamatrix-rect', 'DM rect')).toContain('^BXN,7,200,,,,_,2');
  });
  it('PDF417 security comes from errorCorrection and columns from the box width', () => {
    // 50 mm at 203 dpi = 400 dots, module 2: (400/2 - 69) / 17 ≈ 8 columns.
    expect(toZPL(withObjects([bc('pdf417', 'PDF417 sample', { errorCorrection: '2' })]))).toContain('^B7N,8,2,8,,N');
  });
});

describe('symbologies without a native command are refused, not mis-encoded', () => {
  it('gaps name the symbology per format', () => {
    const royal = withObjects([bc('royalmail', 'LE28HS9Z')]);
    for (const f of ['zpl', 'epl', 'tspl'] as const) expect(printerLanguageGaps(royal, f)[0], f).toMatch(/no native/);
    expect(printerLanguageGaps(withObjects([bc('telepen', 'ABC123')]), 'zpl')[0]).toMatch(/no native/);
    expect(printerLanguageGaps(withObjects([bc('telepen', 'ABC123')]), 'tspl')).toEqual([]);
    expect(printerLanguageGaps(withObjects([bc('databaromni', '(01)09501101530003')]), 'tspl')[0]).toMatch(/no native/);
    expect(printerLanguageGaps(withObjects([bc('gs1-datamatrix', '(01)09501101530003')]), 'epl')[0]).toMatch(/no native/);
    expect(printerLanguageGaps(withObjects([bc('gs1-datamatrix', '(01)09501101530003')]), 'tspl')).toEqual([]);
  });
  it('printLabel refuses a ZPL job with an unsupported symbology', async () => {
    await expect(printLabel(withObjects([bc('royalmail', 'LE28HS9Z')]), 'zpl', { transport: 'file', path: 'x.zpl', fileRoot: '/nonexistent-root' }))
      .rejects.toThrow(/no native ZPL command/);
  });
  it('rotation limits of 2D commands are reported', () => {
    expect(printerLanguageGaps(withObjects([bc('qr', 'hello', { rotation: 90 })]), 'epl')[0]).toMatch(/rotation is not supported/);
    expect(printerLanguageGaps(withObjects([bc('maxicode', 'hello', { rotation: 90 })]), 'tspl')[0]).toMatch(/rotation is not supported/);
    expect(printerLanguageGaps(withObjects([bc('azteccode', 'hello', { rotation: 90 })]), 'tspl')).toEqual([]);
  });
});

describe('TSPL text', () => {
  it('TEXT alignment anchors centre/right on the box edge', () => {
    expect(toTSPL(withObjects([txt({ align: 'center' })]))).toContain('TEXT 240,108,"3",0,1,1,2,"hello"'); // y is middle-anchored like SVG
    expect(toTSPL(withObjects([txt({ align: 'right' })]))).toContain('TEXT 400,108,"3",0,1,1,3,"hello"');
    expect(toTSPL(withObjects([txt()]))).toContain('TEXT 80,108,"3",0,1,1,"hello"');
  });
  it('wrap and shrink-to-fit use BLOCK with space/align/fit', () => {
    expect(toTSPL(withObjects([txt({ wrap: true, align: 'center', lineHeight: 1.5, text: 'a b c' })])))
      .toContain('BLOCK 80,80,320,80,"3",0,1,1,12,2,0,"a b c"');
    expect(toTSPL(withObjects([txt({ wrap: true, shrinkToFit: true })])))
      .toContain('BLOCK 80,80,320,80,"3",0,1,1,5,1,1,"hello"');
  });
});

describe('TSPL and EPL 2D/native commands', () => {
  it('Aztec and MaxiCode are native, GS1 DataMatrix uses FNC1 (~1) separators', () => {
    const tspl = (sym: string, data: string, extra: object = {}) => toTSPL(withObjects([bc(sym, data, extra)]));
    const epl = (sym: string, data: string, extra: object = {}) => toEPL(withObjects([bc(sym, data, extra)]));
    expect(tspl('azteccode', 'Aztec 123')).toContain('AZTEC 40,40,0,7,"Aztec 123"');
    expect(tspl('maxicode', 'MaxiCode sample')).toContain('MAXICODE 40,40,4,"MaxiCode sample"');
    expect(tspl('gs1-datamatrix', '(01)09501101530003(17)261231')).toContain('DMATRIX 40,40,400,160,"~10109501101530003~117261231"');
    expect(tspl('datamatrix-rect', 'DM rect')).toContain('DMATRIX 40,40,400,160,a1,"DM rect"');
    expect(tspl('datamatrix', 'DM', { rotation: 90 })).toContain('DMATRIX 40,40,400,160,r90,"DM"');
    expect(epl('azteccode', 'Aztec 123')).toContain('b40,40,A,d7,"Aztec 123"');
    expect(epl('maxicode', 'MaxiCode sample')).toContain('b40,40,M,m4,"MaxiCode sample"');
  });
  it('TSPL BARCODE covers the manual type list and centres human-readable text', () => {
    const tspl = (sym: string, data: string) => toTSPL(withObjects([bc(sym, data)]));
    expect(tspl('code11', '0123-4567')).toContain('"11"');
    expect(tspl('telepen', 'ABC123')).toContain('"TELEPEN"');
    expect(tspl('postnet', '01234')).toContain('"POST"');
    expect(tspl('plessey', '01234ABCD')).toContain('"PLESSEY"');
    expect(tspl('industrial2of5', '0123456789')).toContain('"25I"');
    expect(tspl('code49', 'CODE 49')).toContain('"CODE49"');
    expect(tspl('ean14', '(01)0950110153000')).toContain('"EAN14",160,0,0,2,4,"0950110153000"');
    expect(tspl('code128', 'ABC')).not.toContain(',"128",160,1,'); // readable is centre (2), not left (1)
  });
  it('QR error correction is normalised', () => {
    expect(toTSPL(withObjects([bc('qr', 'hi', { errorCorrection: 'X' })]))).toContain('QRCODE 40,40,M,');
    expect(toTSPL(withObjects([bc('qr', 'hi', { errorCorrection: 'H' })]))).toContain('QRCODE 40,40,H,');
  });
});

describe('shapes: diagonals, rotation, inversion', () => {
  const diag = { id: 'l', type: 'shape', name: 'L', x: 5, y: 5, width: 30, height: 20, unit: 'mm', shape: 'line', strokeWidth: 0.5 };
  it('diagonal lines use DIAGONAL / LS / ^GD, not solid bars', () => {
    expect(toTSPL(withObjects([diag]))).toContain('DIAGONAL 40,40,280,200,4');
    expect(toEPL(withObjects([diag]))).toContain('LS40,40,4,280,200');
    expect(toZPL(withObjects([diag]))).toContain('^GD240,160,4,B,R'); // R = top-left to bottom-right, the SVG slope
  });
  it('a 90° rectangle swaps width/height about its centre in every language', () => {
    const rect = { id: 'r', type: 'shape', name: 'R', x: 10, y: 10, width: 20, height: 10, unit: 'mm', shape: 'rect', fill: 'none', strokeWidth: 0.3, rotation: 90 };
    expect(toZPL(withObjects([rect]))).toContain('^FO120,40^GB80,160,2,B,0');
    expect(toTSPL(withObjects([rect]))).toContain('BOX 120,40,200,200,2,0');
    expect(toEPL(withObjects([rect]))).toContain('X120,40,2,200,200');
    expect(printerLanguageGaps(withObjects([rect]), 'zpl')).toEqual([]);
  });
  it('an inverted filled rectangle is white in EPL (LW) and reversed in TSPL', () => {
    const rect = { id: 'r', type: 'shape', name: 'R', x: 5, y: 5, width: 20, height: 10, unit: 'mm', shape: 'rect', fill: '#000000', invert: true };
    expect(toEPL(withObjects([rect]))).toContain('LW40,40,160,80');
    expect(toTSPL(withObjects([rect]))).toContain('REVERSE 40,40,160,80');
  });
  it('a rotated table rasterises instead of drawing unrotated cells', async () => {
    const tab = { id: 'tb', type: 'table', name: 'T', x: 5, y: 5, width: 40, height: 20, unit: 'mm', columns: 2, rows: 1, cells: [['a', 'b']], rotation: 90 };
    expect(printerLanguageGaps(withObjects([tab]), 'epl')).toEqual([]);
    const out = Buffer.from(await renderBatch(withObjects([tab]), 'epl', [{}]) as Buffer);
    expect(out.toString('latin1')).toContain('GW');
  });
});
