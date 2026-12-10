import { newId } from './id.js';

/** OpenLabel document model v1 — deliberately simple, versioned and human readable. */

export type RenderFormat = 'svg' | 'png' | 'pdf' | 'jpg' | 'bmp' | 'tiff' | 'pbm' | 'zpl' | 'epl' | 'tspl' | 'tspl2';

export type Unit = 'mm' | 'in' | 'pt' | 'px';
export type Align = 'left' | 'center' | 'right' | 'justify';
export type VAlign = 'top' | 'middle' | 'bottom';
export type TextTransform = 'none' | 'upper' | 'lower' | 'title' | 'sentence';
export type LineStyle = 'solid' | 'dash' | 'dot' | 'dashdot';
export type Side = 'front' | 'back';

export interface PageDef {
  width: number;
  height: number;
  unit: Unit;
  margin: { top: number; right: number; bottom: number; left: number };
  gap: { horizontal: number; vertical: number };
  columns: number;
  rows: number;
  orientation?: 'portrait' | 'landscape';
  background?: string;
  /** 1 = single sided, 2 = front/back templates. */
  sides?: 1 | 2;
  /** White-on-black printing: invert the whole label. */
  invert?: boolean;
  rotation?: 0 | 90 | 180 | 270;
  /**
   * How the printer finds the start of each label, like BarTender's driver "Stock → Media
   * type". Defaults to labels with gaps (the vertical sheet gap, else 3 mm). `gap`/`offset`
   * are in the page unit. "printer" sends nothing and keeps the printer's stored setting.
   */
  media?: MediaSettings;
  /**
   * Printer setup sent with each ZPL/TSPL job (like BarTender's driver settings): every field
   * left unset keeps the printer's own setting. EPL output ignores these.
   */
  printer?: PrinterOptions;
}

/** Optional per-job printer setup (see PageDef.printer). */
export interface PrinterOptions {
  /** Print speed in inches/second (TSPL `SPEED`, ZPL `^PR` rounded to whole ips). */
  speed?: number;
  /** Darkness 0–30 (ZPL `~SD`); TSPL `DENSITY` is clamped to its 0–15 range. */
  darkness?: number;
  /** Tear-off mode (TSPL `SET TEAR`, ZPL `^MMT`). */
  tear?: boolean;
  /** Peel-off mode (TSPL `SET PEEL`, ZPL `^MMP`). */
  peel?: boolean;
  /** Cutter mode (TSPL `SET CUTTER`, ZPL `^MMC`). */
  cutter?: boolean;
  /** Partial cut (TSPL `SET PARTIAL_CUTTER`; ZPL uses the cutter mode). */
  partialCut?: boolean;
  /** Reprint a label the printer reports as failed (TSPL `SET REPRINT`). */
  reprint?: boolean;
  /**
   * Print text and tables set in TrueType/system fonts with the printer's built-in font
   * instead of as a graphic (BarTender's "printer font substitution"): faster jobs, but the
   * printed text is NOT the size/shape shown in the designer. Default off: such text prints
   * as a bitmap of the designer's rendering. Printer-resident fonts always print natively.
   */
  nativeText?: boolean;
  /** Target printer resolution (dots per inch) the designer previews whole-dot barcode
   *  module widths at (stretched linear barcodes). Default 203. */
  dpi?: number;
}

export type MediaType = 'gap' | 'mark' | 'continuous' | 'printer';
export interface MediaSettings {
  type: MediaType;
  /** Gap height (gap stock) or black-mark height (mark stock), in the page unit. */
  gap?: number;
  /** Extra feed offset after the gap/mark, in the page unit. */
  offset?: number;
}

export interface BaseObject {
  id: string;
  name?: string;
  type: string;
  x: number;
  y: number;
  width: number;
  height: number;
  unit: Unit;
  rotation?: number;
  visible?: boolean | string;
  locked?: boolean;
  layer?: string;
  /** Which side of a two-sided template this object belongs to. */
  side?: Side;
  /** Hide the object (and shift nothing) when its data resolves empty. */
  hideIfEmpty?: boolean;
  /** White-on-black: invert this object's colors. */
  invert?: boolean;
  /** Free-form conditional data; usable by `when` expressions. */
  conditions?: Record<string, unknown>;
  /** Property overrides applied when a condition holds (first to last, later wins). */
  rules?: ObjectRule[];
}

/** "Scriptable object modification": set properties when a condition is true. */
export interface ObjectRule {
  when: string;
  set: Record<string, unknown>;
}

export interface TextObject extends BaseObject {
  type: 'text';
  text: string;
  fontFamily?: string;
  fontSize?: number;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  color?: string;
  align?: Align;
  verticalAlign?: VAlign;
  lineHeight?: number;
  charSpacing?: number;
  transform?: TextTransform;
  /** Word-wrap inside the object box. */
  wrap?: boolean;
  /** Shrink the font until the text fits the object box. */
  shrinkToFit?: boolean;
  minFontSize?: number;
}

export interface BarcodeObject extends BaseObject {
  type: 'barcode';
  symbology: string;
  data: string;
  humanReadable?: boolean;
  fontFamily?: string;
  fontSize?: number;
  color?: string;
  backgroundColor?: string;
  /** Clear margin kept around the bars, in millimetres (object units are converted). */
  quietZone?: number;
  /** Linear barcodes: widen bars AND spaces (the X dimension, in whole printer dots) to fill
   *  the object width, with the bar height following the box height — like resizing a
   *  barcode in BarTender. Off: the encoded proportions are kept and centred ("fit"). */
  stretch?: boolean;
  heightRatio?: number;
  errorCorrection?: string;
}

export type ShapeKind =
  | 'rect' | 'ellipse' | 'line' | 'triangle' | 'polygon' | 'diamond' | 'pentagon' | 'hexagon'
  | 'octagon' | 'star' | 'arrow' | 'chevron' | 'cross' | 'parallelogram' | 'trapezoid' | 'heart';

export interface SymbolObject extends BaseObject {
  type: 'symbol';
  /** Id from SYMBOL_LIBRARY, e.g. `warning`, `fragile`, `recycle`. */
  symbol: string;
  color?: string;
  strokeWidth?: number;
  fill?: boolean;
}

export interface ShapeObject extends BaseObject {
  type: 'shape';
  shape: ShapeKind;
  fill?: string;
  stroke?: string;
  strokeWidth?: number;
  radius?: number;
  x2?: number;
  y2?: number;
  lineStyle?: LineStyle;
  lineCap?: 'butt' | 'round' | 'square';
  opacity?: number;
  /** Points (mm, relative to the object box) for `polygon`. */
  points?: [number, number][];
}

export interface ImageFilters {
  brightness?: number;
  contrast?: number;
  saturation?: number;
  hue?: number;
  grayscale?: boolean;
  blur?: number;
}

export interface ImageObject extends BaseObject {
  type: 'image';
  src: string;
  fit?: 'contain' | 'cover' | 'fill';
  opacity?: number;
  filters?: ImageFilters;
}

/** Per-cell overrides for a table (keyed "row,column" in TableObject.cellStyles). */
export interface TableCellStyle {
  align?: Align;
  verticalAlign?: VAlign;
  fontSize?: number;
  fontFamily?: string;
  bold?: boolean;
  italic?: boolean;
  /** Text colour (_plotter/printers are monochrome; SVG/PDF render it faithfully). */
  color?: string;
  /** Cell background fill (''/undefined = table default). */
  fill?: string;
  /** Inner padding in mm (falls back to the table padding). */
  padding?: number;
}

export interface TableObject extends BaseObject {
  type: 'table';
  columns: number;
  rows: number;
  cells: string[][];
  fontFamily?: string;
  fontSize?: number;
  align?: Align;
  verticalAlign?: VAlign;
  bold?: boolean;
  italic?: boolean;
  /** Relative column widths (positive weights, one per column; missing/short = equal). */
  columnWidths?: number[];
  /** Relative row heights (positive weights, one per template row; missing/short = equal). */
  rowHeights?: number[];
  /** Per-cell style overrides keyed "row,column" (0-based template indices). */
  cellStyles?: Record<string, TableCellStyle>;
  border?: string;
  borderWidth?: number;
  /** Body text colour. */
  color?: string;
  header?: boolean;
  /** `records`: the last template row repeats once per data record (database-sourced table). */
  repeat?: 'records';
  /** Cap on repeated rows (default 200). */
  maxRows?: number;
  headerFill?: string;
  headerColor?: string;
  padding?: number;
}

export type LabelObject =
  | TextObject
  | BarcodeObject
  | ShapeObject
  | ImageObject
  | TableObject
  | SymbolObject;

export interface DataSource {
  kind: 'inline' | 'csv' | 'json' | 'xml' | 'xlsx' | 'sqlite' | 'sql' | 'rest';
  name?: string;
  path?: string;
  url?: string;
  delimiter?: string;
  sheet?: string;
  /** Named server-side connection (OPENLABEL_DB_<NAME>) for kind `sql`. */
  connection?: string;
  query?: string;
  fields?: string[];
  records?: Record<string, unknown>[];
  filter?: string;
  headers?: Record<string, string>;
  method?: 'GET' | 'POST';
  body?: unknown;
}

export interface FormField {
  name: string;
  label?: string;
  type: 'text' | 'number' | 'date' | 'select' | 'checkbox' | 'barcode' | 'image' | 'scale';
  required?: boolean;
  default?: string;
  options?: string[];
  pattern?: string;
  min?: number;
  max?: number;
  help?: string;
}

export interface FormDef {
  title?: string;
  fields: FormField[];
}

export interface TemplateDef {
  id: string;
  name: string;
  /** Expression over the record; the first template whose `when` is truthy wins. */
  when?: string;
  objects: LabelObject[];
}

export type AutomationEvent = 'beforePrint' | 'afterPrint' | 'onError';

export type AutomationAction =
  | { type: 'set'; field: string; value: string }
  | { type: 'require'; condition: string; message: string }
  | { type: 'log'; message: string }
  | { type: 'webhook'; url: string; method?: 'POST' | 'PUT'; body?: string }
  | { type: 'email'; to: string; subject: string; body: string }
  | { type: 'sql'; connection: string; statement: string; params?: string[] };

export interface Automation {
  on: AutomationEvent;
  when?: string;
  actions: AutomationAction[];
}

export interface DocumentSecurity {
  /** `scrypt$salt$hash` produced by hashPassword(); printing then needs the password. */
  printPassword?: string;
}

export interface Revision {
  at: string;
  by?: string;
  note?: string;
}

export interface LabelDocument {
  schema: 'openlabel/1';
  id: string;
  name: string;
  page: PageDef;
  objects: LabelObject[];
  /** Extra objects selected by data (Intelligent Templates). */
  templates?: TemplateDef[];
  data?: DataSource;
  defaults?: Record<string, unknown>;
  variables?: Record<string, string>;
  /** Multi-lingual phrase library: { phraseKey: { en: "…", de: "…" } }. */
  phrases?: Record<string, Record<string, string>>;
  locale?: string;
  form?: FormDef;
  automations?: Automation[];
  security?: DocumentSecurity;
  /**
   * Plugins this label needs, `{ pluginId: semverRange }`. Maintained automatically
   * (`syncRequires`) when plugin objects, symbols or GS1 AIs are used, so another install can
   * preload them or say exactly what is missing.
   */
  requires?: Record<string, string>;
  /** Per-plugin document data, `{ pluginId: { schemaVersion, ... } }`. */
  extensions?: Record<string, { schemaVersion: number; [key: string]: unknown }>;
  metadata?: {
    source?: string;
    importedFrom?: string;
    fidelity?: 'native' | 'approximate';
    originalVersion?: string;
    notes?: string[];
    revisions?: Revision[];
    author?: string;
  };
}

/** A linear barcode as the renderer encodes it (units of the barcode engine's SVG viewBox). */
export interface BarcodeFit {
  /** Module count of the bars (narrow-bar widths). */
  modules: number;
  /** Full drawing incl. human-readable text, as fitted into the object box. */
  viewWidth: number;
  viewHeight: number;
  /** The bars alone (no text). */
  barsWidth: number;
  barsHeight: number;
  /** 2D symbols: the module grid (row-major, 1 = dark) as the canvas encodes it, so a symbol
   *  too large for the printer's native magnification can be sent as a whole-dot bitmap. */
  matrix?: { cols: number; rows: number; cells: Uint8Array };
}

export interface RenderOptions {
  record?: Record<string, unknown>;
  /** All records of the batch, for tables that repeat rows per record. */
  records?: Record<string, unknown>[];
  /** Pre-rasterised 1-bit bitmaps (by object id) for objects printer languages cannot draw. */
  bitmaps?: Record<string, Bitmap1>;
  /**
   * Encoded geometry of linear barcodes (by object id), from the barcode engine. Printer
   * generators use it to size native barcodes the way the designer draws them (scaled to
   * fit the object box, aspect kept); without it they fall back to fixed module widths.
   */
  barcodeFits?: Record<string, BarcodeFit>;
  index?: number;
  /** Total number of records in the batch (for {$count}). */
  count?: number;
  /** Identical copies; embedded in printer-language jobs (^PQ, P, PRINT). */
  copies?: number;
  dpi?: number;
  /** Print only the first sheet cell instead of tiling the page grid. */
  single?: boolean;
  /** Which side to render for two-sided templates. */
  side?: Side;
  format?: RenderFormat;
  /** Counter state for persistent serialization. */
  counters?: Record<string, number>;
  locale?: string;
  /** Clock for {$date}/{$time}/{$now}; a reprint passes the original job's time. */
  now?: Date;
}

/** 1-bit bitmap, row-major, MSB first, each row padded to whole bytes. */
export interface Bitmap1 {
  width: number;
  height: number;
  bytes: Uint8Array;
  /** Dots of stroke padding included around the object box (set by buildBitmaps). */
  pad?: number;
}

export function defaultPage(): PageDef {
  return {
    width: 100,
    height: 50,
    unit: 'mm',
    // Default 1.3 mm side margins: thermal printheads/media typically can't print right up
    // to the edge, so new labels start slightly inset (editable in Design → Sheet layout).
    margin: { top: 0, right: 1.3, bottom: 0, left: 1.3 },
    gap: { horizontal: 0, vertical: 0 },
    columns: 1,
    rows: 1,
    orientation: 'portrait',
    background: '#ffffff',
    sides: 1,
    rotation: 0,
  };
}

export function emptyDocument(name = 'Untitled label'): LabelDocument {
  return {
    schema: 'openlabel/1',
    id: newId(),
    name,
    page: defaultPage(),
    objects: [],
    metadata: { fidelity: 'native' },
  };
}
