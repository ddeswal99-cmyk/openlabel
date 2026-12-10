/**
 * Browser-side logging for debugging. ON by default at `debug`.
 *
 * - Every line goes to the browser console (`[openlabel:scope] message {data}`) when its level
 *   is enabled, and to an in-memory buffer shown in File → Logs… → This browser.
 * - Errors and warnings (uncaught errors, failed API calls, failed prints/exports…) are also
 *   sent to the server log (`POST /api/logs/client`), batched and rate-limited.
 * - Change the level in the Logs dialog, or `localStorage['openlabel:log-level']` =
 *   off | error | warn | info | debug | trace; `?debug=trace` in the address does the same for
 *   one page load.
 * Secrets (passwords, tokens, CSRF values, base64 payloads) are redacted before logging.
 */
export const CLIENT_LEVELS = ['off', 'error', 'warn', 'info', 'debug', 'trace'] as const;
export type ClientLevel = (typeof CLIENT_LEVELS)[number];
type Level = Exclude<ClientLevel, 'off'>;
const RANK: Record<ClientLevel, number> = { off: -1, error: 0, warn: 1, info: 2, debug: 3, trace: 4 };
const KEY = 'openlabel:log-level';

export interface ClientLogEntry { seq: number; t: string; level: Level; scope: string; msg: string; data?: unknown }

const readLevel = (): ClientLevel => {
  try {
    const q = new URLSearchParams(location.search).get('debug');
    if (q && (CLIENT_LEVELS as readonly string[]).includes(q)) return q as ClientLevel;
    const v = localStorage.getItem(KEY);
    if (v && (CLIENT_LEVELS as readonly string[]).includes(v)) return v as ClientLevel;
  } catch { /* storage blocked */ }
  return 'debug';
};

let level: ClientLevel = typeof window === 'undefined' ? 'off' : readLevel();
let seq = 0;
const buffer: ClientLogEntry[] = [];
const listeners = new Set<() => void>();

const SECRET_KEY = /^(password|currentpassword|newpassword|printpassword|pw|pass|token|sessiontoken|csrf|csrftoken|x-csrf-token|authorization|cookie|secret|secrets|content|data64|privatekey|private_key|apikey|api_key)$/i;
/** The same value patterns the server redacts: hashes, PEM keys, bearer tokens, URL credentials. */
const SECRET_VALUES: [RegExp, string][] = [
  [/(scrypt\$[^\s"']+|-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----|Bearer\s+[\w.~+/-]+=*)/g, '[redacted]'],
  [/(\b[a-z][\w+.-]*:\/\/)[^\s/@:"']+:[^\s/@"']+@/gi, '$1[redacted]@'],
  [/([?&](?:api[_-]?key|key|token|access_token|auth|secret|password|pass|pwd|sig|signature|client_secret)=)[^&\s"'#]+/gi, '$1[redacted]'],
];
const scrub = (s: string) => SECRET_VALUES.reduce((acc, [re, to]) => acc.replace(re, to), s);
function redact(v: unknown, depth = 0, key = ''): unknown {
  if (key && SECRET_KEY.test(key) && v !== undefined && v !== null && v !== '') return '[redacted]';
  if (typeof v === 'string') { const s = scrub(v); return s.length > 300 ? `${s.slice(0, 300)}… (${s.length} chars)` : s; }
  if (v instanceof Error) return { message: scrub(v.message), ...(v.stack ? { stack: scrub(v.stack.split('\n').slice(0, 8).join('\n')) } : {}) };
  if (!v || typeof v !== 'object' || depth > 4) return v;
  if (Array.isArray(v)) return v.length > 20 ? [...v.slice(0, 20).map((x) => redact(x, depth + 1)), `… ${v.length - 20} more`] : v.map((x) => redact(x, depth + 1));
  return Object.fromEntries(Object.entries(v as Record<string, unknown>).slice(0, 40).map(([k, x]) => [k, redact(x, depth + 1, k)]));
}

// --- server reporting (warn/error only), batched -----------------------------------------------
let pending: { level: Level; msg: string; data?: unknown; t: string; url: string }[] = [];
let flushTimer: ReturnType<typeof setTimeout> | undefined;
let reporter: ((entries: typeof pending) => Promise<unknown>) | undefined;
/** Wired by the store (it owns auth headers); until then reports wait in the queue. */
export function setLogReporter(fn: (entries: { level: string; msg: string; data?: unknown; t: string; url: string }[]) => Promise<unknown>): void {
  reporter = fn;
  if (pending.length) scheduleFlush();
}
function scheduleFlush(): void {
  if (flushTimer || !reporter) return;
  flushTimer = setTimeout(() => {
    flushTimer = undefined;
    const batch = pending.splice(0, 20);
    if (!batch.length || !reporter) return;
    // A failed report is dropped: reporting must never loop on itself.
    void reporter(batch).catch(() => undefined);
    if (pending.length) scheduleFlush();
  }, 1500);
}

function write(lvl: Level, scope: string, msg: string, data?: unknown): void {
  if (RANK[lvl] > RANK[level]) return;
  const clean = data === undefined ? undefined : redact(data);
  msg = scrub(msg);
  const entry: ClientLogEntry = { seq: ++seq, t: new Date().toISOString(), level: lvl, scope, msg, ...(clean !== undefined ? { data: clean } : {}) };
  buffer.push(entry);
  if (buffer.length > 1000) buffer.splice(0, buffer.length - 1000);
  const fn = lvl === 'error' ? console.error : lvl === 'warn' ? console.warn : lvl === 'info' ? console.info : console.debug;
  if (clean === undefined) fn(`[openlabel:${scope}] ${msg}`); else fn(`[openlabel:${scope}] ${msg}`, clean);
  if ((lvl === 'error' || lvl === 'warn') && scope !== 'log') {
    if (pending.length < 100) pending.push({ level: lvl, msg: `[${scope}] ${msg}`, data: clean, t: entry.t, url: location.pathname + location.hash });
    scheduleFlush();
  }
  for (const l of listeners) l();
}

export interface Log {
  error(msg: string, data?: unknown): void;
  warn(msg: string, data?: unknown): void;
  info(msg: string, data?: unknown): void;
  debug(msg: string, data?: unknown): void;
  trace(msg: string, data?: unknown): void;
}
export function logFor(scope: string): Log {
  return {
    error: (m, d) => write('error', scope, m, d), warn: (m, d) => write('warn', scope, m, d), info: (m, d) => write('info', scope, m, d),
    debug: (m, d) => write('debug', scope, m, d), trace: (m, d) => write('trace', scope, m, d),
  };
}

export const getClientLogLevel = (): ClientLevel => level;
export function setClientLogLevel(next: ClientLevel): void {
  level = next;
  try { localStorage.setItem(KEY, next); } catch { /* storage blocked */ }
  for (const l of listeners) l();
}
export const clientLogEntries = (): ClientLogEntry[] => [...buffer];
export const clearClientLog = (): void => { buffer.length = 0; for (const l of listeners) l(); };
export function onClientLog(fn: () => void): () => void { listeners.add(fn); return () => listeners.delete(fn); }

/** Uncaught errors and unhandled rejections → log (and so to the server). Call once at startup. */
export function installGlobalErrorLogging(): void {
  const log = logFor('window');
  window.addEventListener('error', (e) => {
    // Resource load failures (script/img) arrive as events on the element, without .error.
    const target = e.target as { src?: string; href?: string; tagName?: string } | null;
    if (target && target !== (window as unknown) && target.tagName) { log.warn(`failed to load ${target.tagName.toLowerCase()}`, { src: target.src ?? target.href }); return; }
    log.error(`uncaught error: ${e.message}`, { source: e.filename, line: e.lineno, col: e.colno, error: e.error });
  }, true);
  window.addEventListener('unhandledrejection', (e) => log.error(`unhandled promise rejection: ${e.reason instanceof Error ? e.reason.message : String(e.reason)}`, { error: e.reason }));
  logFor('app').info('OpenLabel designer started', { level, ua: navigator.userAgent, url: location.pathname + location.hash, safe: new URLSearchParams(location.search).has('safe') });
}
