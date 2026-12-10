/**
 * Declarative contributions (Phase 1): data-only plugin content that never executes code and
 * never changes how a saved label renders or prints — stock presets, label templates, UI
 * translations and themes. Validated here so server, CLI and tests share one definition.
 *
 * (Symbols and GS1 AIs are data too, but they change rendering/encoding of saved documents,
 * so they arrive with the Phase 2 registries, `doc.requires` and preload.)
 */
import { isSafeRelativePath, qualify, type PluginManifest } from './manifest.js';

export interface PluginStockPreset {
  id: string;
  group: 'Thermal roll' | 'Sheet' | 'Tag';
  label: string;
  width: number;
  height: number;
  columns?: number;
  rows?: number;
  gap?: { horizontal: number; vertical: number };
  margin?: { top: number; right: number; bottom: number; left: number };
}

/** A label template: a whole `openlabel/1` document, inline or in a JSON file inside the plugin. */
export interface PluginTemplate { id: string; name: string; description?: string; file?: string; document?: unknown }

/** UI translations keyed by the English text; a new `lang` adds a language to the picker. */
export interface PluginPhrases { id: string; lang: string; label?: string; strings: Record<string, string> }

export interface PluginTheme { id: string; label: string; base: 'light' | 'dark'; colors: Record<string, string> }

/** CSS custom properties a theme may set (the designer's design tokens). */
export const THEME_TOKENS = [
  '--bg', '--surface', '--surface-2', '--surface-3', '--border', '--border-strong', '--text', '--text-2', '--muted',
  '--accent', '--accent-2', '--accent-soft', '--accent-text', '--accent-ring', '--danger', '--success', '--warn',
  '--canvas', '--canvas-dot',
] as const;

/** Plain colour values only: no url(), var(), expressions or anything that could load or inject. */
const COLOR_RE = /^(#[0-9a-fA-F]{3,4}|#[0-9a-fA-F]{6}|#[0-9a-fA-F]{8}|(rgb|rgba|hsl|hsla)\(\s*[-\d.%\s,/]+\)|transparent)$/;
const LANG_RE = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/;
const GROUPS = ['Thermal roll', 'Sheet', 'Tag'] as const;
/** Same ceiling as the document validator (MAX_DIMENSION_MM in core). */
const MAX_MM = 2000;
const MAX_STRINGS = 5000;

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const num = (v: unknown, min: number, max: number) => typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max;
const str = (v: unknown, max: number) => typeof v === 'string' && v.trim().length > 0 && v.length <= max;

function stockErrors(s: Record<string, unknown>, where: string): string[] {
  const e: string[] = [];
  if (!str(s.label, 80)) e.push(`${where}.label is required (at most 80 characters)`);
  if (!GROUPS.includes(s.group as never)) e.push(`${where}.group must be one of ${GROUPS.join(', ')}`);
  if (!num(s.width, 1, MAX_MM) || !num(s.height, 1, MAX_MM)) e.push(`${where}.width/height must be millimetres between 1 and ${MAX_MM}`);
  for (const k of ['columns', 'rows'] as const) if (s[k] !== undefined && !(Number.isInteger(s[k]) && num(s[k], 1, 100))) e.push(`${where}.${k} must be a whole number from 1 to 100`);
  if (s.gap !== undefined && !(isObj(s.gap) && num(s.gap.horizontal, 0, MAX_MM) && num(s.gap.vertical, 0, MAX_MM))) e.push(`${where}.gap needs horizontal and vertical millimetres`);
  if (s.margin !== undefined) {
    const m = s.margin;
    if (!(isObj(m) && ['top', 'right', 'bottom', 'left'].every((k) => num(m[k], 0, MAX_MM)))) e.push(`${where}.margin needs top/right/bottom/left millimetres`);
    else if (num(s.width, 1, MAX_MM) && num(s.height, 1, MAX_MM) && (s.columns ?? 1) === 1 && (s.rows ?? 1) === 1
      && ((m.left as number) + (m.right as number) >= (s.width as number) || (m.top as number) + (m.bottom as number) >= (s.height as number))) {
      e.push(`${where}.margin leaves no design area on a single-label page`);
    }
  }
  return e;
}

function templateErrors(t: Record<string, unknown>, where: string): string[] {
  const e: string[] = [];
  if (!str(t.name, 100)) e.push(`${where}.name is required`);
  if (t.description !== undefined && !str(t.description, 300)) e.push(`${where}.description must be a short string`);
  const hasFile = t.file !== undefined, hasDoc = t.document !== undefined;
  if (hasFile === hasDoc) e.push(`${where} needs exactly one of file (a .json path in the plugin) or document (inline)`);
  if (hasFile && !isSafeRelativePath(t.file, ['.json'])) e.push(`${where}.file must be a relative .json path inside the plugin`);
  if (hasDoc && !isObj(t.document)) e.push(`${where}.document must be a label document object`);
  return e;
}

function phraseErrors(p: Record<string, unknown>, where: string): string[] {
  const e: string[] = [];
  if (typeof p.lang !== 'string' || !LANG_RE.test(p.lang)) e.push(`${where}.lang must be a language code such as "de" or "pt-BR"`);
  if (p.label !== undefined && !str(p.label, 40)) e.push(`${where}.label must be a short language name`);
  if (!isObj(p.strings)) e.push(`${where}.strings must map English text to translations`);
  else {
    const entries = Object.entries(p.strings);
    if (entries.length > MAX_STRINGS) e.push(`${where}.strings has more than ${MAX_STRINGS} entries`);
    if (!entries.every(([k, v]) => k.length <= 500 && typeof v === 'string' && v.length <= 1000)) e.push(`${where}.strings values must be strings (at most 1000 characters)`);
  }
  return e;
}

function themeErrors(t: Record<string, unknown>, where: string): string[] {
  const e: string[] = [];
  if (!str(t.label, 60)) e.push(`${where}.label is required`);
  if (t.base !== 'light' && t.base !== 'dark') e.push(`${where}.base must be light or dark`);
  if (!isObj(t.colors) || !Object.keys(t.colors).length) e.push(`${where}.colors must set at least one design token`);
  else {
    for (const [k, v] of Object.entries(t.colors)) {
      if (!(THEME_TOKENS as readonly string[]).includes(k)) e.push(`${where}.colors: "${k}" is not a theme token`);
      else if (typeof v !== 'string' || v.length > 60 || !COLOR_RE.test(v.trim())) e.push(`${where}.colors.${k} must be a colour (#hex, rgb(), hsl())`);
    }
  }
  return e;
}

const CHECKS = { stockPresets: stockErrors, templates: templateErrors, phrases: phraseErrors, themes: themeErrors } as const;
export type DeclarativePoint = keyof typeof CHECKS;
export const DECLARATIVE_POINTS = Object.keys(CHECKS) as DeclarativePoint[];

/** Shape errors for every declarative contribution in a (structurally valid) manifest. */
export function declarativeErrors(manifest: PluginManifest): string[] {
  const out: string[] = [];
  const c = (manifest.contributes ?? {}) as Record<string, Record<string, unknown>[] | undefined>;
  for (const point of DECLARATIVE_POINTS) {
    for (const [i, item] of (c[point] ?? []).entries()) out.push(...CHECKS[point](item, `contributes.${point}[${i}]`));
  }
  return out;
}

/** What a loaded plugin contributes, with ids qualified as `<pluginId>:<id>`. */
export interface DeclarativeContributions {
  stockPresets: (PluginStockPreset & { pluginId: string })[];
  templates: { id: string; name: string; description: string; pluginId: string }[];
  phrases: (PluginPhrases & { pluginId: string })[];
  themes: (PluginTheme & { pluginId: string })[];
}

export const emptyContributions = (): DeclarativeContributions => ({ stockPresets: [], templates: [], phrases: [], themes: [] });

/** Collect (already validated) declarative contributions of one plugin, qualifying ids. */
export function collectDeclarative(manifest: PluginManifest, into: DeclarativeContributions = emptyContributions()): DeclarativeContributions {
  const c = (manifest.contributes ?? {}) as Record<string, Record<string, unknown>[] | undefined>;
  const q = (id: unknown) => qualify(manifest.id, String(id));
  for (const s of (c.stockPresets ?? []) as unknown as PluginStockPreset[]) into.stockPresets.push({ ...s, id: q(s.id), pluginId: manifest.id });
  for (const t of (c.templates ?? []) as unknown as PluginTemplate[]) {
    into.templates.push({ id: `plugin:${q(t.id)}`, name: t.name, description: t.description ?? `From ${manifest.displayName}`, pluginId: manifest.id });
  }
  for (const p of (c.phrases ?? []) as unknown as PluginPhrases[]) into.phrases.push({ ...p, id: q(p.id), pluginId: manifest.id });
  for (const t of (c.themes ?? []) as unknown as PluginTheme[]) into.themes.push({ ...t, id: q(t.id), pluginId: manifest.id, colors: Object.fromEntries(Object.entries(t.colors).map(([k, v]) => [k, v.trim()])) });
  return into;
}

/** Human summary of what a manifest contributes, for the Plugins dialog. */
export function contributionSummary(manifest: PluginManifest): string[] {
  const names: Record<string, [string, string]> = {
    stockPresets: ['stock preset', 'stock presets'], templates: ['template', 'templates'], phrases: ['translation', 'translations'],
    themes: ['theme', 'themes'],
  };
  return Object.entries(manifest.contributes ?? {})
    .filter(([, l]) => Array.isArray(l) && l.length)
    .map(([k, l]) => { const n = (l as unknown[]).length; const [one, many] = names[k] ?? [k, k]; return `${n} ${n === 1 ? one : many}`; });
}
