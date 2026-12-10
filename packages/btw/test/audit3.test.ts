/** BTW / BTXML regressions from the third bug audit. */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { zlibSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { MAX_CONTAINER_BYTES, parseBTW, parseBTXML, scanBlobs, summarize } from '../src/index.js';
import { importBTW } from '../src/node.js';

const DIR = join(__dirname, '../../../fixtures/btw');
const sample = readFileSync(join(DIR, 'Sample_Doc1.btw'));

describe('compressed containers', () => {
  it('zlib-wrapped containers are inflated (Sample_Doc1 used to yield no strings)', () => {
    const info = parseBTW(sample);
    expect(info.container.compressed).toBe(true);
    expect(info.container.length).toBeGreaterThan(sample.length - info.container.offset);
    expect(summarize(info).strings).toBeGreaterThan(10);
  });

  it('the import recovers objects from the compressed container', () => {
    const doc = importBTW(parseBTW(sample), 'Sample');
    expect(doc.objects.some((o) => o.layer === 'recovered')).toBe(true);
  });

  it('a decompression bomb is refused instead of exhausting memory', () => {
    const info = parseBTW(sample);
    const head = sample.subarray(0, info.mask.offset + info.mask.length);
    const bomb = zlibSync(new Uint8Array(MAX_CONTAINER_BYTES + 1024 * 1024), { level: 9 });
    expect(bomb.length).toBeLessThan(1024 * 1024);
    const file = Buffer.concat([head, Buffer.from([0x00, 0x01]), Buffer.from(bomb)]);
    expect(() => parseBTW(file)).toThrow(/expands beyond/);
  });
});

describe('preview/mask image size', () => {
  it('declared dimensions beyond the limit are rejected before decoding', () => {
    const info = parseBTW(sample);
    const copy = Buffer.from(sample);
    copy.writeUInt32BE(1_000_000, info.preview.offset + 16);
    copy.writeUInt32BE(1_000_000, info.preview.offset + 20);
    expect(() => parseBTW(copy)).toThrow(/larger than .* pixels/);
  });
});

describe('blob scanning', () => {
  it('a stray signature without a valid image does not swallow the rest of the container', () => {
    const png = parseBTW(sample).preview.data;
    const c = new Uint8Array([...Buffer.from('xxBMzz'), 0xff, 0xff, 0xff, 0x7f, ...new Uint8Array(100), ...png, 0xff, 0xd8, 0xff, 1, 2, 3]);
    const blobs = scanBlobs(c);
    expect(blobs.map((b) => b.type)).toEqual(['png']);
    expect(blobs[0]!.length).toBe(png.length);
  });
});

describe('BTXML', () => {
  it('a non-numeric copy count falls back to 1', () => {
    const job = parseBTXML('<XMLScript Version="2.0"><Command><Print><Format>a</Format><PrintSetup><IdenticalCopiesOfLabel>abc</IdenticalCopiesOfLabel></PrintSetup></Print></Command></XMLScript>');
    expect(job.copies).toBe(1);
  });
  it('an absurd copy count is capped at the CLI ceiling instead of handed on uncapped', () => {
    const job = parseBTXML('<XMLScript Version="2.0"><Command><Print><Format>a</Format><PrintSetup><IdenticalCopiesOfLabel>999999999</IdenticalCopiesOfLabel></PrintSetup></Print></Command></XMLScript>');
    expect(job.copies).toBe(9999);
  });
});

describe('truncated files', () => {
  it('a file ending right after the mask is refused (missing container), not accepted as empty', () => {
    const info = parseBTW(sample);
    const cut = sample.subarray(0, info.mask.offset + info.mask.length);
    expect(() => parseBTW(cut)).toThrow(/container is missing/);
  });
  it('a file cut inside the compressed container is refused instead of downgrading to raw bytes', () => {
    const info = parseBTW(sample);
    const head = sample.subarray(0, info.mask.offset + info.mask.length);
    const stream = zlibSync(new Uint8Array(1000).fill(65)).subarray(0, 10);
    const file = Buffer.concat([head, Buffer.from([0x00, 0x01]), Buffer.from(stream)]);
    expect(() => parseBTW(file)).toThrow(/does not inflate/);
  });
  it('a stub PNG is rejected with a clean parse error, not a raw RangeError', () => {
    const info = parseBTW(sample);
    const head = sample.subarray(0, info.preview.offset - 4);
    const len = Buffer.alloc(4);
    len.writeUInt32LE(16);
    const fake = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.from('IEND'), Buffer.from('IHDR'),
    ]);
    expect(() => parseBTW(Buffer.concat([head, len, fake]))).toThrow(/no valid dimensions/);
  });
  it('mask bounds larger than the preview are clamped instead of cropping outside it', () => {
    const info = parseBTW(sample);
    const doc = importBTW(info, 'Clamped', { bounds: { x: 0, y: 0, width: 999_999, height: 999_999 } });
    expect(doc.objects[0]?.type).toBe('image');
  });
});

describe('truncated raw containers', () => {
  it('a raw (uncompressed) file cut short is refused instead of importing a partial label', () => {
    const raw = readFileSync(join(DIR, 'Clothing.btw'));
    expect(parseBTW(raw).container.compressed).toBe(false);
    expect(() => parseBTW(raw.subarray(0, Math.floor(raw.length / 2)))).toThrow(/truncated/);
    expect(() => parseBTW(raw.subarray(0, Math.floor(raw.length * 0.9)))).toThrow(/truncated/);
  });
  it('every bundled raw sample passes the terminator check', () => {
    for (const name of ['Clothing.btw', 'Serialized.btw', 'Upc.btw', 'Address.btw', 'Prompt.btw', 'MSDS.btw', 'Nutritional.btw']) {
      expect(() => parseBTW(readFileSync(join(DIR, name))), name).not.toThrow();
    }
  });
});
