/** Integrations: File Drop watcher and TCP/IP socket trigger. Node only. */
import { createHash } from 'node:crypto';
import { watch, type FSWatcher } from 'node:fs';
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
  const fail = (path: string, e: unknown) => { try { options.onError?.(path, e instanceof Error ? e : new Error(String(e))); } catch { /* ignore */ } };
  const process = async (name: string, path: string, debounceMs: number) => {
    try {
      // Stability: read only once size+mtime stop changing across a full debounce window,
      // so a writer that pauses mid-file cannot trigger a partial print.
      let prev = await stat(path);
      for (let attempt = 0; attempt < 40; attempt++) {
        await sleep(debounceMs);
        const cur = await stat(path).catch(() => undefined);
        if (!cur) return; // deleted while writing
        if (cur.size === prev.size && cur.mtimeMs === prev.mtimeMs) break;
        prev = cur;
        if (attempt === 39) { fail(path, new Error('file kept changing; not read')); return; }
      }
      // Containment: a symlink in the folder must not pull in files from outside it.
      const [rootReal, fileReal] = await Promise.all([realpath(options.directory), realpath(path)]);
      if (fileReal !== rootReal && !fileReal.startsWith(rootReal + '/') && !fileReal.startsWith(rootReal + '\\')) {
        fail(path, new Error(`resolves outside the watched directory (${fileReal})`));
        return;
      }
      const contents = await readFile(path);
      // Identical rewrites (same name, same bytes) are not delivered twice.
      const hash = createHash('sha256').update(contents).digest('hex');
      if (delivered.get(name) === hash) return;
      delivered.set(name, hash);
      await options.onFile(path, contents);
    } catch (e) { fail(path, e); }
  };
  const watcher = watch(options.directory, { persistent: true }, (event, filename) => {
    if (!filename) return;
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
      void process(name, path, debounceMs);
    }, debounceMs);
    timer.unref?.();
    timers.set(name, timer);
  });
  const originalClose = watcher.close.bind(watcher);
  watcher.close = () => {
    for (const t of timers.values()) clearTimeout(t);
    timers.clear();
    delivered.clear();
    originalClose();
  };
  return watcher;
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
    const enqueue = (line: string) => {
      chain = chain.then(async () => {
        try {
          const reply = await options.onLine(line, socket);
          if (reply && !socket.destroyed) socket.write(`${reply}\n`);
        } catch { /* a failed line must not wedge the connection */ }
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
