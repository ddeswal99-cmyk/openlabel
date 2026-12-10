/**
 * Printer-resident fonts (firmware fonts), selectable in the designer alongside regular
 * font families. Sources: Zebra ZPL II Programming Guide (standard printer fonts table,
 * ^A command: font 0 scalable CG Triumvirate Bold Condensed 15x12 units; bitmaps A-H
 * with fixed dot matrices, magnified in whole steps 1-10x) and the TSC TSPL/TSPL2
 * Programming Manual (TEXT font parameter: "0" scalable Triumvirate in points, bitmaps
 * 1-8 fixed pitch, plus ZPL2 ".FNT" and EPL2 ".EFT" emulation font names on TSPL2).
 * EPL2 resident fonts 1-5 are 12/16/20/24/48 dots tall at 203 dpi.
 *
 * A printer font is stored as the object's fontFamily. The canvas/SVG render it with the
 * closest system TTF (`canvasFamily`); the printer generators emit the real firmware
 * font where the target language has one (directly or via TSC's emulation files) and
 * fall back to their size-based resident font otherwise. BarTender ships no font files
 * for these (they live in printer firmware), so none are bundled here either.
 */
export interface PrinterFontDef {
  /** Stored fontFamily value. */
  family: string;
  /** ZPL ^A font id ('0'scalable, 'A'..'H' bitmap). */
  zplId?: string;
  /** ZPL bitmap matrix [height, width] in dots (the 203 dpi matrix). */
  zplBase?: [number, number];
  /** TSPL TEXT font name ('0'..'8', or emulation file such as 'D.FNT' / '3.EFT'). */
  tsplId?: string;
  /** TSPL bitmap glyph height in dots (fonts 1-8 and the .FNT/.EFT emulations). */
  tsplBaseH?: number;
  /** EPL2 resident font number 1-5. */
  eplId?: number;
  /** TSPL2-only font (font "0" and OCR fonts 6-8 are not in TSPL v1 firmware). */
  tspl2Only?: boolean;
  /** Uppercase-only bitmap (ZPL B/H, TSC 8): lowercase cannot print in this font. */
  uppercaseOnly?: boolean;
  /** Closest system font stack used to draw this font on canvas / in SVG exports. */
  canvasFamily: string;
  note: string;
}

const MONO = 'Liberation Mono, DejaVu Sans Mono, Courier New, monospace';
const CONDENSED = 'Liberation Sans Narrow, Arial Narrow, Helvetica Neue Condensed, sans-serif';

export const PRINTER_FONTS: PrinterFontDef[] = [
  // --- Zebra ZPL fonts (TSC firmware emulates them as .FNT on TSPL2) ---
  { family: 'Zebra Font 0', zplId: '0', zplBase: [15, 12], tsplId: '0', tspl2Only: true, canvasFamily: CONDENSED, note: 'Scalable CG Triumvirate Bold Condensed — any size' },
  { family: 'Zebra Font A', zplId: 'A', zplBase: [9, 5], tsplId: 'A.FNT', tsplBaseH: 9, canvasFamily: MONO, note: 'Bitmap 9×5 dots, smallest text' },
  { family: 'Zebra Font B', zplId: 'B', zplBase: [11, 7], tsplId: 'B.FNT', tsplBaseH: 11, uppercaseOnly: true, canvasFamily: MONO, note: 'Bitmap 11×7, uppercase only' },
  { family: 'Zebra Font C', zplId: 'C', zplBase: [18, 10], canvasFamily: MONO, note: 'Bitmap 18×10' },
  { family: 'Zebra Font D', zplId: 'D', zplBase: [18, 10], tsplId: 'D.FNT', tsplBaseH: 18, canvasFamily: MONO, note: 'Bitmap 18×10, general text (the classic ZPL default)' },
  { family: 'Zebra Font E', zplId: 'E', zplBase: [28, 15], tsplId: 'E8.FNT', tsplBaseH: 28, canvasFamily: MONO, note: 'Bitmap 28×15, OCR-B — machine-readable lines' },
  { family: 'Zebra Font F', zplId: 'F', zplBase: [26, 13], tsplId: 'F.FNT', tsplBaseH: 26, canvasFamily: MONO, note: 'Bitmap 26×13' },
  { family: 'Zebra Font G', zplId: 'G', zplBase: [60, 40], tsplId: 'G.FNT', tsplBaseH: 60, canvasFamily: MONO, note: 'Bitmap 60×40, large headings' },
  { family: 'Zebra Font H', zplId: 'H', zplBase: [21, 13], tsplId: 'H8.FNT', tsplBaseH: 21, uppercaseOnly: true, canvasFamily: MONO, note: 'Bitmap 21×13, OCR-A, uppercase only' },
  // --- TSC TSPL fonts ---
  { family: 'TSC Font 0', tsplId: '0', tspl2Only: true, canvasFamily: CONDENSED, note: 'Scalable CG Triumvirate Bold Condensed, sized in points (TSPL2)' },
  { family: 'TSC Font 1', tsplId: '1', tsplBaseH: 12, canvasFamily: MONO, note: 'Bitmap 8×12 fixed pitch' },
  { family: 'TSC Font 2', tsplId: '2', tsplBaseH: 20, canvasFamily: MONO, note: 'Bitmap 12×20 fixed pitch' },
  { family: 'TSC Font 3', tsplId: '3', tsplBaseH: 24, canvasFamily: MONO, note: 'Bitmap 16×24 fixed pitch (the usual TSPL default)' },
  { family: 'TSC Font 4', tsplId: '4', tsplBaseH: 32, canvasFamily: MONO, note: 'Bitmap 24×32 fixed pitch' },
  { family: 'TSC Font 5', tsplId: '5', tsplBaseH: 48, canvasFamily: MONO, note: 'Bitmap 32×48 fixed pitch' },
  { family: 'TSC Font 6', tsplId: '6', tsplBaseH: 19, tspl2Only: true, canvasFamily: MONO, note: 'Bitmap 14×19, OCR-B (TSPL2)' },
  { family: 'TSC Font 7', tsplId: '7', tsplBaseH: 27, tspl2Only: true, canvasFamily: MONO, note: 'Bitmap 21×27, OCR-B (TSPL2)' },
  { family: 'TSC Font 8', tsplId: '8', tsplBaseH: 25, tspl2Only: true, uppercaseOnly: true, canvasFamily: MONO, note: 'Bitmap 14×25, OCR-A, uppercase only (TSPL2)' },
  // --- EPL2 resident fonts (TSC firmware emulates them as .EFT on TSPL2) ---
  { family: 'EPL Font 1', eplId: 1, tsplId: '1.EFT', tsplBaseH: 12, canvasFamily: MONO, note: 'Resident font 1 (12 dots at 203 dpi)' },
  { family: 'EPL Font 2', eplId: 2, tsplId: '2.EFT', tsplBaseH: 16, canvasFamily: MONO, note: 'Resident font 2 (16 dots at 203 dpi)' },
  { family: 'EPL Font 3', eplId: 3, tsplId: '3.EFT', tsplBaseH: 20, canvasFamily: MONO, note: 'Resident font 3 (20 dots at 203 dpi)' },
  { family: 'EPL Font 4', eplId: 4, tsplId: '4.EFT', tsplBaseH: 24, canvasFamily: MONO, note: 'Resident font 4 (24 dots at 203 dpi)' },
  { family: 'EPL Font 5', eplId: 5, tsplId: '5.EFT', tsplBaseH: 48, canvasFamily: MONO, note: 'Resident font 5 (48 dots at 203 dpi)' },
];

const byFamily = new Map(PRINTER_FONTS.map((f) => [f.family.toLowerCase(), f]));

/** The printer-font definition for a stored fontFamily (case-insensitive), if any. */
export function printerFontFor(family: string | undefined | null): PrinterFontDef | undefined {
  if (!family) return undefined;
  return byFamily.get(family.trim().toLowerCase());
}

/** Font-family to draw with: a printer font's canvas approximation, else the name as-is. */
export function canvasFontFamily(family: string | undefined | null): string {
  return printerFontFor(family)?.canvasFamily ?? family ?? 'Arial';
}
