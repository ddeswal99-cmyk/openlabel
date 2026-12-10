import { describe, expect, it } from 'vitest';
import { renderSVG, sampleLabel } from '@openlabel/core';
import { withSvgSize } from '../src/svgSize';

describe('withSvgSize (browser raster export)', () => {
  it('replaces the root size and keeps attributes whitespace-separated (well-formed XML)', () => {
    const out = withSvgSize(renderSVG(sampleLabel()), 600, 300);
    const root = /^<svg\b[^>]*>/.exec(out)![0];
    expect(root).toMatch(/^<svg width="600" height="300" xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
    expect(root).not.toMatch(/="[^"]*"[^\s>/]/); // a value's closing quote directly followed by the next attribute
    expect(root.match(/\swidth=/g)).toHaveLength(1);
    expect(root.match(/\sheight=/g)).toHaveLength(1);
    expect(root).toContain('viewBox="0 0 ');
  });

  it('adds a size to an SVG without one and leaves inner elements alone', () => {
    expect(withSvgSize('<svg viewBox="0 0 10 10"><rect width="5" height="5"/></svg>', 20, 20))
      .toBe('<svg width="20" height="20" viewBox="0 0 10 10"><rect width="5" height="5"/></svg>');
  });
});
