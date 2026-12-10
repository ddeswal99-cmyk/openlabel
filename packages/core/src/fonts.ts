/**
 * Font discovery for rasterisation. resvg's `loadSystemFonts` re-scans every installed
 * font on each render (hundreds of files, ~30 ms and a large allocation per label).
 * Labels use a handful of families, so we index a small, relevant set once.
 */
import { existsSync, readdirSync, readFileSync as readFileSyncImpl, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';

const FAMILY_HINT = /(arial|helvetica|liberation|dejavu|noto|roboto|inter|segoe|verdana|tahoma|calibri|cambria|courier|consol|menlo|monaco|ocr|times|georgia|ubuntu|lato|montserrat|open ?sans|source ?sans|fira|pt ?sans|pt ?serif|playfair|merriweather|oswald|bebas|carlito|caladea|aptos|trebuchet|impact|andale|geneva)/i;
const FONT_EXT = /\.(ttf|otf|ttc)$/i;
const MAX_FILES = 80;

function fontDirs(): string[] {
  const extra = process.env.OPENLABEL_FONTS?.split(delimiter) ?? [];
  if (process.platform === 'win32') return [...extra, join(process.env.WINDIR ?? 'C:\\Windows', 'Fonts')];
  if (process.platform === 'darwin') return [...extra, '/System/Library/Fonts', '/Library/Fonts', join(homedir(), 'Library/Fonts')];
  return [...extra, '/usr/share/fonts', '/usr/local/share/fonts', join(homedir(), '.local/share/fonts'), join(homedir(), '.fonts')];
}

function walk(dir: string, out: string[], depth = 0): void {
  if (depth > 4 || out.length >= MAX_FILES * 4 || !existsSync(dir)) return;
  let entries: string[];
  try { entries = readdirSync(dir); } catch { return; }
  for (const name of entries) {
    const full = join(dir, name);
    let st;
    try { st = statSync(full); } catch { continue; }
    if (st.isDirectory()) walk(full, out, depth + 1);
    else if (FONT_EXT.test(name)) out.push(full);
  }
}

let cache: string[] | undefined;

/** A small list of font files covering common label families (cached for the process). */
export function labelFontFiles(): string[] {
  if (cache) return cache;
  const all: string[] = [];
  for (const d of fontDirs()) walk(d, all);
  const extraDirs = process.env.OPENLABEL_FONTS ? process.env.OPENLABEL_FONTS.split(delimiter) : [];
  const isCustom = (f: string) => extraDirs.some((d) => d && f.startsWith(d));
  // Custom (uploaded) fonts always load, ahead of the capped set of common system families.
  cache = [...all.filter(isCustom), ...all.filter((f) => !isCustom(f) && FAMILY_HINT.test(f.split(/[\\/]/).pop()!))].slice(0, MAX_FILES + 40);
  return cache;
}

/** Fallback family for text whose font is missing (metric-compatible with Arial where possible). */
export function defaultFontFamily(): string {
  const names = labelFontFiles().map((f) => f.split(/[\\/]/).pop()!.toLowerCase());
  if (names.some((n) => n.startsWith('arial'))) return 'Arial';
  if (names.some((n) => n.startsWith('liberationsans'))) return 'Liberation Sans';
  if (names.some((n) => n.startsWith('helvetica'))) return 'Helvetica';
  if (names.some((n) => n.startsWith('dejavusans'))) return 'DejaVu Sans';
  return 'Noto Sans';
}

/** Read the family name (name ID 16, else 1) from a TrueType/OpenType file. */
export function fontFamilyOf(data: Uint8Array): string | undefined {
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const tag = (o: number) => String.fromCharCode(data[o]!, data[o + 1]!, data[o + 2]!, data[o + 3]!);
  try {
    let base = 0;
    if (tag(0) === 'ttcf') base = dv.getUint32(12); // first font in a collection
    const sig = tag(base);
    if (!['\x00\x01\x00\x00', 'OTTO', 'true', 'typ1'].includes(sig)) return undefined;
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
        const text = platform === 3 || platform === 0
          ? new TextDecoder('utf-16be').decode(raw)
          : new TextDecoder('latin1').decode(raw);
        if (!text) continue;
        // Prefer typographic family (16) over legacy (1); prefer Windows names.
        if (!best || (id === 16 && best.id === 1) || (id === best.id && platform === 3)) best = { id, text };
      }
      return best?.text;
    }
  } catch { /* malformed font */ }
  return undefined;
}

/** Add a directory whose fonts are always loaded (the server's uploaded fonts). */
export function addFontDir(dir: string): void {
  const cur = process.env.OPENLABEL_FONTS ? process.env.OPENLABEL_FONTS.split(delimiter) : [];
  if (!cur.includes(dir)) process.env.OPENLABEL_FONTS = [...cur, dir].join(delimiter);
  cache = undefined;
}

export interface FontInfo { family: string; file: string; custom: boolean }

const familyCache = new Map<string, { key: string; family?: string }>();

/** Families available for rendering (custom first), read from the font files themselves. */
export function listFonts(customDir?: string): FontInfo[] {
  const seen = new Set<string>();
  const out: FontInfo[] = [];
  for (const file of labelFontFiles()) {
    let family: string | undefined;
    try {
      // Cache by (size, mtime): identity is stat-only, so repeat listings don't re-read
      // every font file (the endpoint is viewer-accessible; that was a cheap CPU sink).
      const st = statSync(file);
      const key = `${st.size}:${st.mtimeMs}`;
      const hit = familyCache.get(file);
      if (hit && hit.key === key) family = hit.family;
      else { family = fontFamilyOf(readFileSyncImpl(file)); familyCache.set(file, { key, family }); }
    } catch { continue; }
    if (!family) continue;
    const custom = !!customDir && file.startsWith(customDir);
    const key = family.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ family, file, custom });
  }
  return out.sort((a, b) => Number(b.custom) - Number(a.custom) || a.family.localeCompare(b.family));
}
