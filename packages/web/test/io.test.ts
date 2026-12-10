import { afterEach, describe, expect, it, vi } from 'vitest';
import { embedExternalResources } from '../src/io';

afterEach(() => vi.unstubAllGlobals());

const pngResponse = {
  ok: true,
  status: 200,
  headers: { get: (n: string) => (n.toLowerCase() === 'content-type' ? 'image/png' : null) },
  arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer,
};

describe('embedExternalResources (raster export self-containment)', () => {
  it('fetches linked images and replaces them with data URLs', async () => {
    const fetchFn = vi.fn(async () => pngResponse);
    vi.stubGlobal('fetch', fetchFn);
    const svg = '<svg><image href="https://example.com/logo.png" x="1"/></svg>';
    const out = await embedExternalResources(svg);
    expect(fetchFn).toHaveBeenCalledWith('https://example.com/logo.png', expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(out).toContain('href="data:image/png;base64,AQID"');
    expect(out).not.toContain('example.com');
  });

  it('fails loudly instead of exporting without the image', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ...pngResponse, ok: false, status: 404 })));
    await expect(embedExternalResources('<svg><image href="https://example.com/logo.png"/></svg>'))
      .rejects.toThrow(/Could not embed image.*404/);
  });

  it('leaves data URLs untouched and does not fetch', async () => {
    const fetchFn = vi.fn(async () => pngResponse);
    vi.stubGlobal('fetch', fetchFn);
    const svg = '<svg><image href="data:image/png;base64,AQID"/></svg>';
    expect(await embedExternalResources(svg)).toBe(svg);
    expect(fetchFn).not.toHaveBeenCalled();
  });
});
