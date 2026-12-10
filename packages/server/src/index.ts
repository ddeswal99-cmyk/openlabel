import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import fastifyStatic from '@fastify/static';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, type FSWatcher } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPrivateKey, createSign, randomBytes, timingSafeEqual, type KeyObject } from 'node:crypto';
import type { Server as NetServer, Socket } from 'node:net';
import {
  AUTOMATION_ACTIONS, STOCK_PRESETS, SYMBOLOGIES, TEMPLATE_LIBRARY, assertDocument, encodeGS1, interpolate, lintDocument, parseGS1, parseTMX,
  pendingActions, recordFromForm, runBeforePrint, sampleLabel, syncRequires, referencedPlugins, ensurePluginsFor, missingPluginObjects, toTMX, userTemplate, validateDocument, validateForm,
  DocumentError, type AutomationAction, type LabelDocument, type RenderFormat, type TemplateEntry,
} from '@openlabel/core';
import {
  addFontDir, decryptDocument, encryptDocument, fontFamilyOf, hasPermission, hashPassword, listFonts, listSystemPrinters,
  isPrintRefusal, parseDelimited, printLabel, probePrinter, recordsForDocument, renderBatch, startSocketTrigger, verifyPassword, watchFileDrop,
  type PrintFormat, type PrinterTarget, type PrintJobRecord, type Role,
} from '@openlabel/core/node';
import { isBTW, parseBTW, parseBTXML, scanBlobs, scanStrings, summarize } from '@openlabel/btw';
import { ConflictError, DocumentStore, hashDocument, TransitionError, type Signature } from './store.js';
import { Connections } from './db.js';
import { Mailer, mailConfigFromEnv, type MailConfig } from './mail.js';
import { Monitors, type MonitorConfig } from './monitors.js';
import { syncDocuments } from './sync.js';
import { PluginError, PluginManager } from './plugins/manager.js';
import { PluginRouteTable } from './plugins/dispatcher.js';
import { pluginDrift, PLUGIN_API_VERSION } from '@openlabel/plugin-api';
import { ConfigError, HostEventBus, ServiceRegistry } from './plugins/server-host.js';

/** OpenLabel version reported by /health and checked against plugins' engines.openlabel. */
export const OPENLABEL_VERSION = '0.3.0';

export interface ServerOptions {
  host?: string;
  /** Directory for documents, counters, print-to-file output and data files. */
  dataDir?: string;
  webDir?: string;
  /** token → role (or role + display name). Without tokens only loopback clients are served (as admin). */
  tokens?: Record<string, Role | { role: Role; name: string }>;
  /** Printing a stored document requires it to be `approved` (and unchanged since approval). */
  requireApproval?: boolean;
  /** The user who submitted a document may not approve it. */
  fourEyes?: boolean;
  mail?: MailConfig;
  /** Receives failure alerts and, if set, nothing else. */
  alertEmail?: string;
  /** Extra named database connections (in addition to OPENLABEL_DB_* variables). */
  connections?: Record<string, string>;
  /** Hostnames REST data sources may call. Empty = REST sources disabled. */
  allowHosts?: string[];
  /**
   * QZ Tray signing: PEM contents or file paths for the private key that signs QZ
   * requests at /api/qz/sign (env OPENLABEL_QZ_PRIVATE_KEY_PATH /
   * OPENLABEL_QZ_CERTIFICATE_PATH). The key never leaves the server.
   */
  qzPrivateKey?: string;
  qzPrivateKeyPath?: string;
  qzCertificate?: string;
  qzCertificatePath?: string;
  logger?: boolean;
  /** Load plugins from <dataDir>/plugins (default: on unless OPENLABEL_PLUGINS=off). Off = safe mode. */
  plugins?: boolean;
  /** Provided by startServer: restarts the server in-process (reloads plugins). */
  restart?: () => void;
}

const MIME: Record<RenderFormat, string> = {
  svg: 'image/svg+xml', png: 'image/png', pdf: 'application/pdf',
  jpg: 'image/jpeg', bmp: 'image/bmp', tiff: 'image/tiff', pbm: 'image/x-portable-bitmap',
  zpl: 'text/plain; charset=utf-8', epl: 'text/plain', tspl: 'text/plain', tspl2: 'text/plain',
};
const PRINT_FORMATS = new Set<PrintFormat>(['zpl', 'epl', 'tspl', 'tspl2', 'pdf', 'png']);

class HttpError extends Error {
  constructor(public statusCode: number, message: string, public code?: string) { super(message); }
}

/** A damaged or hostile .btw is a client error, not a server fault. */
function btwOrBadRequest(bytes: Uint8Array) {
  try { return parseBTW(bytes); } catch (e) { throw new HttpError(400, `Invalid BTW file: ${(e as Error).message}`); }
}

declare module 'fastify' {
  interface FastifyRequest { role: Role; user?: string }
}

/** Locate the built web UI next to the binary, in the monorepo, or via env. */
export function findWebDir(explicit?: string): string | undefined {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    explicit, process.env.OPENLABEL_WEB,
    join(dirname(process.execPath), 'web'),
    resolve(here, '../../web/dist'),
    resolve(process.cwd(), 'packages/web/dist'),
  ].filter(Boolean) as string[];
  return candidates.find((d) => existsSync(join(d, 'index.html')));
}

const ROLES = new Set<Role>(['viewer', 'operator', 'designer', 'admin']);

/** `token:role[:name]` entries, comma separated. The name is what signatures and the audit log record. */
export function parseTokens(spec = ''): Record<string, { role: Role; name: string }> {
  const out: Record<string, { role: Role; name: string }> = {};
  for (const part of spec.split(',').map((s) => s.trim()).filter(Boolean)) {
    const [token, role = 'admin', name] = part.split(':');
    if (!token) continue;
    if (!ROLES.has(role as Role)) throw new Error(`Invalid role '${role}' in OPENLABEL_TOKENS (use viewer, operator, designer or admin)`);
    out[token] = { role: role as Role, name: name || `${role}-${token.slice(0, 3)}` };
  }
  return out;
}

const isLoopback = (ip: string) => ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export function buildServer(options: ServerOptions = {}) {
  // forceCloseConnections: an in-process restart must not wait for open SSE streams.
  const app = Fastify({ logger: options.logger ?? false, bodyLimit: 32 * 1024 * 1024, forceCloseConnections: true });
  const dataDir = resolve(options.dataDir ?? process.env.OPENLABEL_DATA_DIR ?? join(homedir(), '.openlabel'));
  const outputDir = join(dataDir, 'output');
  mkdirSync(outputDir, { recursive: true });
  const store = new DocumentStore(dataDir);
  const tokenList = Object.entries(options.tokens ?? {}).map(([t, v]) => [t, typeof v === 'string' ? { role: v, name: `${v}-${t.slice(0, 3)}` } : v] as const);
  const connections = new Connections(process.env, dataDir, options.connections);
  const mailer = new Mailer(options.mail ?? mailConfigFromEnv());
  const alertEmail = options.alertEmail ?? process.env.OPENLABEL_ALERT_EMAIL;
  const userTemplatesDir = join(dataDir, 'templates');
  const fontsDir = join(dataDir, 'fonts');
  mkdirSync(fontsDir, { recursive: true });
  addFontDir(fontsDir);
  const loadOpts = { sandbox: dataDir, allowHosts: options.allowHosts ?? [], sql: (c: string, q: string) => connections.select(c, q) };
  // QZ Tray signing material (optional): PEM contents win over env-configured file paths.
  const readPemFile = (inline: string | undefined, path: string | undefined, label: string): string | undefined => {
    if (inline) return inline;
    if (!path) return undefined;
    try { return readFileSync(path, 'utf8'); }
    catch (e) { console.warn(`OpenLabel: could not read QZ ${label} at ${path} (${e instanceof Error ? e.message : String(e)}); QZ signing disabled`); return undefined; }
  };
  const qzCertificate = readPemFile(options.qzCertificate, options.qzCertificatePath ?? process.env.OPENLABEL_QZ_CERTIFICATE_PATH, 'certificate');
  let qzKey: KeyObject | undefined;
  const qzKeyPem = readPemFile(options.qzPrivateKey, options.qzPrivateKeyPath ?? process.env.OPENLABEL_QZ_PRIVATE_KEY_PATH, 'private key');
  if (qzKeyPem) {
    try { qzKey = createPrivateKey(qzKeyPem); }
    catch (e) { console.warn(`OpenLabel: invalid QZ private key (${e instanceof Error ? e.message : String(e)}); QZ signing disabled`); }
  }
  const plugins = new PluginManager(dataDir, { version: OPENLABEL_VERSION, apiVersion: PLUGIN_API_VERSION }, options.plugins ?? process.env.OPENLABEL_PLUGINS !== 'off');
  /** Changes on every (re)start: lets a browser tell that an in-process restart finished. */
  const bootId = randomBytes(6).toString('hex');
  const watchers = new Map<string, FSWatcher>();
  let socketServer: NetServer | undefined;
  let socketPort: number | undefined;
  /** Options the running socket trigger was started with (to restore it if a same-port replacement fails). */
  let socketTriggerOpts: { port: number; host: string; documentId?: string; format?: PrintFormat; target?: PrinterTarget } | undefined;

  // --- auth: only /api is protected; the static UI is public --------------------
  app.decorateRequest('role', 'viewer');
  app.addHook('onRequest', async (req, reply) => {
    // Judge the path the router will use: %61pi/… decodes to api/… and must not skip authentication.
    const rawPath = req.url.split('?')[0]!;
    let decoded = rawPath;
    try { decoded = decodeURIComponent(rawPath); } catch { /* malformed escape: keep raw */ }
    const routed = req.routeOptions?.url ?? '';
    if (!rawPath.startsWith('/api/') && !decoded.startsWith('/api/') && !routed.startsWith('/api/')) return;
    const header = req.headers.authorization ?? '';
    // HTTP auth schemes are case-insensitive and may use extra separating whitespace.
    const given = /^Bearer[ \t]+(.+)$/i.exec(header)?.[1]?.trim() ?? '';
    if (tokenList.length) {
      const match = tokenList.find(([t]) => safeEqual(t, given));
      if (!match) return reply.code(401).send({ error: 'Unauthorized' });
      req.role = match[1].role;
      req.user = match[1].name;
    } else {
      if (!isLoopback(req.ip)) return reply.code(401).send({ error: 'Remote access requires OPENLABEL_TOKENS' });
      // Loopback-admin is only safe for genuinely local names: a DNS-rebinding page
      // resolves its domain to 127.0.0.1 but arrives with its own Host header.
      const hostName = (req.headers.host ?? '').toLowerCase().replace(/:\d+$/, '').replace(/^\[(.*)\]$/, '$1');
      if (!['localhost', '127.0.0.1', '::1'].includes(hostName)) return reply.code(403).send({ error: 'Invalid Host header' });
      req.role = 'admin';
      req.user = 'local';
    }
  });

  // A JSON `null` (or absent) body must reach handlers as {} — dereferencing null is a
  // TypeError that would otherwise surface as a 500 instead of the handler's clean 400.
  app.addHook('preHandler', async (req) => {
    // Plugin routes keep their contract (absent body stays undefined for handlers).
    if (req.routeOptions?.url === '/api/plugins/:pluginId/*') return;
    if (req.body === null || req.body === undefined) req.body = {};
  });

  const need = (req: FastifyRequest, role: Role) => {
    if (!hasPermission(req.role, role)) throw new HttpError(403, `Requires ${role} role`);
  };

  const asDoc = (input: unknown): LabelDocument => {
    if (input === undefined || input === null) throw new HttpError(400, 'document is required');
    if (typeof input === 'string') return assertDocument(JSON.parse(input));
    return assertDocument(input);
  };

  /** A document given inline or by stored id. */
  const docFrom = (body: { document?: unknown; documentId?: string }): LabelDocument => {
    if (body.documentId) {
      const stored = store.get(body.documentId);
      if (!stored) throw new HttpError(404, `Document not found: ${body.documentId}`);
      return stored.document;
    }
    return asDoc(body.document);
  };

  const loadRecords = (doc: LabelDocument) => recordsForDocument(doc, loadOpts)
    .catch((e: unknown) => { throw new HttpError(400, `Data source: ${e instanceof Error ? e.message : String(e)}`); });

  const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
  const recordsFor = async (doc: LabelDocument, body: { record?: Record<string, unknown>; records?: Record<string, unknown>[]; allRecords?: boolean; formValues?: Record<string, string | number | boolean> }) => {
    // A malformed record must be refused: silently printing a defaults-only label is worse than an error.
    if (body.records !== undefined && !(Array.isArray(body.records) && body.records.every(isRecord))) throw new HttpError(400, 'records must be a list of objects');
    if (body.record !== undefined && !isRecord(body.record)) throw new HttpError(400, 'record must be an object');
    if (body.formValues !== undefined && !isRecord(body.formValues)) throw new HttpError(400, 'formValues must be an object');
    if (body.formValues && doc.form) {
      const errors = validateForm(doc.form, body.formValues);
      if (errors.length) throw new HttpError(422, errors.map((e) => e.message).join('; '));
      return [recordFromForm(doc, body.formValues)];
    }
    if (Array.isArray(body.records)) {
      if (!body.records.length) throw new HttpError(422, 'No records to print: the record list is empty', 'NO_RECORDS');
      return body.records;
    }
    if (body.allRecords) {
      const all = await loadRecords(doc);
      if (!all.length) throw new HttpError(422, 'No records to print: the data source returned nothing or the filter matched no record', 'NO_RECORDS');
      return all;
    }
    return [{ ...(doc.defaults ?? {}), ...(body.record ?? {}) }];
  };

  /** Reserve serial numbers so persistent counters advance across jobs. */
  const counterStart = (doc: LabelDocument, n: number) => store.counters.reserve(`doc:${doc.id}`, 0, 1, n);

  type PrintBody = {
    document?: unknown; documentId?: string; format?: PrintFormat; transport?: PrinterTarget['transport'];
    host?: string; port?: number; printer?: string; path?: string; copies?: number; dpi?: number;
    record?: Record<string, unknown>; records?: Record<string, unknown>[]; allRecords?: boolean;
    failover?: PrinterTarget[]; formValues?: Record<string, string | number | boolean>;
    printPassword?: string;
  };

  /** Run one side-effecting automation action; never throws (failures are returned). */
  const runAction = async (doc: LabelDocument, action: AutomationAction, record: Record<string, unknown>, user?: string): Promise<string | undefined> => {
    const ctx = { record: { ...(doc.defaults ?? {}), ...record }, defaults: doc.defaults, variables: doc.variables };
    try {
      switch (action.type) {
        case 'log':
          store.auditLog().record({ user, action: 'automation:log', documentId: doc.id, detail: interpolate(action.message, ctx) });
          break;
        case 'email':
          await mailer.send({ to: interpolate(action.to, ctx), subject: interpolate(action.subject, ctx), text: interpolate(action.body, ctx) });
          break;
        case 'webhook': {
          const url = new URL(interpolate(action.url, ctx));
          if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Webhook URL must be http(s)');
          if (!(options.allowHosts ?? []).includes(url.hostname)) throw new Error(`Webhook host not allowed: ${url.hostname} (add it to OPENLABEL_REST_HOSTS)`);
          const res = await fetch(url, {
            method: action.method ?? 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(8000),
            body: action.body ? interpolate(action.body, ctx) : JSON.stringify({ document: doc.id, record: ctx.record }),
            // The allow-list was checked for this host only; a redirect must not smuggle
            // the request to an internal address the operator never approved.
            redirect: 'manual',
          });
          if (res.status >= 300 && res.status < 400) throw new Error(`Webhook answered HTTP ${res.status} (redirects are not followed)`);
          if (!res.ok) throw new Error(`Webhook answered HTTP ${res.status}`);
          break;
        }
        case 'sql':
          await connections.execute(action.connection, action.statement, (action.params ?? []).map((p) => interpolate(p, ctx)));
          break;
        default: break;
      }
      return undefined;
    } catch (e) {
      const msg = `${action.type}: ${e instanceof Error ? e.message : String(e)}`;
      store.auditLog().record({ user, action: 'automation:failed', documentId: doc.id, detail: msg });
      return msg;
    }
  };

  /** Fingerprints of the running plugins a label uses (its `requires` plus what it visibly references). */
  const pluginsFor = (doc: LabelDocument) => {
    const used = new Set([...Object.keys(doc.requires ?? {}), ...referencedPlugins(doc)]);
    return plugins.fingerprints().filter((f) => used.has(f.id));
  };
  const usedPluginIds = (doc: LabelDocument) => [...new Set([...Object.keys(doc.requires ?? {}), ...referencedPlugins(doc)])];

  /** `reprint` replays a stored job: same records, serial start and clock, no beforePrint rerun. */
  const doPrint = async (body: PrintBody, user?: string, reprint?: { index: number; now: Date; plugins?: PrintJobRecord['plugins'] }) => {
    const doc = docFrom(body);
    const stored = store.get(doc.id);
    // Security and approval are judged on the STORED copy, so an edited inline copy cannot bypass them.
    const guard = stored?.document ?? doc;
    if (options.requireApproval) {
      if (!stored || stored.status !== 'approved') throw new HttpError(403, `Document '${doc.name}' is not approved for printing`, 'NOT_APPROVED');
      if (hashDocument(stored.document) !== hashDocument(doc)) throw new HttpError(403, 'The document differs from the approved version', 'NOT_APPROVED');
    }
    if (guard.security?.printPassword && !(body.printPassword && verifyPassword(body.printPassword, guard.security.printPassword))) {
      store.auditLog().record({ user, action: 'print-denied', documentId: doc.id, detail: 'wrong or missing print password' });
      throw new HttpError(401, 'This label is protected: a print password is required', 'PRINT_PASSWORD');
    }
    const format = body.format ?? 'zpl';
    if (!PRINT_FORMATS.has(format)) throw new HttpError(400, `Unsupported print format: ${format}`);
    const transports = ['tcp', 'cups', 'windows', 'file'];
    if (body.transport !== undefined && !transports.includes(body.transport)) throw new HttpError(400, `transport must be one of ${transports.join(', ')}`);
    if (body.failover !== undefined) {
      if (!Array.isArray(body.failover) || !body.failover.every((t) => isRecord(t) && transports.includes(t.transport as string))) {
        throw new HttpError(400, `failover must be a list of printer targets with transport ${transports.join(', ')}`);
      }
    }
    const first = await recordsFor(doc, body);
    // A reprint's records already went through beforePrint (computed fields are stored).
    const records = reprint ? first : first.map((r, i) => runBeforePrint(doc, r, i));
    const transport = body.transport ?? 'file';
    // Plugin drift (user decision: warn and audit, never block): the approved — or, for a reprint,
    // the originally printed — output came from other plugin code than what is loaded now.
    const used = usedPluginIds(doc);
    const approval = stored?.status === 'approved' && hashDocument(stored.document) === hashDocument(doc)
      ? stored.signatures.filter((s) => s.action === 'approve').at(-1) : undefined;
    const baseline = reprint?.plugins ?? approval?.plugins;
    const drift = baseline && used.length ? pluginDrift(baseline, plugins.fingerprints(), used, reprint ? 'the original print' : 'approval') : [];
    if (drift.length) {
      store.auditLog().record({ user, action: 'print:plugin-drift', documentId: doc.id, detail: drift.join('; ').slice(0, 500) });
    }
    const validPort = (p: unknown): boolean => p === undefined || (typeof p === 'number' && Number.isInteger(p) && p >= 1 && p <= 65535);
    if (!validPort(body.port) || (body.failover ?? []).some((t) => !validPort(t.port))) throw new HttpError(400, 'port must be an integer from 1 to 65535');
    pluginEvents.emit('print:before', { documentId: doc.id, format, records: records.length, user });
    let job: PrintJobRecord;
    try {
      job = await printLabel(doc, format, {
        transport, host: body.host, port: body.port, printer: body.printer,
        path: transport === 'file' ? (body.path ?? `${(doc.name || 'label').replace(/[^\w.-]+/g, '-')}.${format}`) : undefined,
        copies: body.copies, dpi: body.dpi, records, failover: body.failover, fileRoot: outputDir,
        // Serials are reserved inside printLabel only after preflight passes, so a
        // refused job never burns numbers; reprints reuse the original index verbatim.
        index: reprint?.index,
        allocateIndex: reprint ? undefined : () => counterStart(doc, records.length),
        now: reprint?.now,
      });
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      store.auditLog().record({ user, action: 'print-failed', documentId: doc.id, detail: message.slice(0, 300) });
      // Client-caused refusals (bad document/target) are 422s, not printer outages:
      // no onError automations, alert mail or plugin failure events for a bad request.
      if (isPrintRefusal(e)) throw new HttpError(422, message);
      for (const a of pendingActions(doc, 'onError', records[0] ?? {})) await runAction(doc, a, { ...(records[0] ?? {}), error: message }, user);
      if (alertEmail && mailer.enabled) {
        void mailer.send({ to: alertEmail, subject: `OpenLabel print failed: ${doc.name}`, text: `${message}\n\nDocument: ${doc.id}\nUser: ${user ?? 'unknown'}` }).catch(() => undefined);
      }
      pluginEvents.emit('print:failed', { documentId: doc.id, error: message, format, user });
      throw new HttpError(502, message);
    }
    job.plugins = pluginsFor(doc);
    store.printHistory().add(job);
    pluginEvents.emit('print:after', { documentId: doc.id, jobId: job.id, labels: job.labels, format, target: job.target, user, reprint: !!reprint });
    store.auditLog().record({ user, action: 'print', documentId: doc.id, detail: `${job.labels} label(s) → ${job.target ?? job.transport}` });
    const automationErrors: string[] = [];
    for (let i = 0; i < records.length; i++) {
      const rec = { ...records[i]!, job_id: job.id, labels: job.labels, printer: job.target ?? job.transport, user: user ?? '' };
      for (const a of pendingActions(doc, 'afterPrint', rec, i)) {
        const err = await runAction(doc, a, rec, user);
        if (err) automationErrors.push(err);
      }
    }
    const { document: _d, records: _r, ...summary } = job;
    return { ...summary, ...(automationErrors.length ? { automationErrors } : {}), ...(drift.length ? { pluginDrift: drift } : {}) };
  };

  // --- discovery ------------------------------------------------------------------
  app.get('/health', async () => ({ ok: true, name: 'openlabel', version: OPENLABEL_VERSION, boot: bootId }));
  app.get('/api/symbologies', async () => SYMBOLOGIES);
  /** Built-in templates plus any `*.json` label documents in <data>/templates. */
  // Cached by the files' (name,size,mtime) signature: re-reading/parsing up to 500
  // template files on every viewer-accessible GET was a cheap CPU/IO amplifier.
  let customTemplatesCache: { sig: string; entries: TemplateEntry[] } | undefined;
  const customTemplates = (): TemplateEntry[] => {
    if (!existsSync(userTemplatesDir)) return [];
    const names = readdirSync(userTemplatesDir).filter((n) => n.endsWith('.json')).slice(0, 500);
    const sig = names.map((n) => { try { const s = statSync(join(userTemplatesDir, n)); return `${n}:${s.size}:${s.mtimeMs}`; } catch { return n; } }).join('|');
    if (customTemplatesCache?.sig === sig) return customTemplatesCache.entries;
    const entries: TemplateEntry[] = [];
    for (const f of names) {
      try {
        const id = `user:${f.replace(/\.json$/, '')}`;
        entries.push(userTemplate(id, assertDocument(JSON.parse(readFileSync(join(userTemplatesDir, f), 'utf8')))));
      } catch { /* ignore invalid template files */ }
    }
    customTemplatesCache = { sig, entries };
    return entries;
  };
  const allTemplates = (): TemplateEntry[] => [...TEMPLATE_LIBRARY, ...plugins.getTemplates(), ...customTemplates()];
  app.get('/api/templates', async () => allTemplates().map(({ id, name, description }) => ({ id, name, description })));
  app.get('/api/templates/:id', async (req) => {
    const entry = allTemplates().find((t) => t.id === (req.params as { id: string }).id);
    if (!entry) throw new HttpError(404, 'Unknown template');
    return entry.build();
  });
  app.post('/api/templates', async (req) => {
    need(req, 'designer');
    const body = req.body as { id?: unknown; document?: unknown };
    if (body.id !== undefined && typeof body.id !== 'string') throw new HttpError(400, 'id must be a string');
    const doc = asDoc(body.document);
    const id = (body.id || doc.name).toLowerCase().replace(/[^\w-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
    if (!id) throw new HttpError(400, 'A template id or document name is required');
    mkdirSync(userTemplatesDir, { recursive: true });
    writeFileSync(join(userTemplatesDir, `${id}.json`), JSON.stringify(doc, null, 2));
    store.auditLog().record({ user: req.user, action: 'template-saved', detail: id });
    return { id: `user:${id}` };
  });
  app.get('/api/stock', async () => [...STOCK_PRESETS, ...plugins.getContributions().stockPresets]);

  // --- plugins (Phase 1: declarative) -----------------------------------------------------------
  // Changes are written immediately and take effect after a restart (POST /api/server/restart).
  app.get('/api/plugins', async (req) => {
    need(req, 'operator');
    // One scan per request: restartRequired's getter rescans (and rehashes) every plugin.
    const list = plugins.list();
    return { safeMode: plugins.safeMode, restartRequired: list.some((p) => p.pending), canRestart: !!options.restart, plugins: list };
  });
  app.get('/api/plugins/contributions', async () => plugins.getContributions());
  // Plugin code and assets for the browser (public like the web UI: plugins are installed by an admin
  // and their code runs in every designer; data files such as templates are not served here).
  app.get('/plugin-assets/:id/*', async (req, reply) => {
    const { id, '*': rel } = req.params as { id: string; '*': string };
    const a = plugins.asset(id, rel);
    if (!a) return reply.code(404).send({ error: 'Not found' });
    return reply.type(a.type).header('cache-control', 'no-cache').header('x-content-type-options', 'nosniff').send(readFileSync(a.path));
  });
  // --- server plugin runtime: routes under /api/plugins/<id>/…, host events, services --------------
  const pluginRoutes = new PluginRouteTable();
  pluginRoutes.register(app);
  const pluginEvents = new HostEventBus(plugins.logs);
  const onStoreChange = (e: { id: string; rev?: number; status?: string; by?: string }) =>
    pluginEvents.emit('document:changed', { documentId: e.id, rev: e.rev, status: e.status, user: e.by });
  store.on('change', onStoreChange);
  app.addHook('onReady', async () => {
    await plugins.activate({
      routes: pluginRoutes, events: pluginEvents, services: new ServiceRegistry(),
      documents: {
        get: (id) => { const s = store.get(id); return s ? { id: s.id, rev: s.rev, status: s.status, document: structuredClone(s.document) } : undefined; },
        list: () => store.list().map((d) => ({ id: d.id, name: d.name, rev: d.rev, status: d.status })),
      },
      audit: (e) => store.auditLog().record({ user: 'plugin', ...e }),
    });
  });

  // Plugin settings (admin). Secrets are write-only: the response says which are set, never their values.
  const manifestFor = (id: unknown) => {
    const m = typeof id === 'string' ? plugins.installedManifest(id) : undefined;
    if (!m) throw new HttpError(404, `Plugin not installed: ${String(id)}`);
    return m;
  };
  app.get('/api/plugins/config', async (req) => {
    need(req, 'admin');
    const m = manifestFor((req.query as { id?: unknown }).id);
    return { id: m.id, title: m.configuration?.title ?? m.displayName, properties: m.configuration?.properties ?? {}, ...plugins.config.view(m) };
  });
  app.post('/api/plugins/config', async (req) => {
    need(req, 'admin');
    const body = req.body as { id?: unknown; values?: unknown };
    const m = manifestFor(body.id);
    if (!isRecord(body.values)) throw new HttpError(400, 'values must be an object');
    let changed: string[];
    try { changed = plugins.config.update(m, body.values); } catch (e) { if (e instanceof ConfigError) throw new HttpError(400, e.message); throw e; }
    if (changed.length) store.auditLog().record({ user: req.user, action: 'plugin-config', detail: `${m.id}: ${changed.join(', ')}` });
    return { id: m.id, changed, ...plugins.config.view(m) };
  });
  app.get('/api/plugins/logs', async (req) => {
    need(req, 'admin');
    return { id: manifestFor((req.query as { id?: unknown }).id).id, lines: plugins.logs.get(String((req.query as { id?: unknown }).id)) };
  });
  app.post('/api/plugins/install', async (req) => {
    need(req, 'admin');
    const body = req.body as { name?: unknown; content?: unknown; replace?: unknown };
    if (typeof body.name !== 'string' || typeof body.content !== 'string' || !body.content) throw new HttpError(400, 'name and content (base64) are required');
    const info = plugins.install(body.name, Buffer.from(body.content, 'base64'), body.replace === true);
    store.auditLog().record({ user: req.user, action: 'plugin-installed', detail: `${info.id} ${info.version}${body.replace === true ? ' (replaced)' : ''}` });
    return info;
  });
  app.post('/api/plugins/enable', async (req) => {
    need(req, 'admin');
    const body = req.body as { id?: unknown; enabled?: unknown };
    if (typeof body.id !== 'string' || typeof body.enabled !== 'boolean') throw new HttpError(400, 'id and enabled (boolean) are required');
    const info = plugins.setEnabled(body.id, body.enabled);
    store.auditLog().record({ user: req.user, action: body.enabled ? 'plugin-enabled' : 'plugin-disabled', detail: body.id });
    return info;
  });
  app.post('/api/plugins/uninstall', async (req) => {
    need(req, 'admin');
    const body = req.body as { id?: unknown };
    if (typeof body.id !== 'string') throw new HttpError(400, 'id is required');
    plugins.uninstall(body.id);
    store.auditLog().record({ user: req.user, action: 'plugin-uninstalled', detail: body.id });
    return { uninstalled: body.id };
  });
  let restarting = false;
  app.post('/api/server/restart', async (req) => {
    need(req, 'admin');
    if (!options.restart) throw new HttpError(501, 'This server cannot restart itself; restart the process to apply plugin changes', 'NO_RESTART');
    if (restarting) return { restarting: true };
    restarting = true;
    store.auditLog().record({ user: req.user, action: 'server-restart', detail: 'requested from the API' });
    // Answer first; the restart closes every connection, including this one.
    const restart = options.restart;
    setTimeout(restart, 150);
    return { restarting: true };
  });
  app.get('/api/actions', async () => AUTOMATION_ACTIONS);
  app.get('/api/connections', async (req) => { need(req, 'operator'); return connections.list(); });
  app.get('/api/printers', async (req) => {
    need(req, 'operator');
    const system = await listSystemPrinters();
    return { system, cups: system, platform: process.platform };
  });
  app.post('/api/printers/status', async (req) => {
    need(req, 'operator');
    const body = req.body as { host?: unknown; port?: unknown; language?: 'zpl' | 'other' };
    if (typeof body.host !== 'string' || !body.host) throw new HttpError(400, 'host must be a non-empty string');
    const port = body.port ?? 9100;
    if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) throw new HttpError(400, 'port must be an integer from 1 to 65535');
    return probePrinter(body.host, port, body.language ?? 'zpl');
  });
  app.post('/api/printers/test', async (req) => {
    need(req, 'operator');
    const body = req.body as { host?: string; port?: number; transport?: PrinterTarget['transport']; printer?: string; format?: PrintFormat };
    const doc = sampleLabel();
    doc.name = 'Printer test';
    doc.objects = doc.objects.map((o) => (o.id === 'title' ? { ...o, text: 'OpenLabel test' } : o));
    return doPrint({ document: doc, format: body.format ?? 'zpl', transport: body.transport ?? 'tcp', host: body.host, port: body.port, printer: body.printer, record: { sku: 'TEST-0001' } }, req.user);
  });
  app.get('/api/stats', async (req) => {
    need(req, 'operator');
    const m = process.memoryUsage();
    return { rssMB: +(m.rss / 1048576).toFixed(1), heapMB: +(m.heapUsed / 1048576).toFixed(1), uptimeS: Math.round(process.uptime()) };
  });

  // --- rendering --------------------------------------------------------------------
  app.post('/api/render', async (req, reply) => {
    const body = req.body as PrintBody & { format?: RenderFormat; dpi?: number; side?: 'front' | 'back'; single?: boolean };
    // Loading the data source reads databases/REST/files: the same right as /api/data/query.
    if (body.allRecords) need(req, 'operator');
    const doc = docFrom(body);
    const format = body.format ?? 'svg';
    if (!Object.prototype.hasOwnProperty.call(MIME, format)) throw new HttpError(400, `Unsupported format: ${format}`);
    const records = await recordsFor(doc, body);
    // Never export a label with plugin content silently left out: name the missing plugin.
    await ensurePluginsFor(doc);
    const missing = [...new Set(records.flatMap((record) => missingPluginObjects(doc, { record, records })))];
    if (missing.length) throw new HttpError(422, `Cannot render: ${missing.join('; ')}`, 'PLUGIN_MISSING');
    let out: string | Buffer;
    try {
      out = await renderBatch(doc, format, records, {
        dpi: body.dpi ?? (format === 'svg' ? 96 : (['png', 'pdf', 'jpg', 'bmp', 'tiff', 'pbm'] as RenderFormat[]).includes(format) ? 300 : 203),
        side: body.side, single: body.single, copies: body.copies,
      });
    } catch (e) {
      // A requested output size we refuse is a bad request, not a server fault.
      if (e instanceof Error && (/^Output would be .* pixels \(limit/.test(e.message) || /^Cannot render/.test(e.message))) throw new HttpError(400, e.message);
      throw e;
    }
    return reply.type(MIME[format]).send(out);
  });

  app.post('/api/validate', async (req) => {
    const doc = (req.body as { document?: LabelDocument }).document;
    if (!doc || typeof doc !== 'object') return { valid: false, errors: ['document is required'], warnings: [] };
    // Structure and semantics: conditions, barcode data, symbols, automations.
    const result = lintDocument(doc as LabelDocument);
    const errors = [...new Set(result.errors.map((e) => (e.where === 'document' ? e.message : `${e.where}: ${e.message}`)))];
    const warnings = result.warnings.map((w) => `${w.where}: ${w.message}`);
    return { valid: errors.length === 0 && warnings.length === 0, errors, warnings };
  });

  // --- import -------------------------------------------------------------------------
  app.post('/api/import', async (req) => {
    const body = req.body as { content?: string; name?: string };
    if (typeof body.content !== 'string' || !body.content) throw new HttpError(400, 'content (base64) is required');
    if (body.name !== undefined && typeof body.name !== 'string') throw new HttpError(400, 'name must be a string');
    const bytes = Buffer.from(body.content, 'base64');
    if (isBTW(bytes)) {
      const info = btwOrBadRequest(bytes);
      const { importBTW } = await import('@openlabel/btw/node');
      try { return assertDocument(importBTW(info, body.name)); } catch (e) { throw new HttpError(400, `Invalid BTW file: ${(e as Error).message}`); }
    }
    const text = bytes.toString('utf8');
    if (text.trimStart().startsWith('<')) {
      let job: ReturnType<typeof parseBTXML>;
      try { job = parseBTXML(text); } catch (e) { throw new HttpError(400, (e as Error).message); }
      const doc = sampleLabel();
      doc.name = job.format ?? 'BTXML import';
      doc.data = { kind: 'inline', records: job.records };
      return doc;
    }
    return asDoc(text);
  });

  app.post('/api/btw/inspect', async (req) => {
    const body = req.body as { content?: string; strings?: boolean };
    if (typeof body.content !== 'string' || !body.content) throw new HttpError(400, 'content (base64) is required');
    const data = Buffer.from(body.content, 'base64');
    if (!isBTW(data)) throw new HttpError(400, 'Not a BTW file');
    const info = btwOrBadRequest(data);
    return {
      ...summarize(info),
      preview: { width: info.preview.width, height: info.preview.height },
      metadata: info.metadata,
      strings: body.strings ? scanStrings(info.container.data, 1) : undefined,
      blobs: scanBlobs(info.container.data).map(({ offset, type, length }) => ({ offset, type, length })),
    };
  });

  // --- centralized document store ---------------------------------------------------------
  app.get('/api/documents', async () => store.list());
  app.get('/api/documents/:id', async (req) => {
    const { id } = req.params as { id: string };
    const stored = store.get(id);
    if (!stored) throw new HttpError(404, 'Document not found');
    if ((req.query as { full?: string }).full) { need(req, 'admin'); return stored; }
    return { ...stored, revisions: stored.revisions.map(({ at, by, note }) => ({ at, by, note })) };
  });
  app.get('/api/documents/:id/revisions/:n', async (req) => {
    // Full historical documents: same gate as ?full=1 above, or the revisions list
    // would let any viewer enumerate retained history one revision at a time.
    need(req, 'admin');
    const { id, n } = req.params as { id: string; n: string };
    const rev = store.get(id)?.revisions[Number(n)];
    if (!rev) throw new HttpError(404, 'Revision not found');
    return rev;
  });
  app.post('/api/documents', async (req) => {
    need(req, 'designer');
    const body = req.body as { document?: unknown; note?: string; baseRev?: number; force?: boolean };
    // Record the plugins the label uses (doc.requires) so other installs know what it needs.
    const stored = store.put(syncRequires(asDoc(body.document)), { by: req.user, note: body.note, baseRev: body.force ? undefined : body.baseRev });
    return { id: stored.id, rev: stored.rev, revisions: stored.revisions.length, status: stored.status };
  });
  app.delete('/api/documents/:id', async (req) => {
    need(req, 'admin');
    return { deleted: store.delete((req.params as { id: string }).id, req.user) };
  });

  /** Signed workflow step: submit → review → approve/reject → retire. The caller's name is the signer. */
  app.post('/api/documents/:id/transition', async (req) => {
    const { id } = req.params as { id: string };
    const body = req.body as { action?: Signature['action']; reason?: unknown };
    const action = body.action;
    if (!action || !['submit', 'approve', 'reject', 'retire'].includes(action)) throw new HttpError(400, 'action must be submit, approve, reject or retire');
    if (body.reason !== undefined && typeof body.reason !== 'string') throw new HttpError(400, 'reason must be a string');
    need(req, action === 'submit' ? 'designer' : 'admin');
    const doc = store.get(id)?.document;
    // An approval also records the plugins whose code shapes the label's output (drift is warned at print).
    const updated = store.transition(id, action, req.user ?? 'unknown', body.reason ?? '', options.fourEyes, action === 'approve' && doc ? { plugins: pluginsFor(doc) } : {});
    return { id, status: updated.status, signature: updated.signatures.at(-1) };
  });

  /** Server-sent events: one `change` event whenever the document is saved, signed, synced or deleted. */
  app.get('/api/documents/:id/events', (req, reply) => {
    const { id } = req.params as { id: string };
    if (!store.get(id)) return reply.code(404).send({ error: `Document not found: ${id}` });
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive', 'access-control-allow-origin': '*' });
    res.write(': connected\n\n');
    const onChange = (e: { id: string }) => { if (e.id === id) res.write(`event: change\ndata: ${JSON.stringify(e)}\n\n`); };
    store.on('change', onChange);
    const ping = setInterval(() => res.write(': ping\n\n'), 25_000);
    const close = () => { clearInterval(ping); store.off('change', onChange); };
    req.raw.on('close', close);
  });

  app.get('/api/audit', async (req) => {
    need(req, 'admin');
    return store.auditLog().list(Number((req.query as { limit?: string }).limit ?? 100));
  });
  app.get('/api/audit/verify', async (req) => { need(req, 'admin'); return store.auditLog().verify(); });
  app.post('/api/security/hash', async (req) => {
    need(req, 'designer'); // scrypt is synchronous CPU work: not for the viewer role
    const password = (req.body as { password?: unknown }).password;
    if (typeof password !== 'string' || !password) throw new HttpError(400, 'password must be a non-empty string');
    return { hash: hashPassword(password) };
  });

  // --- fonts ----------------------------------------------------------------------------------
  app.get('/api/fonts', async () => listFonts(fontsDir).map(({ family, custom, file }) => ({ family, custom, ...(custom ? { file: file.split(/[\\/]/).pop() } : {}) })));
  app.get('/api/fonts/files', async () => readdirSync(fontsDir).filter((f) => /\.(ttf|otf)$/i.test(f)));
  app.get('/api/fonts/file/:name', async (req, reply) => {
    const name = (req.params as { name: string }).name;
    if (!/^[\w. -]+\.(ttf|otf)$/i.test(name)) throw new HttpError(400, 'Invalid font file name');
    const file = join(fontsDir, name);
    if (!existsSync(file)) throw new HttpError(404, 'Font not found');
    return reply.type('font/ttf').header('cache-control', 'public, max-age=3600').send(readFileSync(file));
  });
  app.post('/api/fonts', async (req) => {
    need(req, 'designer');
    const body = req.body as { name?: string; content?: string };
    if (typeof body.name !== 'string' || typeof body.content !== 'string' || !body.name || !body.content) {
      throw new HttpError(400, 'name and content (base64) are required');
    }
    const name = body.name.replace(/[^\w. -]/g, '_');
    if (!/\.(ttf|otf)$/i.test(name)) throw new HttpError(400, 'Only .ttf and .otf fonts are supported');
    const bytes = Buffer.from(body.content, 'base64');
    if (bytes.length > 12 * 1024 * 1024) throw new HttpError(413, 'Font is larger than 12 MB');
    const family = fontFamilyOf(bytes);
    if (!family) throw new HttpError(400, 'Not a valid TrueType/OpenType font');
    // Replacing a family under a new filename must remove the old file, or both stay
    // listed and the browser registers two faces for one family (old glyphs can win).
    for (const f of listFonts(fontsDir)) {
      if (f.custom && f.family === family && f.file && f.file !== join(fontsDir, name)) rmSync(f.file, { force: true });
    }
    writeFileSync(join(fontsDir, name), bytes);
    addFontDir(fontsDir);
    store.auditLog().record({ user: req.user, action: 'font-added', detail: `${family} (${name})` });
    return { family, file: name };
  });
  app.delete('/api/fonts/:name', async (req) => {
    need(req, 'admin');
    const name = (req.params as { name: string }).name;
    if (!/^[\w. -]+\.(ttf|otf)$/i.test(name)) throw new HttpError(400, 'Invalid font file name');
    rmSync(join(fontsDir, name), { force: true });
    addFontDir(fontsDir);
    return { deleted: name };
  });

  // --- sync between servers --------------------------------------------------------------------
  app.post('/api/sync/receive', async (req) => {
    need(req, 'admin');
    const stored = (req.body as { stored?: import('./store.js').StoredDocument }).stored;
    if (!stored?.id || !stored.document) throw new HttpError(400, 'stored document is required');
    assertDocument(stored.document);
    const saved = store.putSynced({ ...stored, status: stored.status ?? 'draft', signatures: stored.signatures ?? [], revisions: stored.revisions ?? [] }, req.user);
    // Report honestly when a tombstone kept the document deleted, so the pusher does
    // not record it as pushed (and re-push it on every sync).
    return { ok: saved, id: stored.id, ...(saved ? {} : { keptDeleted: true }) };
  });
  app.post('/api/sync', async (req) => {
    need(req, 'admin');
    const body = req.body as { url?: unknown; token?: unknown; direction?: unknown };
    if (typeof body.url !== 'string' || !body.url) throw new HttpError(400, 'url of the other OpenLabel server is required');
    if (body.token !== undefined && typeof body.token !== 'string') throw new HttpError(400, 'token must be a string');
    const direction = body.direction ?? 'both';
    if (direction !== 'push' && direction !== 'pull' && direction !== 'both') throw new HttpError(400, 'direction must be push, pull or both');
    let protocol: string;
    try { protocol = new URL(body.url).protocol; } catch { throw new HttpError(400, 'url must be a valid http(s) URL'); }
    if (!['http:', 'https:'].includes(protocol)) throw new HttpError(400, 'url must be http(s)');
    try { return await syncDocuments(store, body.url, body.token, direction, req.user); }
    catch (e) { throw new HttpError(502, `Sync failed: ${(e as Error).message}`); }
  });

  // --- monitors (database polling) -----------------------------------------------------------------
  const monitors = new Monitors(join(dataDir, 'monitors.json'),
    async (c) => {
      const stored = store.get(c.documentId);
      if (!stored) throw new Error(`Document not found: ${c.documentId}`);
      return recordsForDocument(stored.document, loadOpts);
    },
    async (c, rows) => {
      await doPrint({ documentId: c.documentId, format: c.format, records: rows, failover: c.target ? [c.target] : undefined }, `monitor:${c.id}`);
    });
  // Restart monitors persisted by a previous run (seen keys persisted alongside, so
  // rows printed before the restart are not reprinted).
  for (const cfg of monitors.savedConfigs()) {
    void monitors.start(cfg).catch((e) => console.warn(`OpenLabel: could not restart monitor ${cfg.id}: ${e instanceof Error ? e.message : String(e)}`));
  }
  app.get('/api/monitors', async (req) => { need(req, 'operator'); return monitors.list(); });
  app.post('/api/monitors/start', async (req) => {
    need(req, 'admin');
    const c = req.body as Partial<MonitorConfig> & { intervalSec?: unknown };
    if (typeof c.id !== 'string' || typeof c.documentId !== 'string' || typeof c.keyField !== 'string' || !c.id || !c.documentId || !c.keyField) {
      throw new HttpError(400, 'id, documentId and keyField must be strings');
    }
    if (c.intervalSec !== undefined && (typeof c.intervalSec !== 'number' || !Number.isFinite(c.intervalSec) || c.intervalSec <= 0 || c.intervalSec > 86_400)) {
      throw new HttpError(400, 'intervalSec must be a number from 0 to 86400 (one day)');
    }
    if (!store.get(c.documentId)) throw new HttpError(404, `Document not found: ${c.documentId}`);
    const state = await monitors.start({ intervalSec: 30, ...c } as MonitorConfig);
    return state;
  });
  app.post('/api/monitors/:id/poll', async (req) => {
    need(req, 'operator');
    return { printed: await monitors.poll((req.params as { id: string }).id) };
  });
  app.post('/api/monitors/:id/stop', async (req) => { need(req, 'admin'); return { stopped: monitors.stop((req.params as { id: string }).id) }; });
  app.delete('/api/monitors/:id', async (req) => { need(req, 'admin'); return { stopped: monitors.stop((req.params as { id: string }).id) }; });

  // --- forms, GS1, i18n, encryption ---------------------------------------------------------
  app.post('/api/forms/validate', async (req) => {
    const body = req.body as { form?: { fields: [] }; values?: Record<string, string | number | boolean> };
    if (!Array.isArray(body.form?.fields)) throw new HttpError(400, 'form with fields is required');
    // validateForm dereferences each field, so a malformed definition would be a 500 instead of a clear refusal.
    const fields = body.form!.fields as unknown[];
    if (fields.some((f) => !isRecord(f) || typeof f.name !== 'string')) {
      throw new HttpError(400, 'form.fields must be a list of objects with a string name');
    }
    if (body.values !== undefined && !isRecord(body.values)) throw new HttpError(400, 'values must be an object');
    return { errors: validateForm(body.form, body.values ?? {}) };
  });
  app.post('/api/gs1/encode', async (req) => {
    const values = (req.body as { values?: unknown }).values ?? {};
    if (!isRecord(values) || !Object.values(values).every((v) => typeof v === 'string' || typeof v === 'number')) {
      throw new HttpError(400, 'values must map AIs to strings');
    }
    try { return { data: encodeGS1(Object.fromEntries(Object.entries(values).map(([k, v]) => [k, String(v)]))) }; }
    catch (e) { throw new HttpError(400, (e as Error).message); }
  });
  app.post('/api/gs1/parse', async (req) => {
    const data = (req.body as { data?: unknown }).data ?? '';
    if (typeof data !== 'string') throw new HttpError(400, 'data must be a string');
    try { return { values: parseGS1(data) }; }
    catch (e) { throw new HttpError(400, e instanceof Error ? e.message : String(e)); }
  });
  app.post('/api/i18n/export', async (req) => {
    const body = req.body as { phrases?: Record<string, Record<string, string>>; sourceLang?: string };
    return { tmx: toTMX(body.phrases ?? {}, { sourceLang: body.sourceLang }) };
  });
  app.post('/api/i18n/import', async (req) => {
    const tmx = (req.body as { tmx?: unknown }).tmx;
    if (tmx !== undefined && typeof tmx !== 'string') throw new HttpError(400, 'tmx must be a string');
    return { phrases: parseTMX(tmx ?? '') };
  });
  app.post('/api/documents/encrypt', async (req) => {
    need(req, 'designer');
    const body = req.body as { document?: unknown; password?: unknown };
    if (typeof body.password !== 'string' || !body.password) throw new HttpError(400, 'password must be a non-empty string');
    return { payload: encryptDocument(JSON.stringify(asDoc(body.document)), body.password) };
  });
  app.post('/api/documents/decrypt', async (req) => {
    need(req, 'designer');
    const body = req.body as { payload?: unknown; password?: unknown };
    if (typeof body.payload !== 'string' || typeof body.password !== 'string' || !body.payload || !body.password) {
      throw new HttpError(400, 'payload and password must be strings');
    }
    try { return { document: asDoc(decryptDocument(body.payload, body.password)) }; }
    catch (e) { if (e instanceof DocumentError) throw e; throw new HttpError(401, 'Wrong password or corrupted payload'); }
  });

  // --- data ----------------------------------------------------------------------------------
  app.post('/api/data/query', async (req) => {
    need(req, 'operator');
    const records = await loadRecords(docFrom(req.body as PrintBody));
    return { count: records.length, records: records.slice(0, 1000) };
  });

  // --- QZ Tray signing (optional) --------------------------------------------------------------
  // Public certificate for the browser's setCertificatePromise, and RSA signatures over the
  // hex digest QZ Tray hands out — the same contract as QZ's sample signing servers.
  app.get('/api/qz/cert', async (req, reply) => {
    need(req, 'operator');
    if (!qzCertificate) throw new HttpError(404, 'No QZ certificate configured (set OPENLABEL_QZ_CERTIFICATE_PATH)');
    return reply.type('text/plain; charset=utf-8').send(qzCertificate);
  });
  const qzSign = async (req: FastifyRequest, reply: FastifyReply) => {
    need(req, 'operator');
    if (!qzKey) throw new HttpError(503, 'QZ signing is not configured (set OPENLABEL_QZ_PRIVATE_KEY_PATH)');
    const source = (req.method === 'GET' ? req.query : req.body) as Record<string, unknown> | undefined;
    const request = typeof source?.request === 'string' ? source.request : typeof source?.data === 'string' ? source.data : '';
    const alg = typeof source?.alg === 'string' ? source.alg.toUpperCase() : 'SHA512';
    const digestHexLength: Record<string, number> = { SHA1: 40, SHA256: 64, SHA512: 128 };
    const expected = digestHexLength[alg];
    if (!expected) throw new HttpError(400, `Unsupported alg '${alg}' (use SHA1, SHA256 or SHA512)`);
    if (!new RegExp(`^[0-9a-fA-F]{${expected}}$`).test(request)) {
      throw new HttpError(400, `request must be a ${expected}-character hex ${alg} digest`);
    }
    const signer = createSign(`RSA-${alg}`);
    signer.update(request);
    return reply.type('text/plain; charset=utf-8').send(signer.sign(qzKey, 'base64'));
  };
  app.get('/api/qz/sign', qzSign);
  app.post('/api/qz/sign', qzSign);

  // --- printing -----------------------------------------------------------------------------
  app.post('/api/print', async (req) => { need(req, 'operator'); return doPrint(req.body as PrintBody, req.user); });
  app.get('/api/reprints', async (req) => { need(req, 'operator'); return store.printHistory().list(Number((req.query as { limit?: string }).limit ?? 50)); });
  app.post('/api/reprints/:id', async (req) => {
    need(req, 'operator');
    const job = store.printHistory().find((req.params as { id: string }).id);
    if (!job?.document || !job.targetSpec) throw new HttpError(404, 'Print job not found');
    return doPrint(
      { document: job.document, format: job.format, records: job.records, copies: job.copies, failover: [job.targetSpec], printPassword: (req.body as { printPassword?: string } | undefined)?.printPassword },
      req.user,
      { index: job.index ?? 0, now: job.renderedAt ? new Date(job.renderedAt) : new Date(job.at), plugins: job.plugins },
    );
  });

  // --- integrations: File Drop and TCP socket --------------------------------------------------
  type Trigger = { documentId: string; format?: PrintFormat; target?: PrinterTarget };
  const triggerPrint = async (t: Trigger, records: Record<string, unknown>[], source: string): Promise<boolean> => {
    try {
      await doPrint({ documentId: t.documentId, format: t.format, records, failover: t.target ? [t.target] : undefined }, source);
      return true;
    } catch (e) {
      store.auditLog().record({ user: source, action: 'print-failed', documentId: t.documentId, detail: String(e) });
      return false;
    }
  };
  /** Trigger prints still running, so shutdown can drain them instead of abandoning them mid-job. */
  const inflightPrints = new Set<Promise<boolean>>();
  const trackPrint = (p: Promise<boolean>): void => {
    inflightPrints.add(p);
    void p.then(() => inflightPrints.delete(p), () => inflightPrints.delete(p));
  };
  /** Established socket-trigger clients per server, so stop/restart can destroy them
   *  (server.close() alone leaves live connections printing through the old app). */
  const socketClientSets = new Map<NetServer, Set<Socket>>();
  const closeSocketServer = async (srv: NetServer | undefined): Promise<void> => {
    if (!srv) return;
    const set = socketClientSets.get(srv);
    if (set) {
      for (const s of set) s.destroy();
      socketClientSets.delete(srv);
    }
    // Await the close callback (bounded): rebinding the same port immediately after
    // an unawaited close() can race the listen handle release (EADDRINUSE).
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 2000);
      timer.unref?.();
      srv.close(() => { clearTimeout(timer); resolve(); });
    });
  };
  type SocketOpts = NonNullable<typeof socketTriggerOpts>;
  const launchSocket = async (o: SocketOpts): Promise<{ srv: NetServer; clients: Set<Socket> }> => {
    const clients = new Set<Socket>();
    const srv = await startSocketTrigger({
      port: o.port,
      host: o.host,
      onConnection: (s) => { clients.add(s); s.on('close', () => clients.delete(s)); },
      onLine: async (line) => {
        try {
          const msg = JSON.parse(line) as Record<string, unknown> | Record<string, unknown>[];
          const records = Array.isArray(msg) ? msg : (msg.records as Record<string, unknown>[] | undefined) ?? [msg];
          const docId = !Array.isArray(msg) && typeof msg.documentId === 'string' ? msg.documentId : o.documentId;
          if (!docId) return 'ERR no documentId';
          const p = triggerPrint({ documentId: docId, format: o.format, target: o.target }, records, 'socket');
          trackPrint(p); // tracked so shutdown drains socket prints too, not just file-drop
          return await p ? 'OK' : 'ERR print failed';
        } catch (e) {
          return `ERR ${e instanceof Error ? e.message : String(e)}`;
        }
      },
    });
    return { srv, clients };
  };

  app.post('/api/watch/start', async (req) => {
    need(req, 'admin');
    const body = req.body as Trigger & { id?: unknown; directory?: unknown };
    if (typeof body.documentId !== 'string' || !body.documentId || !store.get(body.documentId)) throw new HttpError(400, 'documentId of a stored document is required');
    if (body.id !== undefined && typeof body.id !== 'string') throw new HttpError(400, 'id must be a string');
    if (body.directory !== undefined && typeof body.directory !== 'string') throw new HttpError(400, 'directory must be a string');
    const directory = resolve(dataDir, body.directory ?? 'drop');
    if (directory !== dataDir && !directory.startsWith(dataDir + sep)) throw new HttpError(400, 'directory must be inside the data directory');
    mkdirSync(directory, { recursive: true });
    const id = body.id ?? `watch-${watchers.size + 1}`;
    watchers.get(id)?.close();
    watchers.set(id, watchFileDrop({
      directory,
      extensions: ['.csv', '.json'],
      onFile: (path, contents) => {
        const text = contents.toString('utf8');
        const records = path.toLowerCase().endsWith('.json')
          ? ((p) => (Array.isArray(p) ? p : [p]))(JSON.parse(text))
          : parseDelimited(text, ',');
        trackPrint(triggerPrint(body, records, `file-drop:${id}`));
      },
    }));
    return { id, directory };
  });
  app.post('/api/watch/stop', async (req) => {
    need(req, 'admin');
    const id = (req.body as { id?: string }).id ?? '';
    const w = watchers.get(id);
    w?.close();
    watchers.delete(id);
    return { stopped: !!w };
  });
  // Serialized: concurrent starts (same-port restarts) must not interleave
  // close/launch/restore and orphan a bound trigger nobody can stop.
  let socketStartChain: Promise<unknown> = Promise.resolve();
  const startSocketImpl = async (body: Trigger & { port: number; host?: string }): Promise<{ port: number }> => {
    // Each line: a JSON record, a JSON array of records, or {"documentId":…, "records":[…]}
    // Bind the new trigger BEFORE closing the old one so a failed replacement (port in
    // use) does not destroy a working trigger — except when replacing on the SAME port:
    // the old server still owns it, so it must close (awaited) first or the bind always
    // fails; if that rebind then fails, restore the previous trigger on the same port.
    const opts: SocketOpts = { port: body.port, host: body.host ?? '127.0.0.1', documentId: body.documentId, format: body.format, target: body.target };
    const samePortPrev = socketServer && socketPort === body.port ? socketTriggerOpts : undefined;
    if (socketServer && socketPort === body.port) {
      await closeSocketServer(socketServer);
      socketServer = undefined;
      socketPort = undefined;
      socketTriggerOpts = undefined;
    }
    let launched: Awaited<ReturnType<typeof launchSocket>>;
    try {
      launched = await launchSocket(opts);
    } catch (e) {
      if (samePortPrev) {
        try {
          const back = await launchSocket(samePortPrev);
          socketServer = back.srv;
          socketPort = samePortPrev.port;
          socketTriggerOpts = samePortPrev;
          socketClientSets.set(back.srv, back.clients);
        } catch { /* the restore failed too; surface the original error */ }
      }
      throw new HttpError(400, `Could not listen on port ${body.port}: ${(e as Error).message}`);
    }
    const prev = socketServer;
    socketServer = launched.srv;
    socketPort = body.port;
    socketTriggerOpts = opts;
    socketClientSets.set(launched.srv, launched.clients);
    await closeSocketServer(prev);
    return { port: body.port };
  };
  app.post('/api/socket/start', async (req) => {
    need(req, 'admin');
    const body = req.body as Trigger & { port?: unknown; host?: unknown };
    if (typeof body.port !== 'number' || !Number.isInteger(body.port) || body.port < 1 || body.port > 65535) {
      throw new HttpError(400, 'port must be an integer from 1 to 65535');
    }
    if (body.host !== undefined && typeof body.host !== 'string') throw new HttpError(400, 'host must be a string');
    const run = socketStartChain.then(() => startSocketImpl(body as Trigger & { port: number; host?: string }));
    socketStartChain = run.catch(() => undefined);
    return run;
  });
  app.post('/api/socket/stop', async (req) => {
    need(req, 'admin');
    await closeSocketServer(socketServer);
    socketServer = undefined;
    socketPort = undefined;
    socketTriggerOpts = undefined;
    return { stopped: true };
  });

  // --- static web UI with SPA fallback ---------------------------------------------------------
  const webDir = findWebDir(options.webDir);
  if (webDir) {
    void app.register(fastifyStatic, { root: webDir, prefix: '/', maxAge: '1h', immutable: false });
    const indexHtml = readFileSync(join(webDir, 'index.html'));
    app.setNotFoundHandler((req, reply) => {
      if (req.method === 'GET' && !req.url.startsWith('/api/')) return reply.type('text/html').send(indexHtml);
      return reply.code(404).send({ error: 'Not found' });
    });
  }

  app.setErrorHandler((error: Error & { statusCode?: number; code?: string; validation?: unknown }, _req, reply: FastifyReply) => {
    const status = error.statusCode ?? (error instanceof DocumentError || error instanceof SyntaxError ? 400 : 500);
    if (status >= 500) app.log.error(error);
    void reply.code(status).send({
      error: status >= 500 && !(error.statusCode) ? `Internal error: ${error.message}` : error.message,
      ...(error instanceof HttpError && error.code ? { code: error.code } : {}),
      ...(error instanceof ConflictError ? { code: 'CONFLICT', currentRev: error.current } : {}),
      ...(error instanceof PluginError ? { ...(error.data ?? {}), ...(error.code ? { code: error.code } : {}) } : {}),
      ...(error instanceof TransitionError ? { code: 'TRANSITION' } : {}),
    });
  });

  app.addHook('onClose', async () => {
    store.off('change', onStoreChange);
    await monitors.stopAll();
    for (const w of watchers.values()) w.close();
    // Drain tracked prints (file-drop + socket) still in flight BEFORE disposing
    // plugins, so a draining job needing a plugin renderer doesn't fail on unload.
    // Bounded, and re-snapshots so prints tracked after the first snapshot also drain.
    const drainDeadline = Date.now() + 5000;
    while (inflightPrints.size && Date.now() < drainDeadline) {
      await Promise.allSettled([...inflightPrints]);
    }
    await plugins.dispose();
    await closeSocketServer(socketServer);
    socketServer = undefined;
    socketPort = undefined;
    socketTriggerOpts = undefined;
    await Promise.all([connections.close(), mailer.close()]);
  });

  return app;
}

/** Start with environment configuration; refuses insecure network exposure. */
export async function startServer(opts: { port?: number; host?: string; dataDir?: string; webDir?: string; safeMode?: boolean } = {}) {
  const host = opts.host ?? process.env.HOST ?? '127.0.0.1';
  const tokens = parseTokens(process.env.OPENLABEL_TOKENS ?? (process.env.OPENLABEL_TOKEN ? `${process.env.OPENLABEL_TOKEN}:admin` : ''));
  if (!['127.0.0.1', 'localhost', '::1'].includes(host) && !Object.keys(tokens).length) {
    console.warn(`Listening on ${host} without OPENLABEL_TOKENS: the API only answers loopback clients.`);
  }
  let restarting: Promise<void> | undefined;
  let disposed = false;
  const make = () => {
    const instance = buildServer({
      dataDir: opts.dataDir, webDir: opts.webDir, tokens,
      requireApproval: process.env.OPENLABEL_REQUIRE_APPROVAL === '1',
      fourEyes: process.env.OPENLABEL_FOUR_EYES === '1',
      allowHosts: (process.env.OPENLABEL_REST_HOSTS ?? '').split(',').map((s) => s.trim()).filter(Boolean),
      plugins: opts.safeMode ? false : undefined,
      restart: () => { void restart(); },
    });
    // An external close (not one made by restart itself) cancels any pending restart:
    // a server the embedder closed must not come back 150 ms later on its own.
    instance.addHook('onClose', async () => { if (!restarting) disposed = true; });
    return instance;
  };
  let app = make();
  try {
    await app.listen({ port: opts.port ?? Number(process.env.PORT ?? 3000), host });
  } catch (e) {
    await app.close().catch(() => undefined); // dispose plugins activated for the failed start
    throw e;
  }
  // Restarts reuse the port actually bound (port 0 = random in desktop mode).
  const port = (app.server.address() as { port: number }).port;

  /**
   * In-process restart: close the running app (watchers, monitors, sockets, DB pools, open
   * connections) and build a fresh one on the same address, so plugin changes take effect
   * without a process manager. Works the same under node, the Bun binary and desktop mode.
   */
  const restart = (): Promise<void> => {
    if (disposed) return Promise.resolve();
    return (restarting ??= (async () => {
    try {
      await app.close();
      for (let attempt = 1; ; attempt++) {
        let next: ReturnType<typeof make> | undefined;
        try {
          next = make();
          await next.listen({ port, host });
          app = next;
          console.log(`OpenLabel restarted on ${host}:${port}`);
          return;
        } catch (e) {
          await next?.close().catch(() => undefined);
          if (attempt >= 20) throw e;
          await new Promise((r) => setTimeout(r, 250));
        }
      }
    } catch (e) {
      // Never leave a process that serves nothing: exit so a supervisor (systemd, Docker) restarts it.
      console.error(`OpenLabel restart failed: ${e instanceof Error ? e.message : String(e)}`);
      process.exit(1);
    } finally {
      restarting = undefined;
    }
  })());
  };

  const urlHost = host.includes(':') ? `[${host}]` : host;
  return {
    get app() { return app; },
    restart,
    url: `http://${host === '0.0.0.0' ? '127.0.0.1' : urlHost}:${port}`,
  };
}

export { DocumentStore } from './store.js';
export { PluginManager, PluginError } from './plugins/manager.js';
export { doctorPlugin, type DoctorReport } from './plugins/doctor.js';
export { syncDocuments } from './sync.js';
