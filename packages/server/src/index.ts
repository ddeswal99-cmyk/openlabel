import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import fastifyStatic from '@fastify/static';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, type FSWatcher } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Server as NetServer, Socket } from 'node:net';
import {
  AUTOMATION_ACTIONS, STOCK_PRESETS, SYMBOLOGIES, TEMPLATE_LIBRARY, assertDocument, encodeGS1, interpolate, lintDocument, parseGS1, parseTMX,
  pendingActions, recordFromForm, runBeforePrint, sampleLabel, syncRequires, referencedPlugins, ensurePluginsFor, missingPluginObjects, toTMX, userTemplate, validateDocument, validateForm,
  DocumentError, type AutomationAction, type LabelDocument, type RenderFormat, type TemplateEntry,
} from '@openlabel/core';
import {
  addFontDir, decryptDocument, encryptDocument, fontFamilyOf, hasPermission, hashPassword, listFonts, listSystemPrinters,
  hostAllowed, isPrintRefusal, parseDelimited, printLabel, probePrinter, recordsForDocument, renderBatch, startSocketTrigger, verifyPassword, watchFileDrop,
  type PrintFormat, type PrinterTarget, type PrintJobRecord, type Role,
} from '@openlabel/core/node';
import { isBTW, parseBTW, parseBTXML, scanBlobs, scanStrings, summarize } from '@openlabel/btw';
import { ConflictError, DocumentStore, hashDocument, TransitionError, type Signature } from './store.js';
import { Connections } from './db.js';
import { Mailer, mailConfigFromEnv, type MailConfig } from './mail.js';
import { Monitors, type MonitorConfig } from './monitors.js';
import { syncDocuments } from './sync.js';
import { PluginError, PluginManager, type InstallCandidate } from './plugins/manager.js';
import { PolicyError } from './plugins/policy.js';
import { Logger, errorInfo, isLogLevel, redact, LOG_LEVELS, type LogLevel } from './log.js';
import { PluginRouteTable } from './plugins/dispatcher.js';
import { compareVersions, parseVersion, pluginDrift, PLUGIN_API_VERSION } from '@openlabel/plugin-api';
import { ConfigError, HostEventBus, ServiceRegistry } from './plugins/server-host.js';
import { FEATURE_KEYS, UserError, UserStore, noPluginContributions, toPublicUser as toPublic, type FeatureKey, type PublicUser, type SignupMode } from './users.js';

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
  /** Structured logger (startServer passes one shared across restarts); default: from the environment, file only. */
  log?: Logger;
  /** Load plugins from <dataDir>/plugins (default: on unless OPENLABEL_PLUGINS=off). Off = safe mode. */
  plugins?: boolean;
  /** Provided by startServer: restarts the server in-process (reloads plugins). */
  restart?: () => void;
  /**
   * Enable user accounts (signup/signin with server-side sessions). Legacy OPENLABEL_TOKENS
   * bearer tokens keep working alongside. Off (default in buildServer) preserves the
   * token/loopback behaviour exactly; startServer turns it on unless opted out.
   */
  auth?: boolean;
  /** First-run signup mode; the admin can change it later (persisted in users.json). */
  signupMode?: SignupMode;
  /** First-run admin password instead of a generated temporary one (never must-change). */
  adminPassword?: string;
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
  interface FastifyRequest {
    role: Role;
    user?: string;
    /** The signed-in account (user-auth mode only); undefined for legacy tokens / loopback. */
    account?: PublicUser;
    /** How the request authenticated: 'session' (cookie), 'bearer-session', 'token' or 'loopback'. */
    authVia?: string;
    /** The raw session token when authVia is a session kind (for logout/CSRF). */
    sessionToken?: string;
  }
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
  // Request ids are random (not req-1, req-2…) so lines from different restarts never collide.
  const app = Fastify({ logger: false, bodyLimit: 32 * 1024 * 1024, forceCloseConnections: true, genReqId: () => randomBytes(5).toString('hex') });
  const dataDir = resolve(options.dataDir ?? process.env.OPENLABEL_DATA_DIR ?? join(homedir(), '.openlabel'));
  const logger = options.log ?? Logger.fromEnv(dataDir, { console: 'off' });
  const ownLogger = !options.log;
  const log = {
    server: logger.scope('server'), http: logger.scope('http'), auth: logger.scope('auth'), users: logger.scope('users'),
    print: logger.scope('print'), render: logger.scope('render'), data: logger.scope('data'), automation: logger.scope('automation'),
    plugins: logger.scope('plugins'), docs: logger.scope('documents'), triggers: logger.scope('triggers'), web: logger.scope('web'),
  };
  const outputDir = join(dataDir, 'output');
  mkdirSync(outputDir, { recursive: true, mode: 0o700 });
  const store = new DocumentStore(dataDir);
  const tokenList = Object.entries(options.tokens ?? {}).map(([t, v]) => [t, typeof v === 'string' ? { role: v, name: `${v}-${t.slice(0, 3)}` } : v] as const);
  // User accounts (optional here so embedded/tests keep the exact legacy behaviour;
  // startServer enables them for real deployments). Seeding prints the one-time admin
  // password to the console exactly once — it is never stored or shown again.
  const envSignupMode = (v: string | undefined): SignupMode | undefined => (v === 'open' || v === 'approval' || v === 'off' ? v : undefined);
  const userStore = options.auth ? new UserStore(dataDir, {
    adminPassword: options.adminPassword ?? process.env.OPENLABEL_ADMIN_PASSWORD,
    signupMode: options.signupMode ?? envSignupMode(process.env.OPENLABEL_SIGNUP),
    onAdminCreated: (username, temporaryPassword) => {
      // The password itself goes to the console only, never to the log.
      log.auth.warn('first-run administrator account created with a temporary password (printed on the console)', { username });
      console.log([
        '',
        '================================================================',
        `  OpenLabel first run: administrator account "${username}" created.`,
        `  Temporary password: ${temporaryPassword}`,
        '  Sign in with it and change the password immediately.',
        '  (Set OPENLABEL_ADMIN_PASSWORD before first run to choose your own.)',
        '================================================================',
        '',
      ].join('\n'));
    },
  }) : undefined;
  const SESSION_COOKIE = 'openlabel_session';
  const parseCookies = (header: string | undefined): Map<string, string> => {
    const out = new Map<string, string>();
    for (const part of (header ?? '').split(';')) {
      const eq = part.indexOf('=');
      if (eq > 0 && !out.has(part.slice(0, eq).trim())) out.set(part.slice(0, eq).trim(), part.slice(eq + 1).trim());
    }
    return out;
  };
  const setSessionCookie = (req: FastifyRequest, reply: FastifyReply, token: string) => {
    // Behind a TLS-terminating proxy the request arrives as http: OPENLABEL_SECURE_COOKIES=1 forces Secure.
    const secure = req.protocol === 'https' || process.env.OPENLABEL_SECURE_COOKIES === '1' ? '; Secure' : '';
    reply.header('set-cookie', `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${7 * 24 * 60 * 60}${secure}`);
  };
  const clearSessionCookie = (reply: FastifyReply) => {
    reply.header('set-cookie', `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
  };
  const connections = new Connections(process.env, dataDir, options.connections);
  const mailer = new Mailer(options.mail ?? mailConfigFromEnv());
  const alertEmail = options.alertEmail ?? process.env.OPENLABEL_ALERT_EMAIL;
  const userTemplatesDir = join(dataDir, 'templates');
  const fontsDir = join(dataDir, 'fonts');
  mkdirSync(fontsDir, { recursive: true, mode: 0o700 });
  addFontDir(fontsDir);
  // File data sources may read the data directory, but never the server's own state in it
  // (accounts and sessions, plugin code/secrets, stored documents, logs, counters, monitors).
  const PRIVATE_DATA = /^(users\.json|counters\.json(\.bak|\.corrupt)?|deleted\.json|monitors[^/]*\.json|[^/]*\.jsonl|[^/]*\.lock|[^/]*\.tmp|[^/]*\.corrupt)$|^(plugins|plugin-data|documents|fonts|templates|logs)(\/|$)|^\./;
  // Case-insensitive file systems (Windows, macOS): `LOGS/x` is `logs/x`.
  const foldCase = process.platform === 'win32' || process.platform === 'darwin';
  // A log directory set inside the data dir (OPENLABEL_LOG_DIR) is private wherever it is.
  const logDir = logger.file ? dirname(logger.file) : undefined;
  const inLogDir = (rel: string) => {
    if (!logDir) return false;
    const abs = resolve(dataDir, rel);
    const [a, d] = foldCase ? [abs.toLowerCase(), logDir.toLowerCase()] : [abs, logDir];
    return a === d || a.startsWith(d + sep);
  };
  const sandboxDeny = (rel: string) => PRIVATE_DATA.test(foldCase ? rel.toLowerCase() : rel) || inLogDir(rel);
  const loadOpts = { sandbox: dataDir, sandboxDeny, allowHosts: options.allowHosts ?? [], sql: (c: string, q: string) => connections.select(c, q) };
  const plugins = new PluginManager(dataDir, { version: OPENLABEL_VERSION, apiVersion: PLUGIN_API_VERSION }, options.plugins ?? process.env.OPENLABEL_PLUGINS !== 'off',
    (_line, level, id, message) => logger.write(level, `plugin:${id}`, message));
  /** Changes on every (re)start: lets a browser tell that an in-process restart finished. */
  const bootId = randomBytes(6).toString('hex');
  const watchers = new Map<string, FSWatcher>();
  let socketServer: NetServer | undefined;
  let socketPort: number | undefined;
  /** Options the running socket trigger was started with (to restore it if a same-port replacement fails). */
  let socketTriggerOpts: { port: number; host: string; documentId?: string; format?: PrintFormat; target?: PrinterTarget } | undefined;

  // --- auth: only /api is protected; the static UI is public --------------------
  // With user accounts enabled a request may authenticate by session cookie (CSRF-checked
  // on mutations), by a session token as Bearer, or by a legacy OPENLABEL_TOKENS bearer —
  // in that order. Legacy tokens are service credentials and keep working unchanged.
  app.decorateRequest('role', 'viewer');
  app.decorateRequest('account', undefined);
  app.decorateRequest('authVia', undefined);
  app.decorateRequest('sessionToken', undefined);
  /** Auth endpoints reachable without a session (signup/login themselves are the credential). */
  const PUBLIC_AUTH_PATHS = new Set(['/api/auth/config', '/api/auth/signup', '/api/auth/login']);
  /** What a must-change-password session may still do. */
  const MUST_CHANGE_ALLOWED = new Set(['/api/auth/config', '/api/auth/me', '/api/auth/change-password', '/api/auth/logout']);
  // --- anonymous log budget ----------------------------------------------------------------------
  // Unauthenticated callers (failed sign-ins, probes) may write a bounded number of lines per
  // address, so a flood cannot rotate away the log (and with it the trace of the flood).
  const anonBudget = new Map<string, { n: number; reset: number; dropped: number }>();
  const ANON_LINES_PER_MIN = 120;
  const anonMayLog = (ip: string): boolean => {
    const now = Date.now();
    let b = anonBudget.get(ip);
    if (!b || b.reset <= now) {
      if (b?.dropped) log.auth.warn('log lines from an unauthenticated address were suppressed', { ip, suppressed: b.dropped, perMinute: ANON_LINES_PER_MIN });
      b = { n: 0, reset: now + 60_000, dropped: 0 };
      anonBudget.set(ip, b);
      if (anonBudget.size > 10_000) for (const [k, v] of anonBudget) if (v.reset <= now) anonBudget.delete(k);
    }
    if (++b.n <= ANON_LINES_PER_MIN) return true;
    if (b.n === ANON_LINES_PER_MIN + 1) log.auth.warn('too many log lines from an unauthenticated address: suppressing for the rest of the minute', { ip });
    b.dropped++;
    return false;
  };

  // --- request log: one line per request, with who, how long and the outcome -------------------
  app.addHook('onRequest', async (req, reply) => {
    reply.header('x-request-id', req.id);
    reply.header('x-content-type-options', 'nosniff');
    const barePath = req.url.split('?')[0]!;
    if (barePath.startsWith('/api/')) reply.header('referrer-policy', 'no-referrer');
    else reply.header('x-frame-options', 'SAMEORIGIN');
    if (/^\/api\/(auth\/|logs($|\/)|documents($|\/))/.test(barePath)) reply.header('cache-control', 'no-store');
    if (logger.enabled('trace')) log.http.trace(`→ ${req.method} ${req.url.split('?')[0]}`, { reqId: req.id, ip: req.ip, ua: req.headers['user-agent'] });
  });
  app.addHook('onResponse', async (req, reply) => {
    const path = req.url.split('?')[0]!;
    const status = reply.statusCode;
    // Polling and static files are trace; API calls debug; client errors info; server errors are logged by the error handler.
    const quiet = path === '/health' || path.startsWith('/api/logs') || /\/events$/.test(path);
    const level: LogLevel = status >= 500 ? 'warn' : status >= 400 ? (quiet ? 'debug' : 'info') : quiet || !path.startsWith('/api/') ? 'trace' : 'debug';
    if (!logger.enabled(level)) return;
    if (!req.user && status >= 400 && !anonMayLog(req.ip)) return;
    const len = reply.getHeader('content-length');
    log.http[level](`${req.method} ${path} ${status}`, {
      reqId: req.id, ms: Math.round(reply.elapsedTime * 10) / 10, ip: req.ip,
      ...(req.user ? { user: req.user } : {}), ...(req.authVia ? { via: req.authVia } : {}),
      ...(len !== undefined ? { bytes: Number(len) } : {}),
      ...(req.url.includes('?') ? { query: Object.keys((req.query ?? {}) as object).join(',') } : {}),
    });
  });

  app.addHook('onRequest', async (req, reply) => {
    // Judge the path the router will use: %61pi/… decodes to api/… and must not skip authentication.
    const rawPath = req.url.split('?')[0]!;
    let decoded = rawPath;
    try { decoded = decodeURIComponent(rawPath); } catch { /* malformed escape: keep raw */ }
    const routed = req.routeOptions?.url ?? '';
    if (!rawPath.startsWith('/api/') && !decoded.startsWith('/api/') && !routed.startsWith('/api/')) return;
    if (PUBLIC_AUTH_PATHS.has(decoded)) return;
    const header = req.headers.authorization ?? '';
    // HTTP auth schemes are case-insensitive and may use extra separating whitespace.
    const given = /^Bearer[ \t]+(.+)$/i.exec(header)?.[1]?.trim() ?? '';
    if (userStore) {
      // 1) Session cookie (the browser path). A stale bearer token in localStorage must not
      //    shadow a valid session, so the cookie wins; mutations then need the CSRF header.
      const rawCookie = parseCookies(req.headers.cookie).get(SESSION_COOKIE);
      let cookieToken = rawCookie;
      try { cookieToken = rawCookie ? decodeURIComponent(rawCookie) : undefined; } catch { cookieToken = rawCookie; }
      const byCookie = cookieToken ? userStore.verifySession(cookieToken) : undefined;
      if (byCookie && byCookie.user.status === 'active') {
        req.account = toPublic(byCookie.user);
        req.role = byCookie.user.role;
        req.user = byCookie.user.username;
        req.authVia = 'session';
        req.sessionToken = cookieToken!;
        if (byCookie.user.mustChangePassword && !MUST_CHANGE_ALLOWED.has(decoded)) {
          return reply.code(403).send({ error: 'You must change your password before continuing', code: 'MUST_CHANGE_PASSWORD' });
        }
        if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)
          && !userStore.checkCsrf(req.sessionToken, req.headers['x-csrf-token'] as string | undefined)) {
          log.auth.warn('CSRF check failed', { reqId: req.id, user: req.user, method: req.method, path: decoded, ip: req.ip, hasHeader: !!req.headers['x-csrf-token'] });
          return reply.code(403).send({ error: 'Missing or invalid CSRF token', code: 'CSRF' });
        }
        return;
      }
      // 2) Legacy bearer tokens (OPENLABEL_TOKENS / OPENLABEL_TOKEN), unchanged.
      const legacy = given ? tokenList.find(([t]) => safeEqual(t, given)) : undefined;
      if (legacy) {
        req.role = legacy[1].role;
        req.user = legacy[1].name;
        req.authVia = 'token';
        return;
      }
      // 3) A session token presented as Bearer (API clients; not ambient, so no CSRF needed).
      const byBearer = given ? userStore.verifySession(given) : undefined;
      if (byBearer && byBearer.user.status === 'active') {
        req.account = toPublic(byBearer.user);
        req.role = byBearer.user.role;
        req.user = byBearer.user.username;
        req.authVia = 'bearer-session';
        req.sessionToken = given;
        if (byBearer.user.mustChangePassword && !MUST_CHANGE_ALLOWED.has(decoded)) {
          return reply.code(403).send({ error: 'You must change your password before continuing', code: 'MUST_CHANGE_PASSWORD' });
        }
        return;
      }
      if (anonMayLog(req.ip)) log.auth.debug('unauthenticated API request', { reqId: req.id, path: decoded, ip: req.ip, hadCookie: !!rawCookie, hadBearer: !!given });
      return reply.code(401).send({ error: 'Unauthorized' });
    }
    if (tokenList.length) {
      const match = tokenList.find(([t]) => safeEqual(t, given));
      if (!match) { if (anonMayLog(req.ip)) log.auth.debug('bad or missing bearer token', { reqId: req.id, path: decoded, ip: req.ip, hadBearer: !!given }); return reply.code(401).send({ error: 'Unauthorized' }); }
      req.role = match[1].role;
      req.user = match[1].name;
      req.authVia = 'token';
    } else {
      if (!isLoopback(req.ip)) { if (anonMayLog(req.ip)) log.auth.info('remote request refused: no tokens configured', { ip: req.ip, path: decoded }); return reply.code(401).send({ error: 'Remote access requires OPENLABEL_TOKENS' }); }
      // Loopback-admin is only safe for genuinely local names: a DNS-rebinding page
      // resolves its domain to 127.0.0.1 but arrives with its own Host header.
      const hostName = (req.headers.host ?? '').toLowerCase().replace(/:\d+$/, '').replace(/^\[(.*)\]$/, '$1');
      if (!['localhost', '127.0.0.1', '::1'].includes(hostName)) { if (anonMayLog(req.ip)) log.auth.warn('loopback request with a foreign Host header refused (DNS rebinding?)', { host: hostName, path: decoded }); return reply.code(403).send({ error: 'Invalid Host header' }); }
      // Loopback-admin is ambient authority: a cross-origin page's simple (no-preflight)
      // POST could otherwise hit body-less admin endpoints (restart, trigger stops).
      if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
        // Canonical host compare: lowercase, schemeless, default ports (80/443) dropped —
        // Origin https://127.0.0.1 and Host 127.0.0.1:443 are the same origin.
        const canon = (authority: string): string => {
          try {
            const u = new URL(`http://${authority}`);
            const port = u.port && u.port !== '80' && u.port !== '443' ? `:${u.port}` : '';
            return `${u.hostname.toLowerCase()}${port}`;
          } catch { return authority.toLowerCase(); }
        };
        const origin = req.headers.origin;
        const referer = req.headers.referer;
        let crossOrigin = req.headers['sec-fetch-site'] === 'cross-site';
        try {
          if (origin) crossOrigin = canon(new URL(origin).host) !== canon(req.headers.host ?? '');
          else if (referer) crossOrigin = canon(new URL(referer).host) !== canon(req.headers.host ?? '');
        } catch { crossOrigin = true; }
        if (crossOrigin) { log.auth.warn('cross-origin loopback request refused', { path: decoded, origin: typeof origin === 'string' ? origin.slice(0, 120) : undefined }); return reply.code(403).send({ error: 'Cross-origin request refused', code: 'CSRF' }); }
      }
      req.role = 'admin';
      req.user = 'local';
      req.authVia = 'loopback';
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
    if (!hasPermission(req.role, role)) {
      log.auth.info('refused: role too low', { reqId: req.id, user: req.user, role: req.role, needs: role, path: req.url.split('?')[0] });
      throw new HttpError(403, `Requires ${role} role`);
    }
  };

  /**
   * Per-account feature switches (admin-managed). Legacy token and loopback callers have
   * no account and keep full access; administrators are never feature-gated (they manage
   * the switches, and gating them could only lock the server's operator out).
   */
  const needFeature = (req: FastifyRequest, feature: FeatureKey) => {
    if (!req.account || req.account.role === 'admin') return;
    if (!req.account.features[feature]) {
      log.auth.info('refused: feature off for account', { reqId: req.id, user: req.user, feature, path: req.url.split('?')[0] });
      throw new HttpError(403, `The '${feature}' feature is disabled for your account`, 'FEATURE_DISABLED');
    }
  };
  /** Print destinations and the feature each one needs (on top of `printing`). */
  const TRANSPORT_FEATURE: Record<string, FeatureKey> = { tcp: 'printNetwork', cups: 'printSystem', windows: 'printSystem', file: 'printFile', download: 'printDownload' };
  const TRANSPORT_NAME: Record<string, string> = { tcp: 'network printers', cups: 'system printers', windows: 'system printers', file: 'saving print files on the server', download: 'downloading print files' };
  const hasFeature = (req: FastifyRequest, feature: FeatureKey): boolean => !req.account || req.account.role === 'admin' || !!req.account.features[feature];
  const needTransport = (req: FastifyRequest, transport: string) => {
    const f = TRANSPORT_FEATURE[transport];
    if (f && !hasFeature(req, f)) {
      log.auth.info('refused: print destination off for account', { reqId: req.id, user: req.user, transport, feature: f });
      throw new HttpError(403, `Printing to ${TRANSPORT_NAME[transport]} is disabled for your account`, 'FEATURE_DISABLED');
    }
  };
  /** Whether the caller may use one plugin: the plugins feature plus the account's plugin allow-list. */
  const pluginAllowed = (req: FastifyRequest, pluginId: string): boolean => {
    if (!req.account || req.account.role === 'admin') return true;
    if (!req.account.features.plugins) return false;
    return !req.account.pluginAllow || req.account.pluginAllow.includes(pluginId);
  };
  const userError = (e: unknown): never => {
    if (e instanceof UserError) throw new HttpError(e.statusCode, e.message, e.code);
    throw e;
  };

  // --- user accounts: signup / signin / sessions -------------------------------------
  const auditUser = (req: FastifyRequest, action: string, detail?: string) => {
    const by = req.user ?? 'anonymous';
    log.users.info(action, { by, ...(detail ? { detail } : {}) });
    try { store.auditLog().record({ user: by, action, detail }); } catch (e) { log.server.error('could not write the audit log', { err: errorInfo(e) }); }
  };
  /** Cross-origin form posts must not be able to drive signup/signin (login CSRF). */
  const rejectCrossOrigin = (req: FastifyRequest) => {
    const origin = req.headers.origin;
    if (!origin) return;
    let host: string;
    try { host = new URL(origin).host; } catch { throw new HttpError(403, 'Invalid Origin header'); }
    if (host !== (req.headers.host ?? '')) throw new HttpError(403, 'Cross-origin authentication request refused');
  };
  const loginAttempts = new Map<string, { count: number; resetAt: number }>();
  /** Bound throttle maps: expired entries are swept (and oldest evicted past the cap), so
   *  rotating source addresses cannot grow them without limit. */
  const sweepThrottle = (map: Map<string, { count: number; resetAt: number }>) => {
    if (map.size <= 10_000) return;
    const now = Date.now();
    for (const [k, v] of map) { if (v.resetAt <= now) map.delete(k); if (map.size <= 10_000) return; }
    for (const k of map.keys()) { if (map.size <= 10_000) break; map.delete(k); }
  };
  /** Per-IP failed-attempt budget (the per-account lockout lives in the user store). Only
   *  failures count, so a busy NAT with many legitimate sign-ins is not throttled. */
  const loginThrottled = (key: string): boolean => {
    const hit = loginAttempts.get(key);
    return !!hit && hit.resetAt > Date.now() && hit.count >= 30;
  };
  const signupAttempts = new Map<string, { count: number; resetAt: number }>();
  /** Successful sign-ups per IP per 10 minutes: each one costs a scrypt hash and a
   *  whole-file rewrite, so an unauthenticated loop must not be able to burn CPU/disk. */
  const signupThrottled = (key: string): boolean => {
    const hit = signupAttempts.get(key);
    return !!hit && hit.resetAt > Date.now() && hit.count >= 10;
  };
  const recordSignup = (key: string): void => {
    sweepThrottle(signupAttempts);
    const now = Date.now();
    const hit = signupAttempts.get(key);
    if (!hit || hit.resetAt <= now) signupAttempts.set(key, { count: 1, resetAt: now + 10 * 60 * 1000 });
    else hit.count += 1;
  };
  const recordLoginFailure = (key: string): void => {
    sweepThrottle(loginAttempts);
    const now = Date.now();
    const hit = loginAttempts.get(key);
    if (!hit || hit.resetAt <= now) loginAttempts.set(key, { count: 1, resetAt: now + 10 * 60 * 1000 });
    else hit.count += 1;
  };
  const openSessionFor = (req: FastifyRequest, reply: FastifyReply, userId: string) => {
    const session = userStore!.startSession(userId);
    setSessionCookie(req, reply, session.sessionToken);
    return session;
  };

  app.get('/api/auth/config', async (req) => {
    void req;
    return { authEnabled: !!userStore, signupMode: userStore ? userStore.signupMode : 'off' };
  });
  app.post('/api/auth/signup', async (req, reply) => {
    if (!userStore) throw new HttpError(501, 'User accounts are not enabled on this server');
    rejectCrossOrigin(req);
    const body = req.body as { username?: unknown; password?: unknown; displayName?: unknown; email?: unknown };
    if (signupThrottled(req.ip)) { if (anonMayLog(req.ip)) log.auth.warn('sign-up throttled', { ip: req.ip }); throw new HttpError(429, 'Too many sign-ups from this address. Try again later.', 'LOCKED'); }
    let result: ReturnType<UserStore['signup']>;
    try { result = userStore.signup(body); } catch (e) { recordSignup(req.ip); if (anonMayLog(req.ip)) log.auth.info('sign-up refused', { ip: req.ip, username: typeof body.username === 'string' ? body.username.slice(0, 40) : undefined, reason: (e as Error).message }); userError(e); }
    log.auth.info('account signed up', { username: result!.user.username, pending: result!.pending, ip: req.ip });
    recordSignup(req.ip);
    auditUser(req, 'user-signup', `${result!.user.username}${result!.pending ? ' (pending approval)' : ''}`);
    if (result!.pending) return reply.code(201).send({ user: result!.user, pending: true });
    const session = openSessionFor(req, reply, result!.user.id);
    return reply.code(201).send({ user: result!.user, csrfToken: session.csrfToken, expiresAt: session.expiresAt });
  });
  app.post('/api/auth/login', async (req, reply) => {
    if (!userStore) throw new HttpError(501, 'User accounts are not enabled on this server');
    rejectCrossOrigin(req);
    const body = req.body as { username?: unknown; password?: unknown };
    const who = typeof body.username === 'string' ? body.username.trim().toLowerCase().slice(0, 40) : undefined;
    if (loginThrottled(req.ip)) { if (anonMayLog(req.ip)) log.auth.warn('sign-in throttled for this address', { ip: req.ip, username: who }); throw new HttpError(429, 'Too many sign-in attempts. Try again later.', 'LOCKED'); }
    let auth: ReturnType<UserStore['authenticate']>;
    try { auth = userStore.authenticate(body.username, body.password); }
    catch (e) {
      recordLoginFailure(req.ip);
      const code = (e as UserError).code;
      if (anonMayLog(req.ip)) log.auth[code === 'LOCKED' ? 'warn' : 'info']('sign-in failed', { username: who, ip: req.ip, status: (e as UserError).statusCode, ...(code ? { code } : {}) });
      userError(e);
    }
    log.auth.info('signed in', { username: auth!.user.username, role: auth!.user.role, ip: req.ip });
    setSessionCookie(req, reply, auth!.sessionToken);
    try { store.auditLog().record({ user: auth!.user.username, action: 'user-login' }); } catch { /* best-effort */ }
    return { user: auth!.user, csrfToken: auth!.csrfToken, expiresAt: auth!.expiresAt };
  });
  app.post('/api/auth/logout', async (req, reply) => {
    if (!userStore) throw new HttpError(501, 'User accounts are not enabled on this server');
    if (req.sessionToken) userStore.logout(req.sessionToken);
    log.auth.info('signed out', { username: req.account?.username ?? req.user, ip: req.ip });
    clearSessionCookie(reply);
    return { loggedOut: true, ...(req.account ? { user: req.account.username } : {}) };
  });
  app.get('/api/auth/me', async (req) => {
    if (!userStore) return { user: { username: req.user ?? 'local', role: req.role, features: Object.fromEntries(FEATURE_KEYS.map((k) => [k, true])) }, csrfToken: null };
    if (!req.account) {
      // Legacy-token caller: synthesize an all-features identity so the UI treats it as signed in.
      return { user: { username: req.user ?? 'token', role: req.role, legacy: true, features: Object.fromEntries(FEATURE_KEYS.map((k) => [k, true])) }, csrfToken: null };
    }
    // The session's CSRF token is stable across /me calls, so every tab holds the same
    // usable token (rotating here used to invalidate the other tabs' tokens).
    const csrfToken = req.sessionToken ? userStore.currentCsrf(req.sessionToken) : null;
    return { user: req.account, csrfToken };
  });
  app.post('/api/auth/change-password', async (req) => {
    if (!userStore) throw new HttpError(501, 'User accounts are not enabled on this server');
    if (!req.account || req.authVia === 'token') throw new HttpError(403, 'Changing a password requires a signed-in user account');
    const body = req.body as { currentPassword?: unknown; newPassword?: unknown };
    try { userStore.changePassword(req.account.id, body.currentPassword, body.newPassword, req.sessionToken); }
    catch (e) {
      if (e instanceof UserError && e.statusCode === 401) { recordLoginFailure(req.ip); auditUser(req, 'user-password-change-failed'); }
      log.auth.info('password change refused', { username: req.account.username, reason: (e as Error).message });
      userError(e);
    }
    auditUser(req, 'user-password-changed');
    const csrfToken = req.sessionToken ? userStore.rotateCsrf(req.sessionToken) : null;
    const fresh = userStore.byId(req.account.id);
    return { user: fresh ? toPublic(fresh) : req.account, csrfToken };
  });

  // --- user administration (admin only) ------------------------------------------------
  app.get('/api/users', async (req) => {
    if (!userStore) throw new HttpError(501, 'User accounts are not enabled on this server');
    need(req, 'admin');
    // Installed plugins, so per-user plugin allow-lists can be picked from them.
    return { users: userStore.list(), settings: { signupMode: userStore.signupMode }, features: FEATURE_KEYS, plugins: plugins.list().map(({ id, displayName, version }) => ({ id, displayName, version })) };
  });
  app.post('/api/users', async (req) => {
    if (!userStore) throw new HttpError(501, 'User accounts are not enabled on this server');
    need(req, 'admin');
    const body = req.body as { username?: unknown; password?: unknown; role?: unknown; status?: unknown; features?: unknown; displayName?: unknown; email?: unknown; mustChangePassword?: unknown };
    let created!: PublicUser;
    try { created = userStore.createUser(body); } catch (e) { userError(e); }
    auditUser(req, 'user-created', `${created!.username} (${created!.role})`);
    return { user: created };
  });
  app.patch('/api/users/:id', async (req) => {
    if (!userStore) throw new HttpError(501, 'User accounts are not enabled on this server');
    need(req, 'admin');
    const { id } = req.params as { id: string };
    const target = userStore.byId(id);
    if (!target) throw new HttpError(404, 'User not found');
    const body = req.body as { role?: unknown; status?: unknown; features?: unknown; pluginAllow?: unknown; displayName?: unknown; email?: unknown };
    // Self-lockout guards: an admin must not demote/disable their own account (the store
    // separately refuses to strand the server without an active administrator).
    if (req.account && req.account.id === id) {
      if (body.status !== undefined && body.status !== 'active') throw new HttpError(400, 'You cannot disable your own account');
      if (body.role !== undefined && body.role !== 'admin') throw new HttpError(400, 'You cannot demote your own account');
    }
    let updated!: PublicUser;
    try { updated = userStore.updateUser(id, body); } catch (e) { userError(e); }
    auditUser(req, 'user-updated', `${target.username}: ${Object.keys(body).join(', ')}`);
    return { user: updated };
  });
  app.post('/api/users/:id/reset-password', async (req) => {
    if (!userStore) throw new HttpError(501, 'User accounts are not enabled on this server');
    need(req, 'admin');
    const { id } = req.params as { id: string };
    const target = userStore.byId(id);
    if (!target) throw new HttpError(404, 'User not found');
    try { userStore.resetPassword(id, (req.body as { password?: unknown }).password); } catch (e) { userError(e); }
    auditUser(req, 'user-password-reset', target.username);
    return { reset: true, mustChangePassword: true };
  });
  app.delete('/api/users/:id', async (req) => {
    if (!userStore) throw new HttpError(501, 'User accounts are not enabled on this server');
    need(req, 'admin');
    const { id } = req.params as { id: string };
    if (req.account && req.account.id === id) throw new HttpError(400, 'You cannot delete your own account');
    const target = userStore.byId(id);
    if (!target) throw new HttpError(404, 'User not found');
    try { userStore.deleteUser(id); } catch (e) { userError(e); }
    auditUser(req, 'user-deleted', target.username);
    return { deleted: id };
  });
  app.post('/api/users/settings', async (req) => {
    if (!userStore) throw new HttpError(501, 'User accounts are not enabled on this server');
    need(req, 'admin');
    const mode = (req.body as { signupMode?: unknown }).signupMode;
    if (mode !== 'open' && mode !== 'approval' && mode !== 'off') throw new HttpError(400, 'signupMode must be open, approval or off');
    try { userStore.setSignupMode(mode); } catch (e) { userError(e); }
    auditUser(req, 'signup-mode', mode);
    return { settings: { signupMode: mode } };
  });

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

  const dataSourceInfo = (doc: LabelDocument) => {
    const d = doc.data as { kind?: string; path?: string; url?: string; connection?: string } | undefined;
    return { documentId: doc.id, kind: d?.kind ?? 'none', ...(d?.path ? { path: d.path } : {}), ...(d?.url ? { host: (() => { try { return new URL(d.url!).host; } catch { return 'invalid'; } })() } : {}), ...(d?.connection ? { connection: d.connection } : {}) };
  };
  const loadRecords = (doc: LabelDocument, limit?: number) => {
    const started = Date.now();
    return recordsForDocument(doc, limit !== undefined ? { ...loadOpts, limit } : loadOpts).then((rows) => {
      log.data.debug('data source loaded', { ...dataSourceInfo(doc), records: rows.length, ms: Date.now() - started });
      return rows;
    }, (e: unknown) => {
      log.data.warn('data source failed', { ...dataSourceInfo(doc), ms: Date.now() - started, err: errorInfo(e) });
      throw new HttpError(400, `Data source: ${String(redact(e instanceof Error ? e.message : String(e)))}`);
    });
  };

  const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
  const recordsFor = async (doc: LabelDocument, body: { record?: Record<string, unknown>; records?: Record<string, unknown>[]; allRecords?: boolean; formValues?: Record<string, string | number | boolean> }, limit?: number) => {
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
      const all = await loadRecords(doc, limit);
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
    const started = Date.now();
    log.automation.debug(`running ${action.type} action`, { documentId: doc.id, user });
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
          if (!hostAllowed(options.allowHosts ?? [], url.toString())) throw new Error(`Webhook host not allowed: ${url.hostname} (add it to OPENLABEL_REST_HOSTS)`);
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
      log.automation.debug(`${action.type} action done`, { documentId: doc.id, ms: Date.now() - started });
      return undefined;
    } catch (e) {
      const msg = `${action.type}: ${e instanceof Error ? e.message : String(e)}`;
      log.automation.warn(`${action.type} action failed`, { documentId: doc.id, user, ms: Date.now() - started, err: errorInfo(e) });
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

  const PRINT_MIME: Record<string, string> = { zpl: 'application/octet-stream', epl: 'application/octet-stream', tspl: 'application/octet-stream', tspl2: 'application/octet-stream', pdf: 'application/pdf', png: 'image/png' };
  /** A download's files: a safe base name with the format's extension, numbered per PNG image. */
  const downloadFiles = (parts: Buffer[], format: string, path: string | undefined, docName: string) => {
    const leaf = (path ?? '').split(/[\\/]/).pop() ?? '';
    const base = (leaf.replace(/\.[^.]*$/, '') || docName || 'label').replace(/[^\w.-]+/g, '-').replace(/^[-.]+/, '').slice(0, 80) || 'label';
    return parts.map((b, i) => ({ name: `${base}${parts.length > 1 ? `-${i + 1}` : ''}.${format}`, mime: PRINT_MIME[format] ?? 'application/octet-stream', data: b.toString('base64') }));
  };

  /** `reprint` replays a stored job: same records, serial start and clock, no beforePrint rerun. */
  /** Approval and print-password gates, judged on the STORED copy so an edited inline copy cannot bypass them. */
  const withStoredPrintPassword = (doc: LabelDocument, stored: ReturnType<typeof store.get>): LabelDocument => {
    const hash = stored?.document.security?.printPassword;
    if (!hash || (doc.security?.printPassword && doc.security.printPassword !== PASSWORD_PLACEHOLDER)) return doc;
    return { ...doc, security: { ...doc.security, printPassword: hash } };
  };
  const guardOutput = (doc: LabelDocument, printPassword: string | undefined, user: string | undefined, opts: { testPrint?: boolean; gatePasswordHash?: string } = {}) => {
    const stored = store.get(doc.id);
    const guard = stored?.document ?? doc;
    if (options.requireApproval && !opts.testPrint) {
      if (!stored || stored.status !== 'approved') throw new HttpError(403, `Document '${doc.name}' is not approved for printing`, 'NOT_APPROVED');
      if (hashDocument(stored.document) !== hashDocument(withStoredPrintPassword(doc, stored))) throw new HttpError(403, 'The document differs from the approved version', 'NOT_APPROVED');
    }
    // A reprint is gated on the JOB SNAPSHOT's password hash, not the current stored
    // document's: removing the password from the stored label must not silently
    // unprotect reprints of jobs printed while it was protected.
    const gateHash = opts.gatePasswordHash !== undefined ? opts.gatePasswordHash : guard.security?.printPassword;
    if (gateHash && !(printPassword && verifyPassword(printPassword, gateHash))) {
      store.auditLog().record({ user, action: 'print-denied', documentId: doc.id, detail: 'wrong or missing print password' });
      throw new HttpError(403, 'This label is protected: a print password is required', 'PRINT_PASSWORD');
    }
    return stored;
  };
  /** Plugins a label uses must be usable by the caller (plugins feature + allow-list) to render or print it server-side. */
  const needPluginsFor = (req: FastifyRequest | undefined, doc: LabelDocument) => {
    if (!req) return;
    const denied = usedPluginIds(doc).filter((id) => !pluginAllowed(req, id));
    if (denied.length) throw new HttpError(403, `This label uses plugins that are not enabled for your account: ${denied.join(', ')}`, 'PLUGIN_NOT_ALLOWED');
  };
  const MAX_PRINT_RECORDS = Math.max(1, Number(process.env.OPENLABEL_MAX_PRINT_RECORDS) || 10_000);
  /** Renders are reachable by every role: bounded so one request cannot occupy the server for minutes. */
  const MAX_RENDER_RECORDS = 1000;
  const MAX_RENDER_LABELS = 10_000;
  /** Largest download answered inline (base64 in JSON); bigger jobs belong on a printer or the server. */
  const MAX_DOWNLOAD_BYTES = 64 * 1024 * 1024;

  const doPrint = async (body: PrintBody, user?: string, reprint?: { index: number; now: Date; plugins?: PrintJobRecord['plugins']; fromDataSource?: boolean; passwordHash?: string }, opts: { req?: FastifyRequest; download?: boolean; testPrint?: boolean } = {}) => {
    const doc = docFrom(body);
    needPluginsFor(opts.req, doc);
    const stored = guardOutput(doc, body.printPassword, user, { testPrint: opts.testPrint, gatePasswordHash: reprint?.passwordHash });
    const format = body.format ?? 'zpl';
    if (!PRINT_FORMATS.has(format)) throw new HttpError(400, `Unsupported print format: ${format}`);
    // `download` only exists for an interactive request that can receive the bytes.
    const transports = ['tcp', 'cups', 'windows', 'file', ...(opts.download ? ['download'] : [])];
    if (body.transport !== undefined && !transports.includes(body.transport)) throw new HttpError(400, `transport must be one of ${transports.join(', ')}`);
    if (body.failover !== undefined) {
      if (!Array.isArray(body.failover) || !body.failover.every((t) => isRecord(t) && transports.includes(t.transport as string))) {
        throw new HttpError(400, `failover must be a list of printer targets with transport ${transports.join(', ')}`);
      }
    }
    const wanted = body.failover?.length ? body.failover.map((t) => t.transport) : [body.transport ?? 'file'];
    // A download is the job itself, not a printer: it cannot be one of several failover targets.
    if (wanted.includes('download') && wanted.length > 1) throw new HttpError(400, 'A download cannot be combined with other printer targets');
    // Every destination the job may reach (failover included) must be allowed for the caller.
    if (opts.req) for (const tr of wanted) needTransport(opts.req, tr);
    // Side-effecting automations (SQL writes, e-mail, webhooks) run only as an author saved them:
    // below the designer role, an inline label brings no automations of its own (the stored
    // copy's apply), and SQL actions need the data right.
    const autoDoc: LabelDocument = opts.req && !hasPermission(opts.req.role, 'designer')
      ? { ...doc, automations: stored?.document.automations } : doc;
    if (opts.req && !hasFeature(opts.req, 'data') && (autoDoc.automations ?? []).some((au) => au.actions.some((x) => x.type === 'sql'))) {
      throw new HttpError(403, 'This label runs SQL automations, which need the data feature', 'FEATURE_DISABLED');
    }
    const started = Date.now();
    const plog = log.print.child('job', { reqId: opts.req?.id, documentId: doc.id, user });
    plog.debug('print requested', {
      document: doc.name, format: body.format ?? 'zpl', copies: body.copies ?? 1, dpi: body.dpi, reprint: !!reprint,
      targets: (body.failover?.length ? body.failover : [{ transport: body.transport ?? 'file', host: body.host, port: body.port, name: body.printer, path: body.path }])
        .map((tg) => `${tg.transport}${tg.host ? `:${tg.host}:${tg.port ?? 9100}` : ''}${(tg as { name?: string }).name ? `:${(tg as { name?: string }).name}` : ''}${tg.path ? `:${tg.path}` : ''}`),
      records: Array.isArray(body.records) ? body.records.length : body.allRecords ? 'data source' : body.formValues ? 'form' : 1,
    });
    const first = await recordsFor(doc, body, MAX_PRINT_RECORDS + 1);
    if (first.length > MAX_PRINT_RECORDS) throw new HttpError(413, `Too many records in one job (${first.length}; the limit is ${MAX_PRINT_RECORDS})`, 'TOO_MANY_RECORDS');
    // A reprint's records already went through beforePrint (computed fields are stored).
    const records = reprint ? first : first.map((r, i) => runBeforePrint(doc, r, i));
    const transport = body.transport ?? 'file';
    // Plugin drift (user decision: warn and audit, never block): the approved — or, for a reprint,
    // the originally printed — output came from other plugin code than what is loaded now.
    const used = usedPluginIds(doc);
    const approval = stored?.status === 'approved' && hashDocument(stored.document) === hashDocument(withStoredPrintPassword(doc, stored))
      ? stored.signatures.filter((s) => s.action === 'approve').at(-1) : undefined;
    const baseline = reprint?.plugins ?? approval?.plugins;
    const drift = baseline && used.length ? pluginDrift(baseline, plugins.fingerprints(), used, reprint ? 'the original print' : 'approval') : [];
    if (drift.length) {
      plog.warn('plugin drift since approval/original print', { drift });
      store.auditLog().record({ user, action: 'print:plugin-drift', documentId: doc.id, detail: drift.join('; ').slice(0, 500) });
    }
    const validPort = (p: unknown): boolean => p === undefined || (typeof p === 'number' && Number.isInteger(p) && p >= 1 && p <= 65535);
    if (!validPort(body.port) || (body.failover ?? []).some((t) => !validPort(t.port))) throw new HttpError(400, 'port must be an integer from 1 to 65535');
    pluginEvents.emit('print:before', { documentId: doc.id, format, records: records.length, user });
    let job: PrintJobRecord;
    let output: Buffer[] | undefined;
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
        onAttempt: (a) => plog[a.ok ? 'debug' : 'warn'](a.ok ? 'sent to target' : 'target failed', {
          transport: a.target.transport, target: a.target.host ? `${a.target.host}:${a.target.port ?? 9100}` : a.target.name ?? a.target.path, ms: a.ms, bytes: a.bytes, ...(a.error ? { error: a.error } : {}),
        }),
        onOutput: opts.download ? (parts) => {
          // Refused before the job is recorded (no history, audit or automations for it).
          const size = parts.reduce((n, b) => n + b.length, 0);
          if (size > MAX_DOWNLOAD_BYTES) throw Object.assign(new Error(`The print file would be ${Math.round(size / 1048576)} MB; downloads are limited to ${MAX_DOWNLOAD_BYTES / 1048576} MB. Print fewer records or save it on the server.`), { code: 'PRINT_REFUSED' });
          output = parts;
        } : undefined,
      });
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      if (isPrintRefusal(e)) plog.info('print refused', { ms: Date.now() - started, reason: message });
      else plog.error('print failed', { ms: Date.now() - started, err: errorInfo(e) });
      store.auditLog().record({ user, action: 'print-failed', documentId: doc.id, detail: message.slice(0, 300) });
      // Client-caused refusals (bad document/target) are 422s, not printer outages:
      // no onError automations, alert mail or plugin failure events for a bad request.
      if (isPrintRefusal(e)) throw new HttpError(422, message);
      for (const a of pendingActions(autoDoc, 'onError', records[0] ?? {})) await runAction(autoDoc, a, { ...(records[0] ?? {}), error: message }, user);
      if (alertEmail && mailer.enabled) {
        void mailer.send({ to: alertEmail, subject: `OpenLabel print failed: ${doc.name}`, text: `${message}\n\nDocument: ${doc.id}\nUser: ${user ?? 'unknown'}` }).catch(() => undefined);
      }
      pluginEvents.emit('print:failed', { documentId: doc.id, error: message, format, user });
      throw new HttpError(502, message);
    }
    job.plugins = pluginsFor(doc);
    if (user) job.user = user;
    if (opts.req?.account) job.userId = opts.req.account.id;
    if (body.allRecords || reprint?.fromDataSource) job.fromDataSource = true;
    store.printHistory().add(job);
    pluginEvents.emit('print:after', { documentId: doc.id, jobId: job.id, labels: job.labels, format, target: job.target, user, reprint: !!reprint });
    store.auditLog().record({ user, action: 'print', documentId: doc.id, detail: `${job.labels} label(s) → ${job.target ?? job.transport}` });
    plog.info('printed', { jobId: job.id, labels: job.labels, records: records.length, format, transport: job.transport, target: job.target, ms: Date.now() - started, ...(output ? { bytes: output.reduce((n, b) => n + b.length, 0) } : {}) });
    const automationErrors: string[] = [];
    for (let i = 0; i < records.length; i++) {
      const rec = { ...records[i]!, job_id: job.id, labels: job.labels, printer: job.target ?? job.transport, user: user ?? '' };
      for (const a of pendingActions(autoDoc, 'afterPrint', rec, i)) {
        const err = await runAction(autoDoc, a, rec, user);
        if (err) automationErrors.push(err);
      }
    }
    const { document: _d, records: _r, ...summary } = job;
    const files = output ? downloadFiles(output, format, job.targetSpec?.path ?? body.path, doc.name) : undefined;
    return { ...summary, ...(files ? { files } : {}), ...(automationErrors.length ? { automationErrors } : {}), ...(drift.length ? { pluginDrift: drift } : {}) };
  };

  /** Endpoints that take a small JSON body (the global limit is sized for documents with images). */
  const SMALL_BODY = { bodyLimit: 2 * 1024 * 1024 };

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
  const allTemplates = (req?: FastifyRequest): TemplateEntry[] => [...TEMPLATE_LIBRARY, ...plugins.getTemplates().filter((tp) => !req || pluginAllowed(req, tp.pluginId)), ...customTemplates()];
  app.get('/api/templates', async (req) => allTemplates(req).map(({ id, name, description }) => ({ id, name, description })));
  app.get('/api/templates/:id', async (req) => {
    const entry = allTemplates(req).find((t) => t.id === (req.params as { id: string }).id);
    if (!entry) throw new HttpError(404, 'Unknown template');
    return hidePrintPassword(req, entry.build());
  });
  app.post('/api/templates', async (req) => {
    need(req, 'designer');
    needFeature(req, 'library');
    const body = req.body as { id?: unknown; document?: unknown };
    if (body.id !== undefined && typeof body.id !== 'string') throw new HttpError(400, 'id must be a string');
    const doc = asDoc(body.document);
    const id = (body.id || doc.name).toLowerCase().replace(/[^\w-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
    if (!id) throw new HttpError(400, 'A template id or document name is required');
    mkdirSync(userTemplatesDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(userTemplatesDir, `${id}.json`), JSON.stringify(doc, null, 2));
    store.auditLog().record({ user: req.user, action: 'template-saved', detail: id });
    return { id: `user:${id}` };
  });
  app.get('/api/stock', async (req) => [...STOCK_PRESETS, ...plugins.getContributions().stockPresets.filter((s) => pluginAllowed(req, s.pluginId))]);

  // --- plugins (Phase 1: declarative) -----------------------------------------------------------
  // Changes are written immediately and take effect after a restart (POST /api/server/restart).
  app.get('/api/plugins', async (req) => {
    need(req, 'operator');
    needFeature(req, 'plugins');
    // One scan per request: restartRequired's getter rescans (and rehashes) every plugin.
    const all = plugins.list();
    const admin = hasPermission(req.role, 'admin');
    // Non-admins see the plugins they may use (and none of the policy internals beyond their status).
    const list = admin ? all : all.filter((p) => pluginAllowed(req, p.id));
    const policy = plugins.policy.get();
    return {
      safeMode: plugins.safeMode, restartRequired: list.some((p) => p.pending), canRestart: admin && !!options.restart, plugins: list,
      admin, canInstall: canInstallPlugins(req), requireSigned: policy.requireSigned, allowUnapproved: policy.allowUnapproved,
    };
  });
  app.get('/api/plugins/contributions', async (req, reply) => {
    // Plugin-disabled accounts get an empty contribution set (their UI then shows no
    // plugin tools/templates/themes instead of failing to load the designer); an
    // allow-list narrows it to the account's plugins.
    const c = plugins.getContributions();
    const filtered = !req.account || req.account.role === 'admin' || !req.account.pluginAllow
      ? (req.account && req.account.role !== 'admin' && !req.account.features.plugins ? noPluginContributions() : c)
      : (() => {
        const ok = (x: { pluginId: string }) => pluginAllowed(req, x.pluginId);
        return {
          stockPresets: c.stockPresets.filter(ok), templates: c.templates.filter(ok), phrases: c.phrases.filter(ok), themes: c.themes.filter(ok),
          symbols: c.symbols.filter(ok), gs1Ais: c.gs1Ais.filter(ok), objectTypes: c.objectTypes.filter(ok), printTransports: c.printTransports.filter(ok),
          coreModules: c.coreModules.filter(ok),
        };
      })();
    const body = JSON.stringify(filtered);
    const etag = `"${createHash('sha256').update(body).digest('hex').slice(0, 32)}"`;
    reply.header('etag', etag).header('cache-control', 'private, max-age=60');
    if (req.headers['if-none-match'] === etag) return reply.code(304).send();
    return reply.type('application/json').send(body);
  });
  // Plugin code and assets for the browser (public like the web UI: plugins are installed by an admin
  // and their code runs in every designer; data files such as templates are not served here).
  app.get('/plugin-assets/:id/*', async (req, reply) => {
    if (userStore) {
      const cookieToken = parseCookies(req.headers.cookie).get(SESSION_COOKIE);
      let token = cookieToken;
      try { token = cookieToken ? decodeURIComponent(cookieToken) : undefined; } catch { token = cookieToken; }
      let session = token ? userStore.verifySession(token) : undefined;
      // Accept the same credentials as the API auth hook: a session token or legacy token
      // presented as Bearer (the cookie-less legacy-token UI imports modules this way).
      let legacyBearer = false;
      if (!session) {
        const given = typeof req.headers.authorization === 'string' && req.headers.authorization.startsWith('Bearer ') ? req.headers.authorization.slice(7).trim() : undefined;
        if (given) {
          const byBearer = userStore.verifySession(given);
          if (byBearer?.user.status === 'active') session = byBearer;
          else legacyBearer = tokenList.some(([tok]) => safeEqual(tok, given));
        }
      }
      // Accounts mode: plugin code is part of the signed-in designer. No/invalid credential
      // is refused (browser module imports carry the session cookie); the per-account
      // allow-list below then applies. Legacy token callers are operator credentials.
      if (!legacyBearer && (!session || session.user.status !== 'active')) return reply.code(401).send({ error: 'Unauthorized' });
      const { id: assetPlugin } = req.params as { id: string };
      if (session && session.user.role !== 'admin'
        && (!session.user.features.plugins || (session.user.pluginAllow && !session.user.pluginAllow.includes(assetPlugin)))) {
        return reply.code(403).send({ error: 'This plugin is not enabled for your account' });
      }
    }
    const { id, '*': rel } = req.params as { id: string; '*': string };
    const a = plugins.asset(id, rel);
    if (!a) return reply.code(404).send({ error: 'Not found' });
    return reply.type(a.type).header('cache-control', 'no-cache').header('x-content-type-options', 'nosniff').send(readFileSync(a.path));
  });
  // --- server plugin runtime: routes under /api/plugins/<id>/…, host events, services --------------
  const pluginRoutes = new PluginRouteTable();
  pluginRoutes.register(app, (req, pluginId) => pluginAllowed(req, pluginId));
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

  /** Admins, and accounts with the plugins + pluginInstall features (designer role or above). */
  const canInstallPlugins = (req: FastifyRequest): boolean => {
    if (!req.account) return hasPermission(req.role, 'admin');
    if (req.account.role === 'admin') return true;
    return hasPermission(req.account.role, 'designer') && req.account.features.plugins && req.account.features.pluginInstall;
  };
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
    if (!canInstallPlugins(req)) throw new HttpError(403, 'Installing plugins is not enabled for your account', 'FEATURE_DISABLED');
    const body = req.body as { name?: unknown; content?: unknown; replace?: unknown };
    if (typeof body.name !== 'string' || typeof body.content !== 'string' || !body.content) throw new HttpError(400, 'name and content (base64) are required');
    const admin = !req.account || req.account.role === 'admin';
    const check = (c: InstallCandidate) => {
      const approved = c.policy.approved.includes(c.manifest.id);
      if (!approved) {
        // Outside the approved list: the server-wide switch, and for non-admins their own right.
        if (!c.policy.allowUnapproved) throw new HttpError(403, `${c.manifest.displayName} (${c.manifest.id}) is not on the approved plugin list, and installing other plugins is turned off on this server`, 'PLUGIN_NOT_APPROVED');
        if (!admin && !req.account!.features.pluginInstallUnapproved) throw new HttpError(403, `${c.manifest.displayName} (${c.manifest.id}) is not on the approved plugin list; your account may only install approved plugins`, 'PLUGIN_NOT_APPROVED');
      }
      if (!admin) {
        // Plugin code runs inside the server with full access, so a non-admin may only bring
        // in code an administrator vouched for: signed by a trusted key. (Approval is by id,
        // which says nothing about the files.) Declarative plugins carry no code.
        const hasCode = !!(c.manifest.main?.core || c.manifest.main?.server || c.manifest.main?.web);
        if ((hasCode || c.policy.requireSigned) && c.signature.status !== 'valid') {
          throw new HttpError(403, `${c.manifest.id} ${c.signature.status === 'unsigned' ? 'is not signed' : `has an ${c.signature.status} signature`}; ${hasCode ? 'plugins with code' : 'plugins on this server'} need a signature from a trusted key unless an administrator installs them`, 'PLUGIN_UNSIGNED');
        }
        // No downgrades: an older (still validly signed) release must not replace a newer one.
        const inc = parseVersion(c.manifest.version), cur = c.installedVersion ? parseVersion(c.installedVersion) : null;
        if (c.exists && inc && cur && compareVersions(inc, cur) < 0) throw new HttpError(403, `${c.manifest.id} ${c.manifest.version} is older than the installed ${c.installedVersion}; only an administrator can downgrade`, 'PLUGIN_DOWNGRADE');
      }
    };
    let info!: ReturnType<typeof plugins.install>;
    try { info = plugins.install(body.name, Buffer.from(body.content, 'base64'), body.replace === true, check); }
    catch (e) {
      const code = (e as { code?: string }).code;
      if (code === 'PLUGIN_NOT_APPROVED' || code === 'PLUGIN_UNSIGNED' || code === 'PLUGIN_DOWNGRADE') {
        log.plugins.warn('plugin install refused', { by: req.user, code, reason: (e as Error).message });
        store.auditLog().record({ user: req.user, action: 'plugin-install-refused', detail: `${code}: ${(e as Error).message}`.slice(0, 400) });
      }
      throw e;
    }
    log.plugins.info('plugin installed', { id: info.id, version: info.version, by: req.user, replaced: body.replace === true, signatureStatus: info.signature, approved: info.approved, status: info.status });
    store.auditLog().record({ user: req.user, action: 'plugin-installed', detail: `${info.id} ${info.version}${body.replace === true ? ' (replaced)' : ''} sha256=${(info.sha256 ?? '?').slice(0, 16)}${info.signature ? ` [signature: ${info.signature}${info.signer ? ` by ${info.signer}` : ''}]` : ''}${info.approved ? '' : ' [not on the approved list]'}` });
    return info;
  });

  // Plugin policy (admin): approved list, install switch, signed-only mode, trusted keys, overrides.
  const policyError = (e: unknown): never => {
    if (e instanceof PolicyError) throw new HttpError(e.statusCode, e.message, e.code);
    throw e;
  };
  const policyView = () => {
    const p = plugins.policy.get();
    return { ...p, trustedKeys: p.trustedKeys.map(({ id, name, addedAt, publicKey }) => ({ id, name, addedAt, publicKey })) };
  };
  app.get('/api/plugins/policy', async (req) => { need(req, 'admin'); return policyView(); });
  app.post('/api/plugins/policy', async (req) => {
    need(req, 'admin');
    const body = req.body as { approved?: unknown; allowUnapproved?: unknown; requireSigned?: unknown };
    try { plugins.policy.update(body); } catch (e) { policyError(e); }
    log.plugins.info('plugin policy changed', { by: req.user, change: body });
    store.auditLog().record({ user: req.user, action: 'plugin-policy', detail: Object.entries(body).filter(([k]) => ['approved', 'allowUnapproved', 'requireSigned'].includes(k)).map(([k, v]) => `${k}=${Array.isArray(v) ? v.join(',') : String(v)}`).join('; ').slice(0, 500) });
    return policyView();
  });
  app.post('/api/plugins/policy/keys', async (req) => {
    need(req, 'admin');
    const body = req.body as { name?: unknown; publicKey?: unknown };
    let key!: { id: string; name: string };
    try { key = plugins.policy.addKey(body.name, body.publicKey); } catch (e) { policyError(e); }
    store.auditLog().record({ user: req.user, action: 'plugin-key-trusted', detail: `${key.id} (${key.name})` });
    return policyView();
  });
  app.post('/api/plugins/policy/keys/remove', async (req) => {
    need(req, 'admin');
    const id = (req.body as { id?: unknown }).id;
    try { plugins.policy.removeKey(id); } catch (e) { policyError(e); }
    store.auditLog().record({ user: req.user, action: 'plugin-key-removed', detail: String(id) });
    return policyView();
  });
  app.post('/api/plugins/policy/override', async (req) => {
    need(req, 'admin');
    const body = req.body as { id?: unknown; allow?: unknown; sha256?: unknown };
    if (typeof body.allow !== 'boolean') throw new HttpError(400, 'allow (boolean) is required');
    const m = manifestFor(body.id);
    // Allow exactly the build the admin reviewed: refuse if the files changed since the list was shown.
    if (body.allow && typeof body.sha256 === 'string' && body.sha256 !== plugins.installedFingerprint(m.id)) {
      throw new HttpError(409, `${m.id} changed since you looked at it; reload the plugin list and check it again`, 'PLUGIN_CHANGED');
    }
    // Pinned to the files as they are now: any later change needs a new decision.
    const sha = plugins.installedHash(m.id);
    try { plugins.policy.setOverride(m.id, sha, body.allow, req.user); } catch (e) { policyError(e); }
    store.auditLog().record({ user: req.user, action: body.allow ? 'plugin-override-allowed' : 'plugin-override-removed', detail: `${m.id} ${m.version}${sha ? ` sha256=${sha.slice(0, 16)}` : ''}` });
    return plugins.list().find((p) => p.id === m.id) ?? { id: m.id };
  });
  app.post('/api/plugins/enable', async (req) => {
    need(req, 'admin');
    const body = req.body as { id?: unknown; enabled?: unknown };
    if (typeof body.id !== 'string' || typeof body.enabled !== 'boolean') throw new HttpError(400, 'id and enabled (boolean) are required');
    const info = plugins.setEnabled(body.id, body.enabled);
    log.plugins.info(body.enabled ? 'plugin enabled' : 'plugin disabled', { id: body.id, by: req.user });
    store.auditLog().record({ user: req.user, action: body.enabled ? 'plugin-enabled' : 'plugin-disabled', detail: body.id });
    return info;
  });
  app.post('/api/plugins/uninstall', async (req) => {
    need(req, 'admin');
    const body = req.body as { id?: unknown };
    if (typeof body.id !== 'string') throw new HttpError(400, 'id is required');
    plugins.uninstall(body.id);
    log.plugins.info('plugin uninstalled', { id: body.id, by: req.user });
    store.auditLog().record({ user: req.user, action: 'plugin-uninstalled', detail: body.id });
    return { uninstalled: body.id };
  });
  let restarting = false;
  app.post('/api/server/restart', async (req) => {
    need(req, 'admin');
    if (!options.restart) throw new HttpError(501, 'This server cannot restart itself; restart the process to apply plugin changes', 'NO_RESTART');
    if (restarting) return { restarting: true };
    restarting = true;
    log.server.info('restart requested', { by: req.user });
    store.auditLog().record({ user: req.user, action: 'server-restart', detail: 'requested from the API' });
    // Answer first; the restart closes every connection, including this one. The flag
    // clears when the callback settles, so a no-op/failing embedded restart cannot wedge
    // this endpoint at {restarting:true} forever.
    const restart = options.restart;
    setTimeout(async () => { try { await restart(); } finally { restarting = false; } }, 150);
    return { restarting: true };
  });
  app.get('/api/actions', async () => AUTOMATION_ACTIONS);
  app.get('/api/connections', async (req) => { need(req, 'operator'); return connections.list(); });
  app.get('/api/printers', async (req) => {
    need(req, 'operator');
    // Accounts without system printing see no system printer names.
    const system = hasFeature(req, 'printing') && hasFeature(req, 'printSystem') ? await listSystemPrinters() : [];
    return { system, cups: system, platform: process.platform };
  });
  app.post('/api/printers/status', async (req) => {
    need(req, 'operator');
    needFeature(req, 'printing');
    needTransport(req, 'tcp');
    const body = req.body as { host?: unknown; port?: unknown; language?: 'zpl' | 'other' };
    if (typeof body.host !== 'string' || !body.host) throw new HttpError(400, 'host must be a non-empty string');
    const port = body.port ?? 9100;
    if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) throw new HttpError(400, 'port must be an integer from 1 to 65535');
    return probePrinter(body.host, port, body.language ?? 'zpl');
  });
  app.post('/api/printers/test', async (req) => {
    need(req, 'operator');
    needFeature(req, 'printing');
    const body = req.body as { host?: string; port?: number; transport?: PrinterTarget['transport']; printer?: string; format?: PrintFormat };
    const doc = sampleLabel();
    doc.name = 'Printer test';
    // A diagnostics label: the printer's own font is fine (and fastest) here.
    doc.page = { ...doc.page, printer: { ...doc.page.printer, nativeText: true } };
    doc.objects = doc.objects.map((o) => (o.id === 'title' ? { ...o, text: 'OpenLabel test' } : o));
    return trackedDoPrint({ document: doc, format: body.format ?? 'zpl', transport: body.transport ?? 'tcp', host: body.host, port: body.port, printer: body.printer, record: { sku: 'TEST-0001' } }, req.user, undefined, { req, testPrint: true });
  });
  // --- logs: admin viewer, runtime level, browser error reports ---------------------------------
  app.get('/api/logs', async (req) => {
    need(req, 'admin');
    const q = req.query as { level?: string; scope?: string; q?: string; limit?: string; before?: string };
    if (q.level !== undefined && !isLogLevel(q.level)) throw new HttpError(400, `level must be one of ${LOG_LEVELS.join(', ')}`);
    return {
      level: logger.level, levels: LOG_LEVELS, file: logger.file ?? null,
      entries: logger.recent({ level: q.level as LogLevel | undefined, scope: q.scope || undefined, q: q.q?.slice(0, 200) || undefined, limit: Math.max(1, Math.min(2000, Number(q.limit) || 200)), before: q.before ? Number(q.before) : undefined }),
    };
  });
  app.get('/api/logs/download', async (req, reply) => {
    need(req, 'admin');
    log.server.info('log file downloaded', { by: req.user });
    return reply.type('application/x-ndjson; charset=utf-8').header('content-disposition', 'attachment; filename="openlabel-log.jsonl"').send(logger.fileText());
  });
  app.post('/api/logs/level', async (req) => {
    need(req, 'admin');
    const level = (req.body as { level?: unknown }).level;
    if (!isLogLevel(level)) throw new HttpError(400, `level must be one of ${LOG_LEVELS.join(', ')}`);
    const before = logger.level;
    logger.setLevel(level);
    // warn, so the change itself is kept whatever the new threshold is.
    log.server.warn('log level changed', { from: before, to: level, by: req.user });
    store.auditLog().record({ user: req.user, action: 'log-level', detail: `${before} → ${level}` });
    return { level };
  });
  /** Browser errors (and debug lines the client chooses to send), per signed-in caller, rate-limited. */
  const clientLogBudget = new Map<string, { n: number; bytes: number; reset: number }>();
  const CLIENT_BYTES_PER_MIN = 64 * 1024;
  app.post('/api/logs/client', { bodyLimit: 64 * 1024 }, async (req) => {
    const key = req.user ?? req.ip;
    const now = Date.now();
    let b = clientLogBudget.get(key);
    if (!b || b.reset <= now) { b = { n: 0, bytes: 0, reset: now + 60_000 }; clientLogBudget.set(key, b); }
    if (++b.n > 30 || b.bytes >= CLIENT_BYTES_PER_MIN) return { accepted: 0, throttled: true };
    if (clientLogBudget.size > 5000) for (const [k, v] of clientLogBudget) if (v.reset <= now) clientLogBudget.delete(k);
    const entries = (req.body as { entries?: unknown }).entries;
    if (!Array.isArray(entries)) throw new HttpError(400, 'entries must be a list');
    let accepted = 0;
    for (const e of entries.slice(0, 20)) {
      if (!isRecord(e)) continue;
      const level: LogLevel = isLogLevel(e.level) && e.level !== 'trace' ? e.level : 'info';
      const msg = String(e.msg ?? '').slice(0, 500);
      // Each entry's data is capped after redaction (a 64KB body of tiny strings stays small).
      let data: unknown = isRecord(e.data) ? redact(e.data) : undefined;
      const dataText = data === undefined ? '' : JSON.stringify(data);
      if (dataText.length > 4096) data = { truncated: `${dataText.slice(0, 4000)}…`, bytes: dataText.length };
      b.bytes += msg.length + Math.min(dataText.length, 4100);
      if (b.bytes > CLIENT_BYTES_PER_MIN) break;
      log.web[level](msg, { user: req.user, ip: req.ip, ...(data !== undefined ? { data } : {}), ...(typeof e.url === 'string' ? { page: e.url.slice(0, 200) } : {}), ...(typeof e.t === 'string' ? { clientTime: e.t.slice(0, 40) } : {}) });
      accepted++;
    }
    return { accepted };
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
    if (body.allRecords) { need(req, 'operator'); needFeature(req, 'data'); }
    const doc = docFrom(body);
    const format = body.format ?? 'svg';
    if (!Object.prototype.hasOwnProperty.call(MIME, format)) throw new HttpError(400, `Unsupported format: ${format}`);
    // SVG renders are the designer's preview path; finished files are printing, not preview:
    // a viewer must not be able to download printer-language/PDF output (the /api/print
    // download path requires operator for the same bytes).
    if (format !== 'svg') { need(req, 'operator'); needFeature(req, 'export'); }
    needPluginsFor(req, doc);
    // Printer-language output is a print file: the same rights and gates as downloading one.
    if (['zpl', 'epl', 'tspl', 'tspl2'].includes(format)) { needFeature(req, 'printing'); needTransport(req, 'download'); }
    // A protected or unapproved label must not leave the server as a finished file.
    if (format !== 'svg') guardOutput(doc, body.printPassword, req.user);
    const records = await recordsFor(doc, body, MAX_RENDER_RECORDS + 1);
    if (records.length > MAX_RENDER_RECORDS || records.length * Math.max(1, Number(body.copies) || 1) > MAX_RENDER_LABELS) {
      throw new HttpError(413, `Too many labels for one render (at most ${MAX_RENDER_RECORDS} records and ${MAX_RENDER_LABELS} labels); use printing to a file for large batches`, 'TOO_MANY_RECORDS');
    }
    // Never export a label with plugin content silently left out: name the missing plugin.
    await ensurePluginsFor(doc);
    const missing = [...new Set(records.flatMap((record) => missingPluginObjects(doc, { record, records })))];
    if (missing.length) throw new HttpError(422, `Cannot render: ${missing.join('; ')}`, 'PLUGIN_MISSING');
    let out: string | Buffer;
    const started = Date.now();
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
    log.render.debug('rendered', { reqId: req.id, documentId: doc.id, format, records: records.length, copies: body.copies, ms: Date.now() - started, bytes: typeof out === 'string' ? Buffer.byteLength(out) : out.length });
    return reply.type(MIME[format]).send(out);
  });

  app.post('/api/validate', SMALL_BODY, async (req) => {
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
  /** Stands in for a print-password hash sent to non-admins (an offline-crackable scrypt hash otherwise). */
  const PASSWORD_PLACEHOLDER = 'stored:hidden';
  const hidePrintPassword = (req: FastifyRequest, d: LabelDocument): LabelDocument =>
    !d.security?.printPassword || hasPermission(req.role, 'admin') ? d : { ...d, security: { ...d.security, printPassword: PASSWORD_PLACEHOLDER } };
  app.get('/api/documents', async () => store.list());
  app.get('/api/documents/:id', async (req) => {
    const { id } = req.params as { id: string };
    const stored = store.get(id);
    if (!stored) throw new HttpError(404, 'Document not found');
    if ((req.query as { full?: string }).full) { need(req, 'admin'); return stored; }
    return { ...stored, document: hidePrintPassword(req, stored.document), revisions: stored.revisions.map(({ at, by, note }) => ({ at, by, note })) };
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
    needFeature(req, 'library');
    const body = req.body as { document?: unknown; note?: string; baseRev?: number; force?: boolean };
    // Record the plugins the label uses (doc.requires) so other installs know what it needs.
    const incoming = asDoc(body.document);
    // A placeholder from a hidden hash keeps the stored password (it never round-trips to the client).
    if (incoming.security?.printPassword === PASSWORD_PLACEHOLDER) {
      const kept = store.get(incoming.id)?.document.security?.printPassword;
      incoming.security = kept ? { ...incoming.security, printPassword: kept } : { ...incoming.security, printPassword: undefined };
      if (!incoming.security.printPassword) delete incoming.security.printPassword;
    }
    const stored = store.put(syncRequires(incoming), { by: req.user, note: body.note, baseRev: body.force ? undefined : body.baseRev });
    log.docs.info('document saved', { reqId: req.id, id: stored.id, name: incoming.name, rev: stored.rev, by: req.user, forced: !!body.force, objects: incoming.objects.length });
    return { id: stored.id, rev: stored.rev, revisions: stored.revisions.length, status: stored.status };
  });
  app.delete('/api/documents/:id', async (req) => {
    need(req, 'admin');
    const id = (req.params as { id: string }).id;
    const deleted = store.delete(id, req.user);
    log.docs.info('document deleted', { id, by: req.user, deleted });
    return { deleted };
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
    log.docs.info(`document ${action}`, { id, by: req.user, status: updated.status, rev: updated.rev });
    return { id, status: updated.status, signature: updated.signatures.at(-1) };
  });

  /** Server-sent events: one `change` event whenever the document is saved, signed, synced or deleted. */
  const sseCounts = new Map<string, number>();
  app.get('/api/documents/:id/events', (req, reply) => {
    const { id } = req.params as { id: string };
    if (!store.get(id)) return reply.code(404).send({ error: `Document not found: ${id}` });
    const sseKey = req.user ?? req.ip;
    const total = [...sseCounts.values()].reduce((a, b) => a + b, 0);
    if (total >= 100 || (sseCounts.get(sseKey) ?? 0) >= 10) return reply.code(503).send({ error: 'Too many live-update connections' });
    sseCounts.set(sseKey, (sseCounts.get(sseKey) ?? 0) + 1);
    reply.hijack();
    const res = reply.raw;
    // Cleanup is registered BEFORE any write that can throw: a failure between the
    // increment and the close-handler registration would otherwise leak the count
    // against the 100/10 caps forever.
    let closed = false;
    let ping: ReturnType<typeof setInterval> | undefined;
    const onChange = (e: { id: string }) => { if (e.id === id) { try { res.write(`event: change\ndata: ${JSON.stringify(e)}\n\n`); } catch { /* socket going away */ } } };
    const close = () => {
      if (closed) return;
      closed = true;
      if (ping) clearInterval(ping);
      store.off('change', onChange);
      const n = (sseCounts.get(sseKey) ?? 1) - 1;
      if (n <= 0) sseCounts.delete(sseKey); else sseCounts.set(sseKey, n);
    };
    req.raw.on('close', close);
    try {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      res.write(': connected\n\n');
      store.on('change', onChange);
      ping = setInterval(() => {
        // A session revoked (disabled/reset/expired) while streaming must stop receiving
        // events, not ride the connection until the tab gives up.
        if (userStore && req.sessionToken) {
          const fresh = userStore.verifySession(req.sessionToken);
          if (!fresh || fresh.user.status !== 'active') { res.end(); return; }
        }
        try { res.write(': ping\n\n'); } catch { close(); }
      }, 25_000);
    } catch {
      close();
      try { res.end(); } catch { /* already gone */ }
    }
  });

  app.get('/api/audit', async (req) => {
    need(req, 'admin');
    return store.auditLog().list(Number((req.query as { limit?: string }).limit ?? 100));
  });
  app.get('/api/audit/verify', async (req) => { need(req, 'admin'); return store.auditLog().verify(); });
  app.post('/api/security/hash', SMALL_BODY, async (req) => {
    need(req, 'designer'); // scrypt is synchronous CPU work: not for the viewer role
    const password = (req.body as { password?: unknown }).password;
    if (typeof password !== 'string' || !password) throw new HttpError(400, 'password must be a non-empty string');
    return { hash: hashPassword(password) };
  });

  // --- fonts ----------------------------------------------------------------------------------
  app.get('/api/fonts', async () => listFonts(fontsDir).map(({ family, custom, file }) => ({ family, custom, ...(custom ? { file: file.split(/[\\/]/).pop() } : {}) })));
  app.get('/api/fonts/files', async () => readdirSync(fontsDir).filter((f) => /\.(ttf|otf|ttc)$/i.test(f)));
  app.get('/api/fonts/file/:name', async (req, reply) => {
    const name = (req.params as { name: string }).name;
    if (!/^[\w. -]+\.(ttf|otf|ttc)$/i.test(name)) throw new HttpError(400, 'Invalid font file name');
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
    if (!/\.(ttf|otf|ttc)$/i.test(name)) throw new HttpError(400, 'Only .ttf, .otf and .ttc fonts are supported');
    const bytes = Buffer.from(body.content, 'base64');
    if (bytes.length > 12 * 1024 * 1024) throw new HttpError(413, 'Font is larger than 12 MB');
    const family = fontFamilyOf(bytes);
    if (!family) throw new HttpError(400, 'Not a valid TrueType/OpenType font');
    // Replacing a family under a new filename must remove the old file, or both stay
    // listed and the browser registers two faces for one family (old glyphs can win).
    // Write the replacement FIRST: removing the old files before the write lands
    // would leave the family missing entirely if the write then fails.
    writeFileSync(join(fontsDir, name), bytes);
    for (const f of listFonts(fontsDir)) {
      if (f.custom && f.family === family && f.file && f.file !== join(fontsDir, name)) rmSync(f.file, { force: true });
    }
    addFontDir(fontsDir);
    store.auditLog().record({ user: req.user, action: 'font-added', detail: `${family} (${name})` });
    return { family, file: name };
  });
  app.delete('/api/fonts/:name', async (req) => {
    need(req, 'admin');
    const name = (req.params as { name: string }).name;
    if (!/^[\w. -]+\.(ttf|otf|ttc)$/i.test(name)) throw new HttpError(400, 'Invalid font file name');
    // Refuse while any stored document still references this font's family: deleting
    // it would silently change those labels' rendering to a fallback font.
    const target = listFonts(fontsDir).find((f) => f.file && f.file.split(/[\\/]/).pop() === name);
    if (target) {
      const familiesUsed = new Set<string>();
      const collect = (v: unknown): void => {
        if (!v || typeof v !== 'object') return;
        if (Array.isArray(v)) { for (const x of v) collect(x); return; }
        const o = v as Record<string, unknown>;
        if (typeof o.fontFamily === 'string') familiesUsed.add(o.fontFamily);
        for (const x of Object.values(o)) collect(x);
      };
      for (const { id } of store.list()) {
        const s = store.get(id);
        if (s) collect(s.document);
      }
      if (familiesUsed.has(target.family)) throw new HttpError(409, `Font family '${target.family}' is still used by stored documents; retarget or remove those labels first`);
    }
    rmSync(join(fontsDir, name), { force: true });
    addFontDir(fontsDir);
    return { deleted: name };
  });

  // --- sync between servers --------------------------------------------------------------------
  /** Deletion tombstones, so a syncing peer can apply OUR deletions locally (and not
   *  push its stale copies back). Same admin gate as /api/sync/receive. */
  app.get('/api/sync/tombstones', async (req) => {
    need(req, 'admin');
    return store.listTombstones();
  });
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
    catch (e) { log.server.warn('sync failed', { err: errorInfo(e) }); throw new HttpError(502, `Sync failed: ${String(redact((e as Error).message))}`); }
  });

  // --- monitors (database polling) -----------------------------------------------------------------
  const monitors = new Monitors(join(dataDir, 'monitors.json'),
    async (c) => {
      const stored = store.get(c.documentId);
      if (!stored) { log.triggers.warn('monitor document missing', { monitor: c.id, documentId: c.documentId }); throw new Error(`Document not found: ${c.documentId}`); }
      const started = Date.now();
      try {
        const rows = await recordsForDocument(stored.document, loadOpts);
        log.triggers.trace('monitor polled', { monitor: c.id, rows: rows.length, ms: Date.now() - started });
        return rows;
      } catch (e) { log.triggers.warn('monitor poll failed', { monitor: c.id, ms: Date.now() - started, err: errorInfo(e) }); throw e; }
    },
    async (c, rows) => {
      log.triggers.info('monitor found new rows', { monitor: c.id, rows: rows.length });
      try { await trackedDoPrint({ documentId: c.documentId, format: c.format, records: rows, failover: c.target ? [c.target] : undefined }, `monitor:${c.id}`); }
      catch (e) { log.triggers.warn('monitor print failed (retried next poll)', { monitor: c.id, err: errorInfo(e) }); throw e; }
    });
  // Restart monitors persisted by a previous run (seen keys persisted alongside, so
  // rows printed before the restart are not reprinted).
  for (const cfg of monitors.savedConfigs()) {
    void monitors.start(cfg).then(() => log.triggers.info('monitor restored', { monitor: cfg.id, documentId: cfg.documentId }), (e) => log.triggers.warn('could not restart monitor', { monitor: cfg.id, err: errorInfo(e) }));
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
    checkTriggerTarget(c);
    const state = await monitors.start({ intervalSec: 30, ...c } as MonitorConfig);
    log.triggers.info('monitor started', { monitor: c.id, documentId: c.documentId, intervalSec: c.intervalSec ?? 30, by: req.user });
    return state;
  });
  app.post('/api/monitors/:id/poll', async (req) => {
    need(req, 'operator');
    needFeature(req, 'printing');
    needFeature(req, 'data'); // polling loads the document's data source
    const mon = monitors.list().find((m) => m.config.id === (req.params as { id: string }).id);
    needTransport(req, mon?.config.target?.transport ?? 'file');
    return { printed: await monitors.poll((req.params as { id: string }).id) };
  });
  app.post('/api/monitors/:id/stop', async (req) => { need(req, 'admin'); return { stopped: monitors.stop((req.params as { id: string }).id) }; });
  app.delete('/api/monitors/:id', async (req) => { need(req, 'admin'); return { stopped: monitors.stop((req.params as { id: string }).id) }; });

  // --- forms, GS1, i18n, encryption ---------------------------------------------------------
  app.post('/api/forms/validate', SMALL_BODY, async (req) => {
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
  app.post('/api/gs1/encode', SMALL_BODY, async (req) => {
    const values = (req.body as { values?: unknown }).values ?? {};
    if (!isRecord(values) || !Object.values(values).every((v) => typeof v === 'string' || typeof v === 'number')) {
      throw new HttpError(400, 'values must map AIs to strings');
    }
    try { return { data: encodeGS1(Object.fromEntries(Object.entries(values).map(([k, v]) => [k, String(v)]))) }; }
    catch (e) { throw new HttpError(400, (e as Error).message); }
  });
  app.post('/api/gs1/parse', SMALL_BODY, async (req) => {
    const data = (req.body as { data?: unknown }).data ?? '';
    if (typeof data !== 'string') throw new HttpError(400, 'data must be a string');
    try { return { values: parseGS1(data) }; }
    catch (e) { throw new HttpError(400, e instanceof Error ? e.message : String(e)); }
  });
  app.post('/api/i18n/export', SMALL_BODY, async (req) => {
    const body = req.body as { phrases?: Record<string, Record<string, string>>; sourceLang?: string };
    return { tmx: toTMX(body.phrases ?? {}, { sourceLang: body.sourceLang }) };
  });
  app.post('/api/i18n/import', SMALL_BODY, async (req) => {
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
    needFeature(req, 'data');
    const records = await loadRecords(docFrom(req.body as PrintBody), 1001);
    return { count: records.length, records: records.slice(0, 1000) };
  });

  /** Unattended triggers print to a fixed target: refuse a bad one when it is configured, not on every run. */
  const checkTriggerTarget = (c: { format?: unknown; target?: unknown }) => {
    if (c.format !== undefined && !PRINT_FORMATS.has(c.format as PrintFormat)) throw new HttpError(400, `Unsupported print format: ${String(c.format)}`);
    if (c.target === undefined) return;
    const tgt = c.target as Record<string, unknown>;
    if (!isRecord(tgt) || !['tcp', 'cups', 'windows', 'file'].includes(tgt.transport as string)) throw new HttpError(400, 'target.transport must be one of tcp, cups, windows, file');
    if (tgt.transport === 'tcp' && (typeof tgt.host !== 'string' || !tgt.host)) throw new HttpError(400, 'A tcp target needs a host');
    if (tgt.port !== undefined && !(typeof tgt.port === 'number' && Number.isInteger(tgt.port) && tgt.port >= 1 && tgt.port <= 65535)) throw new HttpError(400, 'target.port must be an integer from 1 to 65535');
  };

  // --- printing -----------------------------------------------------------------------------
  app.post('/api/print', async (req) => {
    need(req, 'operator');
    needFeature(req, 'printing');
    if ((req.body as PrintBody).allRecords) needFeature(req, 'data');
    return trackedDoPrint(req.body as PrintBody, req.user, undefined, { req, download: true });
  });
  /** Admins (and service/loopback callers with the admin role) see every job; others only their own. */
  const ownsJob = (req: FastifyRequest, job: { user?: string; userId?: string }): boolean => {
    if (hasPermission(req.role, 'admin')) return true;
    // Legacy jobs recorded before userId existed carry only the username: let the
    // account holder with that name own them too (token callers keep the stricter
    // !userId rule below so a token cannot claim an account's job).
    if (req.account) return job.userId === req.account.id || (!job.userId && job.user === req.account.username);
    return !!job.user && job.user === req.user && !job.userId;
  };
  app.get('/api/reprints', async (req) => {
    need(req, 'operator');
    needFeature(req, 'printing');
    const limit = Math.max(1, Math.min(200, Number((req.query as { limit?: string }).limit ?? 50) || 50));
    return store.printHistory().list(200).filter((j) => ownsJob(req, j)).slice(0, limit);
  });
  app.post('/api/reprints/:id', async (req) => {
    need(req, 'operator');
    needFeature(req, 'printing');
    const job = store.printHistory().find((req.params as { id: string }).id);
    // Another user's job reads as missing: its records (and a download's bytes) are theirs.
    if (!job?.document || !job.targetSpec || !ownsJob(req, job)) throw new HttpError(404, 'Print job not found');
    if (job.fromDataSource) needFeature(req, 'data');
    return trackedDoPrint(
      { document: job.document, format: job.format, records: job.records, copies: job.copies, failover: [job.targetSpec], printPassword: (req.body as { printPassword?: string } | undefined)?.printPassword },
      req.user,
      { index: job.index ?? 0, now: job.renderedAt ? new Date(job.renderedAt) : new Date(job.at), plugins: job.plugins, fromDataSource: job.fromDataSource, passwordHash: job.document.security?.printPassword },
      { req, download: true },
    );
  });

  // --- integrations: File Drop and TCP socket --------------------------------------------------
  type Trigger = { documentId: string; format?: PrintFormat; target?: PrinterTarget };
  const triggerPrint = async (t: Trigger, records: Record<string, unknown>[], source: string): Promise<boolean> => {
    try {
      await trackedDoPrint({ documentId: t.documentId, format: t.format, records, failover: t.target ? [t.target] : undefined }, source);
      return true;
    } catch (e) {
      log.triggers.warn('triggered print failed', { source, documentId: t.documentId, records: records.length, err: errorInfo(e) });
      store.auditLog().record({ user: source, action: 'print-failed', documentId: t.documentId, detail: String(e) });
      return false;
    }
  };
  /** Trigger prints still running, so shutdown can drain them instead of abandoning them mid-job. */
  const inflightPrints = new Set<Promise<boolean>>();
  let triggerInflight = 0;
  const MAX_TRIGGER_INFLIGHT = 4;
  const trackPrint = (p: Promise<unknown>): void => {
    inflightPrints.add(p as Promise<boolean>);
    void p.then(() => inflightPrints.delete(p as Promise<boolean>), () => inflightPrints.delete(p as Promise<boolean>));
  };
  /** Every doPrint (HTTP, reprint, monitor, trigger) is tracked so shutdown can drain
   *  ALL in-flight prints before disposing plugins/connections underneath them. */
  const trackedDoPrint = (...args: Parameters<typeof doPrint>) => {
    const p = doPrint(...args);
    trackPrint(p);
    return p;
  };
  /** Established socket-trigger clients per server, so stop/restart can destroy them
   *  (server.close() alone leaves live connections printing through the old app). */
  const socketClientSets = new Map<NetServer, Set<Socket>>();
  const closeSocketServer = async (srv: NetServer | undefined, graceMs = 0): Promise<void> => {
    if (!srv) return;
    const set = socketClientSets.get(srv);
    // Stop accepting new connections first; with a grace window, let queued lines on
    // existing connections finish (replies are ordered) before destroying sockets.
    const closedP = new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, graceMs + 2000);
      timer.unref?.();
      srv.close(() => { clearTimeout(timer); resolve(); });
    });
    if (graceMs > 0) await new Promise((r) => { const t = setTimeout(r, graceMs); t.unref?.(); });
    if (set) {
      for (const s of set) s.destroy();
      socketClientSets.delete(srv);
    }
    await closedP;
  };
  type SocketOpts = NonNullable<typeof socketTriggerOpts>;
  const launchSocket = async (o: SocketOpts): Promise<{ srv: NetServer; clients: Set<Socket> }> => {
    const clients = new Set<Socket>();
    const srv = await startSocketTrigger({
      port: o.port,
      host: o.host,
      onConnection: (s) => { clients.add(s); s.on('close', () => clients.delete(s)); },
      onLine: async (line) => {
        // The admin-configured document is authoritative: a socket client must not be able
        // to choose a different stored document to print unattended.
        if (!o.documentId) return 'ERR no documentId';
        if (triggerInflight >= MAX_TRIGGER_INFLIGHT) return 'ERR busy';
        triggerInflight++;
        try {
          const msg = JSON.parse(line.replace(/^\uFEFF/, '')) as Record<string, unknown> | Record<string, unknown>[];
          const records = Array.isArray(msg) ? msg : (msg.records as Record<string, unknown>[] | undefined) ?? [msg];
          const p = triggerPrint({ documentId: o.documentId, format: o.format, target: o.target }, records, 'socket');
          trackPrint(p); // tracked so shutdown drains socket prints too, not just file-drop
          return await p ? 'OK' : 'ERR print failed';
        } catch (e) {
          return `ERR ${e instanceof Error ? e.message : String(e)}`;
        } finally { triggerInflight--; }
      },
    });
    return { srv, clients };
  };

  app.post('/api/watch/start', async (req) => {
    need(req, 'admin');
    const body = req.body as Trigger & { id?: unknown; directory?: unknown };
    checkTriggerTarget(body);
    if (typeof body.documentId !== 'string' || !body.documentId || !store.get(body.documentId)) throw new HttpError(400, 'documentId of a stored document is required');
    if (body.id !== undefined && typeof body.id !== 'string') throw new HttpError(400, 'id must be a string');
    if (body.directory !== undefined && typeof body.directory !== 'string') throw new HttpError(400, 'directory must be a string');
    const directory = resolve(dataDir, body.directory ?? 'drop');
    if (directory !== dataDir && !directory.startsWith(dataDir + sep)) throw new HttpError(400, 'directory must be inside the data directory');
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    let watchSeq = 0;
    let id = body.id;
    if (id === undefined) { do { id = `watch-${++watchSeq}`; } while (watchers.has(id)); }
    watchers.get(id)?.close();
    watchers.set(id, watchFileDrop({
      directory,
      extensions: ['.csv', '.json'],
      onError: (path, e) => log.triggers.warn('file drop skipped', { watch: id, file: path.split(/[\\/]/).pop(), error: e.message }),
      onFile: (path, contents) => {
        log.triggers.info('file dropped', { watch: id, file: path.split(/[\\/]/).pop(), bytes: contents.length });
        const text = contents.toString('utf8');
        const records = path.toLowerCase().endsWith('.json')
          ? ((p) => (Array.isArray(p) ? p : [p]))(JSON.parse(text))
          : parseDelimited(text, ',');
        trackPrint(triggerPrint(body, records, `file-drop:${id}`));
      },
    }));
    log.triggers.info('file-drop watch started', { watch: id, documentId: body.documentId, by: req.user });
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
    log.triggers.info('socket trigger listening', { port: body.port, host: opts.host, documentId: body.documentId });
    return { port: body.port };
  };
  app.post('/api/socket/start', async (req) => {
    need(req, 'admin');
    const body = req.body as Trigger & { port?: unknown; host?: unknown };
    if (typeof body.port !== 'number' || !Number.isInteger(body.port) || body.port < 1 || body.port > 65535) {
      throw new HttpError(400, 'port must be an integer from 1 to 65535');
    }
    if (body.host !== undefined && typeof body.host !== 'string') throw new HttpError(400, 'host must be a string');
    checkTriggerTarget(body);
    const run = socketStartChain.then(() => startSocketImpl(body as Trigger & { port: number; host?: string }));
    socketStartChain = run.catch(() => undefined);
    return run;
  });
  app.post('/api/socket/stop', async (req) => {
    need(req, 'admin');
    // Serialized with starts: a stop racing a start must not miss the new server.
    const run = socketStartChain.then(async () => {
      await closeSocketServer(socketServer, 2000);
      socketServer = undefined;
      socketPort = undefined;
      socketTriggerOpts = undefined;
      return { stopped: true };
    });
    socketStartChain = run.catch(() => undefined);
    return run;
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
    if (status >= 500) log.server.error(`unhandled error in ${_req.method} ${_req.url.split('?')[0]}`, { reqId: _req.id, user: _req.user, status, err: errorInfo(error) });
    else log.http.debug(`${_req.method} ${_req.url.split('?')[0]} answered ${status}`, { reqId: _req.id, error: error.message, ...(error.code ? { code: error.code } : {}) });
    void reply.code(status).send({
      ...(status >= 500 ? { requestId: _req.id } : {}),
      error: status >= 500 && !(error.statusCode) ? 'Internal error' : error.message,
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
    // Drain ALL tracked prints (HTTP, reprint, monitor, file-drop, socket) still in
    // flight BEFORE disposing plugins, so a draining job needing a plugin renderer
    // doesn't fail on unload. Bounded generously (CUPS jobs run up to 60s) and loud
    // when exceeded, with re-snapshots so prints tracked after the first snapshot drain.
    const drainMs = Number(process.env.OPENLABEL_SHUTDOWN_DRAIN_MS) || 60_000;
    const drainDeadline = Date.now() + drainMs;
    while (inflightPrints.size && Date.now() < drainDeadline) {
      await Promise.allSettled([...inflightPrints]);
    }
    if (inflightPrints.size) log.server.error('shutdown drain timed out with prints still in flight (disposing anyway)', { inFlight: inflightPrints.size, drainMs });
    await plugins.dispose();
    await closeSocketServer(socketServer);
    socketServer = undefined;
    socketPort = undefined;
    socketTriggerOpts = undefined;
    await Promise.all([connections.close(), mailer.close()]);
    log.server.info('server stopped', { boot: bootId, uptimeS: Math.round(process.uptime()) });
    if (ownLogger) logger.close();
  });

  app.addHook('onReady', async () => {
    const list = plugins.list();
    log.server.info('server ready', {
      version: OPENLABEL_VERSION, boot: bootId, node: process.version, platform: process.platform, dataDir,
      auth: userStore ? `accounts (sign-up ${userStore.signupMode})` : tokenList.length ? 'tokens' : 'loopback only',
      tokens: tokenList.length, requireApproval: !!options.requireApproval, fourEyes: !!options.fourEyes,
      restHosts: (options.allowHosts ?? []).length, mail: mailer.enabled, safeMode: plugins.safeMode,
      plugins: list.map((x) => `${x.id}@${x.version}:${x.status}`), logLevel: logger.level, logFile: logger.file,
      policy: (({ requireSigned, allowUnapproved, approved, trustedKeys }) => ({ requireSigned, allowUnapproved, approved: approved.length, trustedKeys: trustedKeys.length }))(plugins.policy.get()),
    });
  });

  return app;
}

const RANK_OF = (l: LogLevel) => LOG_LEVELS.indexOf(l);
let processLoggingInstalled = false;
/** Log crashes and stray promise rejections (a rejection is logged instead of killing the server). */
function installProcessLogging(logger: Logger): void {
  if (processLoggingInstalled) return;
  processLoggingInstalled = true;
  const plog = logger.scope('process');
  process.on('uncaughtExceptionMonitor', (e) => plog.error('uncaught exception (the process exits)', { err: errorInfo(e) }));
  // Listening for unhandledRejection disables Node's default crash, so keep it: log, then exit
  // as Node would — unless something else (a test runner, an embedder) also handles them.
  process.on('unhandledRejection', (e) => {
    const alone = process.listenerCount('unhandledRejection') === 1;
    plog.error(`unhandled promise rejection${alone ? ' (the process exits)' : ''}`, { err: errorInfo(e) });
    if (alone) { process.exitCode = 1; process.exit(1); }
  });
}

/** Start with environment configuration; warns on network bind without auth/tokens (remote API clients are then refused per-request). */
export async function startServer(opts: { port?: number; host?: string; dataDir?: string; webDir?: string; safeMode?: boolean; auth?: boolean; logLevel?: LogLevel; logConsole?: 'pretty' | 'json' | 'off' } = {}) {
  const host = opts.host ?? process.env.HOST ?? '127.0.0.1';
  // One logger for the process: it survives in-process restarts (same file, same viewer buffer).
  const dataDirResolved = resolve(opts.dataDir ?? process.env.OPENLABEL_DATA_DIR ?? join(homedir(), '.openlabel'));
  const logger = Logger.fromEnv(dataDirResolved, {
    ...(opts.logLevel ? { level: opts.logLevel } : {}),
    console: opts.logConsole ?? (process.env.OPENLABEL_LOG_CONSOLE === 'json' || process.env.OPENLABEL_LOG_CONSOLE === 'off' ? process.env.OPENLABEL_LOG_CONSOLE : 'pretty'),
    // The file and viewer keep debug; the terminal shows info and above unless asked (every API
    // request on stdout drowns what matters). --log-level or OPENLABEL_LOG_CONSOLE_LEVEL raise it.
    ...(isLogLevel(process.env.OPENLABEL_LOG_CONSOLE_LEVEL) ? {} : { consoleLevel: opts.logLevel ?? (isLogLevel(process.env.OPENLABEL_LOG_LEVEL) && RANK_OF(process.env.OPENLABEL_LOG_LEVEL) < RANK_OF('info') ? process.env.OPENLABEL_LOG_LEVEL : 'info') }),
  });
  const slog = logger.scope('server');
  installProcessLogging(logger);
  const tokens = parseTokens(process.env.OPENLABEL_TOKENS ?? (process.env.OPENLABEL_TOKEN ? `${process.env.OPENLABEL_TOKEN}:admin` : ''));
  // Real deployments get user accounts by default (seeded admin, printed once); the
  // desktop shell and tests opt out. Legacy tokens remain valid alongside sessions.
  const authEnabled = opts.auth ?? process.env.OPENLABEL_AUTH !== 'off';
  if (authEnabled) {
    if (Object.keys(tokens).length) slog.info('user sign-in enabled (legacy OPENLABEL_TOKENS bearer tokens also accepted)');
  } else if (!['127.0.0.1', 'localhost', '::1'].includes(host) && !Object.keys(tokens).length) {
    slog.warn(`listening on ${host} without OPENLABEL_TOKENS: the API only answers loopback clients`);
  }
  let restarting: Promise<void> | undefined;
  let disposed = false;
  const make = () => {
    const instance = buildServer({
      dataDir: dataDirResolved, webDir: opts.webDir, tokens, auth: authEnabled, log: logger,
      requireApproval: process.env.OPENLABEL_REQUIRE_APPROVAL === '1',
      fourEyes: process.env.OPENLABEL_FOUR_EYES === '1',
      allowHosts: (process.env.OPENLABEL_REST_HOSTS ?? '').split(',').map((s) => s.trim()).filter(Boolean),
      plugins: opts.safeMode ? false : undefined,
      restart: () => restart(),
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
          slog.info(`restarted on ${host}:${port}`);
          return;
        } catch (e) {
          await next?.close().catch(() => undefined);
          if (attempt >= 20) throw e;
          await new Promise((r) => setTimeout(r, 250));
        }
      }
    } catch (e) {
      // Never leave a process that serves nothing: exit so a supervisor (systemd, Docker) restarts it.
      slog.error('restart failed', { err: errorInfo(e) });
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
export { UserStore, UserError, FEATURE_KEYS, FEATURE_LABELS, generateTemporaryPassword, validateUsername, type PublicUser, type UserFeatures, type FeatureKey, type SignupMode } from './users.js';
export { PluginManager, PluginError } from './plugins/manager.js';
export { doctorPlugin, type DoctorReport } from './plugins/doctor.js';
export { Logger, LOG_LEVELS, redact, type LogLevel, type LogEntry } from './log.js';
export { PluginPolicyStore, SIGNATURE_FILE, checkSignature, generateSigningKey, signPluginHash, signaturePayload, signatureHash, type PluginPolicy } from './plugins/policy.js';
export { syncDocuments } from './sync.js';
