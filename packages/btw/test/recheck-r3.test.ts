/** Regression tests for recheck round 3 (BTW import). */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseBTW } from '../src/index.js';
import { importBTW } from '../src/importer.js';

const DIR = join(import.meta.dirname, '../../../fixtures/btw');
const load = (name: string) => readFileSync(join(DIR, name));

describe('BTW page size from pHYs', () => {
  it('the preview pHYs resolution (3780 ppm = 96 dpi) sizes the page, not an assumed 150 dpi', () => {
    const info = parseBTW(load('Address.btw'));
    expect(info.preview.ppm).toBe(3780);
    const doc = importBTW(info, 'Address');
    // 1239 px at 96 dpi is 327.9 mm; the old 150 dpi assumption produced 209.8 mm (64%).
    expect(doc.page.width).toBeGreaterThan(320);
    expect(doc.page.width).toBeLessThan(335);
  });
  it('TemplateSize still wins when present', () => {
    const doc = importBTW(parseBTW(load('Sample_Doc1.btw')), 'Sample_Doc1');
    expect(doc.page.width).toBeCloseTo(101.6, 1);
    expect(doc.page.height).toBeCloseTo(101.6, 1);
  });
  it('numbered Picture hints are not recovered as text objects', () => {
    const doc = importBTW(parseBTW(load('Upc.btw')), 'Upc');
    expect(doc.objects.some((o) => /^picture/i.test(o.name ?? ''))).toBe(false);
  });
});

describe('BTW Adler-32 trailer', () => {
  it('zero padding after the zlib stream is tolerated at any length', () => {
    const raw = load('Sample_Doc1.btw');
    const padded = new Uint8Array(raw.length + 5000);
    padded.set(raw);
    const info = parseBTW(padded);
    expect(info.container.compressed).toBe(true);
    expect(info.container.data.length).toBeGreaterThan(0);
  });
  it('a zeroed Adler trailer is refused even with zero padding after it', () => {
    const raw = load('Sample_Doc1.btw');
    const corrupt = new Uint8Array(raw.length + 64);
    corrupt.set(raw);
    corrupt.fill(0, raw.length - 4, raw.length); // wipe the trailer
    expect(() => parseBTW(corrupt)).toThrow(/does not inflate/);
  });
});
