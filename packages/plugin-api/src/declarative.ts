/**
 * Data contributions: plugin content described in plugin.json, validated here so server, CLI,
 * browser and tests share one definition.
 *
 *  - Stock presets, templates, UI translations and themes never change how a saved label
 *    renders or prints.
 *  - Symbols and GS1 AIs do (Phase 2): documents using them record the plugin in
 *    `doc.requires`, and runtimes register them in the core registries.
 *  - Object types are declared here (tool, size, inspector schema, per-language printing) and
 *    get their renderer from the plugin's `main.core` code.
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

/** SVG path data only (commands, numbers, separators): no markup, no url(), nothing executable. */
const PATH_RE = /^[MmLlHhVvCcSsQqTtAaZz0-9eE.,\s+-]+$/;
const isPath = (v: unknown, max = 8000) => typeof v === 'string' && v.trim().length > 0 && v.length <= max && PATH_RE.test(v);

/** A plugin symbol: SVG path data on a 24×24 grid, like the built-in library. Id becomes `<pluginId>:<id>`. */
export interface PluginSymbol { id: string; label: string; d: string; solid?: boolean }

/** A GS1 Application Identifier the built-in table does not have. */
export interface PluginGs1Ai { id: string; ai: string; name: string; length?: number; max?: number; numeric?: boolean }

export type PluginPropertyType = 'string' | 'number' | 'integer' | 'boolean';
export interface PluginProperty {
  type: PluginPropertyType; label?: string; description?: string; default?: string | number | boolean;
  enum?: (string | number)[]; minimum?: number; maximum?: number; maxLength?: number; format?: 'color' | 'multiline';
}
/** Printer languages a plugin object can declare output for. */
export const PRINT_LANGUAGES = ['zpl', 'epl', 'tspl', 'tspl2'] as const;
/**
 * A custom object type (needs `main.core`, which registers its renderer). Everything the
 * designer shows before the code loads — tool, default size, inspector fields — is declared here.
 */
/** A browser print transport the plugin provides (its `main.core` code registers the handler). */
export interface PluginTransport { id: string; label: string }

export interface PluginObjectType {
  id: string; label: string; icon?: string; width: number; height: number;
  properties?: Record<string, PluginProperty>;
  print?: Partial<Record<(typeof PRINT_LANGUAGES)[number], 'native' | 'bitmap' | 'refuse'>>;
}

/** Properties every object has; a plugin property must not shadow them. */
const RESERVED_PROPS = new Set(['id', 'type', 'name', 'x', 'y', 'width', 'height', 'unit', 'rotation', 'visible', 'locked', 'layer', 'side', 'hideIfEmpty', 'invert', 'conditions', 'rules']);
const PROP_RE = /^[a-zA-Z][a-zA-Z0-9_]{0,39}$/;

function transportErrors(tr: Record<string, unknown>, where: string): string[] {
  const e: string[] = [];
  if (!str(tr.label, 40)) e.push(`${where}.label is required (at most 40 characters)`);
  return e;
}

function symbolErrors(s: Record<string, unknown>, where: string): string[] {
  const e: string[] = [];
  if (!str(s.label, 60)) e.push(`${where}.label is required`);
  if (!isPath(s.d)) e.push(`${where}.d must be SVG path data (commands and numbers only, on a 24×24 grid)`);
  if (s.solid !== undefined && typeof s.solid !== 'boolean') e.push(`${where}.solid must be true or false`);
  return e;
}

function gs1AiErrors(a: Record<string, unknown>, where: string): string[] {
  const e: string[] = [];
  if (typeof a.ai !== 'string' || !/^\d{2,4}$/.test(a.ai)) e.push(`${where}.ai must be a GS1 application identifier of 2 to 4 digits`);
  if (!str(a.name, 80)) e.push(`${where}.name is required`);
  for (const k of ['length', 'max'] as const) if (a[k] !== undefined && !(Number.isInteger(a[k]) && num(a[k], 1, 90))) e.push(`${where}.${k} must be a whole number from 1 to 90`);
  if (a.length !== undefined && a.max !== undefined) e.push(`${where} takes length (fixed) or max (variable), not both`);
  if (a.numeric !== undefined && typeof a.numeric !== 'boolean') e.push(`${where}.numeric must be true or false`);
  return e;
}

function propertyErrors(p: unknown, where: string): string[] {
  if (!isObj(p)) return [`${where} must be an object`];
  const e: string[] = [];
  const types = ['string', 'number', 'integer', 'boolean'];
  if (!types.includes(p.type as string)) { e.push(`${where}.type must be one of ${types.join(', ')}`); return e; }
  const fits = (v: unknown) => p.type === 'boolean' ? typeof v === 'boolean' : p.type === 'string' ? typeof v === 'string' : typeof v === 'number' && Number.isFinite(v) && (p.type !== 'integer' || Number.isInteger(v));
  if (p.label !== undefined && !str(p.label, 60)) e.push(`${where}.label must be a short string`);
  if (p.description !== undefined && !str(p.description, 300)) e.push(`${where}.description must be a short string`);
  if (p.default !== undefined && !fits(p.default)) e.push(`${where}.default must be a ${p.type}`);
  if (p.enum !== undefined && !(Array.isArray(p.enum) && p.enum.length > 0 && p.enum.length <= 100 && p.enum.every(fits))) e.push(`${where}.enum must list ${p.type} values`);
  // The default must itself satisfy the declared constraints (same rule as configuration properties).
  if (p.default !== undefined && fits(p.default)) {
    if (Array.isArray(p.enum) && !(p.enum as unknown[]).includes(p.default)) e.push(`${where}.default is not one of its enum values`);
    if (typeof p.default === 'number' && typeof p.minimum === 'number' && p.default < p.minimum) e.push(`${where}.default is below minimum ${p.minimum}`);
    if (typeof p.default === 'number' && typeof p.maximum === 'number' && p.default > p.maximum) e.push(`${where}.default is above maximum ${p.maximum}`);
    if (typeof p.default === 'string' && Number.isInteger(p.maxLength) && p.default.length > (p.maxLength as number)) e.push(`${where}.default is longer than maxLength ${p.maxLength}`);
  }
  for (const k of ['minimum', 'maximum'] as const) if (p[k] !== undefined && !(typeof p[k] === 'number' && Number.isFinite(p[k]))) e.push(`${where}.${k} must be a number`);
  if (p.maxLength !== undefined && !(Number.isInteger(p.maxLength) && num(p.maxLength, 1, 100000))) e.push(`${where}.maxLength must be a positive whole number`);
  if (p.format !== undefined && !(p.type === 'string' && (p.format === 'color' || p.format === 'multiline'))) e.push(`${where}.format must be color or multiline (string properties only)`);
  return e;
}

function objectTypeErrors(o: Record<string, unknown>, where: string): string[] {
  const e: string[] = [];
  if (!str(o.label, 40)) e.push(`${where}.label is required (at most 40 characters)`);
  if (o.icon !== undefined && !isPath(o.icon, 4000)) e.push(`${where}.icon must be SVG path data on a 24×24 grid`);
  if (!num(o.width, 0.5, MAX_MM) || !num(o.height, 0.5, MAX_MM)) e.push(`${where}.width/height (default size, mm) must be between 0.5 and ${MAX_MM}`);
  if (o.properties !== undefined) {
    if (!isObj(o.properties)) e.push(`${where}.properties must map property names to schemas`);
    else {
      const entries = Object.entries(o.properties);
      if (entries.length > 50) e.push(`${where}.properties has more than 50 entries`);
      for (const [k, p] of entries) {
        if (!PROP_RE.test(k)) e.push(`${where}.properties: "${k}" is not a valid property name`);
        else if (RESERVED_PROPS.has(k)) e.push(`${where}.properties: "${k}" is a built-in object property`);
        e.push(...propertyErrors(p, `${where}.properties.${k}`));
      }
    }
  }
  if (o.print !== undefined && isObj(o.print)) {
    for (const k of Object.keys(o.print)) if (!(PRINT_LANGUAGES as readonly string[]).includes(k)) e.push(`${where}.print: "${k}" is not a printer language (${PRINT_LANGUAGES.join(', ')})`);
  }
  return e;
}

const CHECKS = {
  stockPresets: stockErrors, templates: templateErrors, phrases: phraseErrors, themes: themeErrors,
  symbols: symbolErrors, gs1Ais: gs1AiErrors, objectTypes: objectTypeErrors, printTransports: transportErrors,
} as const;
export type DeclarativePoint = keyof typeof CHECKS;
export const DECLARATIVE_POINTS = Object.keys(CHECKS) as DeclarativePoint[];

/** Shape errors for every declarative contribution in a (structurally valid) manifest. */
export function declarativeErrors(manifest: PluginManifest): string[] {
  const out: string[] = [];
  const c = (manifest.contributes ?? {}) as Record<string, Record<string, unknown>[] | undefined>;
  for (const point of DECLARATIVE_POINTS) {
    for (const [i, item] of (c[point] ?? []).entries()) out.push(...CHECKS[point](item, `contributes.${point}[${i}]`));
  }
  // One plugin must not define an AI twice (it would be ambiguous which length applies).
  const ais = ((c.gs1Ais ?? []) as { ai?: unknown }[]).map((a) => a.ai);
  for (const ai of new Set(ais.filter((a, i) => ais.indexOf(a) !== i))) out.push(`contributes.gs1Ais: AI (${String(ai)}) is defined more than once`);
  return out;
}

/** What a loaded plugin contributes, with ids qualified as `<pluginId>:<id>`. */
export interface DeclarativeContributions {
  stockPresets: (PluginStockPreset & { pluginId: string })[];
  templates: { id: string; name: string; description: string; pluginId: string }[];
  phrases: (PluginPhrases & { pluginId: string })[];
  themes: (PluginTheme & { pluginId: string })[];
  /** Symbols with qualified ids. */
  symbols: (PluginSymbol & { pluginId: string; pluginVersion: string })[];
  gs1Ais: (PluginGs1Ai & { pluginId: string; pluginVersion: string })[];
  /** Object types with qualified `type` (`<pluginId>:<id>`); their renderers come from the plugin's core entry. */
  objectTypes: (Omit<PluginObjectType, 'id'> & { type: string; pluginId: string; pluginVersion: string; pluginName: string; properties: Record<string, PluginProperty>; print: NonNullable<PluginObjectType['print']> })[];
  /** Print transports with qualified ids; the handler itself is registered by the plugin's code. */
  printTransports: (PluginTransport & { pluginId: string; pluginVersion: string })[];
  /** Core code entries the browser loads on demand (filled in by the server with a URL). */
  coreModules: { pluginId: string; version: string; name: string; url: string }[];
}

export const emptyContributions = (): DeclarativeContributions => ({ stockPresets: [], templates: [], phrases: [], themes: [], symbols: [], gs1Ais: [], objectTypes: [], printTransports: [], coreModules: [] });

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
  const pv = { pluginId: manifest.id, pluginVersion: manifest.version };
  for (const s of (c.symbols ?? []) as unknown as PluginSymbol[]) into.symbols.push({ id: q(s.id), label: s.label, d: s.d, ...(s.solid ? { solid: true } : {}), ...pv });
  for (const a of (c.gs1Ais ?? []) as unknown as PluginGs1Ai[]) into.gs1Ais.push({ ...a, ...pv });
  for (const tr of (c.printTransports ?? []) as unknown as PluginTransport[]) into.printTransports.push({ id: q(tr.id), label: tr.label, ...pv });
  for (const o of (c.objectTypes ?? []) as unknown as PluginObjectType[]) {
    into.objectTypes.push({
      type: q(o.id), label: o.label, ...(o.icon ? { icon: o.icon } : {}), width: o.width, height: o.height,
      properties: o.properties ?? {}, print: o.print ?? {}, ...pv, pluginName: manifest.displayName,
    });
  }
  return into;
}

/** Human summary of what a manifest contributes, for the Plugins dialog. */
export function contributionSummary(manifest: PluginManifest): string[] {
  const names: Record<string, [string, string]> = {
    stockPresets: ['stock preset', 'stock presets'], templates: ['template', 'templates'], phrases: ['translation', 'translations'],
    themes: ['theme', 'themes'], symbols: ['symbol', 'symbols'], gs1Ais: ['GS1 AI', 'GS1 AIs'], objectTypes: ['object type', 'object types'], printTransports: ['print transport', 'print transports'],
  };
  return Object.entries(manifest.contributes ?? {})
    .filter(([, l]) => Array.isArray(l) && l.length)
    .map(([k, l]) => { const n = (l as unknown[]).length; const [one, many] = names[k] ?? [k, k]; return `${n} ${n === 1 ? one : many}`; });
}
