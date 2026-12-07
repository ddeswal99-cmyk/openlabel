import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { isBTW, parseBTW, scanStrings, summarize } from '../src/index.js';
import { importBTW } from '../src/node.js';

const DIR = join(__dirname, '../../../fixtures/btw');
const files = readdirSync(DIR).filter((f) => f.endsWith('.btw'));

describe('BTW parser', () => {
  it('has fixtures', () => expect(files.length).toBeGreaterThan(0));

  for (const file of files) {
    it(`parses ${file}`, () => {
      const data = readFileSync(join(DIR, file));
      expect(isBTW(data)).toBe(true);
      const info = parseBTW(data);
      expect(info.preview.width).toBeGreaterThan(0);
      expect(info.mask.width).toBeGreaterThan(0);
      expect(info.container.length).toBeGreaterThan(0);
      // Anchor invariant: length prefix immediately precedes each PNG signature.
      expect(info.preview.data.length).toBe(info.preview.length);
      expect(info.preview.data.readUInt32BE(16)).toBe(info.preview.width);
      expect(info.metadata.Version).toBeTruthy();
    });
  }

  it('recovers strings and object names', () => {
    const info = parseBTW(readFileSync(join(DIR, 'Prompt.btw')));
    const strings = scanStrings(info.container.data, 1);
    expect(strings.length).toBeGreaterThan(100);
    const summary = summarize(info);
    expect(summary.objects.some((o) => /Bar ?Code/i.test(o))).toBe(true);
  });

  it('imports into a document with a preview background', () => {
    const doc = importBTW(parseBTW(readFileSync(join(DIR, 'Sample_Doc1.btw'))));
    expect(doc.schema).toBe('openlabel/1');
    expect(doc.metadata?.fidelity).toBe('approximate');
    // 4" x 4" from the embedded TemplateSize metadata.
    expect(doc.page.width).toBeCloseTo(101.6, 1);
    expect(doc.objects.some((o) => o.type === 'image' && o.locked)).toBe(true);
  });
});
