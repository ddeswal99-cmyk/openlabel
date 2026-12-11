import { unlink, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { existsSync, lstatSync, readlinkSync, realpathSync, readdirSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join, parse as parsePath, relative, resolve, sep } from 'node:path';
import type { LabelDocument, RenderOptions } from './types.js';
import { renderBatch, renderEachPNG } from './output.js';
import { barcodeErrors, barcodeFits } from './render.js';
import { printWindows } from './windows.js';
import { normalizeCopies } from './units.js';
import { printerLanguageGaps, unknownObjectTypes } from './printer-languages.js';
import { ensurePluginsFor } from './registry.js';
import { printerBytes } from './encoders.js';

export type PrintFormat = 'zpl' | 'epl' | 'tspl' | 'tspl2' | 'pdf' | 'png';

/** `download`: nothing is sent; the job bytes go to `PrintOptions.onOutput` (the server returns them to the browser). */
export type PrintTransport = 'tcp' | 'cups' | 'windows' | 'file' | 'download';

export interface PrinterTarget {
  transport: PrintTransport;
  host?: string;
  port?: number;
  name?: string;
  path?: string;
}

export interface PrintOptions extends RenderOptions {
  transport?: PrintTransport;
  host?: string;
  port?: number;
  printer?: string;
  path?: string;
  /** Print every record in this list as one job (batch printing). */
  records?: Record<string, unknown>[];
  /** Ordered printers to try; later ones are used if earlier ones fail. */
  failover?: PrinterTarget[];
  /** Reject file targets outside this directory (server sandbox). */
  fileRoot?: string;
  /**
   * Reserve the starting serial index, invoked only AFTER preflight passes — so a
   * refused job never burns serials. Used instead of `index` (which stays for reprints
   * that must reproduce the original serials).
   */
  allocateIndex?: () => number;
  /** Receives the rendered job (one buffer, or one per record for PNG) for a `download` target. */
  onOutput?: (parts: Buffer[]) => void;
  /** Called after each target attempt (failover included), for logging. */
  onAttempt?: (info: { target: PrinterTarget; ok: boolean; ms: number; bytes: number; error?: string }) => void;
}

export interface PrintJobRecord {
  id: string;
  at: string;
  documentId: string;
  documentName: string;
  format: PrintFormat;
  transport: string;
  target?: string;
  copies: number;
  labels: number;
  records?: Record<string, unknown>[];
  /** Kept so the job can be reprinted exactly. */
  document?: LabelDocument;
  targetSpec?: PrinterTarget;
  /** First serial index and the clock used for dates, so a reprint shows the same values. */
  index?: number;
  renderedAt?: string;
  /** Who printed it (user name, and account id when signed in): non-admins only see and reprint their own jobs. */
  user?: string;
  userId?: string;
  /** The records came from the document's data source (a reprint needs the `data` right). */
  fromDataSource?: boolean;
  /** Plugins the label used when it printed (`{id, version, sha256}`), so a reprint can warn if output may differ. */
  plugins?: { id: string; version: string; sha256: string }[];
}

const RAW_FORMATS = new Set<PrintFormat>(['zpl', 'epl', 'tspl', 'tspl2']);

/** Error code for client-caused print refusals (bad document or target config) — callers answer 4xx, not 502. */
export const PRINT_REFUSED = 'PRINT_REFUSED';
const refused = (msg: string): Error => Object.assign(new Error(msg), { code: PRINT_REFUSED });
export const isPrintRefusal = (e: unknown): boolean => !!e && typeof e === 'object' && (e as { code?: unknown }).code === PRINT_REFUSED;

function run(cmd: string, args: string[], timeoutMs = 60_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    let timedOut = false;
    // A hung lp must not hang the print request forever (the TCP path already times out).
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeoutMs);
    timer.unref?.();
    child.stderr.on('data', (d) => { err += String(d); });
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (timedOut) reject(new Error(`${cmd} timed out after ${Math.round(timeoutMs / 1000)}s`));
      else if (code === 0) resolve();
      else reject(new Error(`${cmd} failed (${code}): ${err.trim()}`));
    });
  });
}

/** Send bytes to a network printer on raw port 9100 in a single connection. */
export function printRawTCP(bytes: Buffer, host: string, port = 9100, timeoutMs = 15_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host, port });
    let settled = false;
    let flushed = false; // end() callback: payload handed to the kernel
    socket.setTimeout(timeoutMs, () => socket.destroy(new Error(`Printer ${host}:${port} timed out`)));
    socket.once('error', (e) => { if (!settled) { settled = true; reject(e); } });
    socket.once('connect', () => socket.end(bytes, () => { flushed = true; }));
    // A peer that closes without reading (graceful FIN racing our write) must not
    // read as success: only a close AFTER the payload flushed counts as sent.
    // (Raw 9100 has no acknowledgement — flushed is the strongest signal available.)
    socket.once('close', (hadError) => {
      if (settled) return;
      settled = true;
      if (!hadError && flushed) resolve();
      else if (!hadError) reject(new Error(`Printer ${host}:${port} closed the connection before the data was sent`));
    });
  });
}

/** `labels.png` → `labels-2.png` for the 2nd image of a batch. */
const numbered = (path: string, n: number, total: number) => (total < 2 ? path : path.replace(/(\.[^./\\]*)?$/, (ext) => `-${n + 1}${ext}`));

/**
 * Send a job. `parts` is one payload, except PNG which has one image per record.
 * Copies: printer languages embed them (^PQ / P / PRINT) and PDF has one page per copy,
 * so those are sent once; a PNG is a single picture, so copies are requested per image.
 */
async function sendToTarget(parts: Buffer[], format: PrintFormat, copies: number, target: PrinterTarget, fileRoot?: string, onOutput?: (parts: Buffer[]) => void): Promise<void> {
  const imageCopies = format === 'png' ? copies : 1;
  if (target.transport === 'download') {
    if (!onOutput) throw refused('Download transport is not available here');
    onOutput(parts);
    return;
  }
  if (target.transport === 'tcp') {
    if (!target.host) throw refused('TCP transport requires a host');
    if (target.port !== undefined && (!Number.isInteger(target.port) || target.port < 1 || target.port > 65535)) throw refused('TCP port must be an integer from 1 to 65535');
    for (const bytes of parts) for (let c = 0; c < imageCopies; c++) await printRawTCP(bytes, target.host, target.port ?? 9100);
    return;
  }
  if (target.transport === 'windows') {
    if (!target.name) throw refused('Windows transport requires a printer name');
    const ext = format === 'pdf' ? 'pdf' : format === 'png' ? 'png' : 'prn';
    // The shell's PrintTo verb has no copies argument, so each image copy is its own job.
    for (const bytes of parts) for (let c = 0; c < imageCopies; c++) await printWindows(bytes, target.name, RAW_FORMATS.has(format), ext);
    return;
  }
  if (target.transport === 'cups') {
    const ext = format === 'pdf' ? 'pdf' : format === 'png' ? 'png' : 'prn';
    for (const [i, bytes] of parts.entries()) {
      const file = join(tmpdir(), `openlabel-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}-${i}.${ext}`);
      await writeFile(file, bytes);
      try {
        const args: string[] = [];
        if (target.name) args.push('-d', target.name);
        if (RAW_FORMATS.has(format)) args.push('-o', 'raw');
        else if (imageCopies > 1) args.push('-n', String(imageCopies));
        args.push(file);
        await run('lp', args);
      } finally {
        await unlink(file).catch(() => undefined);
      }
    }
    return;
  }
  if (!target.path) throw refused('File transport requires a path');
  let base = target.path;
  if (process.platform === 'win32') {
    // Windows strips trailing dots/spaces per component and honours ':stream' ADS:
    // refuse such segments instead of letting them canonicalise past the root check.
    for (const seg of target.path.split(/[\\/]+/)) {
      if (seg && (/[. ]$/.test(seg) || (seg.includes(':') && !/^[A-Za-z]:$/.test(seg)))) throw refused('File path is not allowed');
    }
  }
  if (fileRoot) {
    const root = resolve(fileRoot);
    base = resolve(fileRoot, target.path);
    if (base !== root && !base.startsWith(root + sep)) throw refused('File path is outside the allowed output directory');
    // A symlink inside the output directory must not redirect the write outside it.
    // Resolve links LEXICALLY, component by component: the previous existing-prefix
    // climb used existsSync, which is FALSE for a dangling final symlink — it climbed
    // past the link, lost its target, and the write followed it outside the root.
    const resolveLinks = (p: string): string => {
      let current = resolve(p);
      for (let hops = 0; hops < 40; hops++) {
        const anchor = parsePath(current).root;
        const segs = relative(anchor, current).split(sep).filter(Boolean);
        let cur = anchor;
        let redirected = false;
        for (let s = 0; s < segs.length; s++) {
          cur = join(cur, segs[s]!);
          let st;
          try { st = lstatSync(cur); } catch { return current; } // nonexistent tail: no links beyond
          if (st.isSymbolicLink()) {
            const linkTarget = readlinkSync(cur);
            current = resolve(dirname(cur), linkTarget, ...segs.slice(s + 1));
            redirected = true;
            break;
          }
        }
        if (!redirected) return current;
      }
      throw refused('File path has a symlink loop');
    };
    const rootReal = resolveLinks(root);
    const realTarget = resolveLinks(base);
    if (realTarget !== rootReal && !realTarget.startsWith(rootReal + sep)) throw refused('File path is outside the allowed output directory');
  }
  // Serialize writes to the same output path: concurrent jobs to one path would
  // otherwise clobber each other while both report success.
  await withFileLock(base, async () => {
    // Drop stale siblings from earlier batches to this path (a 3-part batch followed
    // by a 2-part one must not leave labels-3.png behind to be collected as output).
    try {
      const dir = dirname(base);
      const stemMatch = /^(.*?)(\.[^./\\]*)?$/.exec(basename(base));
      if (stemMatch) {
        const stem = stemMatch[1]!.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const ext = (stemMatch[2] ?? '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const currentNames = new Set(parts.map((_, i) => basename(numbered(base, i, parts.length))));
        const stalePattern = new RegExp(`^${stem}(?:-\\d+)?${ext}$`);
        for (const name of readdirSync(dir)) {
          if (stalePattern.test(name) && !currentNames.has(name)) await unlink(join(dir, name)).catch(() => undefined);
        }
      }
    } catch { /* cleanup is best-effort; writes below still proceed */ }
    for (const [i, bytes] of parts.entries()) await writeFile(numbered(base, i, parts.length), bytes);
  });
}

const fileWriteLocks = new Map<string, Promise<void>>();
async function withFileLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = fileWriteLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const cur = prev.then(() => new Promise<void>((r) => { release = r; }));
  fileWriteLocks.set(key, cur);
  await prev;
  try { return await fn(); }
  finally {
    release();
    if (fileWriteLocks.get(key) === cur) fileWriteLocks.delete(key);
  }
}

const newJobId = () => globalThis.crypto?.randomUUID?.() ?? `job-${Date.now()}-${Math.random().toString(36).slice(2)}`;

/** Print one record or a batch, trying each target in order (printer failover). */
export async function printLabel(doc: LabelDocument, format: PrintFormat, options: PrintOptions = {}): Promise<PrintJobRecord> {
  const requested: PrinterTarget[] = options.failover?.length
    ? options.failover
    : [{ transport: options.transport ?? 'file', host: options.host, port: options.port, name: options.printer, path: options.path }];
  // A file target without a name uses the caller's default path (the server derives it from the label name).
  const targets = requested.map((t) => (t.transport === 'file' && !t.path && options.path ? { ...t, path: options.path } : t));
  // An explicit empty batch (a data source or filter that returned nothing) prints nothing.
  if (options.records && !options.records.length) throw refused('No records to print');
  const records = options.records ?? [options.record ?? {}];
  const copies = normalizeCopies(options.copies);
  const now = options.now ?? new Date();
  // A duplex document printed without an explicit side prints its front (never both
  // sides superimposed; ask for side:'back' for the reverse).
  const renderOpts = { ...options, copies, now, side: options.side ?? (doc.page.sides === 2 ? 'front' as const : undefined) };
  // Load the plugins the label needs (where the runtime loads them on demand) before checking it.
  await ensurePluginsFor(doc);
  // Unknown object types draw nothing in every format: refuse rather than print an incomplete label.
  for (const [i, record] of records.entries()) {
    const unknown = unknownObjectTypes(doc, { ...renderOpts, record, records, index: (options.index ?? 0) + i, count: records.length });
    if (unknown.length) throw refused(`Cannot print: ${unknown.join('; ')}`);
  }
  for (const [i, record] of records.entries()) {
    const bad = barcodeErrors(doc, { ...renderOpts, record, records, index: (options.index ?? 0) + i, count: records.length });
    if (bad.length) throw refused(`Cannot print record ${i + 1}: ${bad.join('; ')}`);
  }
  if (format === 'zpl' || format === 'epl' || format === 'tspl' || format === 'tspl2') {
    // Tables print natively and bitmap objects are rasterised by renderBatch; what remains
    // (non-90° rotation) is refused rather than silently dropped.
    for (const [i, record] of records.entries()) {
      const recOpts = { ...renderOpts, record, records, index: (options.index ?? 0) + i, count: records.length };
      const gaps = printerLanguageGaps(doc, format, { ...recOpts, barcodeFits: barcodeFits(doc, recOpts) });
      if (gaps.length) throw refused(`Cannot print as ${format.toUpperCase()}: ${gaps.join('; ')}. Use PDF or PNG instead.`);
    }
  }
  // Preflight passed: only now reserve serials, so refused jobs never burn them.
  const startIndex = options.index ?? options.allocateIndex?.() ?? 0;
  const jobRenderOpts = { ...renderOpts, index: startIndex };
  const parts = format === 'png'
    ? await renderEachPNG(doc, records, jobRenderOpts)
    : [((d) => (Buffer.isBuffer(d) ? d : format === 'epl' || format === 'tspl' || format === 'tspl2' ? Buffer.from(printerBytes(d)) : Buffer.from(d, 'utf8')))(await renderBatch(doc, format, records, jobRenderOpts))];

  const errors: string[] = [];
  let refusals = 0;
  const bytes = parts.reduce((n, b) => n + b.length, 0);
  for (const target of targets) {
    const started = Date.now();
    try {
      // Callbacks are isolated: a logging/output callback that throws after delivery must
      // not be mistaken for a failed send (which would reprint on the next target).
      await sendToTarget(parts, format, copies, target, options.fileRoot, (ps) => {
        try { options.onOutput?.(ps); }
        catch (e) {
          // A PRINT_REFUSED from the output callback (e.g. the server's download size
          // cap) is a delivery refusal, not a logging-callback fault: swallowing it
          // reported a successful download job with nothing delivered.
          if (isPrintRefusal(e)) throw e;
          /* callback fault, not a send fault */
        }
      });
      try { options.onAttempt?.({ target, ok: true, ms: Date.now() - started, bytes }); } catch { /* see above */ }
      // A PNG file holds one picture: copies only exist once it reaches a printer.
      const fileImages = format === 'png' && (target.transport === 'file' || target.transport === 'download');
      return {
        id: newJobId(),
        at: new Date().toISOString(),
        documentId: doc.id,
        documentName: doc.name,
        format,
        transport: target.transport,
        target: target.transport === 'download' ? `download${target.path ? `: ${target.path}` : ''}`
          : target.transport === 'file' ? (target.path ?? 'file')
          : target.host ? `${target.host}:${target.port ?? 9100}` : target.name ?? target.path,
        copies: fileImages ? 1 : copies,
        labels: records.length * (fileImages ? 1 : copies),
        records,
        document: doc,
        targetSpec: target,
        index: startIndex,
        renderedAt: now.toISOString(),
      };
    } catch (e) {
      try { options.onAttempt?.({ target, ok: false, ms: Date.now() - started, bytes, error: e instanceof Error ? e.message : String(e) }); } catch { /* callback fault */ }
      errors.push(`${target.transport}:${target.host ?? target.name ?? target.path ?? ''} → ${e instanceof Error ? e.message : String(e)}`);
      if (isPrintRefusal(e)) refusals++;
    }
  }
  // Every target refused on configuration alone: still a client error, not a printer outage.
  if (refusals === errors.length && errors.length) throw refused(`All printers failed: ${errors.join('; ')}`);
  throw new Error(`All printers failed: ${errors.join('; ')}`);
}

/** Bounded print history enabling reprint (BarTender's Reprint Console). */
export class PrintHistory {
  protected jobs: PrintJobRecord[] = [];
  constructor(protected limit = 200) {}

  add(job: PrintJobRecord): void {
    this.jobs.push(job);
    if (this.jobs.length > this.limit) this.jobs.splice(0, this.jobs.length - this.limit);
  }

  /** Summaries without the stored document, for listing. */
  list(limit = 50): Omit<PrintJobRecord, 'document' | 'records'>[] {
    const n = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 0;
    return n ? this.jobs.slice(-n).reverse().map(({ document: _d, records: _r, ...rest }) => rest) : [];
  }

  find(id: string): PrintJobRecord | undefined {
    return this.jobs.find((j) => j.id === id);
  }
}
