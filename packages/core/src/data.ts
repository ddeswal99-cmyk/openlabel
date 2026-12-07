import type { DataSource, LabelDocument } from './types.js';
import { readFileSync } from 'node:fs';
import { evaluateCondition } from './expr.js';

export interface LoadOptions {
  baseDir?: string;
  /** When set, relative and absolute paths must resolve inside this directory. */
  sandbox?: string;
  /** When set, REST sources may only call these hostnames. */
  allowHosts?: string[];
  /** Runs a SELECT on a named server-side connection (Postgres, MySQL, SQLite). */
  sql?: (connection: string, query: string) => Promise<RecordData[]>;
}

export type RecordData = Record<string, unknown>;

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** RFC 4180 rows: quoted fields may contain the delimiter, doubled quotes and line breaks. */
function delimitedRows(text: string, delimiter: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cur = '';
  let quoted = false;
  const endRow = () => { row.push(cur); cur = ''; if (row.length > 1 || row[0]!.trim()) rows.push(row); row = []; };
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') { cur += '"'; i++; } else quoted = false;
      } else cur += c;
    } else if (c === '"') quoted = true;
    else if (c === delimiter) { row.push(cur); cur = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      endRow();
    } else cur += c;
  }
  if (cur || row.length) endRow();
  return rows;
}

export function parseDelimited(text: string, delimiter: string): RecordData[] {
  const rows = delimitedRows(text.replace(/^\uFEFF/, ''), delimiter);
  if (!rows.length) return [];
  const headers = rows[0]!.map((h) => h.trim());
  return rows.slice(1).map((cells) => {
    const rec: RecordData = {};
    headers.forEach((h, i) => { rec[h] = cells[i] ?? ''; });
    return rec;
  });
}

function resolvePathImpl(p: string, baseDir: string, sandbox?: string): string {
  const abs = p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p);
  if (sandbox) {
    const root = sandbox.replace(/[\\/]+$/, '');
    const parts: string[] = [];
    for (const seg of (abs ? p : `${root}/${p}`).split(/[\\/]+/)) {
      if (seg === '..') parts.pop(); else if (seg && seg !== '.') parts.push(seg);
    }
    const full = (root.startsWith('/') ? '/' : '') + parts.join('/');
    if (full !== root && !full.startsWith(`${root}/`)) throw new Error(`Data path is outside the allowed directory: ${p}`);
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
  const walk = (n: XmlNode) => {
    if (n.children.length && n.children.every((c) => !c.children.length)) {
      const rec: RecordData = { ...n.attrs };
      for (const c of n.children) rec[c.name] = c.text.trim();
      records.push(rec);
      return;
    }
    n.children.forEach(walk);
  };
  root.children.forEach(walk);
  return records;
}

export async function loadRecordsAsync(source: DataSource | undefined, opts: LoadOptions | string = {}): Promise<RecordData[]> {
  const o: LoadOptions = typeof opts === 'string' ? { baseDir: opts } : opts;
  const baseDir = o.baseDir ?? o.sandbox ?? process.cwd();
  const resolvePath = (p: string, b: string) => resolvePathImpl(p, b, o.sandbox);
  if (!source) return [{}];
  switch (source.kind) {
    case 'inline': return source.records?.length ? source.records : [{}];
    case 'csv': {
      if (!source.path) return [{}];
      return parseDelimited(readFileSync(resolvePath(source.path, baseDir), 'utf8'), source.delimiter ?? ',');
    }
    case 'json': {
      if (!source.path) return [{}];
      const parsed = JSON.parse(readFileSync(resolvePath(source.path, baseDir), 'utf8'));
      return Array.isArray(parsed) ? parsed : [parsed];
    }
    case 'xml': {
      if (!source.path) return [{}];
      return xmlRecords(readFileSync(resolvePath(source.path, baseDir), 'utf8'));
    }
    case 'xlsx': {
      if (!source.path) return [{}];
      const { default: ExcelJS } = await import('exceljs');
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.readFile(resolvePath(source.path, baseDir));
      const ws = source.sheet ? wb.getWorksheet(source.sheet) : wb.worksheets[0];
      if (!ws) throw new Error(`Worksheet not found: ${source.sheet ?? '(first sheet)'}`);
      const headerRow = ws.getRow(1);
      const headers: string[] = [];
      headerRow.eachCell((cell, col) => { headers[col] = String(cell.value ?? `col${col}`); });
      const out: RecordData[] = [];
      ws.eachRow((row, rn) => {
        if (rn === 1) return;
        const rec: RecordData = {};
        row.eachCell((cell, col) => { rec[headers[col] ?? `col${col}`] = cell.value ?? ''; });
        out.push(rec);
      });
      return out;
    }
    case 'sqlite': {
      if (!source.path || !source.query) return [{}];
      if (!/^\s*(select|with)\b/i.test(source.query)) throw new Error('SQLite query must be a SELECT');
      const file = resolvePath(source.path, baseDir);
      if ((globalThis as { Bun?: unknown }).Bun) {
        const { Database } = await import(/* @vite-ignore */ 'bun:sqlite' as string);
        const db = new Database(file, { readonly: true });
        try { return db.query(source.query).all() as RecordData[]; } finally { db.close(); }
      }
      const { DatabaseSync } = await import('node:sqlite');
      const db = new DatabaseSync(file, { readOnly: true });
      try { return db.prepare(source.query).all() as RecordData[]; }
      finally { db.close(); }
    }
    case 'sql': {
      if (!source.connection || !source.query) throw new Error('sql source needs a connection and a query');
      if (!o.sql) throw new Error('SQL connections are not available here (configure OPENLABEL_DB_<NAME> on the server)');
      if (!/^\s*(select|with)\b/i.test(source.query)) throw new Error('SQL source query must be a SELECT');
      return o.sql(source.connection, source.query);
    }
    case 'rest': {
      if (!source.url) return source.records ?? [{}];
      if (o.allowHosts) {
        const host = new URL(source.url).hostname;
        if (!o.allowHosts.includes(host)) throw new Error(`REST host not allowed: ${host}`);
      }
      // An allow-listed host can still hang forever; bound the load so a render/print cannot stall.
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 10_000);
      let parsed: unknown;
      try {
        const res = await fetch(source.url, {
          method: source.method ?? 'GET',
          headers: { 'content-type': 'application/json', ...(source.headers ?? {}) },
          body: source.body ? JSON.stringify(source.body) : undefined,
          signal: controller.signal,
        });
        if (!res.ok) throw new Error(`REST source ${source.url} failed: ${res.status}`);
        parsed = await res.json();
      } catch (e) {
        if (controller.signal.aborted) throw new Error(`REST source ${source.url} timed out after 10s`);
        throw e;
      } finally {
        clearTimeout(timer);
      }
      const records = Array.isArray(parsed) ? parsed : (isObj(parsed) && Array.isArray(parsed.records) ? parsed.records : [parsed]);
      return records;
    }
    default:
      return [{}];
  }
}

/** Synchronous loader for inline/csv/json (kept for back-compat). */
export function loadRecords(source: DataSource | undefined, baseDir = process.cwd()): RecordData[] {
  const resolvePath = (p: string, b: string) => resolvePathImpl(p, b);
  if (!source) return [{}];
  if (source.kind === 'csv' && source.path) {
    return parseDelimited(readFileSync(resolvePath(source.path, baseDir), 'utf8'), source.delimiter ?? ',');
  }
  if (source.kind === 'json' && source.path) {
    const parsed = JSON.parse(readFileSync(resolvePath(source.path, baseDir), 'utf8'));
    return Array.isArray(parsed) ? parsed : [parsed];
  }
  if (source.kind === 'xml' && source.path) return xmlRecords(readFileSync(resolvePath(source.path, baseDir), 'utf8'));
  if (source.kind === 'inline') return source.records?.length ? source.records : [{}];
  return source.records ?? [{}];
}

/**
 * Records to print for a document. No data source (or one that is not configured yet) gives one
 * record of defaults; a configured source that returns nothing, or a filter that matches
 * nothing, gives an EMPTY list, so callers can refuse to print instead of printing defaults.
 */
export async function recordsForDocument(doc: LabelDocument, opts: LoadOptions | string = {}): Promise<RecordData[]> {
  let records = await loadRecordsAsync(doc.data, opts);
  const filter = doc.data?.filter;
  if (filter) {
    records = records.filter((r) => evaluateCondition(filter, {
      record: { ...(doc.defaults ?? {}), ...r }, defaults: doc.defaults, variables: doc.variables,
    }));
  }
  return records.map((r) => ({ ...(doc.defaults ?? {}), ...r }));
}
