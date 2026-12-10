/** Canvas feature regressions: free-form (any-angle) lines, weighted/per-cell tables,
 *  and arbitrary-angle rotation of bitmap objects on thermal printers. */
import { describe, expect, it } from 'vitest';
import {
  printerLanguageGaps, renderSVG, sampleLabel, toEPL, toTSPL2, toZPL, validateDocument,
  type LabelDocument, type LabelObject,
} from '../src/index.js';

const withObjects = (objects: LabelObject[]): LabelDocument => ({ ...sampleLabel(), objects, templates: undefined });
/** Opt into native printer text (page.printer.nativeText): TrueType text otherwise prints as a bitmap. */
const nativeText = (d: LabelDocument): LabelDocument => ({ ...d, page: { ...d.page, printer: { ...d.page.printer, nativeText: true } } });


const table = (extra: Record<string, unknown> = {}): LabelObject => ({
  id: 't', type: 'table', name: 'T', x: 5, y: 5, width: 60, height: 30, unit: 'mm',
  columns: 2, rows: 2, cells: [['A', 'B'], ['1', '22']], fontSize: 8, border: '#000000', borderWidth: 0.2,
  ...extra,
} as LabelObject);

describe('tables: column/row weights and per-cell styles', () => {
  const styled = () => withObjects([table({
    columnWidths: [3, 1], rowHeights: [2, 1],
    cellStyles: { '1,1': { align: 'right', fontSize: 16, fill: '#000000', color: '#ffffff', bold: true } },
  })]);

  it('splits the box by weight in the SVG (3:1 columns, 2:1 rows) and fills/styles the cell', () => {
    const svg = renderSVG(styled());
    // 60mm box at 96dpi = 226.77px wide starting at 18.9px: 3:1 -> 170.08 / 56.69.
    expect(svg).toContain('width="170.079" height="75.591" fill="none"');
    expect(svg).toContain('x="188.976" y="94.488" width="56.693" height="37.795" fill="#000000"');
    expect(svg).toContain('font-size="21.333"'); // 16pt cell
    expect(svg).toContain('text-anchor="end"'); // right-aligned cell
    expect(svg).toContain('fill="#ffffff" font-weight="700"');
  });

  it('carries weights, alignment and cell font size into ZPL and TSPL2', () => {
    const zpl = toZPL(styled(), { dpi: 203 });
    expect(zpl).toContain('^FO400,213^FR^A0N,45,45^FB120,1,0,R,0^FH^FD22^FS'); // right-justified, filled, 16pt
    expect(zpl).toContain('^FB352,1,0,L,0'); // wide column: 480-... 360 dots at 203dpi minus pad
    const tspl = toTSPL2(styled(), { dpi: 203 });
    expect(tspl).toContain('TEXT 512,211,"3",0,2,2,3,"22"'); // right-anchored, doubled font
    expect(tspl).toContain('REVERSE 400,200,120,80'); // filled cell reversed after text
  });

  it('refuses non-left cell alignment on EPL instead of misplacing the text', () => {
    expect(printerLanguageGaps(nativeText(styled()), 'epl')[0]).toMatch(/cell alignment/);
    expect(printerLanguageGaps(styled(), 'epl')).toEqual([]); // default: the table prints as a bitmap
    expect(printerLanguageGaps(styled(), 'zpl')).toEqual([]);
    expect(printerLanguageGaps(styled(), 'tspl2')).toEqual([]);
  });

  it('defaults stay equal-weighted and left-aligned (existing labels unchanged)', () => {
    const svg = renderSVG(withObjects([table()]));
    expect(svg).toContain('width="113.386"'); // half of the 226.77px box
    expect(printerLanguageGaps(withObjects([table()]), 'epl')).toEqual([]);
  });

  it('validates cellStyles and weights', () => {
    const bad = validateDocument(withObjects([table({
      columnWidths: [1, -2],
      cellStyles: { x: { align: 'right' }, '0,0': { fontSize: -1 }, '1,1': { align: 'middle' } },
    })]));
    expect(bad.join()).toMatch(/columnWidths must be positive/);
    expect(bad.join()).toMatch(/cellStyles key "x"/);
    expect(bad.join()).toMatch(/cellStyles\["0,0"\]\.fontSize/);
    expect(bad.join()).toMatch(/cellStyles\["1,1"\]\.align is invalid/);
    expect(validateDocument(styled())).toEqual([]);
  });
});

describe('free-form lines (custom endpoints, any slope)', () => {
  // Drawn bottom-left -> top-right: x is the start, x2/y2 the absolute end.
  const neg = withObjects([{ id: 'l', type: 'shape', name: 'L', x: 5, y: 25, width: 30, height: 20, unit: 'mm', shape: 'line', x2: 35, y2: 5, strokeWidth: 0.5 } as LabelObject]);

  it('draws the negative slope in SVG between the absolute endpoints', () => {
    const svg = renderSVG(neg);
    expect(svg).toContain('<line x1="18.898" y1="94.488" x2="132.283" y2="18.898"');
  });

  it('uses ^GD L from the bounding-box top-left on ZPL (no refusal)', () => {
    expect(printerLanguageGaps(neg, 'zpl')).toEqual([]);
    expect(toZPL(neg, { dpi: 203 })).toContain('^FO40,40^GD240,160,4,B,L^FS');
  });

  it('uses DIAGONAL / LS with the true endpoints on TSPL2/EPL', () => {
    expect(toTSPL2(neg, { dpi: 203 })).toContain('DIAGONAL 40,200,280,40,4');
    expect(toEPL(neg, { dpi: 203 })).toContain('LS40,200,4,280,40');
  });

  it('still refuses a ZPL custom endpoint that is not a box corner', () => {
    const odd = withObjects([{ id: 'l', type: 'shape', name: 'L', x: 5, y: 5, width: 30, height: 20, unit: 'mm', shape: 'line', x2: 20, y2: 12, strokeWidth: 0.5 } as LabelObject]);
    expect(printerLanguageGaps(odd, 'zpl')[0]).toMatch(/custom endpoint/);
    expect(printerLanguageGaps(odd, 'tspl2')).toEqual([]); // TSPL DIAGONAL takes any endpoints
  });
});

describe('arbitrary-angle rotation', () => {
  it('a 30°-rotated table rasterises for ZPL instead of refusing the angle', async () => {
    const doc = withObjects([table({ rotation: 30 })]);
    expect(printerLanguageGaps(doc, 'zpl')).toEqual([]);
    const { renderBatch } = await import('../src/node.js');
    const out = Buffer.from(await renderBatch(doc, 'zpl', [{}]) as Buffer).toString();
    expect(out).toContain('^GFA');
  });

  it('native objects at 45° are still refused on thermal printers', () => {
    const doc = withObjects([{ id: 'x', type: 'text', name: 'X', x: 5, y: 5, width: 40, height: 10, unit: 'mm', text: 'hi', rotation: 45, fontFamily: 'Zebra Font 0' } as LabelObject]);
    expect(printerLanguageGaps(doc, 'zpl')[0]).toMatch(/multiples of 90/);
    const bar = withObjects([{ id: 'b', type: 'barcode', name: 'B', x: 5, y: 5, width: 40, height: 10, unit: 'mm', symbology: 'code128', data: 'X1', rotation: 45 } as LabelObject]);
    expect(printerLanguageGaps(bar, 'zpl')[0]).toMatch(/multiples of 90/);
  });
});
