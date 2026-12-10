/** Small, dependency-light raster encoders and bitmap helpers (Node and browser safe). */
import type { Bitmap1 } from './types.js';

export interface Raster { width: number; height: number; /** RGBA, row-major */ rgba: Uint8Array }

const u16 = (v: number) => [v & 255, (v >> 8) & 255];
const u32 = (v: number) => [v & 255, (v >> 8) & 255, (v >> 16) & 255, (v >>> 24) & 255];

/** 24-bit BMP; transparent pixels are composited over white. Resolution header follows `dpi`. */
export function encodeBMP({ width, height, rgba }: Raster, dpi = 300): Uint8Array {
  const rowSize = Math.ceil((width * 3) / 4) * 4;
  const size = 54 + rowSize * height;
  const ppm = Math.round(dpi / 0.0254); // pixels per metre
  const out = new Uint8Array(size);
  out.set([0x42, 0x4d, ...u32(size), 0, 0, 0, 0, ...u32(54), ...u32(40), ...u32(width), ...u32(height), ...u16(1), ...u16(24), ...u32(0), ...u32(rowSize * height), ...u32(ppm), ...u32(ppm), ...u32(0), ...u32(0)]);
  for (let y = 0; y < height; y++) {
    const dst = 54 + (height - 1 - y) * rowSize;
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4, a = rgba[i + 3]! / 255;
      out[dst + x * 3] = Math.round(rgba[i + 2]! * a + 255 * (1 - a));
      out[dst + x * 3 + 1] = Math.round(rgba[i + 1]! * a + 255 * (1 - a));
      out[dst + x * 3 + 2] = Math.round(rgba[i]! * a + 255 * (1 - a));
    }
  }
  return out;
}

/** Uncompressed baseline RGB TIFF (little endian) with a resolution tag. */
export function encodeTIFF({ width, height, rgba }: Raster, dpi = 300): Uint8Array {
  const data = new Uint8Array(width * height * 3);
  for (let i = 0, j = 0; i < width * height * 4; i += 4, j += 3) {
    const a = rgba[i + 3]! / 255;
    data[j] = Math.round(rgba[i]! * a + 255 * (1 - a));
    data[j + 1] = Math.round(rgba[i + 1]! * a + 255 * (1 - a));
    data[j + 2] = Math.round(rgba[i + 2]! * a + 255 * (1 - a));
  }
  const entries = 12;
  const ifdOffset = 8;
  const extra = ifdOffset + 2 + entries * 12 + 4; // bits-per-sample (6) + resolutions (16)
  const dataOffset = extra + 6 + 16;
  const e = (tag: number, type: number, count: number, value: number) => [...u16(tag), ...u16(type), ...u32(count), ...u32(value)];
  const ifd = [
    ...u16(entries),
    ...e(256, 4, 1, width), ...e(257, 4, 1, height), ...e(258, 3, 3, extra), ...e(259, 3, 1, 1),
    ...e(262, 3, 1, 2), ...e(273, 4, 1, dataOffset), ...e(277, 3, 1, 3), ...e(278, 4, 1, height),
    ...e(279, 4, 1, data.length), ...e(282, 5, 1, extra + 6), ...e(283, 5, 1, extra + 14), ...e(296, 3, 1, 2),
    ...u32(0),
  ];
  const out = new Uint8Array(dataOffset + data.length);
  out.set([0x49, 0x49, 42, 0, ...u32(ifdOffset), ...ifd, ...u16(8), ...u16(8), ...u16(8), ...u32(dpi), ...u32(1), ...u32(dpi), ...u32(1)]);
  out.set(data, dataOffset);
  return out;
}

/** Threshold + Floyd–Steinberg dither an RGBA raster into a 1-bit bitmap (1 = black). */
export function toBitmap1({ width, height, rgba }: Raster, dither = true, threshold = 128): Bitmap1 {
  const rowBytes = Math.ceil(width / 8);
  const gray = new Float32Array(width * height);
  for (let i = 0; i < width * height; i++) {
    const a = rgba[i * 4 + 3]! / 255;
    const lum = 0.299 * rgba[i * 4]! + 0.587 * rgba[i * 4 + 1]! + 0.114 * rgba[i * 4 + 2]!;
    gray[i] = lum * a + 255 * (1 - a);
  }
  const bytes = new Uint8Array(rowBytes * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      const old = gray[i]!;
      const black = old < threshold;
      if (black) bytes[y * rowBytes + (x >> 3)]! |= 0x80 >> (x & 7);
      if (dither) {
        const err = old - (black ? 0 : 255);
        if (x + 1 < width) gray[i + 1]! += (err * 7) / 16;
        if (y + 1 < height) {
          if (x > 0) gray[i + width - 1]! += (err * 3) / 16;
          gray[i + width]! += (err * 5) / 16;
          if (x + 1 < width) gray[i + width + 1]! += err / 16;
        }
      }
    }
  }
  return { width, height, bytes };
}

/** Binary PBM (P4). */
export function encodePBM(raster: Raster): Uint8Array {
  const bm = toBitmap1(raster, false);
  const head = new TextEncoder().encode(`P4\n${bm.width} ${bm.height}\n`);
  const out = new Uint8Array(head.length + bm.bytes.length);
  out.set(head);
  out.set(bm.bytes, head.length);
  return out;
}

const hex = (b: number) => b.toString(16).toUpperCase().padStart(2, '0');

/** ZPL `^GFA` graphic field using ZPL's run-length compression. */
export function bitmapToZplGF(bm: Bitmap1): string {
  const rowBytes = Math.ceil(bm.width / 8);
  const total = rowBytes * bm.height;
  let body = '';
  let prev = '';
  for (let y = 0; y < bm.height; y++) {
    let row = '';
    for (let x = 0; x < rowBytes; x++) row += hex(bm.bytes[y * rowBytes + x]!);
    // Whole-row shortcuts: all zero ',' ; all ones '!' ; same as previous ':'
    if (row === prev) { body += ':'; continue; }
    prev = row;
    if (/^0+$/.test(row)) { body += ','; continue; }
    if (/^F+$/.test(row)) { body += '!'; continue; }
    body += compressHexRow(row);
  }
  return `^GFA,${total},${total},${rowBytes},${body}`;
}

/**
 * EPL2 `GW` direct graphic write and TSPL `BITMAP` both carry raw binary raster data.
 * These helpers return a byte-string (one latin1 code point per byte, 1 = white, 0 = black,
 * MSB-first, top row first) — the opposite polarity to Bitmap1's 1 = black. Convert with
 * `printerBytes` before sending, or `Buffer.from(s, 'latin1')` in Node.
 */
function invertedBytes(bm: Bitmap1, invert = false): string {
  const mask = invert ? 0x00 : 0xff; // Bitmap1 is 1 = black; EPL/TSPL want 1 = white unless inverted
  let out = '';
  for (let i = 0; i < bm.bytes.length; i++) out += String.fromCharCode((bm.bytes[i] ?? 0) ^ mask);
  return out;
}

/** EPL2: `GWx,y,widthBytes,height,<raw bytes>` (Zebra EPL2 Programming Guide, GW command). */
export function bitmapToEplGW(bm: Bitmap1, x: number, y: number, invert = false): string {
  return `GW${x},${y},${Math.ceil(bm.width / 8)},${bm.height},${invertedBytes(bm, invert)}`;
}

/** TSPL: `BITMAP x,y,widthBytes,height,0,<raw bytes>` (mode 0 = overwrite; TSC TSPL manual). */
export function bitmapToTsplBitmap(bm: Bitmap1, x: number, y: number, invert = false): string {
  return `BITMAP ${x},${y},${Math.ceil(bm.width / 8)},${bm.height},0,${invertedBytes(bm, invert)}`;
}

/**
 * Rotate a 1-bit bitmap clockwise (SVG/screen direction, y down) about its centre.
 * Cardinal angles use an exact index mapping; arbitrary angles use nearest-neighbour
 * sampling into the rotated bounding box (how a rotated object rasterises for a
 * 1-bit thermal printer — printer paths allow those rotations only for bitmap objects).
 */
export function rotateBitmap1(bm: Bitmap1, deg: number): Bitmap1 {
  const r = ((Math.round(deg) % 360) + 360) % 360;
  if (r === 0) return bm;
  if (r % 90 !== 0) {
    const th = (deg * Math.PI) / 180;
    const cos = Math.cos(th), sin = Math.sin(th);
    const width = Math.max(1, Math.ceil(bm.width * Math.abs(cos) + bm.height * Math.abs(sin)));
    const height = Math.max(1, Math.ceil(bm.width * Math.abs(sin) + bm.height * Math.abs(cos)));
    const srcRow = Math.ceil(bm.width / 8);
    const at = (x: number, y: number) => (x < 0 || y < 0 || x >= bm.width || y >= bm.height)
      ? 0 : (bm.bytes[y * srcRow + (x >> 3)]! >> (7 - (x & 7))) & 1;
    const scx = (bm.width - 1) / 2, scy = (bm.height - 1) / 2;
    const tcx = (width - 1) / 2, tcy = (height - 1) / 2;
    const rowBytes = Math.ceil(width / 8);
    const bytes = new Uint8Array(rowBytes * height);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        // Inverse of the clockwise forward map (dx,dy) -> (dx cos − dy sin, dx sin + dy cos).
        const dx = x - tcx, dy = y - tcy;
        const sx = Math.round(scx + dx * cos + dy * sin);
        const sy = Math.round(scy - dx * sin + dy * cos);
        if (at(sx, sy)) bytes[y * rowBytes + (x >> 3)]! |= 0x80 >> (x & 7);
      }
    }
    return { width, height, bytes };
  }
  const srcRow = Math.ceil(bm.width / 8);
  const at = (x: number, y: number) => (bm.bytes[y * srcRow + (x >> 3)]! >> (7 - (x & 7))) & 1;
  const width = r === 180 ? bm.width : bm.height;
  const height = r === 180 ? bm.height : bm.width;
  const rowBytes = Math.ceil(width / 8);
  const bytes = new Uint8Array(rowBytes * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      // Inverse of the clockwise mapping for this target pixel.
      const [ox, oy] = r === 90 ? [y, bm.height - 1 - x] : r === 270 ? [bm.width - 1 - y, x] : [bm.width - 1 - x, bm.height - 1 - y];
      if (at(ox, oy)) bytes[y * rowBytes + (x >> 3)]! |= 0x80 >> (x & 7);
    }
  }
  return { width, height, bytes };
}

/** Bytes of a latin1 byte-string built by the EPL/TSPL generators (text is UTF-8 byte-encoded there). */
export function printerBytes(byteString: string): Uint8Array {
  const out = new Uint8Array(byteString.length);
  for (let i = 0; i < byteString.length; i++) out[i] = byteString.charCodeAt(i) & 0xff;
  return out;
}

/** ZPL repeat counts: G..Y = 1..19; g..z = 20..400 in steps of 20. */
function compressHexRow(row: string): string {
  const small = 'GHIJKLMNOPQRSTUVWXY'; // 1..19
  const big = 'ghijklmnopqrstuvwxyz'; // 20,40,...,400
  let out = '';
  for (let i = 0; i < row.length;) {
    const ch = row[i]!;
    let n = 1;
    while (i + n < row.length && row[i + n] === ch) n++;
    i += n;
    let rest = n;
    while (rest > 0) {
      if (rest === 1) { out += ch; break; }
      const take = Math.min(rest, 400);
      const tens = Math.floor(take / 20), units = take % 20;
      if (tens > 0) out += big[tens - 1]!;
      if (units > 0) out += small[units - 1]!;
      out += ch;
      rest -= take;
    }
  }
  return out;
}
