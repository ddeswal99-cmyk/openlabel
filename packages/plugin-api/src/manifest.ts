/**
 * OpenLabel plugin manifest (`plugin.json`): types and a dependency-free validator.
 *
 * The validator is the single source of truth for what a host accepts; `plugin.schema.json`
 * mirrors it for editor autocompletion. It never executes plugin code: contributions are
 * read from the manifest so the host can show tools, commands and settings before a plugin
 * activates (VS Code's contribution-point model).
 */
import { isValidRange, isValidVersion, satisfies } from './semver.js';

/** Host API generation. Bumped only on breaking changes to `ctx`; plugins declare the one they target. */
export const PLUGIN_API_VERSION = 1;

export type PluginRuntime = 'core' | 'web' | 'server';

export const PERMISSIONS = [
  'document.read', 'document.write', 'print.send', 'printer.raw',
  'network.http', 'network.tcp', 'filesystem', 'database', 'secrets.read',
  'ui.inject', 'server.routes',
] as const;
export type PermissionName = (typeof PERMISSIONS)[number];
/** Permissions that take a scope argument after a colon (`network.http:erp.acme.com`). */
const SCOPED = new Set<PermissionName>(['network.http', 'network.tcp', 'filesystem', 'database']);

export const ACTIVATION_EVENTS = [
  'onStartup', 'onDocumentOpen', 'onPrint',
  'onCommand:', 'onObjectType:', 'onDataSource:', 'onPrinterLanguage:', 'onTransport:', 'onView:', 'onImport:',
] as const;

export interface ConfigProperty {
  type: 'string' | 'number' | 'integer' | 'boolean';
  default?: string | number | boolean;
  description?: string;
  enum?: (string | number)[];
  minimum?: number;
  maximum?: number;
  /** Stored server-side only, never sent to the browser in clear. */
  secret?: boolean;
  /** `server`: one value for the installation (default). `browser`: per browser. */
  scope?: 'server' | 'browser';
  order?: number;
}

export interface ContributionBase { id: string; [key: string]: unknown }

/**
 * Contribution points. Each value is a list of contributions with a plugin-local `id`
 * (qualified to `<pluginId>:<id>` by the host). Declarative points need no code.
 */
export interface Contributes {
  // Declarative (data only)
  stockPresets?: ContributionBase[];
  templates?: ContributionBase[];
  phrases?: ContributionBase[];
  symbols?: ContributionBase[];
  themes?: ContributionBase[];
  icons?: ContributionBase[];
  gs1Ais?: ContributionBase[];
  // Core (browser-safe, loaded in every runtime that renders or prints)
  objectTypes?: ContributionBase[];
  printerLanguages?: ContributionBase[];
  symbologies?: ContributionBase[];
  expressionFunctions?: ContributionBase[];
  lintRules?: ContributionBase[];
  formFieldTypes?: ContributionBase[];
  importers?: ContributionBase[];
  exporters?: ContributionBase[];
  // Core or server (declared per contribution with `runtime`)
  dataSources?: ContributionBase[];
  printTransports?: ContributionBase[];
  automationActions?: ContributionBase[];
  // Web
  commands?: ContributionBase[];
  menus?: ContributionBase[];
  keybindings?: ContributionBase[];
  tools?: ContributionBase[];
  inspectorSections?: ContributionBase[];
  views?: ContributionBase[];
  routes?: ContributionBase[];
  dialogs?: ContributionBase[];
  canvasOverlays?: ContributionBase[];
  statusBarItems?: ContributionBase[];
  settingsSections?: ContributionBase[];
  // Server
  serverRoutes?: ContributionBase[];
  jobs?: ContributionBase[];
  cliCommands?: ContributionBase[];
}

/** Which runtime entry a contribution point's code lives in (`null` = declarative). */
export const CONTRIBUTION_RUNTIME: Record<keyof Contributes, PluginRuntime | 'core|server' | null> = {
  stockPresets: null, templates: null, phrases: null, symbols: null, themes: null, icons: null, gs1Ais: null,
  objectTypes: 'core', printerLanguages: 'core', symbologies: 'core', expressionFunctions: 'core',
  lintRules: 'core', formFieldTypes: 'core', importers: 'core', exporters: 'core',
  dataSources: 'core|server', printTransports: 'core|server', automationActions: 'core|server',
  commands: 'web', menus: null, keybindings: null, tools: 'web', inspectorSections: 'web', views: 'web',
  routes: 'web', dialogs: 'web', canvasOverlays: 'web', statusBarItems: 'web', settingsSections: 'web',
  serverRoutes: 'server', jobs: 'server', cliCommands: 'server',
};

export interface PluginManifest {
  id: string;
  version: string;
  displayName: string;
  description?: string;
  publisher?: string;
  license?: string;
  author?: string;
  homepage?: string;
  icon?: string;
  categories?: string[];
  engines: { openlabel: string };
  apiVersion: number;
  main?: Partial<Record<PluginRuntime, string>>;
  /** Extra CSS loaded with the web entry. */
  styles?: string[];
  activationEvents?: string[];
  permissions?: string[];
  /** `id` → semver range; a trailing `?` on the id marks an optional dependency. */
  dependencies?: Record<string, string>;
  extensionPack?: string[];
  configuration?: { title?: string; properties: Record<string, ConfigProperty> };
  contributes?: Contributes;
}

export interface ManifestResult {
  manifest?: PluginManifest;
  errors: string[];
  warnings: string[];
}

const ID_RE = /^[a-z0-9][a-z0-9-]{0,48}\.[a-z0-9][a-z0-9-]{0,48}$/;
const LOCAL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const CONFIG_KEY_RE = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
const MAX_CONTRIBUTIONS = 200;
const KNOWN_KEYS = new Set([
  '$schema', 'id', 'version', 'displayName', 'description', 'publisher', 'license', 'author', 'homepage', 'icon',
  'categories', 'engines', 'apiVersion', 'main', 'styles', 'activationEvents', 'permissions', 'dependencies',
  'extensionPack', 'configuration', 'contributes',
]);

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const isStr = (v: unknown, max = 500): v is string => typeof v === 'string' && v.length > 0 && v.length <= max;

export const isPluginId = (id: unknown): id is string => typeof id === 'string' && ID_RE.test(id);

/** `acme.seal` + `seal` → `acme.seal:seal`. */
export const qualify = (pluginId: string, localId: string) => `${pluginId}:${localId}`;

/**
 * A path inside the plugin folder: relative, forward slashes, no `..`, no absolute or
 * drive-letter prefix, no URL scheme. The host resolves it against the plugin root and
 * rejects symlinks escaping it at install time; this is the static half of that check.
 */
export function isSafeRelativePath(p: unknown, exts?: string[]): p is string {
  if (!isStr(p, 260)) return false;
  if (p.includes('\\') || p.includes('\0') || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(p) || p.startsWith('/')) return false;
  const segs = p.replace(/^\.\//, '').split('/');
  // Trailing dots/spaces and ':' (ADS) canonicalise differently on Windows: refuse them.
  if (segs.some((s) => s === '..' || s === '' || s === '.' || /[. ]$/.test(s) || s.includes(':'))) return false;
  return !exts || exts.some((e) => p.toLowerCase().endsWith(e));
}

function validPermission(p: unknown): boolean {
  if (typeof p !== 'string') return false;
  const [name, scope, ...rest] = p.split(':');
  if (rest.length || !(PERMISSIONS as readonly string[]).includes(name!)) return false;
  if (scope === undefined) return true;
  return SCOPED.has(name as PermissionName) && scope.length > 0 && scope.length <= 200;
}

function validActivation(e: unknown): boolean {
  if (typeof e !== 'string' || e.length > 200) return false;
  return ACTIVATION_EVENTS.some((a) => (a.endsWith(':') ? e.startsWith(a) && e.length > a.length : e === a));
}

/** Validate an untrusted parsed `plugin.json`. Never throws. */
export function validateManifest(input: unknown): ManifestResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  if (!isObj(input)) return { errors: ['plugin.json must be a JSON object'], warnings };
  const m = input;
  for (const k of Object.keys(m)) if (!KNOWN_KEYS.has(k)) warnings.push(`unknown field "${k}" is ignored`);

  if (!isPluginId(m.id)) errors.push('id must be "publisher.name" in lowercase letters, digits and dashes (e.g. "acme.seal")');
  if (!isStr(m.version, 64) || !isValidVersion(m.version)) errors.push('version must be a semantic version such as 1.0.0');
  if (!isStr(m.displayName, 100)) errors.push('displayName is required (at most 100 characters)');
  for (const k of ['description', 'license', 'author', 'homepage'] as const) {
    if (m[k] !== undefined && !isStr(m[k], k === 'description' ? 1000 : 200)) errors.push(`${k} must be a non-empty string`);
  }
  if (m.publisher !== undefined && (!isStr(m.publisher, 50) || (isPluginId(m.id) && m.id.split('.')[0] !== m.publisher))) {
    errors.push('publisher must match the part of id before the dot');
  }
  if (m.icon !== undefined && !isSafeRelativePath(m.icon, ['.svg', '.png'])) errors.push('icon must be a relative .svg or .png path inside the plugin');
  if (m.categories !== undefined && !(Array.isArray(m.categories) && m.categories.length <= 10 && m.categories.every((c) => isStr(c, 40)))) {
    errors.push('categories must be at most 10 short strings');
  }

  if (!isObj(m.engines) || !isStr(m.engines.openlabel, 256) || !isValidRange(m.engines.openlabel)) {
    errors.push('engines.openlabel must be a semver range of compatible OpenLabel versions (e.g. ">=0.3.0 <1.0.0")');
  } else if (m.engines.openlabel.trim() === '*' ) {
    errors.push('engines.openlabel cannot be "*": declare the versions the plugin was tested with');
  }
  if (!Number.isInteger(m.apiVersion) || (m.apiVersion as number) < 1) errors.push('apiVersion must be a positive integer');

  // Entry points
  const main = m.main;
  const runtimes = new Set<PluginRuntime>();
  if (main !== undefined) {
    if (!isObj(main)) errors.push('main must be an object with core/web/server entry paths');
    else {
      for (const [k, v] of Object.entries(main)) {
        if (!['core', 'web', 'server'].includes(k)) { errors.push(`main.${k} is not a runtime (use core, web or server)`); continue; }
        if (!isSafeRelativePath(v, ['.js', '.mjs'])) errors.push(`main.${k} must be a relative .js/.mjs path inside the plugin`);
        else runtimes.add(k as PluginRuntime);
      }
    }
  }
  if (m.styles !== undefined && !(Array.isArray(m.styles) && m.styles.length <= 10 && m.styles.every((s) => isSafeRelativePath(s, ['.css'])))) {
    errors.push('styles must be relative .css paths inside the plugin');
  } else if (Array.isArray(m.styles) && m.styles.length && !runtimes.has('web')) {
    warnings.push('styles are only loaded with a web entry (main.web)');
  }

  if (m.activationEvents !== undefined) {
    if (!Array.isArray(m.activationEvents) || m.activationEvents.length > 100) errors.push('activationEvents must be a list');
    else for (const e of m.activationEvents) if (!validActivation(e)) errors.push(`unknown activation event "${String(e)}"`);
  }
  if (m.permissions !== undefined) {
    if (!Array.isArray(m.permissions) || m.permissions.length > 50) errors.push('permissions must be a list');
    else for (const p of m.permissions) if (!validPermission(p)) errors.push(`unknown permission "${String(p)}"`);
  }

  if (m.dependencies !== undefined) {
    if (!isObj(m.dependencies)) errors.push('dependencies must map plugin ids to version ranges');
    else {
      for (const [dep, range] of Object.entries(m.dependencies)) {
        const depId = dep.endsWith('?') ? dep.slice(0, -1) : dep;
        if (!isPluginId(depId)) errors.push(`dependency "${dep}" is not a plugin id`);
        else if (depId === m.id) errors.push('a plugin cannot depend on itself');
        if (!isStr(range, 256) || !isValidRange(range)) errors.push(`dependency "${dep}" needs a valid semver range`);
      }
    }
  }
  if (m.extensionPack !== undefined && !(Array.isArray(m.extensionPack) && m.extensionPack.length <= 50 && m.extensionPack.every(isPluginId))) {
    errors.push('extensionPack must be a list of plugin ids');
  }

  // Configuration (JSON-schema subset → generated settings UI)
  if (m.configuration !== undefined) {
    const c = m.configuration;
    if (!isObj(c) || !isObj(c.properties)) errors.push('configuration must have a properties object');
    else {
      if (c.title !== undefined && !isStr(c.title, 100)) errors.push('configuration.title must be a string');
      const entries = Object.entries(c.properties);
      if (entries.length > 100) errors.push('configuration has more than 100 properties');
      for (const [key, raw] of entries) {
        const where = `configuration.properties.${key}`;
        if (!CONFIG_KEY_RE.test(key)) { errors.push(`${where}: invalid key`); continue; }
        if (!isObj(raw)) { errors.push(`${where} must be an object`); continue; }
        const p = raw as Record<string, unknown>;
        if (!['string', 'number', 'integer', 'boolean'].includes(p.type as string)) { errors.push(`${where}.type must be string, number, integer or boolean`); continue; }
        const okType = (v: unknown) => (p.type === 'boolean' ? typeof v === 'boolean'
          : p.type === 'string' ? typeof v === 'string'
            : typeof v === 'number' && Number.isFinite(v) && (p.type === 'number' || Number.isInteger(v)));
        if (p.enum !== undefined && !(Array.isArray(p.enum) && p.enum.length > 0 && p.enum.every(okType))) errors.push(`${where}.enum must list values of its type`);
        if (p.default !== undefined) {
          if (!okType(p.default)) errors.push(`${where}.default does not match its type`);
          else if (Array.isArray(p.enum) && !p.enum.includes(p.default as never)) errors.push(`${where}.default is not one of its enum values`);
          else if (typeof p.default === 'number' && ((typeof p.minimum === 'number' && p.default < p.minimum) || (typeof p.maximum === 'number' && p.default > p.maximum))) {
            errors.push(`${where}.default is outside minimum/maximum`);
          }
        }
        for (const b of ['minimum', 'maximum'] as const) if (p[b] !== undefined && !(typeof p[b] === 'number' && Number.isFinite(p[b]))) errors.push(`${where}.${b} must be a number`);
        if (p.scope !== undefined && p.scope !== 'server' && p.scope !== 'browser') errors.push(`${where}.scope must be server or browser`);
        if (p.secret !== undefined && typeof p.secret !== 'boolean') errors.push(`${where}.secret must be a boolean`);
        if (p.secret && p.type !== 'string') errors.push(`${where}: a secret must be a string (the settings UI collects it as text; declare a PIN as type string)`);
        if (p.secret && p.scope === 'browser') errors.push(`${where}: a secret cannot have browser scope`);
        if (p.secret && p.default !== undefined) errors.push(`${where}: a secret cannot have a default value`);
      }
    }
  }

  // Contributions
  if (m.contributes !== undefined) {
    if (!isObj(m.contributes)) errors.push('contributes must be an object');
    else {
      for (const [point, list] of Object.entries(m.contributes)) {
        if (!(point in CONTRIBUTION_RUNTIME)) { warnings.push(`unknown contribution point "${point}" is ignored`); continue; }
        if (!Array.isArray(list)) { errors.push(`contributes.${point} must be a list`); continue; }
        if (list.length > MAX_CONTRIBUTIONS) { errors.push(`contributes.${point} has more than ${MAX_CONTRIBUTIONS} entries`); continue; }
        const seen = new Set<string>();
        for (const [i, item] of list.entries()) {
          const where = `contributes.${point}[${i}]`;
          if (!isObj(item)) { errors.push(`${where} must be an object`); continue; }
          if (typeof item.id !== 'string' || !LOCAL_ID_RE.test(item.id)) { errors.push(`${where}.id must be a local id (letters, digits, . _ -; no colon)`); continue; }
          if (seen.has(item.id)) errors.push(`${where}: duplicate id "${item.id}"`);
          seen.add(item.id);
          const rt = CONTRIBUTION_RUNTIME[point as keyof Contributes];
          if (rt === 'core|server') {
            const want = item.runtime ?? 'core';
            if (want !== 'core' && want !== 'server') errors.push(`${where}.runtime must be core or server`);
            else if (!runtimes.has(want)) errors.push(`${where} needs main.${want}`);
          } else if (rt && !runtimes.has(rt) && !(point === 'commands' && item.route !== undefined)) {
            errors.push(`${where} needs main.${rt}`);
          }
          if (point === 'commands' && item.route !== undefined && !(typeof item.route === 'string' && LOCAL_ID_RE.test(item.route.replace(/\//g, '.')))) {
            errors.push(`${where}.route must be a path under /api/plugins/<id>/`);
          }
          if (point === 'menus' || point === 'keybindings') {
            if (typeof item.command !== 'string' || !item.command) errors.push(`${where}.command is required`);
          }
          if (point === 'objectTypes') {
            // Per-language printing must be explicit; unspecified languages refuse (never drop silently).
            if (item.print !== undefined && !(isObj(item.print) && Object.values(item.print).every((v) => v === 'native' || v === 'bitmap' || v === 'refuse'))) {
              errors.push(`${where}.print must map printer languages to native, bitmap or refuse`);
            }
          }
        }
      }
      // Commands referenced by menus/keybindings must exist (in this plugin or qualified elsewhere).
      const own = new Set(((m.contributes as Contributes).commands ?? []).map((c) => c.id));
      for (const point of ['menus', 'keybindings'] as const) {
        for (const item of (m.contributes as Contributes)[point] ?? []) {
          const cmd = (item as { command?: unknown }).command;
          if (typeof cmd === 'string' && !cmd.includes(':') && !own.has(cmd)) errors.push(`contributes.${point}: command "${cmd}" is not contributed by this plugin`);
        }
      }
    }
  }

  // Total declarative payload bound: contributions are served to every designer's
  // browser, so one plugin must not be able to ship tens of MB of phrases/templates.
  try {
    if (m.contributes && JSON.stringify(m.contributes).length > 5_000_000) errors.push('contributes payload is larger than 5 MB');
  } catch { errors.push('contributes is not serializable'); }

  // A code entry nobody can trigger is almost always a mistake.
  if (runtimes.size && !(Array.isArray(m.activationEvents) && m.activationEvents.length)) {
    warnings.push('plugin has code but no activationEvents: it will only activate when one of its contributions is used');
  }
  if (Array.isArray(m.permissions) && m.permissions.includes('server.routes') && !runtimes.has('server')) {
    warnings.push('permission server.routes without a server entry has no effect');
  }

  return errors.length ? { errors, warnings } : { manifest: m as unknown as PluginManifest, errors, warnings };
}

export interface HostInfo { version: string; apiVersion: number }

/** Why a valid manifest cannot run on this host (empty = compatible). */
export function compatibilityErrors(manifest: PluginManifest, host: HostInfo): string[] {
  const out: string[] = [];
  if (!satisfies(host.version, manifest.engines.openlabel)) out.push(`needs OpenLabel ${manifest.engines.openlabel} (this is ${host.version})`);
  if (manifest.apiVersion > host.apiVersion) out.push(`targets plugin API ${manifest.apiVersion}; this OpenLabel provides ${host.apiVersion}`);
  return out;
}
