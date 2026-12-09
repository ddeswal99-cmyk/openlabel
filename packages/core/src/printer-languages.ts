/**
 * Native printer-language generators. Command references:
 *   ZPL II  — Zebra Programming Guide (^BC, ^BQ, ^BX, ^B7, ^RF, ^FB, ^FH, ^PQ, ^LR)
 *   EPL2    — Zebra EPL2 Programming Guide (A, B, b, X, LO, P, R)
 *   TSPL/2  — TSC TSPL/TSPL2 Programming Manual (TEXT, BARCODE, QRCODE, DMATRIX, BOX, BAR, REVERSE)
 *
 * Multi-up sheets and page margins are laid out exactly like the SVG/PDF renderer: one label
 * cell is stamped once per column/row at its sheet position, and the media is the whole sheet.
 * Tables are drawn natively in all three languages. Images, symbols and shapes a language
 * cannot draw are rasterised by the caller into `options.bitmaps` (`^GFA` for ZPL, `GW` for
 * EPL, `BITMAP` for TSPL). EPL/TSPL strings are byte-strings: text is UTF-8 byte-encoded and
 * bitmap payloads are raw bytes mapped to latin1 code points — send them with `printerBytes`.
 */
import type { BarcodeObject, LabelDocument, LabelObject, RenderOptions } from './types.js';
import { interpolate, type InterpolateContext } from './interpolate.js';
import { normalizeCopies, normalizeDpi, sheetGrid, toMm } from './units.js';
import { resolveSymbology } from './symbologies.js';
import { contextFor, effectiveObjects, isObjectVisible } from './templates.js';
import { bitmapToEplGW, bitmapToTsplBitmap, bitmapToZplGF } from './encoders.js';

/** Objects no printer language can draw natively; rasterised to bitmaps by the caller. */
export function needsBitmap(o: LabelObject): boolean {
  if (o.type === 'image' || o.type === 'symbol') return true;
  if (o.type === 'shape') return !['rect', 'ellipse', 'line'].includes(o.shape);
  return false;
}

/**
 * Whether `format` needs object `o` rasterised: on top of the universally-bitmapped objects,
 * EPL has no ellipse or rounded-rectangle command, and TSPL's ELLIPSE draws an outline only.
 */
export function needsBitmapFor(o: LabelObject, format: 'zpl' | 'epl' | 'tspl'): boolean {
  if (needsBitmap(o)) return true;
  if (o.type !== 'shape') return false;
  if (format === 'epl') return o.shape === 'ellipse' || (o.shape === 'rect' && (o.radius ?? 0) > 0);
  if (format === 'tspl') return o.shape === 'ellipse' && !!o.fill && o.fill !== 'none';
  return false;
}

/**
 * Visible objects a printer language cannot reproduce faithfully (they would be dropped or drawn
 * differently). `bitmapsSupported` means the caller rasterises the objects `needsBitmapFor`
 * flags for this format (the Node layer in `render`/`renderBatch`, the browser exporter) — the
 * default, since both pipelines now do. RFID encoding itself cannot be rasterised: EPL2 has no
 * RFID command at all, and TSPL cannot write the factory TID bank.
 */
export function printerLanguageGaps(doc: LabelDocument, format: 'zpl' | 'epl' | 'tspl', options: RenderOptions & { bitmaps?: unknown } = {}, bitmapsSupported = true): string[] {
  const { objects } = prepare(doc, options);
  const gaps: string[] = [];
  for (const o of objects) {
    const name = `'${o.name ?? o.id}'`;
    if (needsBitmapFor(o, format) && !bitmapsSupported) gaps.push(`${name} (${o.type}${o.type === 'shape' ? ` ${o.shape}` : ''}) needs a bitmap, which ${format.toUpperCase()} output does not include`);
    else if (format === 'epl' && o.type === 'rfid') gaps.push(`${name} (rfid) cannot be encoded in EPL: EPL2 has no RFID encoding command. Use ZPL or TSPL (on an RFID printer)`);
    else if (format === 'tspl' && o.type === 'rfid' && o.bank === 'tid') gaps.push(`${name} (rfid) targets the TID bank, which is factory-programmed and cannot be written in TSPL`);
    if (typeof o.rotation === 'number' && o.rotation % 90 !== 0) gaps.push(`${name} has rotation ${o.rotation}°; ${format.toUpperCase()} supports only multiples of 90°`);
  }
  return gaps;
}

const dots = (mm: number, dpi: number) => Math.max(0, Math.round((mm / 25.4) * dpi));
const geo = (o: LabelObject, dpi: number) => ({
  x: dots(toMm(o.x, o.unit), dpi), y: dots(toMm(o.y, o.unit), dpi),
  w: dots(toMm(o.width, o.unit), dpi), h: dots(toMm(o.height, o.unit), dpi),
});

/** Control characters have no portable representation on a label printer and can be read as commands. */
const stripControl = (s: string) => s.replace(/\t/g, ' ').replace(/[\x00-\x1f\x7f]/g, '');

interface SheetLayout {
  /** Top-left corner of each label cell in dots (margins included). */
  offsets: { dx: number; dy: number }[];
  width: number;
  height: number;
  cols: number;
  rows: number;
}

/** Sheet geometry, matching renderSVG/sheetSizeMM. `single` prints one label cell only. */
function layout(doc: LabelDocument, dpi: number, single?: boolean): SheetLayout {
  const g = sheetGrid(doc.page, single);
  const cellW = dots(g.cellW, dpi), cellH = dots(g.cellH, dpi);
  const { cols, rows } = g;
  const gapX = dots(g.gapX, dpi), gapY = dots(g.gapY, dpi);
  const mL = dots(g.left, dpi), mT = dots(g.top, dpi), mR = dots(g.right, dpi), mB = dots(g.bottom, dpi);
  const offsets: { dx: number; dy: number }[] = [];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) offsets.push({ dx: mL + c * (cellW + gapX), dy: mT + r * (cellH + gapY) });
  }
  return { offsets, width: mL + mR + cols * cellW + (cols - 1) * gapX, height: mT + mB + rows * cellH + (rows - 1) * gapY, cols, rows };
}

function prepare(doc: LabelDocument, options: RenderOptions): { ctx: InterpolateContext; objects: LabelObject[]; sheet: SheetLayout } {
  const ctx = contextFor(doc, options);
  return {
    ctx,
    objects: effectiveObjects(doc, ctx, options.side).filter((o) => isObjectVisible(o, ctx)),
    sheet: layout(doc, normalizeDpi(options.dpi, 203), options.single),
  };
}

/** GS1 "(01)123(10)ABC" → AI/value pairs without brackets. */
function gs1Parts(data: string): string[] {
  return [...data.matchAll(/\((\d{2,4})\)([^(]*)/g)].map((m) => `${m[1]}${m[2]}`);
}

// ---------------------------------------------------------------- ZPL ----------

/** ^FH hex-escape: keeps ^ ~ _ \ and control bytes from breaking the field or the stream. */
const zplText = (s: string, ind = '_') => s.replace(/[\^~_\\\x00-\x1f\x7f]/g, (c) => `${ind}${c.charCodeAt(0).toString(16).padStart(2, '0')}`);
const zplRot = (deg = 0) => ({ 90: 'R', 180: 'I', 270: 'B' } as Record<number, string>)[((deg % 360) + 360) % 360] ?? 'N';

function zplBarcode(o: BarcodeObject, x: number, y: number, h: number, data: string): string[] {
  const s = resolveSymbology(o.symbology);
  const r = zplRot(o.rotation);
  const hr = o.humanReadable ? 'Y' : 'N';
  const textH = o.humanReadable ? 30 : 0;
  const barH = Math.max(10, h - textH);
  // Field data always goes through ^FH so record data cannot close the field (^FS) or start a command.
  const fd = (v: string) => `^FH^FD${zplText(v)}`;
  switch (s.bwip) {
    case 'gs1-128': case 'ean14': case 'sscc18':
      // Mode D inserts FNC1 automatically; AIs without brackets, separated by >8.
      return [`^FO${x},${y}^BC${r},${barH},${hr},N,N,D^FH^FD${gs1Parts(data).map((p) => zplText(p)).join('>8')}^FS`];
    case 'code39': case 'code39ext': return [`^FO${x},${y}^B3${r},N,${barH},${hr},N${fd(data)}^FS`];
    case 'code93': return [`^FO${x},${y}^BA${r},${barH},${hr},N,N${fd(data)}^FS`];
    case 'rationalizedCodabar': {
      const ss = (c: string | undefined, d: string) => (c && /^[A-D]$/i.test(c) ? c.toUpperCase() : d);
      return [`^FO${x},${y}^BK${r},N,${barH},${hr},N,${ss(data[0], 'A')},${ss(data.at(-1), 'B')}${fd(data.slice(1, -1))}^FS`];
    }
    case 'ean13': return [`^FO${x},${y}^BE${r},${barH},${hr},N${fd(data)}^FS`];
    case 'ean8': return [`^FO${x},${y}^B8${r},${barH},${hr},N${fd(data)}^FS`];
    case 'upca': return [`^FO${x},${y}^BU${r},${barH},${hr},N,Y${fd(data)}^FS`];
    case 'upce': return [`^FO${x},${y}^B9${r},${barH},${hr},N,Y${fd(data)}^FS`];
    case 'interleaved2of5': case 'itf14': return [`^FO${x},${y}^B2${r},${barH},${hr},N,N${fd(data)}^FS`];
    case 'msi': return [`^FO${x},${y}^BM${r},B,${barH},${hr},N${fd(data)}^FS`];
    case 'qrcode': {
      const mag = Math.min(10, Math.max(1, Math.round(h / 60)));
      const ec = /^[LMQH]$/.test(o.errorCorrection ?? '') ? o.errorCorrection! : 'M';
      return [`^FO${x},${y}^BQ${r},2,${mag},${ec}^FH^FD${ec}A,${zplText(data)}^FS`];
    }
    case 'datamatrix': {
      const module = Math.max(2, Math.round(h / 24));
      return [`^FO${x},${y}^BX${r},${module},200${fd(data)}^FS`];
    }
    case 'gs1datamatrix': {
      // '_' is the ^BX escape (_1 = FNC1), so ^FH uses '\\' as its hex indicator here.
      const module = Math.max(2, Math.round(h / 24));
      return [`^FO${x},${y}^BX${r},${module},200,,,,_^FH\\^FD_1${gs1Parts(data).map((p) => zplText(p, '\\')).join('_1')}^FS`];
    }
    case 'pdf417': return [`^FO${x},${y}^B7${r},${Math.max(2, Math.round(h / 20))},5,,,N${fd(data)}^FS`];
    case 'azteccode': return [`^FO${x},${y}^B0${r},${Math.max(1, Math.round(h / 30))},N,0${fd(data)}^FS`];
    case 'maxicode': return [`^FO${x},${y}^BD2${fd(data)}^FS`];
    default: return [`^FO${x},${y}^BC${r},${barH},${hr},N,N${fd(data)}^FS`];
  }
}

/** Zebra Programming Language. */
export function toZPL(doc: LabelDocument, options: RenderOptions = {}): string {
  const dpi = normalizeDpi(options.dpi, 203);
  const { ctx, objects, sheet } = prepare(doc, options);
  const out = ['^XA', '^CI28', `^PW${sheet.width}`, `^LL${sheet.height}`, '^LH0,0'];
  if (doc.page.invert) out.push('^LRY');
  for (const { dx, dy } of sheet.offsets) {
    for (const o of objects) {
      const g = geo(o, dpi);
      const x = g.x + dx, y = g.y + dy, w = g.w, h = g.h;
      const reverse = o.invert ? '^FR' : '';
      const bm = options.bitmaps?.[o.id];
      if (bm) { out.push(`^FO${x},${y}${reverse}${bitmapToZplGF(bm)}^FS`); continue; }
      switch (o.type) {
        case 'text': {
          const text = interpolate(o.text, ctx);
          const fh = dots(((o.fontSize ?? 10) * 25.4) / 72, dpi);
          const lines = Math.max(1, text.split(/\r?\n/).length);
          const just = o.align === 'center' ? 'C' : o.align === 'right' ? 'R' : o.align === 'justify' ? 'J' : 'L';
          const maxLines = o.wrap ? Math.max(lines, Math.floor(h / fh)) : lines;
          out.push(`^FO${x},${y}${reverse}^A0${zplRot(o.rotation)},${fh},${fh}^FB${w},${maxLines},0,${just},0^FH^FD${text.split(/\r?\n/).map((l) => zplText(l)).join('\\&')}^FS`);
          break;
        }
        case 'barcode': {
          const data = stripControl(interpolate(o.data, ctx));
          const module = Math.max(1, Math.min(10, Math.round(dpi / 100)));
          out.push(`^BY${module},3,${h}`, ...zplBarcode(o, x, y, h, data).map((l) => l.replace('^FD', `${reverse}^FD`)));
          break;
        }
        case 'shape': {
          const t = Math.max(1, dots(o.strokeWidth ?? 0.3, dpi));
          const fillAll = o.fill && o.fill !== 'none';
          if (o.shape === 'rect') out.push(`^FO${x},${y}${reverse}^GB${w},${h},${fillAll ? Math.min(w, h) : t},B,${Math.min(8, Math.round((o.radius ?? 0) * 2))}^FS`);
          else if (o.shape === 'ellipse') out.push(`^FO${x},${y}${reverse}^GE${w},${h},${fillAll ? Math.min(w, h) : t},B^FS`);
          else if (o.shape === 'line') {
            if (w <= t) out.push(`^FO${x},${y}^GB${t},${Math.max(t, h)},${t}^FS`);
            else if (h <= t) out.push(`^FO${x},${y}^GB${Math.max(t, w)},${t},${t}^FS`);
            else out.push(`^FO${x},${y}^GD${w},${h},${t},B,L^FS`);
          } else out.push(`^FO${x},${y}^GB${w},${h},${t}^FS`);
          break;
        }
        case 'table': {
          const t = Math.max(1, dots(o.borderWidth ?? 0.2, dpi));
          const cw = Math.floor(w / o.columns), ch = Math.floor(h / o.rows);
          const fh = dots(((o.fontSize ?? 8) * 25.4) / 72, dpi);
          const repeat = o.repeat === 'records' && ctx.records?.length ? ctx.records.slice(0, o.maxRows ?? 200) : null;
          const tpl = o.rows - 1;
          for (let r = 0; r < (repeat ? tpl + repeat.length : o.rows); r++) {
            const inRepeat = !!repeat && r >= tpl;
            const rowCtx = inRepeat ? { ...ctx, record: { ...(ctx.defaults ?? {}), ...repeat![r - tpl]! }, index: r - tpl } : ctx;
            for (let c = 0; c < o.columns; c++) {
              out.push(`^FO${x + c * cw},${y + r * ch}^GB${cw + t},${ch + t},${t}^FS`);
              const v = interpolate(o.cells[inRepeat ? tpl : r]?.[c] ?? '', rowCtx);
              if (v) out.push(`^FO${x + c * cw + 4},${y + r * ch + Math.max(0, Math.round((ch - fh) / 2))}^A0N,${fh},${fh}^FH^FD${zplText(v)}^FS`);
            }
          }
          break;
        }
        case 'rfid': {
          const hex = interpolate(o.data, ctx).replace(/[^0-9A-Fa-f]/g, '');
          const bank = o.bank === 'user' ? 3 : o.bank === 'tid' ? 2 : 1;
          out.push(`^RS8^RFW,H,${bank === 1 ? 2 : 0},${Math.ceil(hex.length / 2)},${bank}^FD${hex}^FS`);
          break;
        }
        default: break;
      }
    }
  }
  const copies = normalizeCopies(options.copies);
  if (copies > 1) out.push(`^PQ${copies}`);
  out.push('^XZ');
  return out.join('\n');
}

// ---------------------------------------------------------------- EPL ----------

const eplRot = (deg = 0) => ({ 90: 1, 180: 2, 270: 3 } as Record<number, number>)[((deg % 360) + 360) % 360] ?? 0;

/** UTF-8 encode to a latin1 byte-string, so `printerBytes(output)` is the exact wire bytes. */
const utf8ByteString = (s: string): string => {
  let out = '';
  for (const b of new TextEncoder().encode(s)) out += String.fromCharCode(b);
  return out;
};
const eplQuote = (s: string) => utf8ByteString(`"${stripControl(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`);

/** EPL resident fonts 1–5 at 203 dpi are 12, 16, 20, 24, 48 dots tall; pick by wanted height. */
const eplFont = (fontSizePt: number, dpi: number): number => {
  const want = dots(((fontSizePt * 25.4) / 72), dpi);
  return want >= 40 ? 5 : want >= 23 ? 4 : want >= 19 ? 3 : want >= 15 ? 2 : 1;
};

/**
 * EPL2 (Eltron Programming Language). White-on-black is applied to text (EPL has no area reverse).
 * Bitmap objects go out as `GW` raw graphics; tables as `X` boxes + `A` text. RFID objects are
 * not emitted: EPL2 has no encoding command (`printerLanguageGaps` reports them).
 */
export function toEPL(doc: LabelDocument, options: RenderOptions = {}): string {
  const dpi = normalizeDpi(options.dpi, 203);
  const { ctx, objects, sheet } = prepare(doc, options);
  const out = ['', 'N', `q${sheet.width}`, `Q${sheet.height},24`];
  const narrow = Math.max(1, Math.round(dpi / 100));
  const pageInvert = !!doc.page.invert;
  for (const { dx, dy } of sheet.offsets) {
    for (const o of objects) {
      const g = geo(o, dpi);
      const x = g.x + dx, y = g.y + dy, w = g.w, h = g.h;
      const r = eplRot(o.rotation);
      const bm = options.bitmaps?.[o.id];
      if (bm) { out.push(bitmapToEplGW(bm, x, y)); continue; }
      if (o.type === 'text') {
        // White-on-black = reverse flag.
        const want = dots(((o.fontSize ?? 10) * 25.4) / 72, dpi);
        const font = eplFont(o.fontSize ?? 10, dpi);
        const reverse = (pageInvert !== !!o.invert) ? 'R' : 'N';
        interpolate(o.text, ctx).split(/\r?\n/).forEach((line, i) => {
          out.push(`A${x},${y + i * Math.round(want * 1.2)},${r},${font},1,1,${reverse},${eplQuote(line)}`);
        });
      } else if (o.type === 'barcode') {
        const data = interpolate(o.data, ctx);
        const s = resolveSymbology(o.symbology);
        if (s.bwip === 'qrcode') { out.push(`b${x},${y},Q,m2,s${Math.min(10, Math.max(1, Math.round(h / 60)))},${eplQuote(data)}`); continue; }
        if (s.bwip === 'datamatrix') { out.push(`b${x},${y},D,c${Math.max(10, Math.round(w / 6))},r${Math.max(10, Math.round(h / 6))},${eplQuote(data)}`); continue; }
        if (s.bwip === 'pdf417') { out.push(`b${x},${y},P,${w},${h},${eplQuote(data)}`); continue; }
        const type: Record<string, string> = {
          code128: '1', 'gs1-128': '1E', code39: '3', code39ext: '3', code93: '9', ean13: 'E30', ean8: 'E80',
          upca: 'UA0', upce: 'UE0', interleaved2of5: '2', itf14: '2', rationalizedCodabar: 'K', msi: 'M1',
        };
        const payload = s.gs1 ? gs1Parts(data).join('') : data;
        out.push(`B${x},${y},${r},${type[s.bwip] ?? '1'},${narrow},${narrow * 3},${h},${o.humanReadable ? 'B' : 'N'},${eplQuote(payload)}`);
      } else if (o.type === 'shape') {
        const t = Math.max(1, dots(o.strokeWidth ?? 0.3, dpi));
        if (o.shape === 'line') out.push(`LO${x},${y},${Math.max(t, w)},${Math.max(t, h <= t ? t : h)}`);
        else if (o.fill && o.fill !== 'none') out.push(`LO${x},${y},${w},${h}`);
        else out.push(`X${x},${y},${t},${x + w},${y + h}`);
      } else if (o.type === 'table') {
        // One `X` box per cell, text centred in the cell — mirrors the ZPL table layout.
        const t = Math.max(1, dots(o.borderWidth ?? 0.2, dpi));
        const cw = Math.floor(w / o.columns), ch = Math.floor(h / o.rows);
        const want = dots(((o.fontSize ?? 8) * 25.4) / 72, dpi);
        const font = eplFont(o.fontSize ?? 8, dpi);
        const reverse = (pageInvert !== !!o.invert) ? 'R' : 'N';
        const repeat = o.repeat === 'records' && ctx.records?.length ? ctx.records.slice(0, o.maxRows ?? 200) : null;
        const tpl = o.rows - 1;
        for (let row = 0; row < (repeat ? tpl + repeat.length : o.rows); row++) {
          const inRepeat = !!repeat && row >= tpl;
          const rowCtx = inRepeat ? { ...ctx, record: { ...(ctx.defaults ?? {}), ...repeat![row - tpl]! }, index: row - tpl } : ctx;
          for (let c = 0; c < o.columns; c++) {
            const cx = x + c * cw, cy = y + row * ch;
            out.push(`X${cx},${cy},${t},${cx + cw + t},${cy + ch + t}`);
            const v = interpolate(o.cells[inRepeat ? tpl : row]?.[c] ?? '', rowCtx);
            if (v) out.push(`A${cx + 4},${cy + Math.max(0, Math.round((ch - want) / 2))},0,${font},1,1,${reverse},${eplQuote(v)}`);
          }
        }
      }
      // rfid: no EPL2 encoding command exists — reported by printerLanguageGaps, never silently dropped at print time.
    }
  }
  out.push(`P${normalizeCopies(options.copies)},1`);
  return `${out.join('\n')}\n`;
}

// ---------------------------------------------------------------- TSPL ---------

const tsplQuote = (s: string) => utf8ByteString(`"${stripControl(s).replace(/"/g, '\\["]')}"`);

/** TSPL / TSPL2 for TSC and compatible printers. */
export function toTSPL(doc: LabelDocument, options: RenderOptions = {}): string {
  const dpi = normalizeDpi(options.dpi, 203);
  const { ctx, objects, sheet } = prepare(doc, options);
  // TSPL works in millimetres; the sheet size includes gaps and margins.
  const toMillimetres = (dotsValue: number) => (dotsValue / dpi * 25.4).toFixed(1);
  const gapMm = sheetGrid(doc.page).gapY.toFixed(1);
  const out = [
    `SIZE ${toMillimetres(sheet.width)} mm,${toMillimetres(sheet.height)} mm`,
    `GAP ${gapMm} mm,0 mm`, 'DIRECTION 1', 'CODEPAGE UTF-8', 'CLS',
  ];
  if (doc.page.invert) out.push(`REVERSE 0,0,${Math.max(1, sheet.width - 1)},${Math.max(1, sheet.height - 1)}`);
  const narrow = Math.max(1, Math.round(dpi / 100));
  for (const { dx, dy } of sheet.offsets) {
    for (const o of objects) {
      const g = geo(o, dpi);
      const x = g.x + dx, y = g.y + dy, w = g.w, h = g.h;
      const rawRot = ((o.rotation ?? 0) % 360 + 360) % 360;
      const rot = rawRot % 90 === 0 ? rawRot : 0; // same as ZPL/EPL: arbitrary angles are not printable
      const bm = options.bitmaps?.[o.id];
      if (bm) { out.push(bitmapToTsplBitmap(bm, x, y)); continue; }
      if (o.type === 'text') {
        const want = dots(((o.fontSize ?? 10) * 25.4) / 72, dpi);
        const m = Math.max(1, Math.min(10, Math.round(want / 24)));
        interpolate(o.text, ctx).split(/\r?\n/).forEach((line, i) => {
          out.push(`TEXT ${x},${y + i * Math.round(24 * m * 1.2)},"3",${rot},${m},${m},${tsplQuote(line)}`);
        });
        if (o.invert) out.push(`REVERSE ${x},${y},${w},${h}`);
      } else if (o.type === 'barcode') {
        const data = interpolate(o.data, ctx);
        const s = resolveSymbology(o.symbology);
        if (s.bwip === 'qrcode') { out.push(`QRCODE ${x},${y},${o.errorCorrection ?? 'M'},${Math.min(10, Math.max(1, Math.round(h / 30)))},A,${rot},${tsplQuote(data)}`); continue; }
        if (s.bwip === 'datamatrix' || s.bwip === 'gs1datamatrix') { out.push(`DMATRIX ${x},${y},${w},${h},${tsplQuote(data)}`); continue; }
        if (s.bwip === 'pdf417') { out.push(`PDF417 ${x},${y},${w},${h},${rot},${tsplQuote(data)}`); continue; }
        const type: Record<string, string> = {
          code128: '128', 'gs1-128': 'EAN128', code39: '39', code39ext: '39', code93: '93', ean13: 'EAN13', ean8: 'EAN8',
          upca: 'UPCA', upce: 'UPCE', interleaved2of5: '25', itf14: 'ITF14', rationalizedCodabar: 'CODA', msi: 'MSI',
        };
        const textH = o.humanReadable ? 24 : 0;
        out.push(`BARCODE ${x},${y},"${type[s.bwip] ?? '128'}",${Math.max(10, h - textH)},${o.humanReadable ? 1 : 0},${rot},${narrow},${narrow * 2},${tsplQuote(data)}`);
      } else if (o.type === 'shape') {
        const t = Math.max(1, dots(o.strokeWidth ?? 0.3, dpi));
        if (o.shape === 'line') out.push(`BAR ${x},${y},${Math.max(t, w)},${Math.max(t, h <= t ? t : h)}`);
        else if (o.shape === 'ellipse') out.push(`ELLIPSE ${x},${y},${w},${h},${t}`);
        else if (o.fill && o.fill !== 'none') out.push(`BAR ${x},${y},${w},${h}`);
        else out.push(`BOX ${x},${y},${x + w},${y + h},${t},${dots(o.radius ?? 0, dpi)}`);
      } else if (o.type === 'table') {
        // One `BOX` per cell with its text — mirrors the ZPL table layout.
        const t = Math.max(1, dots(o.borderWidth ?? 0.2, dpi));
        const cw = Math.floor(w / o.columns), ch = Math.floor(h / o.rows);
        const want = dots(((o.fontSize ?? 8) * 25.4) / 72, dpi);
        const m = Math.max(1, Math.min(10, Math.round(want / 24)));
        const repeat = o.repeat === 'records' && ctx.records?.length ? ctx.records.slice(0, o.maxRows ?? 200) : null;
        const tpl = o.rows - 1;
        for (let row = 0; row < (repeat ? tpl + repeat.length : o.rows); row++) {
          const inRepeat = !!repeat && row >= tpl;
          const rowCtx = inRepeat ? { ...ctx, record: { ...(ctx.defaults ?? {}), ...repeat![row - tpl]! }, index: row - tpl } : ctx;
          for (let c = 0; c < o.columns; c++) {
            const cx = x + c * cw, cy = y + row * ch;
            out.push(`BOX ${cx},${cy},${cx + cw + t},${cy + ch + t},${t}`);
            const v = interpolate(o.cells[inRepeat ? tpl : row]?.[c] ?? '', rowCtx);
            if (v) out.push(`TEXT ${cx + 4},${cy + Math.max(0, Math.round((ch - want) / 2))},"3",0,${m},${m},${tsplQuote(v)}`);
          }
        }
      } else if (o.type === 'rfid') {
        // TSPL2 RFID WRITE: password 0 (no lock), hex format, word offset 0, size = hex-char count.
        // TID is factory-programmed (printerLanguageGaps reports it); EPC/USR are written here.
        if (o.bank !== 'tid') {
          let hex = interpolate(o.data, ctx).replace(/[^0-9A-Fa-f]/g, '').toUpperCase();
          if (hex.length % 2) hex = `0${hex}`;
          if (hex) out.push(`RFID WRITE,0,H,0,${hex.length},${o.bank === 'user' ? 'USR' : 'EPC'},${tsplQuote(hex)}`);
        }
      }
    }
  }
  out.push(`PRINT 1,${normalizeCopies(options.copies)}`);
  return out.join('\n');
}
