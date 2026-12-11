/**
 * Named database connections. Documents never carry credentials or hosts: they reference a
 * name, and the server operator defines it in the environment:
 *
 *   OPENLABEL_DB_ERP=postgres://user:pass@host:5432/erp
 *   OPENLABEL_DB_SHOP=mysql://user:pass@host:3306/shop
 *   OPENLABEL_DB_LOCAL=sqlite:erp.db          (file inside the data directory)
 *
 * Drivers load on first use, so an unused connection type costs nothing.
 */
import { resolve, sep } from 'node:path';
import { assertSelectOnly, capSelect, MAX_SQL_ROWS, sqliteQueryRows, sqliteRun, stripSqlNoise } from '@openlabel/core/node';

/** Every statement is bounded; a runaway query must not hold a pooled connection forever. */
const STATEMENT_TIMEOUT_MS = 30_000;

type Row = Record<string, unknown>;

export interface ConnectionInfo { name: string; kind: 'postgres' | 'mysql' | 'sqlite' }

interface Pool {
  /** Write-back statement with bound parameters. */
  run: (sql: string, params: unknown[]) => Promise<void>;
  /** Data load. Runs where the database itself refuses writes, so a data-modifying CTE
   *  (`WITH x AS (DELETE …) SELECT …`) or a side-effecting function cannot change anything. */
  read: (sql: string) => Promise<Row[]>;
  close: () => Promise<void>;
}

export class Connections {
  private closed = false;
  private urls = new Map<string, string>();
  private pools = new Map<string, Pool>();
  private opening = new Map<string, Promise<Pool>>();

  constructor(env: NodeJS.ProcessEnv = process.env, private dataDir = process.cwd(), extra: Record<string, string> = {}) {
    for (const [k, v] of Object.entries(env)) {
      const m = /^OPENLABEL_DB_([A-Z0-9_]+)$/.exec(k);
      if (m && v) this.urls.set(m[1]!.toLowerCase(), v);
    }
    for (const [k, v] of Object.entries(extra)) this.urls.set(k.toLowerCase(), v);
  }

  list(): ConnectionInfo[] {
    return [...this.urls.entries()].map(([name, url]) => ({ name, kind: kindOf(url) }));
  }

  has(name: string): boolean { return this.urls.has(name.toLowerCase()); }

  private async open(name: string): Promise<Pool> {
    const key = name.toLowerCase();
    const cached = this.pools.get(key);
    if (cached) return cached;
    // Share one in-flight open per connection: concurrent first uses must not create
    // duplicate pools (the overwritten one would escape close() and leak handles).
    const running = this.opening.get(key);
    if (running) return running;
    let p!: Promise<Pool>;
    p = this.openOnce(key, name).finally(() => { if (this.opening.get(key) === p) this.opening.delete(key); });
    this.opening.set(key, p);
    return p;
  }

  private async openOnce(key: string, name: string): Promise<Pool> {
    const url = this.urls.get(key);
    if (!url) throw new Error(`Unknown database connection '${name}'. Define OPENLABEL_DB_${name.toUpperCase()} on the server.`);
    const kind = kindOf(url);
    let pool: Pool;
    if (kind === 'postgres') {
      const { default: postgres } = await import('postgres');
      const sql = postgres(url, { max: 2, idle_timeout: 20, connect_timeout: 10 });
      pool = {
        run: async (q, p) => { await sql.begin(async (tx) => { await tx.unsafe(`SET LOCAL statement_timeout = ${STATEMENT_TIMEOUT_MS}`); await tx.unsafe(q, p as never[]); }); },
        read: async (q) => {
          // statement_timeout bounds the server side; the client race bounds the caller
          // when the TCP connection itself is half-open and the query never arrives.
          const work = sql.begin('read only', async (tx) => { await tx.unsafe(`SET LOCAL statement_timeout = ${STATEMENT_TIMEOUT_MS}`); return [...(await tx.unsafe(q))]; });
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            return await Promise.race([work, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`Postgres query timed out after ${STATEMENT_TIMEOUT_MS / 1000}s`)), STATEMENT_TIMEOUT_MS); })]) as Row[];
          } finally { if (timer) clearTimeout(timer); }
        },
        close: () => sql.end(),
      };
    } else if (kind === 'mysql') {
      const mysql = await import('mysql2/promise');
      const conn = mysql.createPool({ uri: url, connectionLimit: 2, connectTimeout: 10_000, idleTimeout: 20_000 });
      pool = {
        run: async (q, p) => {
          const c = await conn.getConnection();
          try {
            // max_execution_time bounds SELECTs only; the client timer (destroying the
            // connection) bounds everything else, including write-back statements.
            let timer: ReturnType<typeof setTimeout> | undefined;
            await Promise.race([
              c.execute(q, p as never[]),
              new Promise((_, reject) => { timer = setTimeout(() => { c.destroy(); reject(new Error(`MySQL statement timed out after ${STATEMENT_TIMEOUT_MS / 1000}s`)); }, STATEMENT_TIMEOUT_MS); }),
            ]).finally(() => { if (timer) clearTimeout(timer); });
          } finally { c.release(); }
        },
        read: async (q) => {
          const c = await conn.getConnection();
          const timer = setTimeout(() => { c.destroy(); }, STATEMENT_TIMEOUT_MS);
          try {
            await c.query('START TRANSACTION READ ONLY');
            try {
              await c.query(`SET SESSION max_execution_time = ${STATEMENT_TIMEOUT_MS}`);
              const [rows] = await c.query(q);
              return Array.isArray(rows) ? (rows as Row[]) : [];
            } finally { try { await c.query('ROLLBACK'); } catch { /* timed out/destroyed */ } }
          } finally { clearTimeout(timer); c.release(); }
        },
        close: () => conn.end(),
      };
    } else {
      const file = resolve(this.dataDir, url.replace(/^sqlite:(\/\/)?/, ''));
      if (file !== this.dataDir && !file.startsWith(this.dataDir + sep)) throw new Error('SQLite files must be inside the data directory');
      // Two handles: loads go through a read-only one, write-back through the normal one.
      if ((globalThis as { Bun?: unknown }).Bun) {
        const { Database } = await import(/* @vite-ignore */ 'bun:sqlite' as string);
        let rw: InstanceType<typeof Database> | undefined, ro: InstanceType<typeof Database> | undefined;
        pool = {
          run: async (q, p) => { (rw ??= new Database(file)).query(q).run(...(p as never[])); },
          read: async (q) => (ro ??= new Database(file, { readonly: true })).query(q).all() as Row[],
          close: async () => { rw?.close(); ro?.close(); },
        };
      } else {
        // Worker-based (in core): a runaway statement cannot freeze the server's event loop.
        let rw: { close: () => void } | undefined;
        pool = {
          run: async (q, p) => { await sqliteRun(file, q, p); },
          read: async (q) => sqliteQueryRows(file, q),
          close: async () => { rw?.close(); },
        };
      }
    }
    if (this.closed) {
      await pool.close().catch(() => undefined);
      throw new Error('Connections are closed');
    }
    this.pools.set(key, pool);
    return pool;
  }

  /** Read-only: one SELECT / WITH statement, no parameters, executed read-only. */
  async select(name: string, query: string): Promise<Row[]> {
    const kind = kindOf(this.urls.get(name.toLowerCase()) ?? '');
    assertSelectOnly(query, 'SQL source query', kind);
    return (await this.open(name)).read(capSelect(query, MAX_SQL_ROWS, kind));
  }

  /** Write-back: one INSERT/UPDATE/DELETE with bound parameters (never string-built). */
  async execute(name: string, statement: string, params: unknown[]): Promise<void> {
    const stripped = stripSqlNoise(statement).trim();
    if (!/^(insert|update|delete)\b/i.test(stripped)) throw new Error('Write-back supports INSERT, UPDATE and DELETE only');
    if (stripped.replace(/;$/, '').includes(';')) throw new Error('Multiple statements are not allowed');
    await (await this.open(name)).run(toPlaceholders(statement, kindOf(this.urls.get(name.toLowerCase()) ?? ''), params.length), params);
  }

  async close(): Promise<void> {
    this.closed = true;
    await Promise.allSettled([...this.opening.values()]);
    await Promise.all([...this.pools.values()].map((p) => p.close().catch(() => undefined)));
    this.pools.clear();
    this.opening.clear();
  }
}

function kindOf(url: string): ConnectionInfo['kind'] {
  if (/^postgres(ql)?:/i.test(url)) return 'postgres';
  if (/^mysql:/i.test(url)) return 'mysql';
  return 'sqlite';
}

/**
 * Statements are written with `?`; Postgres wants `$1…`. A `?` inside a string literal,
 * quoted identifier or comment is text, not a placeholder.
 */
export function toPlaceholders(statement: string, kind: ConnectionInfo['kind'], count: number): string {
  let placeholders = 0;
  let out = '';
  let p = 0;
  const copySpan = (endExclusive: number): void => {
    out += statement.slice(p, endExclusive);
    p = endExclusive - 1; // the loop's p++ moves past the span
  };
  while (p < statement.length) {
    const c = statement[p]!;
    // Line comments: -- everywhere, # in MySQL.
    if ((c === '-' && statement[p + 1] === '-') || (kind === 'mysql' && c === '#')) {
      const end = statement.indexOf('\n', p);
      copySpan(end < 0 ? statement.length : end + 1);
    } else if (c === '/' && statement[p + 1] === '*') {
      // Block comments nest in PostgreSQL, not in MySQL/SQLite.
      let depth = 1;
      let end = p + 2;
      while (end < statement.length && depth > 0) {
        if (statement[end] === '/' && statement[end + 1] === '*') { if (kind === 'postgres') depth++; end += 2; }
        else if (statement[end] === '*' && statement[end + 1] === '/') { depth--; end += 2; }
        else end++;
      }
      copySpan(Math.min(end, statement.length));
    } else if (kind === 'postgres' && c === '$') {
      // Dollar-quoted literal ($$…$$ or $tag$…$tag$): copy verbatim, ? inside is text.
      const m = /^\$[A-Za-z_][A-Za-z_0-9]*\$|^\$\$/.exec(statement.slice(p));
      if (m) {
        const close = statement.indexOf(m[0], p + m[0].length);
        copySpan(close < 0 ? statement.length : close + m[0].length);
      } else { out += c; }
    } else if (c === "'" || c === '"' || c === '`') {
      // Quoted text runs to the matching quote; a doubled quote is an escaped quote.
      // Backslash escapes apply in MySQL strings and PostgreSQL E'…' strings.
      const pgEscape = kind === 'postgres' && c === "'" && (statement[p - 1] === 'E' || statement[p - 1] === 'e') && !/[\w$]/.test(statement[p - 2] ?? ' ');
      let end = p + 1;
      while (end < statement.length) {
        if (statement[end] === '\\' && (kind === 'mysql' || pgEscape)) { end += 2; continue; }
        if (statement[end] === c) {
          if (statement[end + 1] === c) { end += 2; continue; }
          break;
        }
        end++;
      }
      copySpan(Math.min(end + 1, statement.length));
    } else if (c === '?') {
      placeholders++;
      out += kind === 'postgres' ? `$${placeholders}` : '?';
    } else {
      out += c;
    }
    p++;
  }
  if (placeholders !== count) throw new Error(`Statement has ${placeholders} placeholder(s) but ${count} parameter(s) were given`);
  return out;
}
