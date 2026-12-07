/** Small, dependency-free byte helpers that work in Node, browsers and workers. */

export type Bytes = Uint8Array;

const latin1Decoder = new TextDecoder('latin1');
const utf16Decoder = new TextDecoder('utf-16le');

export const latin1 = (b: Bytes): string => latin1Decoder.decode(b);
export const utf16le = (b: Bytes): string => utf16Decoder.decode(b);

export function indexOfBytes(haystack: Bytes, needle: Bytes, from = 0): number {
  if (needle.length === 0) return from;
  const first = needle[0]!;
  const end = haystack.length - needle.length;
  outer: for (let i = Math.max(0, from); i <= end; i++) {
    if (haystack[i] !== first) continue;
    for (let j = 1; j < needle.length; j++) {
      if (haystack[i + j] !== needle[j]) continue outer;
    }
    return i;
  }
  return -1;
}

export const equalsBytes = (a: Bytes, b: Bytes): boolean => {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
};

const dv = (b: Bytes): DataView => new DataView(b.buffer, b.byteOffset, b.byteLength);
export const readU16LE = (b: Bytes, o: number): number => dv(b).getUint16(o, true);
export const readU32LE = (b: Bytes, o: number): number => dv(b).getUint32(o, true);
export const readU32BE = (b: Bytes, o: number): number => dv(b).getUint32(o, false);

export function asciiBytes(s: string): Bytes {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 0xff;
  return out;
}

export function toBase64(b: Bytes): string {
  const g = globalThis as { btoa?: (s: string) => string; Buffer?: { from: (b: Bytes) => { toString: (e: string) => string } } };
  if (g.Buffer) return g.Buffer.from(b).toString('base64');
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < b.length; i += chunk) {
    bin += String.fromCharCode(...b.subarray(i, i + chunk));
  }
  return g.btoa ? g.btoa(bin) : bin;
}

export function fromBase64(s: string): Bytes {
  const g = globalThis as { atob?: (s: string) => string; Buffer?: { from: (s: string, e: string) => Bytes } };
  if (g.Buffer) return new Uint8Array(g.Buffer.from(s, 'base64'));
  const bin = g.atob ? g.atob(s) : s;
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
