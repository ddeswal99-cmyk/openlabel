/**
 * Plugin registries shared by every runtime that renders or prints (server, CLI, browser).
 *
 * Rendering is synchronous, so plugins are never loaded from inside a render: callers run
 * `ensurePluginsFor(doc)` first (an async preload through the runtime's loader) and render code
 * only reads what is already registered. Anything still missing draws as a placeholder in the
 * designer and is refused at print with the plugin's name — never dropped silently.
 *
 * Ids contributed by plugins are qualified `<pluginId>:<localId>` (plugin ids are
 * `publisher.name`, so the plugin is everything before the first colon). That lets a document
 * name the plugin it needs even on an install that has never seen it.
 */
import { isValidRange, satisfies } from '@openlabel/plugin-api';
import type { LabelDocument, LabelObject } from './types.js';

export interface Disposable { dispose(): void }

export type PrinterLanguage = 'zpl' | 'epl' | 'tspl' | 'tspl2';
/** How a plugin object prints in a printer language: rasterised, or refused (the default). */
export type PrintMode = 'native' | 'bitmap' | 'refuse';

/** JSON-schema subset describing one property of a plugin object (drives validation and the inspector). */
export interface PropertySchema {
  type: 'string' | 'number' | 'integer' | 'boolean';
  label?: string;
  description?: string;
  default?: string | number | boolean;
  enum?: (string | number)[];
  minimum?: number;
  maximum?: number;
  maxLength?: number;
  /** Inspector hint: a colour picker or a multi-line text box. */
  format?: 'color' | 'multiline';
}

/** What a plugin renderer gets: the object's box in output pixels and helpers bound to this render. */
export interface ObjectRenderEnv {
  /** The object's box in output pixels (before rotation, which the host applies). */
  box: { x: number; y: number; w: number; h: number };
  dpi: number;
  /** Millimetres → output pixels. */
  mm(v: number): number;
  /** Points → output pixels. */
  pt(v: number): number;
  /** Resolve `{field}` placeholders against the current record. */
  text(value: unknown): string;
  /** A colour with the label/object invert applied (white-on-black). */
  ink(color?: string, fallback?: string): string;
  /** Escape text for SVG/XML. */
  esc(value: unknown): string;
  /** Round a number for SVG attributes. */
  num(n: number): string;
}

/** The code half of an object type, registered by the plugin's core entry. */
export interface ObjectTypeRenderer {
  /** SVG markup for the object (drawn inside the host's rotation group). Must be synchronous and pure. */
  render(o: LabelObject & Record<string, unknown>, env: ObjectRenderEnv): string;
  /** Extra validation beyond the property schema; return human-readable problems. */
  validate?(o: Record<string, unknown>): string[];
}

/** The declared half (from plugin.json), known before any plugin code runs. */
export interface ObjectTypeDescriptor {
  /** Qualified `<pluginId>:<localId>`. */
  type: string;
  pluginId: string;
  pluginVersion: string;
  /** Plugin display name, for messages. */
  pluginName: string;
  label: string;
  /** Tool icon: SVG path data on a 24×24 grid. */
  icon?: string;
  /** Default size of a new object, mm. */
  width: number;
  height: number;
  properties: Record<string, PropertySchema>;
  print: Partial<Record<PrinterLanguage, PrintMode>>;
}

export interface RegisteredObjectType extends ObjectTypeDescriptor { renderer?: ObjectTypeRenderer }

export const BUILTIN_OBJECT_TYPES = ['text', 'barcode', 'shape', 'image', 'table', 'symbol'] as const;
const BUILTIN = new Set<string>(BUILTIN_OBJECT_TYPES);

const objectTypes = new Map<string, RegisteredObjectType>();
const loaded = new Map<string, { version: string; name: string }>();
const listeners = new Set<() => void>();
let version = 0;

const toDisposable = (fn: () => void): Disposable => {
  let done = false;
  return { dispose: () => { if (!done) { done = true; fn(); } } };
};

/** Bumped on every registry change (cache keys, canvas re-render). */
export const registryVersion = (): number => version;
/** Notify `fn` after any registry change (a plugin loaded or unloaded). */
export function onRegistryChange(fn: () => void): Disposable {
  listeners.add(fn);
  return toDisposable(() => listeners.delete(fn));
}
/** @internal Called by the registries (objects, symbols, GS1 AIs) after a change. */
export function registryChanged(): void {
  version++;
  for (const fn of [...listeners]) { try { fn(); } catch { /* a listener must not break registration */ } }
}

/** The plugin that owns a qualified id (`acme.seal:seal` → `acme.seal`), or undefined for built-ins. */
export function pluginIdOf(qualifiedId: unknown): string | undefined {
  if (typeof qualifiedId !== 'string') return undefined;
  const i = qualifiedId.indexOf(':');
  if (i <= 0) return undefined;
  const id = qualifiedId.slice(0, i);
  return /^[a-z0-9][a-z0-9-]*(\.[a-z0-9][a-z0-9-]*)+$/.test(id) ? id : undefined;
}

// ------------------------------------------------------------------ loaded plugins ----------

/** Record that a plugin's core contributions are registered in this runtime. */
export function markPluginLoaded(id: string, pluginVersion: string, name = id): Disposable {
  const entry = { version: pluginVersion, name };
  loaded.set(id, entry);
  registryChanged();
  // Identity-scoped: disposing an older registration must not unload a newer one.
  return toDisposable(() => { if (loaded.get(id) === entry) { loaded.delete(id); registryChanged(); } });
}
export const loadedPluginVersion = (id: string): string | undefined => loaded.get(id)?.version;
export const loadedPlugins = (): { id: string; version: string; name: string }[] =>
  [...loaded].map(([id, p]) => ({ id, ...p })).sort((a, b) => a.id.localeCompare(b.id));

// ------------------------------------------------------------------ object types ----------

/** Declare a plugin object type (from its manifest). The renderer arrives when the plugin's code activates. */
export function defineObjectType(desc: ObjectTypeDescriptor): Disposable {
  if (BUILTIN.has(desc.type) || !pluginIdOf(desc.type)) throw new Error(`Object type "${desc.type}" must be qualified as <pluginId>:<id>`);
  const existing = objectTypes.get(desc.type);
  if (existing && existing.pluginId !== desc.pluginId) throw new Error(`Object type "${desc.type}" is already defined by ${existing.pluginId}`);
  const entry: RegisteredObjectType = { ...desc, renderer: existing?.renderer };
  objectTypes.set(desc.type, entry);
  registryChanged();
  return toDisposable(() => { if (objectTypes.get(desc.type) === entry) { objectTypes.delete(desc.type); registryChanged(); } });
}

/** Attach the renderer for a declared object type (called through the plugin's `ctx.objectTypes.register`). */
export function setObjectTypeRenderer(type: string, renderer: ObjectTypeRenderer): Disposable {
  const entry = objectTypes.get(type);
  if (!entry) throw new Error(`Object type "${type}" is not declared in plugin.json (contributes.objectTypes)`);
  if (typeof renderer?.render !== 'function') throw new Error(`Object type "${type}" needs a render(object, env) function`);
  entry.renderer = renderer;
  registryChanged();
  // Act on the LIVE entry for this type (redefining the type carries the renderer onto a
  // new entry object; disposing via the captured one would leak it there).
  return toDisposable(() => {
    const cur = objectTypes.get(type);
    if (cur && cur.renderer === renderer) { cur.renderer = undefined; registryChanged(); }
  });
}

export const getObjectType = (type: string): RegisteredObjectType | undefined => objectTypes.get(type);
export const listObjectTypes = (): RegisteredObjectType[] => [...objectTypes.values()].sort((a, b) => a.type.localeCompare(b.type));
export const isBuiltinObjectType = (type: string): boolean => BUILTIN.has(type);
/** A type this runtime can draw right now: built-in, or a plugin type whose code is loaded. */
export const isKnownObjectType = (type: string): boolean => BUILTIN.has(type) || !!objectTypes.get(type)?.renderer;

/** Problems with a plugin object's own properties, per its declared schema and validator. */
export function pluginObjectErrors(o: Record<string, unknown>): string[] {
  const t = objectTypes.get(String(o.type));
  if (!t) return [];
  const out: string[] = [];
  for (const [key, p] of Object.entries(t.properties)) {
    const v = o[key];
    if (v === undefined) continue;
    const name = p.label ?? key;
    if (p.type === 'boolean') { if (typeof v !== 'boolean') out.push(`${name} must be true or false`); continue; }
    if (p.type === 'string') {
      if (typeof v !== 'string') { out.push(`${name} must be text`); continue; }
      if (p.maxLength !== undefined && v.length > p.maxLength) out.push(`${name} must be at most ${p.maxLength} characters`);
    } else {
      if (typeof v !== 'number' || !Number.isFinite(v)) { out.push(`${name} must be a number`); continue; }
      if (p.type === 'integer' && !Number.isInteger(v)) out.push(`${name} must be a whole number`);
      if (p.minimum !== undefined && v < p.minimum) out.push(`${name} must be at least ${p.minimum}`);
      if (p.maximum !== undefined && v > p.maximum) out.push(`${name} must be at most ${p.maximum}`);
    }
    if (p.enum && !p.enum.includes(v as string | number)) out.push(`${name} must be one of ${p.enum.join(', ')}`);
  }
  if (t.renderer?.validate) {
    try { out.push(...t.renderer.validate(o)); } catch (e) { out.push(`${t.label} validation failed (${(e as Error).message})`); }
  }
  return out;
}

/** Initial properties of a new plugin object: the schema defaults. */
export function objectTypeDefaults(type: string): Record<string, unknown> {
  const t = objectTypes.get(type);
  return t ? Object.fromEntries(Object.entries(t.properties).filter(([, p]) => p.default !== undefined).map(([k, p]) => [k, p.default])) : {};
}

// ------------------------------------------------------------------ documents ----------

const STRING_PLUGIN_REFS = (o: Record<string, unknown>): string[] => {
  const out: string[] = [];
  const t = pluginIdOf(o.type);
  if (t) out.push(t);
  if (o.type === 'symbol') { const s = pluginIdOf(o.symbol); if (s) out.push(s); }
  return out;
};

type Gs1Owner = (ai: string) => string | undefined;
let gs1Owner: Gs1Owner = () => undefined;
/** @internal gs1.ts reports which plugin owns an AI (avoids an import cycle). */
export const setGs1OwnerLookup = (fn: Gs1Owner): void => { gs1Owner = fn; };
/** The plugin owning a GS1 AI in this runtime, if any registration knows it. */
export const gs1PluginOwner = (ai: string): string | undefined => gs1Owner(ai);

function allObjects(doc: LabelDocument): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  const add = (list: unknown) => {
    if (!Array.isArray(list)) return;
    for (const o of list) {
      if (!o || typeof o !== 'object') continue;
      out.push(o as Record<string, unknown>);
      // A rule may switch the type or symbol: what it can produce is needed too.
      for (const r of (Array.isArray((o as { rules?: unknown }).rules) ? (o as { rules: { set?: unknown }[] }).rules : [])) {
        if (r && r.set && typeof r.set === 'object') out.push({ ...(o as object), ...(r.set as object) } as Record<string, unknown>);
      }
    }
  };
  add(doc.objects);
  for (const t of Array.isArray(doc.templates) ? doc.templates : []) add(t?.objects);
  return out;
}

/** Plugins a document uses, as far as this runtime can tell (qualified ids, plugin-owned GS1 AIs, extensions). */
export function referencedPlugins(doc: LabelDocument): Set<string> {
  const ids = new Set<string>();
  for (const o of allObjects(doc)) {
    for (const id of STRING_PLUGIN_REFS(o)) ids.add(id);
    if (o.type === 'barcode' && typeof o.data === 'string') {
      for (const m of o.data.matchAll(/\((\d{2,4})\)/g)) { const p = gs1Owner(m[1]!); if (p) ids.add(p); }
    }
  }
  for (const id of Object.keys(doc.extensions ?? {})) if (pluginIdOf(`${id}:x`)) ids.add(id);
  return ids;
}

/**
 * `doc.requires` kept in step with the content: a plugin that is loaded and used gets
 * `^<loaded version>`; a used plugin that is not loaded here keeps its recorded range; a loaded
 * plugin no longer used is dropped. Entries for plugins that are neither loaded nor visibly
 * referenced stay (they may own GS1 AIs this runtime cannot recognise). Returns the same
 * document object when nothing changes.
 */
export function syncRequires(doc: LabelDocument): LabelDocument {
  const used = referencedPlugins(doc);
  const prev = doc.requires ?? {};
  const next: Record<string, string> = {};
  for (const id of new Set([...used, ...Object.keys(prev)])) {
    const v = loaded.get(id)?.version;
    if (used.has(id)) {
      const kept = prev[id];
      next[id] = v ? (kept && isValidRange(kept) && satisfies(v, kept) ? kept : `^${v}`) : kept ?? '*';
    } else if (!v && prev[id] !== undefined) {
      next[id] = prev[id]!;
    }
  }
  const sorted = Object.fromEntries(Object.entries(next).sort(([a], [b]) => a.localeCompare(b)));
  const same = JSON.stringify(sorted) === JSON.stringify(Object.fromEntries(Object.entries(prev).sort(([a], [b]) => a.localeCompare(b))));
  if (same) return doc;
  const out = { ...doc };
  if (Object.keys(sorted).length) out.requires = sorted; else delete out.requires;
  return out;
}

export interface MissingPlugin { id: string; range?: string; loadedVersion?: string; reason: string }

/** Plugins the document needs that this runtime does not have (or has in an incompatible version). */
export function missingPlugins(doc: LabelDocument): MissingPlugin[] {
  const need = new Map<string, string | undefined>();
  for (const id of referencedPlugins(doc)) need.set(id, doc.requires?.[id]);
  for (const [id, range] of Object.entries(doc.requires ?? {})) need.set(id, range);
  const out: MissingPlugin[] = [];
  for (const [id, range] of [...need].sort(([a], [b]) => a.localeCompare(b))) {
    const v = loaded.get(id)?.version;
    const want = range && range !== '*' ? ` ${range}` : '';
    if (!v) out.push({ id, range, reason: `needs plugin ${id}${want}, which is not installed or enabled` });
    else if (range && range !== '*' && isValidRange(range) && !satisfies(v, range)) out.push({ id, range, loadedVersion: v, reason: `needs plugin ${id}${want}, but ${v} is installed` });
  }
  return out;
}

type PluginLoader = (ids: string[]) => Promise<void>;
let loader: PluginLoader | undefined;
/** The runtime's way to load plugins on demand (browser: import their core entries). */
export function setPluginLoader(fn: PluginLoader | undefined): void { loader = fn; }

/**
 * Async preload before any render/print/export: loads the plugins `doc` needs through the
 * runtime's loader (a no-op where everything loads at startup). Resolves with what is still
 * missing; render code then draws placeholders and printing refuses those objects.
 */
const loadingPlugins = new Map<string, Promise<void>>();

export async function ensurePluginsFor(doc: LabelDocument): Promise<MissingPlugin[]> {
  let missing = missingPlugins(doc);
  const wanted = missing.filter((m) => !m.loadedVersion).map((m) => m.id);
  if (wanted.length && loader) {
    // Concurrent callers (overlapping renders/exports) share one load per plugin.
    const jobs = wanted.map((id) => {
      let p = loadingPlugins.get(id);
      if (!p) {
        p = (async () => { try { await loader!([id]); } catch { /* reported as missing below */ } })();
        const tracked = p;
        p = tracked.finally(() => { if (loadingPlugins.get(id) === p) loadingPlugins.delete(id); });
        loadingPlugins.set(id, p);
      }
      return p;
    });
    await Promise.all(jobs);
    missing = missingPlugins(doc);
  }
  return missing;
}

/** Display name of a loaded plugin, or its id. */
export const pluginName = (id: string): string => loaded.get(id)?.name ?? id;

// ------------------------------------------------------------------ print transports ----------

/** Byte builders a host supplies to a print transport at print time (browser exporters). */
export interface TransportRender {
  printerBytes(doc: LabelDocument, format: 'zpl' | 'epl' | 'tspl' | 'tspl2', record: Record<string, unknown>, records?: Record<string, unknown>[], dpi?: number, copies?: number): Promise<Uint8Array>;
  pdfBytes(doc: LabelDocument, record: Record<string, unknown>, records?: Record<string, unknown>[], dpi?: number): Promise<Uint8Array>;
  pngBytes(doc: LabelDocument, record: Record<string, unknown>, records?: Record<string, unknown>[], dpi?: number): Promise<Uint8Array>;
}

export interface PrintTransportJob {
  doc: LabelDocument;
  format: 'zpl' | 'epl' | 'tspl' | 'tspl2' | 'pdf' | 'png';
  printer: string;
  copies: number;
  dpi: number;
  /** Records with document defaults already merged by the caller. */
  records: Record<string, unknown>[];
  render: TransportRender;
}

/** Host hooks a transport's settings panel receives from the print dialog. */
export interface TransportPanelHost {
  /** The printer name currently in the dialog's printer field. */
  printer: string;
  /** Write the printer field (e.g. a learned default from the transport's own listing). */
  setPrinter(name: string): void;
  toast(text: string, kind?: 'info' | 'success' | 'error'): void;
  /** Report an in-flight panel operation (connect/print test) so the dialog can refuse to close mid-flight. */
  setBusy?(busy: boolean): void;
}

/** The code half of a plugin print transport (registered by the plugin's browser entry). */
export interface PrintTransportDef {
  label: string;
  print(job: PrintTransportJob): Promise<{ labels: number; printer: string }>;
  /** Build the transport's settings UI inside the dialog-provided element; return a cleanup. */
  mountSettings?(el: HTMLElement, host: TransportPanelHost): (() => void) | void;
  /** Optional serial-scale bridge (browsers without Web Serial). */
  readScale?(baudRate: number, collectMs?: number): Promise<{ port: string; text: string }>;
}

export interface RegisteredTransport extends PrintTransportDef { id: string; pluginId: string }

const transports = new Map<string, RegisteredTransport>();

/** Register a plugin print transport under its qualified `<pluginId>:<localId>` id. */
export function registerPrintTransport(pluginId: string, localId: string, def: PrintTransportDef): Disposable {
  const id = `${pluginId}:${localId}`;
  const existing = transports.get(id);
  if (existing && existing.pluginId !== pluginId) throw new Error(`Print transport "${id}" is already registered by ${existing.pluginId}`);
  const entry: RegisteredTransport = { ...def, id, pluginId };
  transports.set(id, entry);
  registryChanged();
  return toDisposable(() => { if (transports.get(id) === entry) { transports.delete(id); registryChanged(); } });
}

export const getPrintTransport = (id: string): RegisteredTransport | undefined => transports.get(id);
export const registeredTransports = (): RegisteredTransport[] => [...transports.values()];

/** @internal Test helper: drop every plugin registration. */
export function resetRegistries(): void {
  transports.clear();
  objectTypes.clear();
  loaded.clear();
  loadingPlugins.clear();
  resetHooks.forEach((fn) => fn());
  registryChanged();
}
const resetHooks: (() => void)[] = [];
/** @internal */
export const onRegistryReset = (fn: () => void): void => { resetHooks.push(fn); };
