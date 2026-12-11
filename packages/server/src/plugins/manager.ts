/**
 * Plugin manager.
 *
 * Plugins live in `<dataDir>/plugins/<id>/` with a `plugin.json`. The set that is *loaded* is
 * fixed when the server starts (a snapshot): installing, updating, enabling, disabling or
 * removing a plugin changes the files and `state.json` immediately but takes effect on the next
 * (in-process) restart, which the UI offers. This keeps a running server's catalog consistent
 * — no half-applied plugin set — and is the same model the later code runtimes need.
 *
 * When the server becomes ready it runs, per plugin in dependency order, the `main.core` entry
 * (object type renderers, via the shared core host) and then the `main.server` entry (routes,
 * events, settings — server-host.ts). A plugin whose code fails is rolled back as a whole and
 * reported; the others keep loading. `main.web` entries are not run yet. The browser loads the
 * same core entries on demand from `/plugin-assets/<id>/…`.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync, lstatSync } from 'node:fs';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash, randomBytes } from 'node:crypto';
import { unzipSync } from 'fflate';
import {
  collectDeclarative, compatibilityErrors, contributionSummary, declarativeErrors, emptyContributions, isPluginId,
  resolveLoadOrder, validateManifest, type DeclarativeContributions, type HostInfo, type PluginManifest, type PluginTemplate,
} from '@openlabel/plugin-api';
import { CorePluginHost, assertDocument, corePluginData, type LabelDocument } from '@openlabel/core';
import { PluginConfigStore, PluginLogs, ServerPluginHost, type ServerHostDeps } from './server-host.js';
import { PluginPolicyStore, SIGNATURE_FILE, checkSignature, signatureHash, type PluginPolicy, type SignatureCheck, type SignatureStatus } from './policy.js';

export const MAX_PLUGIN_UPLOAD = 20 * 1024 * 1024;
const MAX_UNPACKED = 50 * 1024 * 1024;
const MAX_FILES = 1000;
const MAX_TEMPLATE_BYTES = 8 * 1024 * 1024;

/** `blocked`: refused by the plugin policy (signed plugins only). */
export type PluginStatus = 'active' | 'disabled' | 'error' | 'blocked';

export interface PluginInfo {
  id: string;
  version: string;
  displayName: string;
  description?: string;
  publisher?: string;
  status: PluginStatus;
  errors: string[];
  warnings: string[];
  contributes: string[];
  permissions: string[];
  /** Runtimes whose code the plugin ships (core code runs in the server and in every designer page). */
  code: string[];
  /** Has settings (`configuration`), editable in the Plugins dialog. */
  settings: boolean;
  /** Install, update, enable, disable or removal waiting for a restart. */
  pending?: 'install' | 'update' | 'enable' | 'disable' | 'remove';
  /** The version the running server loaded, when it differs (after an update). */
  loadedVersion?: string;
  sha256?: string;
  /** Signature check against the trusted keys (see policy.ts). */
  signature?: SignatureStatus;
  signer?: string;
  /** On the administrator's approved list. */
  approved?: boolean;
  /** An administrator allowed this exact build to run unsigned. */
  override?: boolean;
  /** Why the policy keeps it from running. */
  blocked?: string;
}

/** What an install is checked against before the plugin is swapped in. */
export interface InstallCandidate {
  manifest: PluginManifest; sha256?: string; signature: SignatureCheck; exists: boolean; policy: PluginPolicy;
  /** The installed plugin's version, when this is an update. */
  installedVersion?: string;
}

export class PluginError extends Error {
  constructor(public statusCode: number, message: string, public code?: string, public data?: Record<string, unknown>) { super(message); }
}

interface Loaded {
  manifest: PluginManifest;
  dir: string;
  sha256: string;
  templates: Map<string, LabelDocument>;
}

/** Files a browser may fetch from a plugin folder (code and its static assets, never data/templates). */
const ASSET_TYPES: Record<string, string> = {
  '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2',
};

interface Scanned { dir: string; manifest?: PluginManifest; errors: string[]; warnings: string[]; sha256?: string; /** What signatures and admin overrides pin (policy.ts). */ signHash?: string }

const stateFile = (root: string) => join(root, 'state.json');

/** Content fingerprint of a plugin folder (sorted relative paths + bytes). The signature file
 *  at the root is not part of it: it signs this very fingerprint. */
export function hashDir(dir: string): string {
  const h = createHash('sha256');
  const walk = (d: string, rel: string) => {
    for (const name of readdirSync(d).sort()) {
      if (!rel && name === SIGNATURE_FILE) continue;
      const full = join(d, name);
      const st = lstatSync(full);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) walk(full, `${rel}${name}/`);
      else { h.update(`${rel}${name}\0`); h.update(readFileSync(full)); h.update('\0'); }
    }
  };
  walk(dir, '');
  return h.digest('hex');
}

/** Resolve a manifest-relative path inside the plugin folder, refusing escapes and symlinks. */
function insidePlugin(dir: string, rel: string): string {
  const full = resolve(dir, rel);
  if (!full.startsWith(resolve(dir) + sep)) throw new Error(`path escapes the plugin folder: ${rel}`);
  let p = full;
  while (p !== resolve(dir)) {
    if (existsSync(p) && lstatSync(p).isSymbolicLink()) throw new Error(`symbolic links are not allowed: ${rel}`);
    p = dirname(p);
  }
  return full;
}

export class PluginManager {
  readonly root: string;
  private loaded = new Map<string, Loaded>();
  private bootInfo = new Map<string, PluginInfo>();
  /** Plugins replaced on disk after boot: their live assets would skew against the
   *  running snapshot, so asset serving pauses until the restart that loads them. */
  private staleAssets = new Set<string>();
  private contributions: DeclarativeContributions = emptyContributions();
  /** Errors from running plugin code (activation), by plugin id. */
  private codeErrors = new Map<string, string>();
  private core: CorePluginHost;
  private server?: ServerPluginHost;
  /** Per-plugin log lines (activation, code, routes, events). */
  readonly logs: PluginLogs;
  /** Plugin settings and secrets (`plugins/config.json`). */
  readonly config: PluginConfigStore;
  /** Approved list, signed-only mode, trusted keys and overrides (`plugins/policy.json`). */
  readonly policy: PluginPolicyStore;
  private dataRoot: string;

  constructor(dataDir: string, private host: HostInfo, private enabled = true, log: (msg: string, level: 'info' | 'warn' | 'error', id: string, message: string) => void = (m) => console.warn(m)) {
    this.logs = new PluginLogs(log);
    this.core = new CorePluginHost({ version: host.version, apiVersion: host.apiVersion, runtime: 'server' }, (id) => this.logs.logger(id));
    this.root = join(dataDir, 'plugins');
    this.dataRoot = join(dataDir, 'plugin-data');
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
    this.config = new PluginConfigStore(join(this.root, 'config.json'));
    this.policy = new PluginPolicyStore(join(this.root, 'policy.json'));
    // Leftovers of an install/uninstall interrupted by a crash.
    for (const d of readdirSync(this.root)) if (/^\.(staging|trash)-/.test(d)) rmSync(join(this.root, d), { recursive: true, force: true });
    if (enabled) this.load();
  }

  /** Safe mode / OPENLABEL_PLUGINS=off: nothing is loaded, but plugins can still be managed. */
  get safeMode(): boolean { return !this.enabled; }

  private readState(): { disabled: string[] } {
    try {
      const s = JSON.parse(readFileSync(stateFile(this.root), 'utf8')) as { disabled?: unknown };
      return { disabled: Array.isArray(s.disabled) ? s.disabled.filter(isPluginId) : [] };
    } catch { return { disabled: [] }; }
  }

  private writeState(state: { disabled: string[] }): void {
    const tmp = `${stateFile(this.root)}.${randomBytes(4).toString('hex')}.tmp`;
    writeFileSync(tmp, JSON.stringify({ disabled: [...new Set(state.disabled)].sort() }, null, 2));
    renameSync(tmp, stateFile(this.root));
  }

  /** Read and validate one plugin folder (manifest, declarative shapes, templates, compatibility). */
  private scanDir(dir: string): Scanned {
    const out: Scanned = { dir, errors: [], warnings: [] };
    const file = join(dir, 'plugin.json');
    if (!existsSync(file)) { out.errors.push('plugin.json is missing'); return out; }
    let json: unknown;
    try { json = JSON.parse(readFileSync(file, 'utf8')); } catch (e) { out.errors.push(`plugin.json is not valid JSON (${(e as Error).message})`); return out; }
    const r = validateManifest(json);
    out.warnings.push(...r.warnings);
    if (!r.manifest) { out.errors.push(...r.errors); return out; }
    out.manifest = r.manifest;
    out.errors.push(...declarativeErrors(r.manifest), ...compatibilityErrors(r.manifest, this.host));
    if (r.manifest.main?.web) out.warnings.push('contains web code, which this OpenLabel version does not run yet');
    for (const rt of ['core', 'server'] as const) {
      const entry = r.manifest.main?.[rt];
      if (!entry) continue;
      try { if (!existsSync(insidePlugin(dir, entry))) out.errors.push(`main.${rt} file not found: ${entry}`); }
      catch (e) { out.errors.push(`main.${rt}: ${(e as Error).message}`); }
    }
    for (const t of (r.manifest.contributes?.templates ?? []) as unknown as PluginTemplate[]) {
      try { this.readTemplate(dir, t); } catch (e) { out.errors.push(`template "${t.id}": ${(e as Error).message}`); }
    }
    try { out.sha256 = hashDir(dir); } catch { /* unreadable folder: reported via errors above */ }
    try { out.signHash = signatureHash(dir); } catch { /* symlink/unreadable: never validly signed */ }
    return out;
  }

  private readTemplate(dir: string, t: PluginTemplate): LabelDocument {
    let raw: unknown = t.document;
    if (t.file) {
      const full = insidePlugin(dir, t.file);
      if (!existsSync(full)) throw new Error(`file not found: ${t.file}`);
      if (statSync(full).size > MAX_TEMPLATE_BYTES) throw new Error(`${t.file} is larger than 8 MB`);
      raw = JSON.parse(readFileSync(full, 'utf8'));
    }
    try { return assertDocument(raw); } catch (e) { throw new Error(`not a valid label document (${(e as Error).message})`); }
  }

  private folders(): string[] {
    return readdirSync(this.root, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !d.name.startsWith('.'))
      .map((d) => d.name)
      .sort();
  }

  /** Boot-time snapshot: validate everything, resolve dependencies, load declarative content. */
  private load(): void {
    const { disabled } = this.readState();
    const policy = this.policy.get();
    const scanned = this.folders().map((name) => ({ name, s: this.scanDir(join(this.root, name)) }));
    const candidates: PluginManifest[] = [];
    const blocked = new Map<string, string>();
    for (const { name, s } of scanned) {
      const m = s.manifest;
      if (m && m.id !== name) s.errors.push(`folder name "${name}" must equal the plugin id "${m.id}"`);
      const why = m && !s.errors.length ? this.policy.blockReason(policy, m.id, s.signHash, checkSignature(s.dir, m.id, m.version, s.signHash, policy.trustedKeys)) : undefined;
      if (m && why) blocked.set(m.id, why);
      if (m && !s.errors.length && !why && !disabled.includes(m.id)) candidates.push(m);
    }
    const res = resolveLoadOrder(candidates, this.host);
    const why = new Map(res.disabled.map((d) => [d.id, d.reasons]));
    for (const { name, s } of scanned) {
      const m = s.manifest;
      const id = m?.id ?? name;
      const errors = [...s.errors, ...(why.get(id) ?? [])];
      const status: PluginStatus = errors.length ? 'error' : m && disabled.includes(m.id) ? 'disabled' : blocked.has(id) ? 'blocked' : 'active';
      this.bootInfo.set(id, this.info(m, id, status, errors, s.warnings, s.sha256));
      // Boot decisions are logged (they otherwise only show in the Plugins dialog).
      if (status === 'error') this.logs.write(id, 'error', `not loaded: ${errors.join('; ')}`);
      else if (status === 'blocked') this.logs.write(id, 'warn', blocked.get(id)!);
      else if (status === 'disabled') this.logs.write(id, 'info', 'disabled (not loaded)');
      for (const w of s.warnings) this.logs.write(id, 'warn', w);
    }
    for (const id of res.order) {
      const s = scanned.find((x) => x.s.manifest?.id === id)!.s;
      const templates = new Map<string, LabelDocument>();
      for (const t of (s.manifest!.contributes?.templates ?? []) as unknown as PluginTemplate[]) {
        templates.set(`plugin:${id}:${t.id}`, this.readTemplate(s.dir, t));
      }
      this.staleAssets.delete(id);
      this.loaded.set(id, { manifest: s.manifest!, dir: s.dir, sha256: s.sha256 ?? '', templates });
      collectDeclarative(s.manifest!, this.contributions);
    }
  }

  private info(m: PluginManifest | undefined, id: string, status: PluginStatus, errors: string[], warnings: string[], sha256?: string): PluginInfo {
    return {
      id, version: m?.version ?? '?', displayName: m?.displayName ?? id, description: m?.description, publisher: m?.publisher ?? m?.id.split('.')[0],
      status, errors, warnings, contributes: m ? contributionSummary(m) : [], permissions: m?.permissions ?? [], sha256,
      code: Object.keys(m?.main ?? {}), settings: !!m?.configuration && Object.keys(m.configuration.properties ?? {}).length > 0,
    };
  }

  /** Installed plugins as they are on disk now, with what is waiting for a restart. */
  list(): PluginInfo[] {
    const { disabled } = this.readState();
    const policy = this.policy.get();
    const out: PluginInfo[] = [];
    const seen = new Set<string>();
    for (const name of this.folders()) {
      const s = this.scanDir(join(this.root, name));
      const id = s.manifest?.id ?? name;
      seen.add(id);
      const boot = this.bootInfo.get(id);
      const isDisabled = !!s.manifest && disabled.includes(id);
      const errors = s.errors.length ? s.errors : boot?.status === 'error' && boot.sha256 === s.sha256 ? boot.errors : [];
      // A code failure of a still-loaded plugin stays visible (it was loaded, then rolled back).
      const sig = s.manifest ? checkSignature(s.dir, id, s.manifest.version, s.signHash, policy.trustedKeys) : { status: 'unsigned' as const };
      const blockedWhy = s.manifest && !errors.length ? this.policy.blockReason(policy, id, s.signHash, sig) : undefined;
      const info = this.info(s.manifest, id, errors.length ? 'error' : isDisabled ? 'disabled' : blockedWhy ? 'blocked' : 'active', errors, s.warnings, s.sha256);
      info.signature = sig.status;
      if (sig.signer) info.signer = sig.signer;
      info.approved = policy.approved.includes(id);
      if (s.signHash && policy.overrides.some((o) => o.id === id && o.sha256 === s.signHash)) info.override = true;
      if (blockedWhy) info.blocked = blockedWhy;
      if (this.enabled) {
        const wasLoaded = this.loaded.get(id);
        if (!boot) info.pending = 'install';
        else if (boot.sha256 !== s.sha256) { info.pending = 'update'; if (boot.version !== info.version) info.loadedVersion = boot.version; }
        else if ((isDisabled || blockedWhy) && wasLoaded) info.pending = 'disable';
        else if (!isDisabled && !blockedWhy && !wasLoaded && (boot.status === 'disabled' || boot.status === 'blocked')) info.pending = 'enable';
      }
      out.push(info);
    }
    for (const [id, boot] of this.bootInfo) if (!seen.has(id) && this.loaded.has(id)) out.push({ ...boot, pending: 'remove' });
    return out.sort((a, b) => a.displayName.localeCompare(b.displayName));
  }

  get restartRequired(): boolean { return this.list().some((p) => p.pending); }

  /**
   * Run the `main.core` entries of the loaded plugins and register their core data (object
   * types, symbols, GS1 AIs) — called once when the server becomes ready. A plugin that fails
   * is reported as an error and rolled back; the others keep loading.
   */
  async activate(deps?: Omit<ServerHostDeps, 'logs' | 'config' | 'host' | 'dataRoot'>): Promise<void> {
    if (deps) this.server = new ServerPluginHost({ ...deps, logs: this.logs, config: this.config, host: this.host, dataRoot: this.dataRoot });
    const names = Object.fromEntries([...this.loaded].map(([id, l]) => [id, { version: l.manifest.version, name: l.manifest.displayName, hasCode: !!l.manifest.main?.core }]));
    for (const data of corePluginData(this.contributions, this.loaded.keys(), names)) {
      const l = this.loaded.get(data.id)!;
      // ?v= busts the ESM cache when the plugin was updated before an in-process restart.
      const url = (entry: string) => `${pathToFileURL(insidePlugin(l.dir, entry)).href}?v=${l.sha256.slice(0, 16)}`;
      const { core, server } = l.manifest.main ?? {};
      try {
        await this.core.load(data, core ? () => import(url(core)) : undefined);
        if (server) {
          if (!this.server) throw new Error('server code cannot run in this host');
          try { await this.server.load(l.manifest, () => import(url(server))); }
          catch (e) { await this.core.unload(data.id); throw e; } // the plugin goes as a whole
        }
        this.logs.write(data.id, 'info', `loaded ${l.manifest.version}${core || server ? ` (${[core && 'core', server && 'server'].filter(Boolean).join(' + ')} code)` : ''}`);
      } catch (e) {
        const msg = `could not load: ${e instanceof Error ? e.message : String(e)}`;
        this.codeErrors.set(data.id, msg);
        this.logs.write(data.id, 'error', e instanceof Error && e.stack ? `${msg}\n${e.stack}` : msg);
        const info = this.bootInfo.get(data.id);
        if (info) this.bootInfo.set(data.id, { ...info, status: 'error', errors: [...info.errors, msg] });
      }
    }
  }

  /** Unload all plugin code and registrations (server close / restart). */
  async dispose(): Promise<void> {
    await this.server?.unload();
    await this.core.unload();
  }

  /** Whether a plugin's code is running (core and, if it has one, server entry). */
  isRunning(id: string): boolean { return this.core.isActive(id); }

  /** Signature hash of an installed plugin as it is on disk now (what an admin override pins). */
  installedHash(id: string): string | undefined {
    if (!isPluginId(id) || !existsSync(join(this.root, id))) return undefined;
    try { return signatureHash(join(this.root, id)); } catch { return undefined; }
  }

  /** Content fingerprint (as shown in the plugin list) of an installed plugin now. */
  installedFingerprint(id: string): string | undefined {
    if (!isPluginId(id) || !existsSync(join(this.root, id))) return undefined;
    try { return hashDir(join(this.root, id)); } catch { return undefined; }
  }

  /** The manifest of an installed plugin (loaded or not), for settings and logs. */
  installedManifest(id: string): PluginManifest | undefined {
    if (!isPluginId(id) || !existsSync(join(this.root, id))) return undefined;
    return this.loaded.get(id)?.manifest ?? this.scanDir(join(this.root, id)).manifest;
  }

  /** Contributions of the plugins loaded at boot (core ones only from plugins whose code activated). */
  getContributions(): DeclarativeContributions {
    const ok = (p: { pluginId: string }) => this.core.isActive(p.pluginId);
    const c = this.contributions;
    return {
      ...c,
      objectTypes: c.objectTypes.filter(ok), symbols: c.symbols.filter(ok), gs1Ais: c.gs1Ais.filter(ok), printTransports: c.printTransports.filter(ok),
      coreModules: [...this.loaded.values()]
        .filter((l) => l.manifest.main?.core && this.core.isActive(l.manifest.id))
        .map((l) => ({
          pluginId: l.manifest.id, version: l.manifest.version, name: l.manifest.displayName,
          url: `/plugin-assets/${l.manifest.id}/${l.manifest.main!.core!.replace(/^\.\//, '')}?v=${l.sha256.slice(0, 16)}`,
        })),
    };
  }

  /** A browser-loadable file of a loaded plugin (code, styles, images), or undefined. */
  asset(id: string, rel: string): { path: string; type: string } | undefined {
    if (this.staleAssets.has(id)) return undefined;
    const l = this.loaded.get(id);
    const type = ASSET_TYPES[extname(rel).toLowerCase()];
    if (!l || !type) return undefined;
    // On-disk edits after boot (not via the install API, which flags staleAssets at
    // replace time) must not change what the browser executes while the loaded
    // snapshot still runs the old code: verify the folder fingerprint and pause
    // asset serving on any drift until restart.
    try {
      if (hashDir(l.dir) !== l.sha256) { this.staleAssets.add(id); return undefined; }
    } catch { this.staleAssets.add(id); return undefined; }
    try {
      const full = insidePlugin(l.dir, rel);
      // Server code is never for the browser: the main.server entry is not a browser asset.
      // (Compared case-folded on case-insensitive filesystems, where SERVER.MJS would
      // otherwise open the same server.mjs under a different name. A file declared as
      // BOTH core and server entry is exempt: the browser legitimately loads it as core.)
      const samePath = (a: string, b: string): boolean =>
        process.platform === 'darwin' || process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
      const serverEntry = l.manifest.main?.server;
      const coreEntry = l.manifest.main?.core;
      if (serverEntry && samePath(full, insidePlugin(l.dir, serverEntry))
        && !(coreEntry && samePath(full, insidePlugin(l.dir, coreEntry)))) return undefined;
      return existsSync(full) && statSync(full).isFile() ? { path: full, type } : undefined;
    } catch { return undefined; }
  }

  getTemplates(): { id: string; name: string; description: string; pluginId: string; build: () => LabelDocument }[] {
    const out: { id: string; name: string; description: string; pluginId: string; build: () => LabelDocument }[] = [];
    for (const t of this.contributions.templates) {
      const doc = this.loaded.get(t.pluginId)?.templates.get(t.id);
      if (doc) out.push({ id: t.id, name: t.name, description: t.description, pluginId: t.pluginId, build: () => structuredClone(doc) });
    }
    return out;
  }

  /** `{id, version, sha256}` of running plugins (recorded with approvals and print jobs). */
  fingerprints(): { id: string; version: string; sha256: string }[] {
    // Only plugins actually running: one whose code failed contributes nothing to output.
    return [...this.loaded.values()].filter((l) => this.core.isActive(l.manifest.id)).map((l) => ({ id: l.manifest.id, version: l.manifest.version, sha256: l.sha256 }));
  }

  /**
   * Install or update from a `.zip`/`.olplugin` archive or a bare `plugin.json`. Validates in a
   * staging folder, then swaps it in atomically. Refuses to overwrite an installed plugin unless
   * `replace` is set (the UI asks first).
   */
  install(fileName: string, bytes: Uint8Array, replace = false, check?: (c: InstallCandidate) => void): PluginInfo {
    if (bytes.length > MAX_PLUGIN_UPLOAD) throw new PluginError(413, 'Plugin file is larger than 20 MB');
    const files = this.unpack(fileName, bytes);
    const staging = join(this.root, `.staging-${randomBytes(6).toString('hex')}`);
    try {
      for (const [rel, data] of files) {
        const full = insidePlugin(staging, rel);
        mkdirSync(dirname(full), { recursive: true });
        writeFileSync(full, data);
      }
      const s = this.scanDir(staging);
      if (!s.manifest || s.errors.length) throw new PluginError(422, `Invalid plugin: ${[...s.errors].join('; ')}`, 'INVALID_PLUGIN', { errors: s.errors });
      const target = join(this.root, s.manifest.id);
      // Policy (approved list, signatures, the caller's rights) is judged on the staged files.
      if (check) {
        const policy = this.policy.get();
        let installedVersion: string | undefined;
        try { installedVersion = (JSON.parse(readFileSync(join(target, 'plugin.json'), 'utf8')) as { version?: string }).version; } catch { /* not installed */ }
        check({ manifest: s.manifest, sha256: s.sha256, exists: existsSync(target), policy, installedVersion, signature: checkSignature(staging, s.manifest.id, s.manifest.version, s.signHash, policy.trustedKeys) });
      }
      if (existsSync(target)) {
        let installed = '?';
        try { installed = (JSON.parse(readFileSync(join(target, 'plugin.json'), 'utf8')) as { version?: string }).version ?? '?'; } catch { /* unreadable */ }
        if (!replace) {
          throw new PluginError(409, `${s.manifest.displayName} ${installed} is already installed`, 'PLUGIN_EXISTS', { id: s.manifest.id, installed, incoming: s.manifest.version });
        }
        const trash = join(this.root, `.trash-${randomBytes(6).toString('hex')}`);
        renameSync(target, trash);
        renameSync(staging, target);
        rmSync(trash, { recursive: true, force: true });
        if (this.loaded.has(s.manifest.id)) this.staleAssets.add(s.manifest.id);
      } else {
        renameSync(staging, target);
      }
      return this.list().find((p) => p.id === s.manifest!.id)!;
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
  }

  /** Archive or manifest bytes → `relative path → bytes`, with traversal and size limits. */
  private unpack(fileName: string, bytes: Uint8Array): Map<string, Uint8Array> {
    const out = new Map<string, Uint8Array>();
    const isZip = bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04;
    if (!isZip) {
      if (/\.(zip|olplugin)$/i.test(fileName)) throw new PluginError(400, 'Not a readable zip archive (the file does not start with a zip signature)');
      if (!/\.json$/i.test(fileName)) throw new PluginError(400, 'Upload a plugin .zip/.olplugin archive or a plugin.json file');
      out.set('plugin.json', bytes);
      return out;
    }
    let total = 0, count = 0;
    let entries: Record<string, Uint8Array>;
    try {
      entries = unzipSync(bytes, {
        filter: (f) => {
          count++;
          total += f.originalSize;
          if (count > MAX_FILES) throw new PluginError(413, `Archive has more than ${MAX_FILES} files`);
          if (total > MAX_UNPACKED) throw new PluginError(413, 'Archive unpacks to more than 50 MB');
          return !f.name.endsWith('/');
        },
      });
    } catch (e) {
      if (e instanceof PluginError) throw e;
      throw new PluginError(400, `Not a readable zip archive (${(e as Error).message})`);
    }
    const names = Object.keys(entries).filter((n) => !/(^|\/)(__MACOSX|\.DS_Store)(\/|$)/.test(n));
    // Accept archives that wrap everything in one top-level folder (common with "compress folder").
    const top = new Set(names.map((n) => n.split('/')[0]));
    const prefix = !names.includes('plugin.json') && top.size === 1 && names.some((n) => n.split('/').length === 2 && n.endsWith('/plugin.json')) ? `${[...top][0]}/` : '';
    let sum = 0;
    for (const n of names) {
      const rel = n.slice(prefix.length);
      if (!rel || rel.includes('\\') || rel.includes('\0') || rel.startsWith('/') || /^[A-Za-z]:/.test(rel) || rel.split('/').some((seg) => seg === '..' || seg === '.' || /[. ]$/.test(seg) || seg.includes(':'))) {
        throw new PluginError(400, `Unsafe path in archive: ${n}`);
      }
      sum += entries[n]!.length;
      if (sum > MAX_UNPACKED) throw new PluginError(413, 'Archive unpacks to more than 50 MB');
      out.set(rel, entries[n]!);
    }
    if (!out.has('plugin.json')) throw new PluginError(422, 'The archive has no plugin.json at its root', 'INVALID_PLUGIN');
    return out;
  }

  private requireInstalled(id: string): void {
    if (!isPluginId(id) || !existsSync(join(this.root, id))) throw new PluginError(404, `Plugin not installed: ${id}`);
  }

  setEnabled(id: string, enabled: boolean): PluginInfo {
    this.requireInstalled(id);
    const state = this.readState();
    state.disabled = enabled ? state.disabled.filter((d) => d !== id) : [...state.disabled, id];
    this.writeState(state);
    return this.list().find((p) => p.id === id)!;
  }

  uninstall(id: string): void {
    this.requireInstalled(id);
    const trash = join(this.root, `.trash-${randomBytes(6).toString('hex')}`);
    renameSync(join(this.root, id), trash);
    rmSync(trash, { recursive: true, force: true });
    const state = this.readState();
    if (state.disabled.includes(id)) this.writeState({ disabled: state.disabled.filter((d) => d !== id) });
  }
}
