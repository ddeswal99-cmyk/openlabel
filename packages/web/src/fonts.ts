import { api, storedToken, useStore } from './store';

export interface ServerFont { family: string; custom: boolean; file?: string }

/** Families offered in the font picker, in addition to whatever the server reports. */
export const COMMON_FONTS = ['Arial', 'Helvetica', 'Liberation Sans', 'DejaVu Sans', 'Noto Sans', 'Roboto', 'Courier New', 'Liberation Mono', 'DejaVu Sans Mono', 'Times New Roman', 'Liberation Serif', 'Verdana', 'Georgia'];

let loaded = new Set<string>();
const faces = new Map<string, FontFace>();
let listInflight: Promise<ServerFont[]> | undefined;

/**
 * The server's font LIST (names only — downloading every uploaded font file at startup
 * used to cost real bandwidth and parse time for fonts the open label never uses).
 * Cached for the session; a failed fetch is not cached.
 */
export function fetchServerFonts(force = false): Promise<ServerFont[]> {
  if (!force && listInflight) return listInflight;
  let p!: Promise<ServerFont[]>;
  p = (async (): Promise<ServerFont[]> => {
    try { return await api<ServerFont[]>('/api/fonts'); }
    catch { if (listInflight === p) listInflight = undefined; return []; }
  })();
  listInflight = p;
  return p;
}

/**
 * `@font-face` CSS with the-given families' uploaded font files embedded as data URLs,
 * for self-contained export SVGs (an SVG decoded as an image cannot use page fonts).
 */
export async function fontFaceCss(families: Iterable<string>): Promise<string> {
  const wanted = new Set([...families].map((f) => f.toLowerCase()));
  if (!wanted.size) return '';
  const fonts = await fetchServerFonts();
  const token = storedToken();
  const rules: string[] = [];
  for (const f of fonts.filter((f) => f.custom && f.file && wanted.has(f.family.toLowerCase()))) {
    try {
      const res = await fetch(`/api/fonts/file/${encodeURIComponent(f.file!)}`, { headers: token ? { authorization: `Bearer ${token}` } : {}, signal: typeof AbortSignal !== 'undefined' && 'timeout' in AbortSignal ? AbortSignal.timeout(20_000) : undefined });
      if (!res.ok) continue;
      const bytes = new Uint8Array(await res.arrayBuffer());
      let bin = '';
      for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      const fmt = /\.woff2$/i.test(f.file!) ? 'woff2' : /\.otf$/i.test(f.file!) ? 'opentype' : 'truetype';
      rules.push(`@font-face{font-family:${JSON.stringify(f.family)};src:url(data:font/${fmt};base64,${btoa(bin)}) format('${fmt}')}`);
    } catch { /* leave the fallback font */ }
  }
  return rules.join('\n').replace(/&/g, '&amp;');
}

/** Download and register only the given families' files (all custom fonts when omitted). */
export async function ensureFontFaces(families?: Iterable<string>): Promise<void> {
  const fonts = await fetchServerFonts();
  const wanted = families ? new Set([...families].map((f) => f.toLowerCase())) : null; // family names in docs vary in case
  const token = storedToken();
  await Promise.all(fonts
    .filter((f) => f.custom && f.file && !loaded.has(f.file) && (!wanted || wanted.has(f.family.toLowerCase())))
    .map(async (f) => {
      try {
        const res = await fetch(`/api/fonts/file/${encodeURIComponent(f.file!)}`, { headers: token ? { authorization: `Bearer ${token}` } : {}, signal: typeof AbortSignal !== 'undefined' && 'timeout' in AbortSignal ? AbortSignal.timeout(20_000) : undefined });
        if (!res.ok) return;
        const face = new FontFace(f.family, await res.arrayBuffer());
        const loadedFace = await face.load();
        document.fonts.add(loadedFace);
        faces.set(f.file!, loadedFace);
        loaded.add(f.file!);
      } catch { /* the label still prints with the server's copy */ }
    }));
}

/** Compatibility wrapper: list plus faces for `families` (all custom fonts when omitted). */
export async function loadServerFonts(families?: Iterable<string>, force = false): Promise<ServerFont[]> {
  const fonts = await fetchServerFonts(force);
  await ensureFontFaces(families);
  return fonts;
}

export async function uploadFont(file: File): Promise<string> {
  if (file.size > 20 * 1024 * 1024) throw new Error('Font file is larger than 20 MB');
  const bytes = new Uint8Array(await file.arrayBuffer());
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  const res = await api<{ family: string }>('/api/fonts', { name: file.name, content: btoa(bin) });
  // Refresh the list, drop any stale face recorded for this family, then load the new file.
  const fonts = await fetchServerFonts(true);
  const stale = new Set(fonts.filter((f) => f.family === res.family && f.file).map((f) => f.file!));
  loaded = new Set([...loaded].filter((f) => !stale.has(f)));
  // The old FontFace objects must leave document.fonts too, or the replaced font keeps winning.
  for (const f of stale) {
    const face = faces.get(f);
    if (face) { document.fonts.delete(face); faces.delete(f); }
  }
  await ensureFontFaces([res.family]);
  useStore.getState().toast(`Font “${res.family}” added`, 'success');
  return res.family;
}
