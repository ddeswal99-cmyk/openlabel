/** Heuristic scanner for the BER-like serialized BTW container. Pure JS. */

import { asciiBytes, indexOfBytes, readU16LE, readU32LE, utf16le, type Bytes } from './bytes.js';
import type { BtwInfo } from './parser.js';

export interface BtwString {
  offset: number;
  value: string;
  kind: 'short' | 'extended';
}

export interface BtwBlob {
  offset: number;
  type: 'png' | 'jpeg' | 'bmp';
  length: number;
  data: Bytes;
}

const PNG: Bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG: Bytes = new Uint8Array([0xff, 0xd8, 0xff]);
const BMP = asciiBytes('BM');

export function scanStrings(container: Bytes, minLength = 0): BtwString[] {
  const out: BtwString[] = [];
  const b = container;
  let i = 0;
  while (i + 4 < b.length) {
    if (b[i] !== 0xff || b[i + 1] !== 0xfe || b[i + 2] !== 0xff) { i++; continue; }
    const fourth = b[i + 3]!;
    let count: number;
    let start: number;
    let kind: BtwString['kind'];
    if (fourth === 0xff) {
      if (i + 6 > b.length) break;
      count = readU16LE(b, i + 4);
      start = i + 6;
      kind = 'extended';
    } else {
      count = fourth;
      start = i + 4;
      kind = 'short';
    }
    if (count < minLength || start + count * 2 > b.length) { i++; continue; }
    const value = utf16le(b.subarray(start, start + count * 2));
    if (!isPrintable(value)) { i++; continue; }
    out.push({ offset: i, value, kind });
    i = start + count * 2;
  }
  return out;
}

function isPrintable(s: string): boolean {
  for (const c of s) {
    const n = c.charCodeAt(0);
    if (n >= 32 || n === 9 || n === 10 || n === 13) continue;
    return false;
  }
  return true;
}

export function scanBlobs(container: Bytes): BtwBlob[] {
  const out: BtwBlob[] = [];
  const iend = new Uint8Array([...asciiBytes('IEND'), 0xae, 0x42, 0x60, 0x82]);
  const specs: Array<[Bytes, BtwBlob['type']]> = [[PNG, 'png'], [JPEG, 'jpeg'], [BMP, 'bmp']];
  for (const [sig, type] of specs) {
    let from = 0;
    for (;;) {
      const off = indexOfBytes(container, sig, from);
      if (off < 0) break;
      // -1: the signature is a coincidence (no end marker / impossible size), not an image.
      let end = -1;
      if (type === 'png') {
        const marker = indexOfBytes(container, iend, off);
        if (marker >= 0) end = marker + 8; // the needle is "IEND" + its CRC: the PNG ends right after it
        else break; // no IEND anywhere after this point: no further PNG can be complete
      } else if (type === 'jpeg') {
        const marker = indexOfBytes(container, new Uint8Array([0xff, 0xd9]), off + 2);
        if (marker >= 0) end = marker + 2;
        else break;
      } else if (off + 6 < container.length) {
        const sz = readU32LE(container, off + 2);
        if (sz > 64 && off + sz <= container.length) end = off + sz;
      }
      if (end > off + 8) {
        out.push({ offset: off, type, length: end - off, data: container.subarray(off, end) });
        from = end;
      } else from = off + 1;
    }
  }
  return out.sort((a, b) => a.offset - b.offset);
}

export interface BtwObjectHint {
  name: string;
  index: number;
  offset: number;
  nearby: string[];
}

const NAME_RE = /^(Text|Bar ?Code|Box|Line|Circle|Ellipse|Table|Image|Picture|RFID|Prompt|Shape|Rectangle|Field)\s*#?\d*$/i;

export function objectHints(strings: BtwString[]): BtwObjectHint[] {
  const hints: BtwObjectHint[] = [];
  for (let i = 0; i < strings.length; i++) {
    const s = strings[i]!;
    if (!NAME_RE.test(s.value.trim())) continue;
    hints.push({
      name: s.value.trim(),
      index: hints.length,
      offset: s.offset,
      nearby: strings.slice(i + 1, i + 12).map((x) => x.value).filter((v) => v && !NAME_RE.test(v)),
    });
  }
  return hints;
}

export function summarize(info: BtwInfo) {
  const strings = scanStrings(info.container.data, 1);
  return {
    version: info.metadata.Version ?? info.metadata['Application: Version'],
    formatVersion: info.metadata['Format Version'],
    compressed: info.container.compressed,
    strings: strings.length,
    blobs: scanBlobs(info.container.data).length,
    objects: objectHints(strings).map((h) => h.name),
  };
}
