/** Integrations: File Drop watcher and TCP/IP socket trigger. Node only. */
import { watch, type FSWatcher } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer, type Server, type Socket } from 'node:net';
import { StringDecoder } from 'node:string_decoder';
import { parseDocument } from './document.js';
import type { LabelDocument } from './types.js';

export interface FileDropOptions {
  directory: string;
  extensions?: string[];
  /** Called for every new matching file; return value is ignored. */
  onFile: (path: string, contents: Buffer) => Promise<void> | void;
  debounceMs?: number;
}

/** Watch a folder for dropped files (BarTender "File Drop" integration). */
export function watchFileDrop(options: FileDropOptions): FSWatcher {
  const exts = options.extensions?.map((e) => e.toLowerCase());
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const watcher = watch(options.directory, { persistent: true }, (event, filename) => {
    if (!filename) return;
    const name = filename.toString();
    if (exts && !exts.some((e) => name.toLowerCase().endsWith(e))) return;
    const path = `${options.directory}/${name}`;
    // Trailing debounce per file: reset on every event so a file that is still being
    // written (a burst of change events) is read once, when it has stopped changing —
    // never half-written, and never twice (partial, then complete) within one burst.
    const pending = timers.get(name);
    if (pending) clearTimeout(pending);
    const timer = setTimeout(() => {
      timers.delete(name);
      void readFile(path).then((contents) => options.onFile(path, contents)).catch(() => undefined);
    }, options.debounceMs ?? 250);
    timer.unref?.();
    timers.set(name, timer);
  });
  const originalClose = watcher.close.bind(watcher);
  watcher.close = () => {
    for (const t of timers.values()) clearTimeout(t);
    timers.clear();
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
  const server = createServer((socket: Socket) => {
    options.onConnection?.(socket);
    let buffer = '';
    // Decode incrementally: a multi-byte UTF-8 character split across TCP chunks must
    // not turn into replacement characters.
    const decoder = new StringDecoder('utf8');
    socket.on('data', (chunk) => {
      buffer += decoder.write(chunk);
      let idx: number;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (line) {
          void Promise.resolve(options.onLine(line, socket))
            .then((reply) => { if (reply) socket.write(`${reply}\n`); })
            .catch(() => undefined);
        }
      }
      // A client that never sends a newline must not grow the buffer without bound.
      if (buffer.length > 4 * 1024 * 1024) socket.destroy();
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
