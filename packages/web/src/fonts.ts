import { PRINTER_FONTS } from '@openlabel/core';
import { api, storedToken, useStore } from './store';

export interface ServerFont { family: string; custom: boolean; file?: string }

/** Families offered in the font picker, in addition to whatever the server reports.
 *  These are suggestions only — the picker accepts any family name, and a font installed
 *  on the user's machine (or uploaded to the server) renders in the designer. */
export const COMMON_FONTS = [
  'Arial', 'Arial Narrow', 'Helvetica', 'Helvetica Neue', 'Inter', 'Roboto', 'Roboto Condensed',
  'Open Sans', 'Lato', 'Montserrat', 'Ubuntu', 'Segoe UI', 'Calibri', 'Aptos', 'Verdana', 'Tahoma',
  'Trebuchet MS', 'Liberation Sans', 'Liberation Sans Narrow', 'DejaVu Sans', 'Noto Sans', 'Fira Sans',
  'Courier New', 'Consolas', 'Menlo', 'Monaco', 'Liberation Mono', 'DejaVu Sans Mono', 'Noto Sans Mono',
  'Times New Roman', 'Georgia', 'Cambria', 'Liberation Serif', 'DejaVu Serif', 'Noto Serif',
  // Printer-resident fonts (firmware): drawn approximately on canvas, emitted natively
  // by the ZPL/TSPL/EPL generators (see packages/core/src/printer-fonts.ts).
  ...PRINTER_FONTS.map((f) => f.family),
];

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

/** Read the family name (name ID 16, else 1) from a TTF/OTF/TTC buffer (WOFF has its
 *  name table compressed — the caller falls back to the file name for those). */
export function fontFamilyOfBytes(data: Uint8Array): string | undefined {
  try {
    const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
    const tag = (o: number) => String.fromCharCode(data[o]!, data[o + 1]!, data[o + 2]!, data[o + 3]!);
    let base = 0;
    if (data.length > 12 && tag(0) === 'ttcf') base = dv.getUint32(12);
    if (!['\x00\x01\x00\x00', 'OTTO', 'true', 'typ1'].includes(tag(base))) return undefined;
    const tables = dv.getUint16(base + 4);
    for (let i = 0; i < tables; i++) {
      const rec = base + 12 + i * 16;
      if (tag(rec) !== 'name') continue;
      const off = dv.getUint32(rec + 8);
      const count = dv.getUint16(off + 2), strings = off + dv.getUint16(off + 4);
      let best: { id: number; text: string } | undefined;
      for (let n = 0; n < count; n++) {
        const r = off + 6 + n * 12;
        const platform = dv.getUint16(r), id = dv.getUint16(r + 6), len = dv.getUint16(r + 8), so = dv.getUint16(r + 10);
        if (id !== 1 && id !== 16) continue;
        const raw = data.subarray(strings + so, strings + so + len);
        const text = platform === 3 || platform === 0 ? new TextDecoder('utf-16be').decode(raw) : new TextDecoder('latin1').decode(raw);
        if (!text) continue;
        if (!best || (id === 16 && best.id === 1) || (id === best.id && platform === 3)) best = { id, text };
      }
      return best?.text;
    }
  } catch { /* malformed font */ }
  return undefined;
}

const localFaceUrls = new Map<string, string>();

/**
 * Load a font file from the user's own computer into THIS browser only (no upload):
 * any format the browser's FontFace supports (TTF/OTF/WOFF/WOFF2/TTC). The document
 * stores the family name; upload the same file to the server (the picker's upload
 * button) if other people/printers must render it identically.
 */
export async function loadLocalFont(file: File): Promise<string> {
  if (file.size > 20 * 1024 * 1024) throw new Error('Font file is larger than 20 MB');
  const bytes = new Uint8Array(await file.arrayBuffer());
  const family = fontFamilyOfBytes(bytes) ?? file.name.replace(/\.(ttf|otf|ttc|woff2?)$/i, '').replace(/[-_]+/g, ' ').trim() ?? 'Local font';
  if (!family) throw new Error(`Could not read a family name from ${file.name}`);
  const url = URL.createObjectURL(file);
  const face = new FontFace(family, `url(${url})`);
  let loadedFace: FontFace;
  try { loadedFace = await face.load(); }
  catch { URL.revokeObjectURL(url); throw new Error(`Not a readable font file (the browser could not parse ${file.name})`); }
  document.fonts.add(loadedFace);
  const prior = localFaceUrls.get(family);
  if (prior) URL.revokeObjectURL(prior);
  localFaceUrls.set(family, url);
  useStore.getState().toast(`Font “${family}” loaded in this browser (upload it to the server to share it)`, 'success');
  return family;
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
