/** Node entry point: adds mask-based cropping (pngjs) on top of the pure importer. */
import { PNG } from 'pngjs';
import type { Bytes } from './bytes.js';
import type { BtwInfo } from './parser.js';
import { importBTW as importBTWPure, type Bounds, type ImportOptions } from './importer.js';

export function maskBounds(info: BtwInfo): Bounds {
  const png = PNG.sync.read(Buffer.from(info.mask.data));
  let x0 = png.width, y0 = png.height, x1 = 0, y1 = 0;
  for (let y = 0; y < png.height; y++) {
    for (let x = 0; x < png.width; x++) {
      const i = (y * png.width + x) * 4;
      if (png.data[i]! < 128 && png.data[i + 1]! < 128 && png.data[i + 2]! < 128) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    }
  }
  if (x1 < x0) return { x: 0, y: 0, width: png.width, height: png.height };
  return { x: x0, y: y0, width: x1 - x0 + 1, height: y1 - y0 + 1 };
}

export function cropPng(png: Bytes, bounds: Bounds): Bytes {
  const src = PNG.sync.read(Buffer.from(png));
  const out = new PNG({ width: bounds.width, height: bounds.height });
  PNG.bitblt(src, out, bounds.x, bounds.y, bounds.width, bounds.height, 0, 0);
  return new Uint8Array(PNG.sync.write(out));
}

export function importBTW(info: BtwInfo, name?: string, options: ImportOptions = {}) {
  return importBTWPure(info, name, { ...options, bounds: options.bounds ?? maskBounds(info), crop: options.crop ?? cropPng });
}

export * from './index.js';
