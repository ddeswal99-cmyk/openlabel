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
  private urls = new Map<string, string>();
  private pools = new Map<string, Pool>();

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
    const url = this.urls.get(key);
    if (!url) throw new Error(`Unknown database connection '${name}'. Define OPENLABEL_DB_${name.toUpperCase()} on the server.`);
    const kind = kindOf(url);
    let pool: Pool;
    if (kind === 'postgres') {
      const { default: postgres } = await import('postgres');
      const sql = postgres(url, { max: 2, idle_timeout: 20, connect_timeout: 10 });
      pool = {
        run: async (q, p) => { await sql.unsafe(q, p as never[]); },
        read: async (q) => (await sql.begin('read only', async (tx) => [...(await tx.unsafe(q))])) as Row[],
        close: () => sql.end(),
      };
    } else if (kind === 'mysql') {
      const mysql = await import('mysql2/promise');
      const conn = mysql.createPool({ uri: url, connectionLimit: 2, connectTimeout: 10_000, idleTimeout: 20_000 });
      pool = {
        run: async (q, p) => { await conn.execute(q, p as never[]); },
        read: async (q) => {
          const c = await conn.getConnection();
          try {
            await c.query('START TRANSACTION READ ONLY');
            try {
              const [rows] = await c.query(q);
              return Array.isArray(rows) ? (rows as Row[]) : [];
            } finally { await c.query('ROLLBACK'); }
          } finally { c.release(); }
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
        const { DatabaseSync } = await import('node:sqlite');
        let rw: InstanceType<typeof DatabaseSync> | undefined, ro: InstanceType<typeof DatabaseSync> | undefined;
        pool = {
          run: async (q, p) => { (rw ??= new DatabaseSync(file)).prepare(q).run(...(p as never[])); },
          read: async (q) => (ro ??= new DatabaseSync(file, { readOnly: true })).prepare(q).all() as Row[],
          close: async () => { rw?.close(); ro?.close(); },
        };
      }
    }
    this.pools.set(key, pool);
    return pool;
  }

  /** Read-only: one SELECT / WITH statement, no parameters, executed read-only. */
  async select(name: string, query: string): Promise<Row[]> {
    if (!/^\s*(select|with)\b/i.test(query)) throw new Error('Only SELECT queries can be used to load data');
    if (/;\s*\S/.test(query.trim().replace(/;$/, ''))) throw new Error('Multiple statements are not allowed');
    return (await this.open(name)).read(query);
  }

  /** Write-back: one INSERT/UPDATE/DELETE with bound parameters (never string-built). */
  async execute(name: string, statement: string, params: unknown[]): Promise<void> {
    if (!/^\s*(insert|update|delete)\b/i.test(statement)) throw new Error('Write-back supports INSERT, UPDATE and DELETE only');
    if (/;\s*\S/.test(statement.trim().replace(/;$/, ''))) throw new Error('Multiple statements are not allowed');
    await (await this.open(name)).run(toPlaceholders(statement, kindOf(this.urls.get(name.toLowerCase()) ?? ''), params.length), params);
  }

  async close(): Promise<void> {
    await Promise.all([...this.pools.values()].map((p) => p.close().catch(() => undefined)));
    this.pools.clear();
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
  let i = 0;
  let out = '';
  for (let p = 0; p < statement.length; p++) {
    const c = statement[p]!;
    if (c === "'" || c === '"' || c === '`') {
      // Quoted text runs to the matching quote; a doubled quote is an escaped quote.
      let end = p + 1;
      while (end < statement.length && !(statement[end] === c && statement[end + 1] !== c)) {
        end += statement[end] === c || (kind === 'mysql' && statement[end] === '\\') ? 2 : 1;
      }
      out += statement.slice(p, end + 1);
      p = end;
    } else if (c === '-' && statement[p + 1] === '-') {
      const end = statement.indexOf('\n', p);
      out += statement.slice(p, end < 0 ? undefined : end + 1);
      p = end < 0 ? statement.length : end;
    } else if (c === '/' && statement[p + 1] === '*') {
      const end = statement.indexOf('*/', p + 2);
      out += statement.slice(p, end < 0 ? undefined : end + 2);
      p = end < 0 ? statement.length : end + 1;
    } else if (c === '?') {
      i++;
      out += kind === 'postgres' ? `$${i}` : '?';
    } else out += c;
  }
  if (i !== count) throw new Error(`Statement has ${i} placeholder(s) but ${count} parameter(s) were given`);
  return out;
}
