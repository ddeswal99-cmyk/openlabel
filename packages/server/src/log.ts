/**
 * Structured logging for the server.
 *
 * Every entry is `{t, level, scope, msg, ...data}`. Entries go to:
 * - a rotating JSON-lines file, `<data-dir>/logs/openlabel.log` (+ `.1` … `.N`), written
 *   synchronously so the last lines before a crash are on disk;
 * - an in-memory ring buffer the admin Logs viewer reads (`GET /api/logs`);
 * - the console (human-readable lines, or JSON), for `openlabel serve`.
 *
 * Debug logging is ON by default (`OPENLABEL_LOG_LEVEL`, default `debug`); admins can change the
 * level at runtime. Secrets are redacted before anything is written: passwords, tokens, cookies,
 * CSRF values, private keys and base64 payloads never reach a log.
 *
 * Environment: OPENLABEL_LOG_LEVEL (error|warn|info|debug|trace), OPENLABEL_LOG_CONSOLE
 * (pretty|json|off; level via OPENLABEL_LOG_CONSOLE_LEVEL), OPENLABEL_LOG_DIR (default
 * <data-dir>/logs), OPENLABEL_LOG_FILE=off, OPENLABEL_LOG_MAX_MB (default 10) and
 * OPENLABEL_LOG_FILES (rotated files kept, default 5).
 */
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync, writeSync, chmodSync } from 'node:fs';
import { join } from 'node:path';

export const LOG_LEVELS = ['error', 'warn', 'info', 'debug', 'trace'] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];
const RANK: Record<LogLevel, number> = { error: 0, warn: 1, info: 2, debug: 3, trace: 4 };
export const isLogLevel = (v: unknown): v is LogLevel => typeof v === 'string' && (LOG_LEVELS as readonly string[]).includes(v);

export interface LogEntry {
  /** Sequence number (monotonic per process), for paging the viewer. */
  seq: number;
  t: string;
  level: LogLevel;
  scope: string;
  msg: string;
  [key: string]: unknown;
}

export interface LoggerOptions {
  level?: LogLevel;
  /** Directory for openlabel.log; undefined = no file. */
  dir?: string;
  console?: 'pretty' | 'json' | 'off';
  /** Console threshold (defaults to `level`). */
  consoleLevel?: LogLevel;
  maxBytes?: number;
  files?: number;
  /** Entries kept in memory for the viewer. */
  ring?: number;
}

/** Keys whose values never reach a log (case-insensitive, matched on the whole key). */
const SECRET_KEY = /^(password|currentpassword|newpassword|printpassword|passwordhash|pw|pass|secret|secrets|token|sessiontoken|csrftoken|csrf|x-csrf-token|authorization|cookie|set-cookie|privatekey|private_key|apikey|api_key|signature|content|data64|smtp_pass)$/i;
/** Values that look like secrets wherever they appear. */
const SECRET_VALUE = /(scrypt\$[^\s"']+|-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----|Bearer\s+[\w.~+/-]+=*)/g;
/** user:password@ in URLs, and credential-like query parameters. */
const URL_USERINFO = /(\b[a-z][\w+.-]*:\/\/)[^\s/@:"']+:[^\s/@"']+@/gi;
const URL_SECRET_PARAM = /([?&](?:api[_-]?key|key|token|access_token|auth|secret|password|pass|pwd|sig|signature|client_secret)=)[^&\s"'#]+/gi;

/** Deep-copy `value` with secrets replaced, long strings cut and big structures summarised. */
export function redact(value: unknown, depth = 0, key = ''): unknown {
  if (key && SECRET_KEY.test(key)) return value === undefined || value === null || value === '' ? value : '[redacted]';
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    const s = value.replace(SECRET_VALUE, '[redacted]').replace(URL_USERINFO, '$1[redacted]@').replace(URL_SECRET_PARAM, '$1[redacted]');
    return s.length > 600 ? `${s.slice(0, 600)}… (${s.length} chars)` : s;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return String(value);
  if (value instanceof Error) return errorInfo(value);
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) return `[${value.length} bytes]`;
  if (depth >= 5) return Array.isArray(value) ? `[array ${value.length}]` : '[object]';
  if (Array.isArray(value)) {
    const head = value.slice(0, 20).map((v) => redact(v, depth + 1));
    return value.length > 20 ? [...head, `… ${value.length - 20} more`] : head;
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    let n = 0;
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (++n > 40) { out['…'] = `${Object.keys(value as object).length - 40} more keys`; break; }
      out[k.length > 100 ? `${k.slice(0, 100)}…` : k] = redact(v, depth + 1, k);
    }
    return out;
  }
  return String(value);
}

/** Message, code, status and a trimmed stack of an error (stack only for real faults). */
export function errorInfo(e: unknown): Record<string, unknown> {
  if (!(e instanceof Error)) return { message: String(e) };
  const x = e as Error & { code?: unknown; statusCode?: unknown };
  return {
    message: redact(x.message),
    ...(x.name && x.name !== 'Error' ? { name: x.name } : {}),
    ...(x.code !== undefined ? { code: x.code } : {}),
    ...(x.statusCode !== undefined ? { status: x.statusCode } : {}),
    ...(x.stack ? { stack: String(redact(x.stack.split('\n').filter((l) => /^\s+at /.test(l)).slice(0, 12).join('\n'))) } : {}),
  };
}

export interface ScopedLogger {
  error(msg: string, data?: Record<string, unknown>): void;
  warn(msg: string, data?: Record<string, unknown>): void;
  info(msg: string, data?: Record<string, unknown>): void;
  debug(msg: string, data?: Record<string, unknown>): void;
  trace(msg: string, data?: Record<string, unknown>): void;
  /** True when `level` would be written somewhere (skip building expensive data otherwise). */
  enabled(level: LogLevel): boolean;
  child(scope: string, base?: Record<string, unknown>): ScopedLogger;
}

const RING_MAX_BYTES = 16 * 1024 * 1024;
const COLORS: Record<LogLevel, string> = { error: '\x1b[31m', warn: '\x1b[33m', info: '\x1b[36m', debug: '\x1b[90m', trace: '\x1b[90m' };

export class Logger {
  private lvl: LogLevel;
  private consoleLvl: LogLevel;
  private consoleMode: 'pretty' | 'json' | 'off';
  private fd: number | undefined;
  private size = 0;
  private seq = 0;
  private ring: LogEntry[] = [];
  private ringSizes: number[] = [];
  private ringBytes = 0;
  readonly file: string | undefined;
  private consoleFollowsLevel: boolean;

  constructor(private opts: LoggerOptions = {}) {
    this.lvl = opts.level ?? 'debug';
    this.consoleFollowsLevel = !opts.consoleLevel;
    this.consoleLvl = opts.consoleLevel ?? this.lvl;
    this.consoleMode = opts.console ?? 'off';
    if (opts.dir) {
      try {
        mkdirSync(opts.dir, { recursive: true, mode: 0o700 });
        this.file = join(opts.dir, 'openlabel.log');
        this.open();
      } catch (e) {
        this.file = undefined;
        process.stderr.write(`OpenLabel: file logging disabled (${e instanceof Error ? e.message : String(e)})\n`);
      }
    }
  }

  /** Options from the environment (and explicit overrides) for a data directory. */
  static fromEnv(dataDir: string, over: Partial<LoggerOptions> = {}): Logger {
    const env = process.env;
    const level = isLogLevel(env.OPENLABEL_LOG_LEVEL) ? env.OPENLABEL_LOG_LEVEL : 'debug';
    const consoleMode = env.OPENLABEL_LOG_CONSOLE === 'json' || env.OPENLABEL_LOG_CONSOLE === 'off' || env.OPENLABEL_LOG_CONSOLE === 'pretty' ? env.OPENLABEL_LOG_CONSOLE : undefined;
    return new Logger({
      level,
      dir: env.OPENLABEL_LOG_FILE === 'off' ? undefined : (env.OPENLABEL_LOG_DIR || join(dataDir, 'logs')),
      console: consoleMode,
      consoleLevel: isLogLevel(env.OPENLABEL_LOG_CONSOLE_LEVEL) ? env.OPENLABEL_LOG_CONSOLE_LEVEL : undefined,
      maxBytes: Math.max(1, Number(env.OPENLABEL_LOG_MAX_MB) || 10) * 1024 * 1024,
      files: Math.max(1, Math.min(50, Number(env.OPENLABEL_LOG_FILES) || 5)),
      ...over,
    });
  }

  get level(): LogLevel { return this.lvl; }
  setLevel(level: LogLevel): void {
    this.lvl = level;
    if (this.consoleFollowsLevel) this.consoleLvl = level;
  }

  private nextRotate = 0;
  private open(): void {
    if (!this.file) return;
    this.fd = openSync(this.file, 'a', 0o600);
    try { chmodSync(this.file, 0o600); } catch { /* Windows */ }
    this.size = fstatSync(this.fd).size;
    // Normally rotate at maxBytes; a file already past it (a rotation that failed) gets another
    // maxBytes before the next attempt instead of a retry on every line.
    const max = this.opts.maxBytes ?? 10 * 1024 * 1024;
    this.nextRotate = this.size < max ? max : this.size + max;
  }

  private rotate(): void {
    if (!this.file || this.fd === undefined) return;
    try { closeSync(this.fd); } catch { /* already closed */ }
    this.fd = undefined;
    const keep = this.opts.files ?? 5;
    try {
      rmSync(`${this.file}.${keep}`, { force: true });
      for (let i = keep - 1; i >= 1; i--) if (existsSync(`${this.file}.${i}`)) renameSync(`${this.file}.${i}`, `${this.file}.${i + 1}`);
      renameSync(this.file, `${this.file}.1`);
    } catch (e) {
      // Keep appending; retry only after another maxBytes (not on every line).
      process.stderr.write(`OpenLabel: log rotation failed (${e instanceof Error ? e.message : String(e)})\n`);
    }
    try { this.open(); } catch (e) {
      process.stderr.write(`OpenLabel: log file could not be reopened, file logging stopped (${e instanceof Error ? e.message : String(e)})\n`);
      this.fd = undefined;
    }
  }

  /** Whether entries currently reach the file. */
  get writing(): boolean { return this.fd !== undefined; }

  /** Whether an entry at `level` is written anywhere (file/viewer or console). */
  enabled(level: LogLevel): boolean { return this.wants(level); }

  private wants(level: LogLevel): boolean {
    return RANK[level] <= RANK[this.lvl] || (this.consoleMode !== 'off' && RANK[level] <= RANK[this.consoleLvl]);
  }

  write(level: LogLevel, scope: string, msg: string, data?: Record<string, unknown>): void {
    if (!this.wants(level)) return;
    const extra = data ? (redact(data) as Record<string, unknown>) : undefined;
    // Data can never overwrite the entry's own fields (a caller-supplied `level` must not fake one).
    if (extra) for (const k of RESERVED) if (k in extra) { extra[`data_${k}`] = extra[k]; delete extra[k]; }
    const entry: LogEntry = { seq: ++this.seq, t: new Date().toISOString(), level, scope, msg: String(redact(msg)), ...extra };
    if (RANK[level] <= RANK[this.lvl]) {
      const line = `${JSON.stringify(entry)}\n`;
      // Bounded by count and by size (a few huge entries must not hold hundreds of MB).
      this.ring.push(entry);
      this.ringSizes.push(line.length);
      this.ringBytes += line.length;
      const cap = this.opts.ring ?? 5000;
      while (this.ring.length > cap || (this.ringBytes > RING_MAX_BYTES && this.ring.length > 1)) {
        this.ring.shift();
        this.ringBytes -= this.ringSizes.shift()!;
      }
      if (this.fd !== undefined) {
        try {
          writeSync(this.fd, line);
          this.size += Buffer.byteLength(line);
          if (this.size > this.nextRotate) this.rotate();
        } catch { /* a full disk must not take the server down */ }
      }
    }
    if (this.consoleMode !== 'off' && RANK[level] <= RANK[this.consoleLvl]) {
      const out = level === 'error' || level === 'warn' ? process.stderr : process.stdout;
      if (this.consoleMode === 'json') out.write(`${JSON.stringify(entry)}\n`);
      else {
        const { seq: _s, t, level: l, scope: sc, msg: m, ...rest } = entry;
        const tail = Object.keys(rest).length ? ` ${compact(rest)}` : '';
        const color = out.isTTY ? COLORS[l] : '';
        out.write(`${t.slice(11, 23)} ${color}${l.toUpperCase().padEnd(5)}${color ? '\x1b[0m' : ''} [${printable(sc)}] ${printable(m)}${tail}\n`);
      }
    }
  }

  scope(scope: string, base?: Record<string, unknown>): ScopedLogger {
    const w = (level: LogLevel) => (msg: string, data?: Record<string, unknown>) => this.write(level, scope, msg, base ? { ...base, ...data } : data);
    return {
      error: w('error'), warn: w('warn'), info: w('info'), debug: w('debug'), trace: w('trace'),
      enabled: (level) => this.wants(level),
      child: (s, b) => this.scope(`${scope}:${s}`, { ...base, ...b }),
    };
  }

  /** Recent entries, newest first, filtered for the viewer. */
  recent(f: { level?: LogLevel; scope?: string; q?: string; limit?: number; before?: number } = {}): LogEntry[] {
    const max = RANK[f.level ?? 'trace'];
    const q = f.q?.toLowerCase();
    const out: LogEntry[] = [];
    for (let i = this.ring.length - 1; i >= 0 && out.length < Math.min(f.limit ?? 200, 2000); i--) {
      const e = this.ring[i]!;
      if (f.before !== undefined && e.seq >= f.before) continue;
      if (RANK[e.level] > max) continue;
      if (f.scope && !e.scope.startsWith(f.scope)) continue;
      if (q && !JSON.stringify(e).toLowerCase().includes(q)) continue;
      out.push(e);
    }
    return out;
  }

  /** The current log file's text (bounded), for download. */
  fileText(maxBytes = 20 * 1024 * 1024): string {
    if (!this.file || !existsSync(this.file)) return '';
    const size = statSync(this.file).size;
    if (size <= maxBytes) return readFileSync(this.file, 'utf8');
    // Only the last maxBytes, starting at a whole line (no half JSON object first).
    const fd = openSync(this.file, 'r');
    try {
      const buf = Buffer.alloc(maxBytes);
      const n = readSync(fd, buf, 0, maxBytes, size - maxBytes);
      const text = buf.subarray(0, n).toString('utf8');
      const nl = text.indexOf('\n');
      return nl < 0 ? '' : text.slice(nl + 1);
    } finally { closeSync(fd); }
  }

  close(): void {
    if (this.fd !== undefined) { try { closeSync(this.fd); } catch { /* ignore */ } this.fd = undefined; }
  }
}

const RESERVED = ['seq', 't', 'level', 'scope', 'msg'] as const;
/** Control characters (newlines, terminal escapes) escaped, so a logged value cannot forge console lines. */
const printable = (s: unknown): string => String(s ?? '').replace(/[\x00-\x1f\x7f-\x9f]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);

/** `key=value` pairs for the console; nested values as JSON. */
function compact(o: Record<string, unknown>): string {
  return Object.entries(o).map(([k, v]) => {
    if (k === 'err' && v && typeof v === 'object' && 'stack' in v) {
      const { stack, ...rest } = v as Record<string, unknown>;
      // Stack frames on their own lines, indented, so they can never read as a log line.
      return `err=${printable(JSON.stringify(rest))}${String(stack).split('\n').filter(Boolean).map((l) => `\n    ${printable(l.trim())}`).join('')}`;
    }
    return `${printable(k)}=${printable(typeof v === 'string' && !/[\s"=]/.test(v) ? v : JSON.stringify(v))}`;
  }).join(' ');
}

/** A logger that drops everything (tests / embedders that opt out). */
export const silentLogger = (): Logger => new Logger({ level: 'error', console: 'off' });
