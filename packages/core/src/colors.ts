/** Color helpers: hex / rgb() / cmyk() parsing, inversion for white-on-black. */

export interface RGB { r: number; g: number; b: number; a?: number }

export function cmykToRgb(c: number, m: number, y: number, k: number): RGB {
  return {
    r: Math.round(255 * (1 - c) * (1 - k)),
    g: Math.round(255 * (1 - m) * (1 - k)),
    b: Math.round(255 * (1 - y) * (1 - k)),
  };
}

export function parseColor(value: string | undefined, fallback: RGB = { r: 0, g: 0, b: 0 }): RGB {
  // Malformed documents may carry an object/number here; a colour is always a string.
  if (typeof value !== 'string' || !value) return fallback;
  const v = value.trim().toLowerCase();
  if (v === 'none' || v === 'transparent') return { ...fallback, a: 0 };
  const hex = /^#([0-9a-f]{3,8})$/.exec(v);
  if (hex) {
    const h = hex[1]!;
    if (h.length === 3) return { r: parseInt(h[0]! + h[0]!, 16), g: parseInt(h[1]! + h[1]!, 16), b: parseInt(h[2]! + h[2]!, 16) };
    if (h.length === 6) return { r: parseInt(h.slice(0, 2), 16), g: parseInt(h.slice(2, 4), 16), b: parseInt(h.slice(4, 6), 16) };
    if (h.length === 4) return { r: parseInt(h[0]! + h[0]!, 16), g: parseInt(h[1]! + h[1]!, 16), b: parseInt(h[2]! + h[2]!, 16), a: parseInt(h[3]! + h[3]!, 16) / 255 };
    if (h.length === 8) return { r: parseInt(h.slice(0, 2), 16), g: parseInt(h.slice(2, 4), 16), b: parseInt(h.slice(4, 6), 16), a: parseInt(h.slice(6, 8), 16) / 255 };
  }
  const rgb = /^rgba?\(([^)]+)\)$/.exec(v);
  if (rgb) {
    // Comma or space separated (CSS Color 4), optional "/ alpha", channels as numbers or percentages.
    const parts = rgb[1]!.split(/[\s,/]+/).filter(Boolean);
    const chan = (s: string | undefined, full: number): number | undefined => {
      if (s === undefined) return undefined;
      const n = parseFloat(s);
      if (!Number.isFinite(n)) return undefined;
      return s.endsWith('%') ? (n / 100) * full : n;
    };
    const [r, g, b] = [chan(parts[0], 255), chan(parts[1], 255), chan(parts[2], 255)];
    if (r === undefined || g === undefined || b === undefined) return fallback;
    const a = chan(parts[3], 1);
    return { r, g, b, a };
  }
  const cmyk = /^cmyk\(([^)]+)\)$/.exec(v);
  if (cmyk) {
    const parts = cmyk[1]!.split(',').map((s) => Number(s.trim()));
    const scale = (n: number) => (n > 1 ? n / 100 : n);
    const rgbv = cmykToRgb(scale(parts[0] ?? 0), scale(parts[1] ?? 0), scale(parts[2] ?? 0), scale(parts[3] ?? 0));
    return { r: rgbv.r, g: rgbv.g, b: rgbv.b, a: parts[4] !== undefined ? parts[4] : undefined };
  }
  return fallback;
}

export function rgbToHex({ r, g, b }: RGB): string {
  const h = (n: number) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0');
  return `#${h(r)}${h(g)}${h(b)}`;
}

export function invertRgb(c: RGB): string {
  return rgbToHex({ r: 255 - c.r, g: 255 - c.g, b: 255 - c.b });
}

/** Return a color suitable for the given invert flag. */
export function applyInvert(color: string | undefined, invert: boolean, fallback = '#000000'): string {
  const base = typeof color === 'string' ? color : fallback;
  if (!invert) return base;
  if (base === 'none' || base === 'transparent') return base;
  return invertRgb(parseColor(base));
}
