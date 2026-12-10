/** Preset polygon shapes (normalised 0..1 points) and a built-in symbol library. */
import type { ShapeKind } from './types.js';
import { onRegistryReset, registryChanged, type Disposable } from './registry.js';

type Pt = [number, number];

function regular(n: number, rotation = -Math.PI / 2): Pt[] {
  return Array.from({ length: n }, (_, i) => {
    const a = rotation + (i * 2 * Math.PI) / n;
    return [0.5 + 0.5 * Math.cos(a), 0.5 + 0.5 * Math.sin(a)] as Pt;
  });
}

function star(points: number, inner: number): Pt[] {
  const out: Pt[] = [];
  for (let i = 0; i < points * 2; i++) {
    const a = -Math.PI / 2 + (i * Math.PI) / points;
    const r = i % 2 === 0 ? 0.5 : 0.5 * inner;
    out.push([0.5 + r * Math.cos(a), 0.5 + r * Math.sin(a)]);
  }
  return out;
}

function heart(): Pt[] {
  const out: Pt[] = [];
  for (let i = 0; i < 48; i++) {
    const t = (i / 48) * 2 * Math.PI;
    const x = 16 * Math.sin(t) ** 3;
    const y = 13 * Math.cos(t) - 5 * Math.cos(2 * t) - 2 * Math.cos(3 * t) - Math.cos(4 * t);
    out.push([0.5 + x / 34, 0.46 - y / 34]);
  }
  return out;
}

export const SHAPE_PRESETS: Partial<Record<ShapeKind, Pt[]>> = {
  diamond: [[0.5, 0], [1, 0.5], [0.5, 1], [0, 0.5]],
  pentagon: regular(5),
  hexagon: regular(6, 0),
  octagon: regular(8, Math.PI / 8),
  star: star(5, 0.4),
  arrow: [[0, 0.3], [0.6, 0.3], [0.6, 0], [1, 0.5], [0.6, 1], [0.6, 0.7], [0, 0.7]],
  chevron: [[0, 0], [0.6, 0], [1, 0.5], [0.6, 1], [0, 1], [0.4, 0.5]],
  cross: [[0.35, 0], [0.65, 0], [0.65, 0.35], [1, 0.35], [1, 0.65], [0.65, 0.65], [0.65, 1], [0.35, 1], [0.35, 0.65], [0, 0.65], [0, 0.35], [0.35, 0.35]],
  parallelogram: [[0.2, 0], [1, 0], [0.8, 1], [0, 1]],
  trapezoid: [[0.2, 0], [0.8, 0], [1, 1], [0, 1]],
  heart: heart(),
};

export const SHAPE_KINDS: ShapeKind[] = [
  'rect', 'ellipse', 'triangle', 'line', 'polygon', 'diamond', 'pentagon', 'hexagon', 'octagon',
  'star', 'arrow', 'chevron', 'cross', 'parallelogram', 'trapezoid', 'heart',
];

export interface SymbolDef {
  id: string;
  label: string;
  /** SVG path data on a 24×24 grid. */
  d: string;
  /** Paint the path solid instead of stroking it. */
  solid?: boolean;
}

const circle = 'M12 3a9 9 0 100 18 9 9 0 000-18z';

export const SYMBOL_LIBRARY: SymbolDef[] = [
  { id: 'warning', label: 'Warning', d: 'M12 3L22 20H2zM12 9v5M12 17h.01' },
  { id: 'exclamation', label: 'Exclamation', d: `${circle}M12 7v6M12 16.5h.01` },
  { id: 'prohibited', label: 'Prohibited', d: `${circle}M5.6 5.6l12.8 12.8` },
  { id: 'no-smoking', label: 'No smoking', d: `${circle}M5.6 5.6l12.8 12.8M6 14h9M17 14h1` },
  { id: 'fire', label: 'Flammable', d: 'M12 3c1 3 5 5 5 10a5 5 0 01-10 0c0-2 1-3 2-4 0 2 1 3 2 3 0-3-1-6 1-9z' },
  { id: 'electric', label: 'Electrical hazard', d: 'M13 2L4 14h7l-1 8 9-12h-7z', solid: true },
  { id: 'corrosive', label: 'Corrosive', d: 'M12 3s6 7 6 11a6 6 0 01-12 0c0-4 6-11 6-11z' },
  { id: 'flask', label: 'Chemical', d: 'M9 3h6M10 3v6L5 19a1 1 0 001 2h12a1 1 0 001-2l-5-10V3M8 15h8' },
  { id: 'temperature', label: 'Temperature', d: 'M10 4a2 2 0 014 0v10a4 4 0 11-4 0zM12 8v8' },
  { id: 'snowflake', label: 'Keep cold', d: 'M12 2v20M4 7l16 10M20 7L4 17M9 3l3 3 3-3M9 21l3-3 3 3' },
  { id: 'fragile', label: 'Fragile', d: 'M7 3h10l-1 7a4 4 0 01-8 0zM12 14v6M8 20h8' },
  { id: 'this-way-up', label: 'This way up', d: 'M8 20V6M4 10l4-4 4 4M16 20V6M12 10l4-4 4 4' },
  { id: 'keep-dry', label: 'Keep dry', d: 'M3 12a9 9 0 0118 0zM12 12v6a2 2 0 01-4 0' },
  { id: 'recycle', label: 'Recycle', d: 'M4 12a8 8 0 0113.7-5.6M20 4v4h-4M20 12a8 8 0 01-13.7 5.6M4 20v-4h4' },
  { id: 'weee', label: 'WEEE bin', d: 'M7 6h10l-1 14H8zM5 6h14M10 3h4v3M4 4l16 16' },
  { id: 'box', label: 'Package', d: 'M3 8l9-5 9 5v9l-9 5-9-5zM3 8l9 5 9-5M12 13v9' },
  { id: 'eye-protection', label: 'Eye protection', d: 'M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12zM12 9a3 3 0 100 6 3 3 0 000-6z' },
  { id: 'check', label: 'Check', d: 'M4 12l5 5 11-11' },
  { id: 'cross-x', label: 'Cross', d: 'M5 5l14 14M19 5L5 19' },
  { id: 'arrow-up', label: 'Arrow up', d: 'M12 20V4M5 11l7-7 7 7' },
  { id: 'arrow-down', label: 'Arrow down', d: 'M12 4v16M5 13l7 7 7-7' },
  { id: 'arrow-left', label: 'Arrow left', d: 'M20 12H4M11 5l-7 7 7 7' },
  { id: 'arrow-right', label: 'Arrow right', d: 'M4 12h16M13 5l7 7-7 7' },
  { id: 'phone', label: 'Phone', d: 'M6 3h12v18H6zM10 18h4' },
  { id: 'mail', label: 'Mail', d: 'M3 6h18v12H3zM3 7l9 6 9-6' },
  { id: 'globe', label: 'Globe', d: `${circle}M3 12h18M12 3c3 3 3 15 0 18M12 3c-3 3-3 15 0 18` },
];

const BY_ID = new Map(SYMBOL_LIBRARY.map((s) => [s.id, s]));
const pluginSymbols = new Map<string, SymbolDef & { pluginId: string }>();
onRegistryReset(() => pluginSymbols.clear());

/** A built-in symbol, or a plugin symbol by its qualified id (`<pluginId>:<id>`). */
export const getSymbol = (id: string): SymbolDef | undefined => BY_ID.get(id) ?? pluginSymbols.get(id);
/** Built-in symbols followed by those contributed by loaded plugins. */
export const listSymbols = (): (SymbolDef & { pluginId?: string })[] => [...SYMBOL_LIBRARY, ...pluginSymbols.values()];

/** Register a plugin's symbols (ids are qualified here). Disposing removes them. */
export function registerSymbols(pluginId: string, defs: SymbolDef[]): Disposable {
  const entries: (SymbolDef & { pluginId: string })[] = [];
  for (const d of defs) {
    const id = `${pluginId}:${d.id}`;
    const owner = pluginSymbols.get(id);
    if (owner && owner.pluginId !== pluginId) throw new Error(`Symbol "${id}" is already registered by ${owner.pluginId}`);
    const entry = { id, label: d.label, d: d.d, ...(d.solid ? { solid: true } : {}), pluginId };
    pluginSymbols.set(id, entry);
    entries.push(entry);
  }
  registryChanged();
  let done = false;
  return {
    dispose: () => {
      if (done) return;
      done = true;
      // Identity-scoped: disposing an older registration must not delete a newer one.
      for (const e of entries) if (pluginSymbols.get(e.id) === e) pluginSymbols.delete(e.id);
      registryChanged();
    },
  };
}
