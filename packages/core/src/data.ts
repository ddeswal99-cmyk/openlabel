import type { DataSource, LabelDocument } from './types.js';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, sep } from 'node:path';
import { Worker } from 'node:worker_threads';
import { evaluateCondition } from './expr.js';

export interface LoadOptions {
  baseDir?: string;
  /** When set, relative and absolute paths must resolve inside this directory. */
  sandbox?: string;
  /** Paths inside the sandbox that must not be read (relative, '/'-separated), e.g. the server's own state files. */
  sandboxDeny?: (relativePath: string) => boolean;
  /** When set, REST sources may only call these hostnames. */
  allowHosts?: string[];
  /** Runs a SELECT on a named server-side connection (Postgres, MySQL, SQLite). */
  sql?: (connection: string, query: string) => Promise<RecordData[]>;
  /** Stop loading after this many records (one extra is fetched to detect overflow where the
   *  source supports it); undefined = no explicit limit beyond the source caps below. */
  limit?: number;
}

/** A data file larger than this is refused before it is read into memory. */
export const MAX_SOURCE_BYTES = 64 * 1024 * 1024;
/** SQL result cap: one extra row past a round number so callers can tell "more exists". */
export const MAX_SQL_ROWS = 100_001;
/** SQLite queries run in a worker (DatabaseSync blocks the event loop) and are bounded. */
export const SQLITE_TIMEOUT_MS = 30_000;

export const stripBom = (s: string): string => (s.startsWith('\uFEFF') ? s.slice(1) : s);

export type RecordData = Record<string, unknown>;

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** RFC 4180 rows: quoted fields may contain the delimiter, doubled quotes and line breaks. */
function delimitedRows(text: string, delimiter: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cur = '';
  let quoted = false;
  // A quote opens a quoted field ONLY at field start; a stray quote mid-field
  // (e.g. 5" pipe) is literal text, not the start of a quoted section that would
  // swallow the rest of the file.
  let fieldStart = true;
  const endRow = () => { row.push(cur); cur = ''; fieldStart = true; if (row.length > 1 || row[0]!.trim()) rows.push(row); row = []; };
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') { cur += '"'; i++; } else quoted = false;
      } else cur += c;
    } else if (c === '"' && fieldStart && cur === '') { quoted = true; fieldStart = false; }
    else if (c === delimiter) { row.push(cur); cur = ''; fieldStart = true; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      endRow();
    } else { cur += c; fieldStart = false; }
  }
  if (cur || row.length) endRow();
  return rows;
}

/** Assign a record field without losing `__proto__` (plain assignment would swallow it). */
export function setRecordField(rec: RecordData, key: string, value: unknown): void {
  if (key === '__proto__') Object.defineProperty(rec, key, { value, enumerable: true, writable: true, configurable: true });
  else rec[key] = value;
}

export function parseDelimited(text: string, delimiter: string): RecordData[] {
  if (delimiter.length !== 1) throw new Error(`CSV delimiter must be a single character, got ${JSON.stringify(delimiter)}`);
  const rows = delimitedRows(stripBom(text), delimiter);
  if (!rows.length) return [];
  // Blank headers get a generated name and duplicates are suffixed, so no column is silently lost.
  const seen = new Map<string, number>();
  const headers = rows[0]!.map((h, i) => {
    const base = h.trim() || `col${i + 1}`;
    const n = (seen.get(base) ?? 0) + 1; seen.set(base, n);
    return n === 1 ? base : `${base}_${n}`;
  });
  return rows.slice(1).map((cells) => {
    const rec: RecordData = {};
    headers.forEach((h, i) => { setRecordField(rec, h, (cells[i] ?? '').replace(/\0/g, '')); });
    return rec;
  });
}

function resolvePathImpl(p: string, baseDir: string, sandbox?: string, deny?: (rel: string) => boolean): string {
  const abs = p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p);
  if (sandbox) {
    // Normalise to forward slashes: the joined candidate below uses '/', while a
    // Windows root from path.resolve carries '\\' — comparing the two verbatim would
    // reject every in-sandbox path on win32.
    const root = sandbox.replace(/[\\/]+$/, '').replace(/\\/g, '/');
    const parts: string[] = [];
    for (const rawSeg of (abs ? p : `${root}/${p}`).split(/[\\/]+/)) {
      // Windows canonicalisation: trailing dots/spaces are stripped per component and
      // ':stream' is an alternate data stream — canonicalise BEFORE containment/deny
      // checks so `users.json.` / `.. ` / `logs./x` cannot smuggle past either.
      const seg = process.platform === 'win32' && !/^[A-Za-z]:$/.test(rawSeg) ? rawSeg.replace(/[. ]+$/, '').split(':')[0]! : rawSeg;
      if (seg === '..') parts.pop(); else if (seg && seg !== '.') parts.push(seg);
    }
    const full = (root.startsWith('/') ? '/' : '') + parts.join('/');
    if (full !== root && !full.startsWith(`${root}/`)) throw new Error(`Data path is outside the allowed directory: ${p}`);
    // Lexical containment is not enough: a symlink inside the sandbox must not escape it.
    // Resolve the existing prefix for real and re-check against the real sandbox root.
    const realOrSelf = (x: string): string => { try { return realpathSync(x); } catch { return x; } };
    const rootReal = realOrSelf(root);
    let existing = full;
    const rest: string[] = [];
    while (!existsSync(existing)) {
      const parent = dirname(existing);
      if (parent === existing) break;
      rest.unshift(basename(existing));
      existing = parent;
    }
    const realTarget = join(realOrSelf(existing), ...rest);
    if (realTarget !== rootReal && !realTarget.startsWith(rootReal + sep)) throw new Error(`Data path is outside the allowed directory: ${p}`);
    if (deny) {
      // Judged on both the lexical and the real (symlink-resolved) path.
      const rel = (x: string, r: string) => x.slice(r.length + 1).replace(/\\/g, '/');
      if ((full !== root && deny(rel(full, root))) || (realTarget !== rootReal && deny(rel(realTarget, rootReal)))) {
        throw new Error(`Data path is not readable as a data source: ${p}`);
      }
    }
    return full;
  }
  return abs ? p : `${baseDir}/${p}`;
}

const XML_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const decodeXml = (v: string) => v.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e: string) => {
  if (e[0] === '#') {
    const cp = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
  }
  return XML_ENTITIES[e] ?? m;
});

/** Every record from a source must be a plain object; anything else is a clean error, not garbage keys. */
function asRecords(v: unknown, what: string): RecordData[] {
  const list = Array.isArray(v) ? v : [v];
  for (const r of list) if (!isObj(r)) throw new Error(`${what} must return object records`);
  return list as RecordData[];
}

/** Spreadsheet cell → plain record value (formula result, rich-text runs joined, dates as ISO text). */
function cellValue(v: unknown): unknown {
  if (v === null || v === undefined) return '';
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? '' : v.toISOString();
  if (Array.isArray(v)) return v.map((part) => (part && typeof part === 'object' && 'text' in part ? String((part as { text: unknown }).text) : '')).join('');
  if (typeof v === 'object') {
    const o = v as Record<string, unknown>;
    if (Array.isArray(o.richText)) return cellValue(o.richText);
    if ('result' in o) {
      const r = o.result;
      if (r && typeof r === 'object' && 'error' in r) return String((r as { error: unknown }).error);
      return cellValue(r);
    }
    if ('text' in o && 'hyperlink' in o) return String(o.text);
    return '';
  }
  return v;
}

/** Remove SQL string literals, quoted identifiers and comments (block comments nest in PostgreSQL). */
export type SqlDialect = 'postgres' | 'mysql' | 'sqlite';

export function stripSqlNoise(sql: string, dialect: SqlDialect = 'postgres'): string {
  let out = '';
  let i = 0;
  while (i < sql.length) {
    const c = sql[i]!;
    // Line comments only (--) here: '#' is a comment solely in MySQL and an operator
    // in PostgreSQL (#>>, #>), so treating it as a comment could hide a second statement.
    if (c === '-' && sql[i + 1] === '-' && (dialect !== 'mysql' || i + 2 >= sql.length || /[\s\x00-\x1f]/.test(sql[i + 2]!))) { while (i < sql.length && sql[i] !== '\n') i++; continue; }
    if (dialect === 'mysql' && c === '#') { while (i < sql.length && sql[i] !== '\n') i++; continue; }
    if (c === '/' && sql[i + 1] === '*' && sql[i + 2] === '!') {
      // MySQL conditional comment: the contents EXECUTE on MySQL. Keep them as code
      // (minus the optional version digits) so the keyword guard sees them; a plain
      // block comment below is stripped instead.
      const end = sql.indexOf('*/', i + 3);
      const innerEnd = end < 0 ? sql.length : end;
      out += ` ${sql.slice(i + 3, innerEnd).replace(/^\d+/, '')} `;
      i = end < 0 ? sql.length : end + 2;
      continue;
    }
    if (c === '/' && sql[i + 1] === '*') {
      // Only PostgreSQL nests block comments; in MySQL/SQLite the first */ ends it, so a
      // nested-looking comment must not hide the code after it from the guard.
      let depth = 1;
      i += 2;
      while (i < sql.length && depth > 0) {
        if (dialect === 'postgres' && sql[i] === '/' && sql[i + 1] === '*') { depth++; i += 2; }
        else if (sql[i] === '*' && sql[i + 1] === '/') { depth--; i += 2; }
        else i++;
      }
      continue;
    }
    if (c === "'") {
      // Backslash escapes a quote only in PostgreSQL E'…' strings and (default-mode) MySQL
      // strings; in standard strings 'a\'; …' the quote still ends the literal (treating
      // it as escaped would hide code). Hence the dialect gating here.
      const eString = dialect === 'postgres' && i > 0 && (sql[i - 1] === 'E' || sql[i - 1] === 'e') && !/[\w$]/.test(sql[i - 2] ?? ' ');
      const backslashEscapes = eString || dialect === 'mysql';
      i++;
      while (i < sql.length) {
        if (backslashEscapes && sql[i] === '\\') { i += 2; continue; }
        if (sql[i] === "'") { if (sql[i + 1] === "'") { i += 2; continue; } i++; break; }
        i++;
      }
      out += ' ';
      continue;
    }
    if (c === '"' || c === '`') {
      // Quoted IDENTIFIERS keep their contents as tokens: blanking them hid denied
      // functions called as "pg_read_file"(…) / `load_file`(…). (A MySQL double-quoted
      // string literal with that text false-blocks — fail-closed, acceptable.)
      const start = i + 1;
      i++;
      while (i < sql.length && sql[i] !== c) i++;
      out += ` ${sql.slice(start, i)} `;
      if (i < sql.length) i++;
      continue;
    }
    if (c === '$' && dialect === 'postgres') {
      // Dollar-quoting exists only in PostgreSQL; elsewhere $ starts a parameter, not a string.
      const m = /^\$[A-Za-z_][A-Za-z_0-9]*\$|^\$\$/.exec(sql.slice(i));
      if (m) {
        const end = sql.indexOf(m[0], i + m[0].length);
        if (end >= 0) { i = end + m[0].length; out += ' '; continue; }
      }
    }
    out += c;
    i++;
  }
  return out;
}

/**
 * Enforce the "SELECT only" contract on a query a document supplies: it must start with
 * SELECT/WITH (literals and comments stripped first), be a single statement, and contain
 * no write/DDL keywords outside literals — so `WITH … DELETE`, `SELECT …; DELETE …` and
 * friends are refused before any host callback or driver sees them.
 */
const SQL_WRITES = new Set(['insert', 'update', 'delete', 'drop', 'create', 'alter', 'truncate', 'grant', 'revoke', 'copy', 'call', 'execute', 'vacuum', 'attach', 'detach', 'pragma', 'merge']);
/** Keywords after which a verb-named word is an identifier (table/column/alias), not a statement. */
const SQL_IDENT_PREV = new Set(['as', 'select', 'from', 'join', 'inner', 'left', 'right', 'full', 'cross', 'outer', 'natural', 'where', 'and', 'or', 'on', 'by', 'using', 'when', 'then', 'else', 'case', 'having']);

export function assertSelectOnly(query: string, what = 'SQL source query', dialect: SqlDialect = 'postgres'): void {
  const stripped = stripSqlNoise(query, dialect).trim();
  if (!/^(select|with)\b/i.test(stripped)) throw new Error(`${what} must be a SELECT`);
  const body = stripped.endsWith(';') ? stripped.slice(0, -1) : stripped;
  if (body.includes(';')) throw new Error(`${what} must be a single SELECT statement`);
  const tokens = body.match(/[A-Za-z_][A-Za-z_0-9]*|[^\sA-Za-z_0-9]/g) ?? [];
  for (let i = 0; i < tokens.length; i++) {
    const w = tokens[i]!.toLowerCase();
    const prev = tokens[i - 1] ?? '';
    const prevW = prev.toLowerCase();
    if (w === 'into' && prev !== '.' && prevW !== 'as') throw new Error(`${what} must be a SELECT`);
    if (!SQL_WRITES.has(w) && w !== 'replace') continue;
    const next = tokens[i + 1] ?? '';
    if (next === '(') continue; // a function call: replace(sku, …) is a read-only string function
    if (prev === '.' || prev === ':') continue; // qualified name / cast: t.update, x::delete are identifiers
    if (w === 'update' && prevW === 'for') continue; // FOR UPDATE locking read (read-only execution rejects it where configured)
    // Alias / select-list / FROM-JOIN-WHERE-ORDER BY positions name identifiers, not statements.
    if (prev === ',' || SQL_IDENT_PREV.has(prevW)) continue;
    throw new Error(`${what} must be a SELECT`);
  }
  // File/system functions read outside the query's data scope even in a SELECT
  // (MySQL LOAD_FILE returns DB-server files under READ ONLY; PG pg_read_file family;
  // setval/nextval mutate sequences). Deny by name when called.
  const DENIED_FNS = new Set(['load_file', 'load_extension', 'pg_read_file', 'pg_read_binary_file', 'pg_ls_dir', 'pg_stat_file', 'setval', 'nextval', 'pg_terminate_backend', 'pg_cancel_backend', 'pg_notify', 'pg_advisory_lock', 'pg_advisory_unlock', 'pg_try_advisory_lock', 'pg_try_advisory_unlock', 'pg_advisory_xact_lock', 'pg_try_advisory_xact_lock', 'pg_sleep', 'pg_reload_conf', 'dblink', 'dblink_exec', 'dblink_connect', 'dblink_disconnect', 'lo_import', 'lo_export', 'get_lock', 'release_lock']);
  for (let i = 0; i < tokens.length; i++) {
    if (DENIED_FNS.has(tokens[i]!.toLowerCase()) && tokens[i + 1] === '(') throw new Error(`${what} must be a SELECT`);
  }
  if (/^with\b/i.test(body)) {
    // The main statement after the CTE definitions must itself be a SELECT.
    let depth = 0;
    let seenClose = false;
    for (const tok of tokens) {
      if (tok === '(') depth++;
      else if (tok === ')') { depth--; if (depth === 0) seenClose = true; }
      else if (depth === 0 && seenClose && ['select', 'insert', 'update', 'delete', 'values'].includes(tok.toLowerCase())) {
        if (tok.toLowerCase() !== 'select') throw new Error(`${what} must be a SELECT`);
        break;
      }
    }
  }
}

interface XmlNode { name: string; attrs: Record<string, string>; children: XmlNode[]; text: string }

/**
 * Minimal, dependency-free XML → records. Elements whose children are all leaf elements are
 * records (`<rows><row><sku>1</sku></row>…</rows>` gives one record per row); attributes of
 * the record element become fields too. Entities and CDATA are decoded; comments, processing
 * instructions and DOCTYPE are skipped.
 */
function xmlRecords(xml: string): RecordData[] {
  const root: XmlNode = { name: '', attrs: {}, children: [], text: '' };
  const stack = [root];
  const re = /<!--[\s\S]*?-->|<!\[CDATA\[([\s\S]*?)\]\]>|<\?[\s\S]*?\?>|<!DOCTYPE[^>]*>|<(\/?)([\w.:-]+)((?:[^>"']|"[^"]*"|'[^']*')*?)(\/?)>|([^<]+)/gi;
  for (const m of xml.matchAll(re)) {
    const top = stack[stack.length - 1]!;
    if (m[1] !== undefined) top.text += m[1];
    else if (m[6] !== undefined) top.text += decodeXml(m[6]);
    else if (m[3]) {
      if (m[2]) { if (stack.length > 1 && top.name === m[3]) stack.pop(); continue; }
      const attrs: Record<string, string> = {};
      for (const a of (m[4] ?? '').matchAll(/([\w.:-]+)\s*=\s*("([^"]*)"|'([^']*)')/g)) attrs[a[1]!] = decodeXml(a[3] ?? a[4] ?? '');
      const node: XmlNode = { name: m[3], attrs, children: [], text: '' };
      top.children.push(node);
      if (!m[5]) stack.push(node);
    }
  }
  const records: RecordData[] = [];
  // Iterative walk: a deeply nested document must not overflow the call stack.
  const pending: XmlNode[] = [...root.children].reverse();
  while (pending.length) {
    const n = pending.pop()!;
    if (n.children.length && n.children.every((c) => !c.children.length)) {
      const rec: RecordData = {};
      for (const [k, v] of Object.entries(n.attrs)) setRecordField(rec, k, v);
      for (const c of n.children) setRecordField(rec, c.name, c.text.trim());
      records.push(rec);
      continue;
    }
    for (let i = n.children.length - 1; i >= 0; i--) pending.push(n.children[i]!);
  }
  return records;
}

const readSourceFileBytes = (path: string): Buffer => {
  const st = (() => { try { return statSync(path); } catch { return undefined; } })();
  if (st && st.size > MAX_SOURCE_BYTES) throw new Error(`Data file is too large (${st.size} bytes, at most ${MAX_SOURCE_BYTES})`);
  return readFileSync(path);
};

/** Decode an XML source by BOM / encoding declaration instead of assuming UTF-8. */
const decodeXmlBytes = (buf: Buffer): string => {
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return new TextDecoder('utf-16le').decode(buf);
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) return new TextDecoder('utf-16be').decode(buf);
  const head = buf.subarray(0, 512).toString('latin1');
  const enc = /encoding\s*=\s*["']([^"']+)["']/i.exec(head)?.[1]?.toLowerCase();
  try {
    if (enc === 'utf-16le' || enc === 'iso-10646-ucs-2' || enc === 'ucs-2') return new TextDecoder('utf-16le').decode(buf);
    if (enc === 'utf-16be') return new TextDecoder('utf-16be').decode(buf);
    if (enc && enc !== 'utf-8' && enc !== 'utf8') return new TextDecoder(enc).decode(buf);
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch (e) {
    throw new Error(`XML data source is not decodable as ${enc ?? 'UTF-8'} (${e instanceof Error ? e.message : String(e)})`);
  }
};

const readSourceFile = (path: string): string => {
  const st = (() => { try { return statSync(path); } catch { return undefined; } })();
  if (st && st.size > MAX_SOURCE_BYTES) throw new Error(`Data file is too large (${st.size} bytes, at most ${MAX_SOURCE_BYTES})`);
  return stripBom(readFileSync(path, 'utf8'));
};

const stripTrailingSqlComment = (sql: string, dialect: SqlDialect): string => {
  let i = 0;
  while (i < sql.length) {
    const c = sql[i]!;
    if (c === "'") {
      const eString = dialect === 'postgres' && i > 0 && (sql[i - 1] === 'E' || sql[i - 1] === 'e') && !/[\w$]/.test(sql[i - 2] ?? ' ');
      const backslashEscapes = eString || dialect === 'mysql';
      i++;
      while (i < sql.length) {
        if (backslashEscapes && sql[i] === '\\') { i += 2; continue; }
        if (sql[i] === "'") { if (sql[i + 1] === "'") { i += 2; continue; } i++; break; }
        i++;
      }
      continue;
    }
    if (dialect === 'mysql' && c === '#') {
      const eol = sql.indexOf('\n', i);
      const after = eol < 0 ? '' : sql.slice(eol + 1);
      if (/^[\s;]*$/.test(after)) return sql.slice(0, i);
      i = eol < 0 ? sql.length : eol + 1;
      continue;
    }
    if (c === '"' || c === '`') { i++; while (i < sql.length && sql[i] !== c) i++; i++; continue; }
    if (c === '$' && dialect === 'postgres') {
      const m = /^\$[A-Za-z_][A-Za-z_0-9]*\$|^\$\$/.exec(sql.slice(i));
      if (m) { const end = sql.indexOf(m[0], i + m[0].length); i = end < 0 ? sql.length : end + m[0].length; continue; }
    }
    if (c === '-' && sql[i + 1] === '-' && (dialect !== 'mysql' || i + 2 >= sql.length || /[\s\x00-\x1f]/.test(sql[i + 2]!))) {
      const eol = sql.indexOf('\n', i);
      const after = eol < 0 ? '' : sql.slice(eol + 1);
      if (/^[\s;]*$/.test(after)) return sql.slice(0, i);
      i = eol < 0 ? sql.length : eol + 1;
      continue;
    }
    if (c === '/' && sql[i + 1] === '*') {
      let depth = 1;
      let j = i + 2;
      while (j < sql.length && depth > 0) {
        if (dialect === 'postgres' && sql[j] === '/' && sql[j + 1] === '*') { depth++; j += 2; }
        else if (sql[j] === '*' && sql[j + 1] === '/') { depth--; j += 2; }
        else j++;
      }
      if (/^[\s;]*$/.test(sql.slice(j))) return sql.slice(0, i);
      i = j;
      continue;
    }
    i++;
  }
  return sql;
};

/** Clamp a depth-0 `LIMIT n|ALL` (or MySQL `LIMIT off, n`) to `cap`, in place. Returns the
 *  (possibly unchanged) query, or null when there is no top-level numeric LIMIT to clamp —
 *  a column named `limit`, a LIMIT inside a subquery/CTE, or `LIMIT ?` must not count. */
function clampTopLevelLimit(sql: string, cap: number, dialect: SqlDialect): string | null {
  let i = 0;
  let depth = 0;
  while (i < sql.length) {
    const c = sql[i]!;
    if (c === "'") {
      const eString = dialect === 'postgres' && i > 0 && (sql[i - 1] === 'E' || sql[i - 1] === 'e') && !/[\w$]/.test(sql[i - 2] ?? ' ');
      const backslashEscapes = eString || dialect === 'mysql';
      i++;
      while (i < sql.length) {
        if (backslashEscapes && sql[i] === '\\') { i += 2; continue; }
        if (sql[i] === "'") { if (sql[i + 1] === "'") { i += 2; continue; } i++; break; }
        i++;
      }
      continue;
    }
    if (c === '"' || c === '`') { i++; while (i < sql.length && sql[i] !== c) i++; if (i < sql.length) i++; continue; }
    if (c === '$' && dialect === 'postgres') {
      const m = /^\$[A-Za-z_][A-Za-z_0-9]*\$|^\$\$/.exec(sql.slice(i));
      if (m) { const end = sql.indexOf(m[0], i + m[0].length); i = end < 0 ? sql.length : end + m[0].length; continue; }
    }
    if (c === '-' && sql[i + 1] === '-' && (dialect !== 'mysql' || i + 2 >= sql.length || /[\s\x00-\x1f]/.test(sql[i + 2]!))) { while (i < sql.length && sql[i] !== '\n') i++; continue; }
    if (dialect === 'mysql' && c === '#') { while (i < sql.length && sql[i] !== '\n') i++; continue; }
    if (c === '/' && sql[i + 1] === '*') {
      let d = 1; i += 2;
      while (i < sql.length && d > 0) {
        if (dialect === 'postgres' && sql[i] === '/' && sql[i + 1] === '*') { d++; i += 2; }
        else if (sql[i] === '*' && sql[i + 1] === '/') { d--; i += 2; }
        else i++;
      }
      continue;
    }
    if (c === '(') { depth++; i++; continue; }
    if (c === ')') { depth = Math.max(0, depth - 1); i++; continue; }
    if (/[A-Za-z_]/.test(c)) {
      let j = i + 1;
      while (j < sql.length && /[\w$]/.test(sql[j]!)) j++;
      if (depth === 0 && sql.slice(i, j).toLowerCase() === 'limit') {
        const rest = sql.slice(j);
        const head = /^\s+/.exec(rest);
        if (!head) return null;
        const at = j + head[0].length;
        if (/^ALL\b/i.test(sql.slice(at))) return `${sql.slice(0, at)}${cap}${sql.slice(at + 3)}`;
        const num = /^\d+/.exec(sql.slice(at));
        if (!num) return null; // LIMIT ? / expression: caller wraps in a derived table instead
        const afterFirst = at + num[0].length;
        const comma = /^\s*,\s*(\d+)/.exec(sql.slice(afterFirst)); // MySQL LIMIT offset, count
        const countSpan = comma ? { start: afterFirst + comma[0].length - comma[1]!.length, text: comma[1]! } : { start: at, text: num[0] };
        const n = Number(countSpan.text);
        if (n <= cap) return sql;
        return `${sql.slice(0, countSpan.start)}${cap}${sql.slice(countSpan.start + countSpan.text.length)}`;
      }
      i = j;
      continue;
    }
    i++;
  }
  return null;
}

/** Wrap a SELECT so at most `cap` rows come back (trailing comments/semicolons stripped first,
 *  so a trailing comment cannot silently drop the cap). */
export function capSelect(query: string, cap = MAX_SQL_ROWS, dialect: SqlDialect = 'postgres'): string {
  // Strip to a fixpoint: alternating comment/semicolon tails ("…; /*b*/ --a") need
  // several rounds, and an un-stripped tail would land inside the derived table.
  let q = query;
  for (let round = 0; round < 20; round++) {
    const before = q;
    q = stripTrailingSqlComment(q, dialect).trim();
    while (q.endsWith(';')) q = q.slice(0, -1).trimEnd();
    if (q === before) break;
  }
  // A locking clause cannot live inside the derived table; move it after the LIMIT
  // (its grammatical home). A top-level LIMIT is CLAMPED rather than trusted — the
  // old "any LIMIT word anywhere" shortcut returned LIMIT 999999999 uncapped.
  const lock = /\s+(FOR\s+(?:UPDATE|SHARE|NO\s+KEY\s+UPDATE|KEY\s+SHARE)(?:\s+OF\s+[\w\s,."`-]+?)?(?:\s+NOWAIT|\s+SKIP\s+LOCKED)?|LOCK\s+IN\s+SHARE\s+MODE)\s*$/i.exec(q);
  let lockText = '';
  let inner = q;
  if (lock) {
    inner = q.slice(0, lock.index).trimEnd();
    lockText = ` ${lock[1]!.trim()}`;
  }
  const clamped = clampTopLevelLimit(inner, cap, dialect);
  if (clamped !== null) return `${clamped}${lockText}`;
  return `SELECT * FROM (${inner}) LIMIT ${cap}${lockText}`;
}

const SQLITE_WORKER_CODE = `
const { parentPort } = require('worker_threads');
parentPort.on('message', ([file, query, params, readOnly]) => {
  let db;
  try {
    const { DatabaseSync } = require('node:sqlite');
    db = new DatabaseSync(file, { readOnly: !!readOnly });
    if (Array.isArray(params)) { db.prepare(query).run(...params); parentPort.postMessage({ ok: true, rows: [] }); }
    else parentPort.postMessage({ ok: true, rows: db.prepare(query).all() });
  } catch (e) { parentPort.postMessage({ ok: false, error: e instanceof Error ? e.message : String(e), code: (e && (e.code ?? e.errcode)) ?? undefined }); }
  finally { try { db?.close(); } catch {} }
});
`;

/** Run a read-only SQLite query in a worker so a runaway query cannot freeze the event loop. */
function runSqliteWorker<T>(file: string, query: string, params: unknown[] | undefined, readOnly: boolean, timeoutMs: number, pick: (m: { rows?: RecordData[] }) => T, what: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(SQLITE_WORKER_CODE, { eval: true });
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      void worker.terminate().catch(() => undefined);
      reject(new Error(`SQLite ${what} timed out after ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);
    const fail = (e: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void worker.terminate().catch(() => undefined);
      reject(e);
    };
    worker.once('message', (m: { ok: boolean; rows?: RecordData[]; error?: string; code?: string | number }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void worker.terminate().catch(() => undefined);
      if (m.ok) resolve(pick(m));
      else {
        const err = new Error(m.error ?? `SQLite ${what} failed`) as Error & { code?: string | number };
        if (m.code !== undefined) err.code = m.code;
        reject(err);
      }
    });
    worker.once('error', fail);
    try { worker.postMessage([file, query, params, readOnly]); }
    catch (e) { fail(e); }
  });
}

export function sqliteQueryRows(file: string, query: string, timeoutMs = SQLITE_TIMEOUT_MS): Promise<RecordData[]> {
  return runSqliteWorker(file, query, undefined, true, timeoutMs, (m) => m.rows ?? [], 'query');
}

/** Run one bound write-back statement in a worker (same event-loop protection as reads). */
export function sqliteRun(file: string, query: string, params: unknown[], timeoutMs = SQLITE_TIMEOUT_MS): Promise<void> {
  return runSqliteWorker(file, query, params, false, timeoutMs, () => undefined, 'statement');
}

/** Match a URL against allow-list entries: bare `host` (default port for the scheme),
 *  `host:port`, `[ipv6][:port]`, or full `scheme://host[:port]`. Hostname-only matching
 *  would silently permit any port (and http downgrade) on an allow-listed host. */
export function hostAllowed(entries: readonly string[] | undefined, urlStr: string): boolean {
  if (!entries?.length) return false;
  let u: URL;
  try { u = new URL(urlStr); } catch { return false; }
  // URL.hostname keeps IPv6 brackets ("[::1]") on Node but entry hosts are written
  // bare ("::1") — normalize both sides, plus trailing dots, before comparing.
  // Entries may also be written in Unicode: route them through URL parsing so they
  // become the same punycode form u.hostname carries.
  const normHost = (h: string): string => {
    const bare = h.replace(/^\[([^\]]+)\]$/, '$1').replace(/\.$/, '');
    try { return new URL(`http://${bare}`).hostname.replace(/^\[([^\]]+)\]$/, '$1').replace(/\.$/, ''); }
    catch { return bare; }
  };
  const urlHost = normHost(u.hostname);
  // Effective port: explicit, else the scheme default (URL normalizes
  // https://h:443 to port "" — a pinned :443 entry must still match it).
  const effectivePort = u.port || (u.protocol === 'https:' ? '443' : u.protocol === 'http:' ? '80' : '');
  const portOk = (want?: string): boolean => {
    if (want) return effectivePort === want;
    return u.port === '';
  };
  for (const raw of entries) {
    const entry = raw.trim().toLowerCase();
    if (!entry) continue;
    if (entry.includes('://')) {
      try {
        const e = new URL(entry);
        if (e.protocol === u.protocol && normHost(e.hostname) === urlHost && portOk(e.port || undefined)) return true;
      } catch { /* ignore malformed entry */ }
      continue;
    }
    let host = entry, port: string | undefined;
    const bracket = /^\[([^\]]+)\](?::(\d+))?$/.exec(entry);
    if (bracket) { host = bracket[1]!; port = bracket[2]; }
    else {
      const colon = entry.lastIndexOf(':');
      if (colon > 0 && /^\d+$/.test(entry.slice(colon + 1)) && entry.indexOf(':') === colon) { host = entry.slice(0, colon); port = entry.slice(colon + 1); }
    }
    // Bare hostname (no port): any port — operators list internal API hosts by name and
    // pin scheme/port explicitly via scheme://host:port entries when they want restriction.
    if (normHost(host) === urlHost && (port === undefined || portOk(port))) return true;
  }
  return false;
}

export async function loadRecordsAsync(source: DataSource | undefined, opts: LoadOptions | string = {}): Promise<RecordData[]> {
  const o: LoadOptions = typeof opts === 'string' ? { baseDir: opts } : opts;
  const baseDir = o.baseDir ?? o.sandbox ?? process.cwd();
  const resolvePath = (p: string, b: string) => resolvePathImpl(p, b, o.sandbox, o.sandboxDeny);
  if (!source) return [{}];
  const limited = (rows: RecordData[]) => (o.limit !== undefined && o.limit >= 0 ? rows.slice(0, o.limit) : rows);
  switch (source.kind) {
    case 'inline': return source.records === undefined ? [{}] : limited(asRecords(source.records, 'Inline records'));
    case 'csv': {
      if (!source.path) return [{}];
      return limited(parseDelimited(readSourceFile(resolvePath(source.path, baseDir)), source.delimiter ?? ','));
    }
    case 'json': {
      if (!source.path) return [{}];
      const parsed = JSON.parse(readSourceFile(resolvePath(source.path, baseDir)));
      return limited(asRecords(parsed, `JSON data source ${source.path}`));
    }
    case 'xml': {
      if (!source.path) return [{}];
      return limited(xmlRecords(decodeXmlBytes(readSourceFileBytes(resolvePath(source.path, baseDir)))));
    }
    case 'xlsx': {
      if (!source.path) return [{}];
      const { default: ExcelJS } = await import('exceljs');
      const xlsxPath = resolvePath(source.path, baseDir);
      if (statSync(xlsxPath).size > MAX_SOURCE_BYTES) throw new Error(`Data file is too large (at most ${MAX_SOURCE_BYTES} bytes)`);
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.readFile(xlsxPath);
      const ws = source.sheet ? wb.getWorksheet(source.sheet) : wb.worksheets[0];
      if (!ws) throw new Error(`Worksheet not found: ${source.sheet ?? '(first sheet)'}`);
      const cellVal = (cell: { type?: unknown; value: unknown }): unknown =>
        cell.type === ExcelJS.ValueType.Error ? String((cell.value as { error?: unknown } | null)?.error ?? 'error') : cellValue(cell.value);
      // Covered merged cells repeat the master value in eachCell; skip everything but the master.
      const colNum = (letters: string): number => letters.split('').reduce((a, ch) => a * 26 + (ch.charCodeAt(0) - 64), 0);
      const covered = new Set<string>();
      for (const merge of ws.model.merges ?? []) {
        const m = /^([A-Z]+)(\d+):([A-Z]+)(\d+)$/.exec(String(merge));
        if (!m) continue;
        for (let r = Number(m[2]); r <= Number(m[4]); r++) for (let c = colNum(m[1]!); c <= colNum(m[3]!); c++) {
          if (r === Number(m[2]) && c === colNum(m[1]!)) continue;
          covered.add(`${c},${r}`);
        }
      }
      const headerRow = ws.getRow(1);
      const headers: string[] = [];
      const headerSeen = new Map<string, number>();
      headerRow.eachCell({ includeEmpty: false }, (cell, col) => {
        if (covered.has(`${col},1`)) { headers[col] = headers[col] ?? `col${col}`; return; }
        const hv = cellVal(cell);
        const base = hv === '' || hv === null || hv === undefined ? `col${col}` : String(hv).trim() || `col${col}`;
        const n = (headerSeen.get(base) ?? 0) + 1; headerSeen.set(base, n);
        headers[col] = n === 1 ? base : `${base}_${n}`;
      });
      const out: RecordData[] = [];
      ws.eachRow((row, rn) => {
        if (rn === 1) return;
        const rec: RecordData = {};
        row.eachCell((cell, col) => {
          if (covered.has(`${col},${rn}`)) return;
          setRecordField(rec, headers[col] ?? `col${col}`, cellVal(cell));
        });
        out.push(rec);
      });
      return limited(out);
    }
    case 'sqlite': {
      if (!source.path || !source.query) return [{}];
      assertSelectOnly(source.query, 'SQLite query', 'sqlite');
      const file = resolvePath(source.path, baseDir);
      if ((globalThis as { Bun?: unknown }).Bun) {
        const { Database } = await import(/* @vite-ignore */ 'bun:sqlite' as string);
        const db = new Database(file, { readonly: true });
        try { return limited(asRecords(db.query(capSelect(source.query, o.limit !== undefined ? o.limit + 1 : MAX_SQL_ROWS, 'sqlite')).all(), 'SQLite source')); } finally { db.close(); }
      }
      const rows = await sqliteQueryRows(file, capSelect(source.query, o.limit !== undefined ? o.limit + 1 : MAX_SQL_ROWS, 'sqlite'));
      return limited(asRecords(rows, 'SQLite source'));
    }
    case 'sql': {
      if (!source.connection || !source.query) throw new Error('sql source needs a connection and a query');
      if (!o.sql) throw new Error('SQL connections are not available here (configure OPENLABEL_DB_<NAME> on the server)');
      assertSelectOnly(source.query, 'SQL source query');
      return limited(asRecords(await o.sql(source.connection, source.query), 'SQL source'));
    }
    case 'rest': {
      if (!source.url) return source.records === undefined ? [{}] : asRecords(source.records, 'REST records');
      // An allow-listed host can still hang forever; bound the load so a render/print cannot stall.
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 10_000);
      let parsed: unknown;
      try {
        // Follow redirects manually, re-validating the allow-list at every hop: an
        // allowed host redirecting to an internal address must not bypass it.
        let url = source.url;
        let method: string = source.method ?? 'GET';
        let body: string | undefined = source.body ? JSON.stringify(source.body) : undefined;
        const headers: Record<string, string> = { 'content-type': 'application/json', ...(source.headers ?? {}) };
        const dropHeader = (name: string) => { for (const k of Object.keys(headers)) if (k.toLowerCase() === name) delete headers[k]; };
        for (let hop = 0; ; hop++) {
          let host: string;
          try { host = new URL(url).hostname; } catch { throw new Error(`Invalid REST URL: ${url}`); }
          if (!hostAllowed(o.allowHosts, url)) throw new Error(`REST host not allowed: ${host}`);
          const res = await fetch(url, {
            method,
            headers: { ...headers },
            body: method === 'GET' || method === 'HEAD' ? undefined : body,
            signal: controller.signal,
            redirect: 'manual',
          });
          if (res.status >= 300 && res.status < 400) {
            const location = res.headers.get('location');
            await res.body?.cancel().catch(() => undefined);
            if (!location) throw new Error(`REST source ${source.url} answered HTTP ${res.status} without a Location`);
            if (hop >= 5) throw new Error(`REST source ${source.url} redirected too many times`);
            const next = new URL(location, url).toString();
            // Credential hygiene across hops: 301/302/303 turn POST into GET (body
            // dropped), and Authorization/Cookie never cross origins. Resending a
            // POST with the bearer token to a redirect target is exactly what
            // fetch() itself refuses to do — we must not reinvent it.
            if (res.status === 303 || ((res.status === 301 || res.status === 302) && method !== 'GET' && method !== 'HEAD')) {
              method = 'GET'; body = undefined; dropHeader('content-type'); dropHeader('content-length');
            }
            try {
              if (new URL(next).origin !== new URL(url).origin) { dropHeader('authorization'); dropHeader('cookie'); }
            } catch { /* next was constructed above; unreachable */ }
            url = next;
            continue;
          }
          if (!res.ok) throw new Error(`REST source ${source.url} failed: ${res.status}`);
          // Cap the body while streaming: an allow-listed host must not be able to buffer
          // unbounded JSON in memory for the full 10s window.
          const chunks: Uint8Array[] = []; let total = 0;
          if (res.body) {
            const reader = res.body.getReader();
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              total += value.byteLength;
              if (total > 10 * 1024 * 1024) { await reader.cancel().catch(() => undefined); throw new Error(`REST source ${source.url} returned more than 10 MB`); }
              chunks.push(value);
            }
          }
          const buf = new Uint8Array(total); let off = 0;
          for (const c of chunks) { buf.set(c, off); off += c.byteLength; }
          parsed = JSON.parse(stripBom(new TextDecoder().decode(buf)));
          break;
        }
      } catch (e) {
        if (controller.signal.aborted) throw new Error(`REST source ${source.url} timed out after 10s`);
        throw e;
      } finally {
        clearTimeout(timer);
      }
      const records = Array.isArray(parsed) ? parsed : (isObj(parsed) && Array.isArray(parsed.records) ? parsed.records : [parsed]);
      return limited(asRecords(records, 'REST source'));
    }
    default:
      throw new Error(`Unsupported data source kind: ${String(source.kind)}`);
  }
}

/** Synchronous loader for inline/csv/json (kept for back-compat). */
export function loadRecords(source: DataSource | undefined, baseDir = process.cwd()): RecordData[] {
  const resolvePath = (p: string, b: string) => resolvePathImpl(p, b);
  if (!source) return [{}];
  if (source.kind === 'csv' && source.path) {
    return parseDelimited(readSourceFile(resolvePath(source.path, baseDir)), source.delimiter ?? ',');
  }
  if (source.kind === 'json' && source.path) {
    const parsed = JSON.parse(readSourceFile(resolvePath(source.path, baseDir)));
    return asRecords(parsed, `JSON data source ${source.path}`);
  }
  if (source.kind === 'xml' && source.path) return xmlRecords(readSourceFile(resolvePath(source.path, baseDir)));
  if (source.kind === 'inline') return source.records === undefined ? [{}] : asRecords(source.records, 'Inline records');
  return source.records === undefined ? [{}] : asRecords(source.records, 'Inline records');
}

/**
 * Records to print for a document. No data source (or one that is not configured yet) gives one
 * record of defaults; a configured source that returns nothing, or a filter that matches
 * nothing, gives an EMPTY list, so callers can refuse to print instead of printing defaults.
 */
export async function recordsForDocument(doc: LabelDocument, opts: LoadOptions | string = {}): Promise<RecordData[]> {
  // A pre-load limit is only valid without a filter (limiting before filtering would
  // silently drop matching rows past the cut).
  const effective = doc.data?.filter && typeof opts === 'object' && opts.limit !== undefined ? { ...opts, limit: undefined } : opts;
  const loaded = await loadRecordsAsync(doc.data, effective);
  const filter = doc.data?.filter;
  const records: RecordData[] = [];
  loaded.forEach((r, i) => {
    try {
      if (!filter || evaluateCondition(filter, { record: { ...(doc.defaults ?? {}), ...r }, defaults: doc.defaults, variables: doc.variables })) records.push(r);
    } catch (e) {
      throw new Error(`Record ${i} failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  });
  return records.map((r, i) => {
    try { return { ...(doc.defaults ?? {}), ...r }; }
    catch (e) { throw new Error(`Record ${i} failed: ${e instanceof Error ? e.message : String(e)}`); }
  });
}
