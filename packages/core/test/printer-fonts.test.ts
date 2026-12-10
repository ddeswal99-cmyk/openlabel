/** Printer-resident fonts: the designer can pick firmware fonts (Zebra ^A, TSC TEXT,
 *  EPL resident); generators must emit them natively (with whole-step magnification for
 *  bitmaps), and font restrictions (TSPL2-only, uppercase-only) must be refused, not
 *  silently substituted. Sources: Zebra ZPL II Programming Guide standard-fonts table
 *  and the TSC TSPL/TSPL2 Programming Manual TEXT font table. */
import { describe, expect, it } from 'vitest';
import {
  PRINTER_FONTS, canvasFontFamily, printerFontFor, printerLanguageGaps, renderSVG, sampleLabel,
  toEPL, toTSPL, toTSPL2, toZPL, type LabelDocument, type LabelObject,
} from '../src/index.js';

const withObjects = (objects: LabelObject[]): LabelDocument => ({ ...sampleLabel(), objects, templates: undefined });
const text = (fontFamily: string, fontSize = 12, textStr = 'Hello', extra: Record<string, unknown> = {}): LabelObject => ({
  id: 'x', type: 'text', name: 'X', x: 5, y: 5, width: 60, height: 12, unit: 'mm',
  text: textStr, fontFamily, fontSize, ...extra,
} as LabelObject);

describe('printer font catalogue', () => {
  it('covers the documented Zebra, TSC and EPL resident fonts with unique names', () => {
    const families = PRINTER_FONTS.map((f) => f.family);
    expect(new Set(families).size).toBe(families.length);
    expect(families).toContain('Zebra Font 0');
    expect(families).toContain('Zebra Font H');
    expect(families).toContain('TSC Font 8');
    expect(families).toContain('EPL Font 5');
    expect(printerFontFor('zebra font d')?.zplId).toBe('D'); // case-insensitive
    expect(printerFontFor('Arial')).toBeUndefined();
    expect(canvasFontFamily('Zebra Font 0')).toContain('Liberation Sans Narrow');
    expect(canvasFontFamily('Custom Brand')).toBe('Custom Brand');
  });

  it('draws a printer font on canvas with its approximation family', () => {
    const svg = renderSVG(withObjects([text('Zebra Font 0')]));
    expect(svg).toContain('font-family="Liberation Sans Narrow');
  });
});

describe('ZPL emission', () => {
  it('snaps a bitmap font to a whole multiple of its matrix', () => {
    // 12pt @203dpi = 34 dots; Zebra D matrix is 18x10 -> 2x = 36x20.
    expect(toZPL(withObjects([text('Zebra Font D')]), { dpi: 203 })).toContain('^ADN,36,20');
    // Zebra G is 60x40: 34 dots wanted -> 1x.
    expect(toZPL(withObjects([text('Zebra Font G')]), { dpi: 203 })).toContain('^AGN,60,40');
  });

  it('keeps the scalable font 0 (and regular families) at the exact size', () => {
    expect(toZPL(withObjects([text('Zebra Font 0')]), { dpi: 203 })).toContain('^A0N,34,34');
    expect(toZPL(withObjects([text('Arial')]), { dpi: 203 })).toContain('^A0N,34,34');
  });

  it('uses the per-cell printer font in tables', () => {
    const tab = withObjects([{ id: 't', type: 'table', x: 5, y: 5, width: 60, height: 20, unit: 'mm', columns: 1, rows: 1, cells: [['AB']], fontSize: 10, fontFamily: 'Zebra Font G' } as LabelObject]);
    expect(toZPL(tab, { dpi: 203 })).toContain('^AGN,60,40');
  });
});

describe('TSPL / TSPL2 emission', () => {
  it('emits TSC bitmap fonts with dot magnification', () => {
    // 12pt = 34 dots wanted; TSC 5 is 48 high -> 1x.
    expect(toTSPL2(withObjects([text('TSC Font 5')]), { dpi: 203 })).toContain('TEXT 40,64,"5",0,1,1,"Hello"');
    // TSC 1 is 12 high -> 3x (36 dots).
    expect(toTSPL2(withObjects([text('TSC Font 1')]), { dpi: 203 })).toContain('"1",0,3,3');
  });

  it('emits Zebra fonts via TSC emulation names and the scalable font in points', () => {
    expect(toTSPL2(withObjects([text('Zebra Font G')]), { dpi: 203 })).toContain('"G.FNT",0,1,1');
    expect(toTSPL2(withObjects([text('Zebra Font 0', 14)]), { dpi: 203 })).toContain('"0",0,14,14');
    expect(toTSPL2(withObjects([text('TSC Font 0', 9)]), { dpi: 203 })).toContain('"0",0,9,9');
  });

  it('refuses TSPL2-only fonts on TSPL v1 instead of substituting silently', () => {
    expect(printerLanguageGaps(withObjects([text('TSC Font 0')]), 'tspl')[0]).toMatch(/needs TSPL2/);
    expect(printerLanguageGaps(withObjects([text('TSC Font 6')]), 'tspl')[0]).toMatch(/needs TSPL2/);
    expect(printerLanguageGaps(withObjects([text('Zebra Font 0')]), 'tspl')[0]).toMatch(/needs TSPL2/);
    expect(printerLanguageGaps(withObjects([text('TSC Font 0')]), 'tspl2')).toEqual([]);
    expect(toTSPL(withObjects([text('TSC Font 3')]), { dpi: 203 })).toContain('"3",0,1,1'); // v1-native font still fine
  });
});

describe('EPL emission and uppercase-only fonts', () => {
  it('honours an explicit EPL resident font over the size-based pick', () => {
    expect(toEPL(withObjects([text('EPL Font 5', 8)]), { dpi: 203 })).toContain('A40,77,0,5,1,1,N,"Hello"');
    expect(toEPL(withObjects([text('EPL Font 1', 20)]), { dpi: 203 })).toContain(',1,1,1,N,');
  });

  it('refuses lowercase in uppercase-only bitmap fonts (but not on EPL, which substitutes)', () => {
    expect(printerLanguageGaps(withObjects([text('Zebra Font B')]), 'zpl')[0]).toMatch(/uppercase-only/);
    expect(printerLanguageGaps(withObjects([text('Zebra Font B', 12, 'ABC 123')]), 'zpl')).toEqual([]);
    expect(printerLanguageGaps(withObjects([text('TSC Font 8')]), 'tspl2')[0]).toMatch(/uppercase-only/);
    expect(printerLanguageGaps(withObjects([text('Zebra Font B')]), 'epl')).toEqual([]);
  });

  it('refuses a lowercase table cell in an uppercase-only cell font', () => {
    const tab = withObjects([{ id: 't', type: 'table', x: 5, y: 5, width: 60, height: 20, unit: 'mm', columns: 1, rows: 1, cells: [['cd']], fontSize: 10, fontFamily: 'TSC Font 3', cellStyles: { '0,0': { fontFamily: 'TSC Font 8' } } } as LabelObject]);
    expect(printerLanguageGaps(tab, 'tspl2')[0]).toMatch(/uppercase-only/);
    expect(printerLanguageGaps(tab, 'epl')).toEqual([]);
  });
});
