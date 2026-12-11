/** Integrations: File Drop watcher and TCP/IP socket trigger. Node only. */
import { createHash } from 'node:crypto';
import { statSync, watch, type FSWatcher } from 'node:fs';
import { readFile, realpath, stat } from 'node:fs/promises';
import { createServer, type Server, type Socket } from 'node:net';
import { StringDecoder } from 'node:string_decoder';
import { parseDocument } from './document.js';
import type { LabelDocument } from './types.js';

export interface FileDropOptions {
  directory: string;
  extensions?: string[];
  /** Called for every new matching file (stable content, first time seen); return value is ignored. */
  onFile: (path: string, contents: Buffer) => Promise<void> | void;
  /** Called when a dropped file is skipped or failed (outside the folder, unreadable, unstable). */
  onError?: (path: string, error: Error) => void;
  debounceMs?: number;
}

/** Watch a folder for dropped files (BarTender "File Drop" integration). */
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function watchFileDrop(options: FileDropOptions): FSWatcher {
  const exts = options.extensions?.map((e) => e.toLowerCase());
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const delivered = new Map<string, string>(); // name -> hash of last delivered contents
  let closed = false;
  const fail = (path: string, e: unknown) => {
    if (closed) return;
    try { options.onError?.(path, e instanceof Error ? e : new Error(String(e))); } catch { /* ignore */ }
  };
  const process = async (name: string, path: string, debounceMs: number) => {
    try {
      // Stability: the file must be quiet for a full window (at least 1s, spread over
      // several checks) before it is read: a writer pausing mid-file longer than one
      // debounce beat must not trigger a partial print.
      const quietMs = Math.max(debounceMs, 1000);
      let prev = await stat(path);
      let stableSince = Date.now();
      for (;;) {
        if (closed) return;
        await sleep(debounceMs);
        if (closed) return;
        const cur = await stat(path).catch(() => undefined);
        if (!cur) return; // deleted while writing
        if (cur.size === prev.size && cur.mtimeMs === prev.mtimeMs) {
          if (Date.now() - stableSince >= quietMs) break;
        } else { prev = cur; stableSince = Date.now(); }
        if (Date.now() - stableSince > 30_000) { fail(path, new Error('file kept changing; not read')); return; }
      }
      // Containment: a symlink in the folder must not pull in files from outside it.
      const [rootReal, fileReal] = await Promise.all([realpath(options.directory), realpath(path)]);
      if (fileReal !== rootReal && !fileReal.startsWith(rootReal + '/') && !fileReal.startsWith(rootReal + '\\')) {
        fail(path, new Error(`resolves outside the watched directory (${fileReal})`));
        return;
      }
      const contents = await readFile(fileReal);
      // Identical rewrites (same name, same bytes) are not delivered twice — but the hash
      // is only recorded AFTER successful delivery, so a failed print can be retried by
      // rewriting the same file.
      const hash = createHash('sha256').update(contents).digest('hex');
      if (delivered.get(name) === hash) return;
      if (closed) return;
      await options.onFile(path, contents);
      delivered.set(name, hash);
    } catch (e) { fail(path, e); }
  };
  let dirKey = '';
  let watcher: FSWatcher | undefined;
  // Raw (unpatched) close per watcher: the public close on the RETURNED watcher is
  // replaced below with our cleanup, so attach() must never call watcher.close() —
  // after the first attach `watcher` IS that object, and its patched close would set
  // closed=true and kill re-attached watchers forever (rewatch-after-replace was dead).
  const rawCloses = new WeakMap<FSWatcher, () => void>();
  const closeRaw = (w: FSWatcher | undefined): void => {
    if (!w) return;
    try { (rawCloses.get(w) ?? w.close.bind(w))(); } catch { /* already gone */ }
  };
  const attach = (key: string): void => {
    dirKey = key;
    closeRaw(watcher);
    watcher = undefined;
    if (!key) return;
    const w = watch(options.directory, { persistent: true }, (event, filename) => {
      if (closed || !filename) return;
      const name = filename.toString();
      if (exts && !exts.some((e) => name.toLowerCase().endsWith(e))) return;
      const path = `${options.directory}/${name}`;
      // Trailing debounce per file: reset on every event so a burst is read once, when the
      // writer has stopped touching it (the stability check above then confirms it).
      const pending = timers.get(name);
      if (pending) clearTimeout(pending);
      const debounceMs = options.debounceMs ?? 250;
      const timer = setTimeout(() => {
        timers.delete(name);
        if (!closed) void process(name, path, debounceMs);
      }, debounceMs);
      timer.unref?.();
      timers.set(name, timer);
    });
    // A deleted/replaced directory can kill the underlying watcher silently; the
    // identity poll below re-attaches when the directory (re)appears.
    w.on('error', () => undefined);
    rawCloses.set(w, w.close.bind(w));
    watcher = w;
  };
  const keyOf = (): string => {
    try { const s = statSync(options.directory); return `${s.dev}:${s.ino}`; } catch { return ''; }
  };
  attach(keyOf());
  if (!watcher) {
    // Preserve the original failure for a directory that does not exist at start.
    attach(keyOf());
    if (!watcher) throw new Error(`watch directory does not exist: ${options.directory}`);
  }
  const rewatchTimer = setInterval(() => {
    if (closed) return;
    const key = keyOf();
    if (key !== dirKey) attach(key);
  }, 500);
  rewatchTimer.unref?.();
  const result = watcher;
  const rawResultClose = rawCloses.get(result);
  result.close = () => {
    closed = true;
    clearInterval(rewatchTimer);
    for (const t of timers.values()) clearTimeout(t);
    timers.clear();
    delivered.clear();
    closeRaw(watcher); // current watcher (may be a re-attached replacement)
    try { rawResultClose?.(); } catch { /* replaced watcher already closed */ }
  };
  return result;
}

export interface SocketOptions {
  port: number;
  host?: string;
  /** Receives each complete line; return a response string to echo back. */
  onLine: (line: string, socket: Socket) => Promise<string | void> | string | void;
  /** Called for each accepted connection (e.g. to track sockets for shutdown). */
  onConnection?: (socket: Socket) => void;
}

/** Listen on a TCP port and treat every line as a print trigger (socket integration). */
export async function startSocketTrigger(options: SocketOptions): Promise<Server> {
  // allowHalfOpen: a client that half-closes after its last line must still get the reply.
  const server = createServer({ allowHalfOpen: true }, (socket: Socket) => {
    options.onConnection?.(socket);
    let buffer = '';
    // Decode incrementally: a multi-byte UTF-8 character split across TCP chunks must
    // not turn into replacement characters.
    const decoder = new StringDecoder('utf8');
    // Lines are handled strictly in arrival order (one at a time): concurrent handling
    // would reorder replies and could mis-pair serials with records.
    let chain: Promise<void> = Promise.resolve();
    let pending = 0;
    const enqueue = (line: string) => {
      // Bound the backlog: a sender flooding lines faster than they print must not grow
      // memory without limit (the connection is dropped past the cap).
      if (++pending > 1000) { socket.destroy(); return; }
      chain = chain.then(async () => {
        try {
          const reply = await options.onLine(line, socket);
          if (reply && !socket.destroyed) socket.write(`${reply}\n`);
        } catch { /* a failed line must not wedge the connection */ }
        finally { pending--; }
      });
    };
    socket.on('data', (chunk) => {
      buffer += decoder.write(chunk);
      let idx: number;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (line) enqueue(line);
      }
      // A client that never sends a newline must not grow the buffer without bound.
      if (buffer.length > 4 * 1024 * 1024) socket.destroy();
    });
    // A final line without a trailing newline (common for printf-style clients) is
    // delivered on EOF instead of being silently dropped.
    socket.on('end', () => {
      buffer += decoder.end();
      const rest = buffer.trim();
      buffer = '';
      if (rest) enqueue(rest);
      void chain.then(() => { if (!socket.destroyed) socket.end(); });
    });
    socket.on('error', () => undefined);
  });
  // Report a port that cannot be bound instead of letting the 'error' event crash the process.
  await new Promise<void>((resolve, reject) => {
    const failed = (e: Error) => { server.off('listening', ready); reject(e); };
    const ready = () => { server.off('error', failed); resolve(); };
    server.once('error', failed);
    server.once('listening', ready);
    server.listen(options.port, options.host ?? '0.0.0.0');
  });
  // Later runtime errors (a peer resetting a connection) must not take the process down either.
  server.on('error', () => undefined);
  return server;
}

export function loadDocumentText(text: string): LabelDocument {
  return parseDocument(text);
}
