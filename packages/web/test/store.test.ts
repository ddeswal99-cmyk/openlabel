import { describe, expect, it } from 'vitest';
import { repairMargins } from '../src/pageMargins';
import { slug } from '../src/io';

describe('repairMargins', () => {
  it('scales opposing single-label margins that would consume the page', () => {
    const m = repairMargins({ width: 100, height: 50, margin: { top: 0, right: 60, bottom: 0, left: 60 } });
    expect(m).toBeDefined();
    expect((m!.left + m!.right)).toBeLessThan(100);
    expect(m!.left).toBeCloseTo(m!.right, 6); // proportional, not zeroed
  });
  it('leaves valid margins and multi-up sheet margins untouched', () => {
    const ok = { top: 1, right: 2, bottom: 3, left: 4 };
    expect(repairMargins({ width: 100, height: 50, margin: ok })).toEqual(ok);
    expect(repairMargins({ width: 40, height: 40, columns: 2, margin: { top: 0, right: 60, bottom: 0, left: 60 } })).toEqual({ top: 0, right: 60, bottom: 0, left: 60 });
  });
});

describe('slug', () => {
  it('trims edge hyphens and guards Windows reserved stems', () => {
    expect(slug('Café ☕')).toBe('caf');
    expect(slug('CON')).toBe('label-con');
    expect(slug('  My Label! ')).toBe('my-label');
    expect(slug('')).toBe('label');
  });
});
