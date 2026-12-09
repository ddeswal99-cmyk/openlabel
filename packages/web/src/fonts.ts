import { api, readLocal, useStore } from './store';

export interface ServerFont { family: string; custom: boolean; file?: string }

/** Families offered in the font picker, in addition to whatever the server reports. */
export const COMMON_FONTS = ['Arial', 'Helvetica', 'Liberation Sans', 'DejaVu Sans', 'Noto Sans', 'Roboto', 'Courier New', 'Liberation Mono', 'DejaVu Sans Mono', 'Times New Roman', 'Liberation Serif', 'Verdana', 'Georgia'];

let loaded = new Set<string>();
let inflight: Promise<ServerFont[]> | undefined;

/** Fetch the server's font list and register uploaded fonts with the browser so the canvas matches the printout. */
export function loadServerFonts(force = false): Promise<ServerFont[]> {
  if (!force && inflight) return inflight;
  inflight = (async (): Promise<ServerFont[]> => {
    let fonts: ServerFont[];
    try { fonts = await api<ServerFont[]>('/api/fonts'); } catch { inflight = undefined; return []; }
    const token = readLocal('openlabel:token');
    await Promise.all(fonts.filter((f) => f.custom && f.file && !loaded.has(f.file)).map(async (f) => {
      try {
        const res = await fetch(`/api/fonts/file/${encodeURIComponent(f.file!)}`, { headers: token ? { authorization: `Bearer ${token}` } : {} });
        if (!res.ok) return;
        const face = new FontFace(f.family, await res.arrayBuffer());
        document.fonts.add(await face.load());
        loaded.add(f.file!);
      } catch { /* the label still prints with the server's copy */ }
    }));
    return fonts;
  })();
  // A failed list fetch must not poison the cache for the session.
  void inflight.then((f) => { if (!f.length) inflight = undefined; }, () => { inflight = undefined; });
  return inflight;
}

export async function uploadFont(file: File): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  const res = await api<{ family: string }>('/api/fonts', { name: file.name, content: btoa(bin) });
  loaded = new Set([...loaded].filter((f) => f !== file.name));
  await loadServerFonts(true);
  useStore.getState().toast(`Font “${res.family}” added`, 'success');
  return res.family;
}
