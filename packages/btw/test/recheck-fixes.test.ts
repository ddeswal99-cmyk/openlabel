/** Regression tests for the deep BTW recheck. */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseBTW, parseBTXML } from '../src/index.js';

const sample = readFileSync(join(import.meta.dirname, '../../../fixtures/btw/Sample_Doc1.btw'));

describe('compressed container integrity', () => {
  it('a corrupt zlib header is refused instead of importing partial objects', () => {
    const info = parseBTW(sample);
    expect(info.container.compressed).toBe(true);
    const corrupt = new Uint8Array(sample);
    corrupt[info.container.offset + 2] = 0x00;
    expect(() => parseBTW(corrupt)).toThrow(/does not inflate|truncated|corrupt/);
  });
  it('a mid-stream byte flip in the compressed container is refused', () => {
    const info = parseBTW(sample);
    const corrupt = new Uint8Array(sample);
    corrupt[Math.min(corrupt.length - 1, info.container.offset + 500)] ^= 0xff;
    expect(() => parseBTW(corrupt)).toThrow();
  });
});

describe('BTXML strictness', () => {
  it('a wrong root element is refused', () => {
    expect(() => parseBTXML('<Foo><Command Name="Print"><Print><Format>x</Format></Print></Command></Foo>')).toThrow(/XMLScript/);
  });
  it('a missing Command is refused instead of an empty job', () => {
    expect(() => parseBTXML('<XMLScript Version="2.0"></XMLScript>')).toThrow(/Command/);
  });
  it('__proto__ fields survive and duplicates are suffixed', () => {
    const xml = '<XMLScript Version="2.0"><Command Name="Print"><Print><Format>f</Format><RecordSet><Record><__proto__>x</__proto__><a>1</a><a>2</a></Record></RecordSet></Print></Command></XMLScript>';
    const job = parseBTXML(xml);
    const rec = job.records[0]!;
    expect(Object.prototype.hasOwnProperty.call(rec, '__proto__')).toBe(true);
    expect(rec['a']).toBe('1');
    expect(rec['a_2']).toBe('2');
  });
});
