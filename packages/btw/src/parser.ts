/**
 * BTW container reader — clean-room implementation from public notes
 * (barmaid, public domain) and direct observation of BarTender 8/9/2022 files.
 *
 * Layout:
 *   [text header]  — "Bar Tender Format File", edition/version/metadata
 *   [4-byte LE length][preview PNG]
 *   [4-byte LE length][mask PNG]
 *   [optional 00 01 or 01 marker][zlib stream or raw serialized container]
 *
 * Unlike barmaid, we anchor on PNG signatures instead of the FF FE FF 00
 * marker: that marker also occurs inside header strings in some versions
 * (BarTender 8/9 SDK samples), which makes the original heuristic fail.
 */

import { Inflate, Unzlib } from 'fflate';
import { asciiBytes, equalsBytes, indexOfBytes, latin1, readU32BE, readU32LE, type Bytes } from './bytes.js';

const START_MAGIC = asciiBytes('\r\nBar Tender Format File\r\n');
const PNG_SIG: Bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const IEND = asciiBytes('IEND');

export interface BtwImage {
  offset: number;
  length: number;
  width: number;
  height: number;
  ppm?: number;
  data: Bytes;
}

export interface BtwInfo {
  magic: string;
  header: string;
  metadata: Record<string, string>;
  preview: BtwImage;
  mask: BtwImage;
  container: {
    offset: number;
    length: number;
    compressed: boolean;
    data: Bytes;
  };
}

function pngInfo(data: Bytes, offset: number, length: number): { width: number; height: number; ppm?: number } {
  // A PNG needs at least the signature and 16 bytes of IHDR chunk inside its declared
  // length; reading dimensions from beyond it would fabricate them (or throw RangeError).
  if (length < 24 || latin1(data.subarray(offset + 12, offset + 16)) !== 'IHDR' || readU32BE(data, offset + 8) !== 13) return { width: 0, height: 0 };
  const width = readU32BE(data, offset + 16);
  const height = readU32BE(data, offset + 20);
  let ppm: number | undefined;
  let pos = offset + 8;
  const end = offset + length;
  while (pos + 12 <= end) {
    const len = readU32BE(data, pos);
    const type = latin1(data.subarray(pos + 4, pos + 8));
    if (type === 'pHYs' && len >= 9) { ppm = readU32BE(data, pos + 8); break; }
    pos += 12 + len;
  }
  return { width, height, ppm };
}

/** Largest preview/mask accepted: bigger images would be decoded into hundreds of MB. */
export const MAX_IMAGE_PIXELS = 20_000_000;

function readImage(b: Bytes, offset: number): BtwImage {
  const length = readU32LE(b, offset - 4);
  const end = offset + length;
  if (length <= 0 || end > b.length) throw new Error(`Invalid PNG length ${length} at ${offset - 4}`);
  if (!equalsBytes(b.subarray(end - 8, end - 4), IEND)) throw new Error(`PNG at ${offset} does not end with IEND`);
  const info = pngInfo(b, offset, length);
  if (!(info.width > 0) || !(info.height > 0)) throw new Error(`PNG at ${offset} has no valid dimensions`);
  if (info.width * info.height > MAX_IMAGE_PIXELS) throw new Error(`PNG at ${offset} is larger than ${MAX_IMAGE_PIXELS} pixels`);
  return { offset, length, ...info, data: b.subarray(offset, end) };
}

export function parseBTW(data: Bytes): BtwInfo {
  if (data.length < 64 || !equalsBytes(data.subarray(0, START_MAGIC.length), START_MAGIC)) {
    throw new Error('Not a BarTender BTW file (missing start magic)');
  }
  const p1 = indexOfBytes(data, PNG_SIG);
  if (p1 < 8) throw new Error('Preview PNG not found');
  const preview = readImage(data, p1);

  const p2 = indexOfBytes(data, PNG_SIG, preview.offset + preview.length);
  if (p2 < 0) throw new Error('Mask PNG not found');
  const mask = readImage(data, p2);

  let pos = mask.offset + mask.length;
  while (pos + 4 <= data.length && readU32LE(data, pos) === 0) pos += 4;
  while (pos < data.length && data[pos] === 0) pos++;
  if (pos >= data.length) throw new Error('BTW file ends after the mask PNG: the serialized container is missing (truncated file?)');

  let compressed = false;
  if (data[pos] === 0x00 && data[pos + 1] === 0x01) { pos += 2; compressed = true; }
  else if (data[pos] === 0x01 && data[pos + 1] === 0x78) { pos += 1; compressed = true; }

  let container: Bytes = data.subarray(pos);
  if (!compressed) {
    // Raw containers end with a fixed terminator (every genuine sample does); a file
    // cut short would otherwise parse "successfully" with most objects missing.
    const TAIL = [0x00, 0x00, 0xff, 0xfe, 0xff, 0x00, 0xff, 0xff];
    if (container.length < TAIL.length || !TAIL.every((b, i) => container[container.length - TAIL.length + i] === b)) {
      throw new Error('BTW container appears truncated (end marker missing)');
    }
  }
  if (compressed) {
    // A compressed marker with no output means the stream is cut off — refuse it instead
    // of silently downgrading to the raw compressed bytes as if they were the container.
    const inflated = inflateContainer(container);
    if (!inflated) throw new Error('BTW container is marked compressed but does not inflate (truncated or corrupt file)');
    container = inflated;
  }

  const header = latin1(data.subarray(0, p1 - 4)).replace(/\0+$/, '');
  return {
    magic: 'Bar Tender Format File',
    header,
    metadata: parseMetadata(header),
    preview,
    mask,
    container: { offset: pos, length: container.length, compressed, data: container },
  };
}

/** Largest decompressed container accepted: real labels are a few MB; this stops zip bombs. */
export const MAX_CONTAINER_BYTES = 64 * 1024 * 1024;
class BombError extends Error {}

/**
 * Inflate the serialized container (zlib-wrapped, or raw deflate in some files), never producing
 * more than MAX_CONTAINER_BYTES. Returns undefined when the bytes are not a deflate stream.
 */
function inflateContainer(src: Bytes): Bytes | undefined {
  const zlib = src.length >= 2 && (src[0]! & 0x0f) === 8 && ((src[0]! << 8) | src[1]!) % 31 === 0;
  // A valid zlib header means the stream IS zlib: accepting a raw-Inflate fallback after
  // a zlib error would resurrect corrupt bytes as a "clean" partial container.
  for (const make of zlib ? [() => new Unzlib()] : [() => new Inflate()]) {
    const chunks: Bytes[] = [];
    let total = 0;
    const stream = make();
    stream.ondata = (chunk) => {
      total += chunk.length;
      if (total > MAX_CONTAINER_BYTES) throw new BombError();
      chunks.push(chunk);
    };
    let errored = false;
    try {
      // Small steps bound the memory one push can allocate before the size check runs.
      const STEP = 16 * 1024;
      for (let i = 0; i < src.length; i += STEP) stream.push(src.subarray(i, i + STEP), i + STEP >= src.length);
    } catch (e) {
      if (e instanceof BombError) throw new Error(`BTW container expands beyond ${MAX_CONTAINER_BYTES / 1024 / 1024} MB`);
      errored = true;
    }
    // A stream that errored mid-way (or never terminated) yields a partial container:
    // accepting it silently imports a label with missing/garbled recovered objects.
    // Require a clean stream end before accepting inflated bytes.
    if (errored || !total) continue;
    const out = new Uint8Array(total);
    let at = 0;
    for (const c of chunks) { out.set(c, at); at += c.length; }
    if (zlib) {
      // fflate's Unzlib does not verify the zlib Adler-32 trailer, and a mid-stream
      // corruption can still inflate "cleanly" to wrong bytes. Verify the checksum
      // ourselves: the trailer is the Adler-32 of the inflated data, stored big-endian
      // as the FINAL 4 bytes of the stream (zero padding may follow it). Searching
      // the whole tail window accepted a planted Adler anywhere in trailing junk;
      // requiring an all-zero suffix after the trailer confines it to the true end
      // (and handles Adler values that themselves end in zero bytes).
      let a = 1, b = 0;
      for (let i = 0; i < out.length; i++) { a = (a + out[i]!) % 65521; b = (b + a) % 65521; }
      const expected = [b >> 8, b & 0xff, a >> 8, a & 0xff];
      let zeroStart = src.length;
      while (zeroStart > 0 && src[zeroStart - 1] === 0) zeroStart--;
      let found = false;
      for (let p = src.length; p >= Math.max(4, zeroStart) && !found; p--) {
        if (src[p - 4] === expected[0] && src[p - 3] === expected[1] && src[p - 2] === expected[2] && src[p - 1] === expected[3]) found = true;
      }
      if (!found) continue;
    }
    return out;
  }
  return undefined;
}

export function parseMetadata(header: string): Record<string, string> {
  const meta: Record<string, string> = {};
  for (const line of header.split(/\r?\n/)) {
    const m = /^\s*([A-Za-z][\w ]*):\s*(.*)$/.exec(line);
    if (m) meta[m[1]!.trim()] = m[2]!.trim();
  }
  for (const m of header.matchAll(/([A-Za-z][\w ]*)=([^;\r\n]+)/g)) meta[m[1]!.trim()] = m[2]!.trim();
  for (const m of header.matchAll(/<([\w]+)>([^<]*)<\/\1>/g)) meta[m[1]!] = m[2]!;
  return meta;
}

export function isBTW(data: Bytes): boolean {
  return data.length >= START_MAGIC.length && equalsBytes(data.subarray(0, START_MAGIC.length), START_MAGIC);
}
