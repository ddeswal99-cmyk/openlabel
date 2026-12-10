/**
 * QZ Tray integration (https://qz.io/docs): print from the browser through the local
 * QZ Tray app — no server round-trip to the printer, and printers attached to the user's
 * computer (USB/system printers) become available from the web UI.
 *
 * Signing follows the official model (qz.io/docs/signing):
 *  - Certificate: `qz.security.setCertificatePromise` resolves the site's public cert
 *    (pasted PEM, fetched URL, or none — then QZ Tray prompts per call).
 *  - Signatures: `setSignatureAlgorithm('SHA512')` + `setSignaturePromise`, either
 *    signed locally with a private key via WebCrypto (dev/demo, like the Flask app's
 *    client-side signer) or by a signing server (recommended; the OpenLabel server
 *    provides this at /api/qz/sign when OPENLABEL_QZ_PRIVATE_KEY_PATH is configured).
 * The qz-tray.js library (~140 kB) is dynamically imported only when QZ is first used.
 */
import { sheetGrid, type Bitmap1, type LabelDocument } from '@openlabel/core';
import { readLocal, storedToken, writeLocal } from './store';
import { buildPdfBytes, buildPngBytes, buildPrinterBytes, type PrinterLanguageFormat } from './io';
import { bytesToBase64, signWithPrivateKeyPem, type QzSignAlgorithm } from './qzSign';
import { QZ_DEMO_CHAIN_PEM } from './qzDemoChain';
import type { QzTrayApi } from 'qz-tray';

export type QzCertMode = 'none' | 'pem' | 'url';
export type QzSignMode = 'none' | 'local' | 'server';

export interface QzSettings {
  certMode: QzCertMode;
  certPem: string;
  certUrl: string;
  signMode: QzSignMode;
  /** Browser-held key — LOCAL/DEV ONLY (see UI warning); empty for server signing. */
  privateKeyPem: string;
  signUrl: string;
  algorithm: QzSignAlgorithm;
  /** QZ Tray host (usually localhost on the user's computer). */
  host: string;
  /** Second printer tried if the first fails. */
  backupPrinter: string;
  /** Bypass the OS driver for raw jobs (Linux/macOS `lpr -o raw`). */
  forceRaw: boolean;
  /** Spool each label as its own job (ZPL/TSPL; smoother large batches). */
  spool: boolean;
}

export const QZ_DEFAULT_SETTINGS: QzSettings = {
  // Default to the QZ demo certificate CHAIN (exactly what demo.qz.io sends): presenting
  // a chainable certificate at connect keeps the tray session open and lets the user
  // allow the site once in the tray prompt. (The Flask app's older self-signed demo cert
  // fails chain building on current tray builds — available as a preset regardless.)
  certMode: 'pem',
  certPem: QZ_DEMO_CHAIN_PEM,
  certUrl: '/api/qz/cert',
  signMode: 'none',
  privateKeyPem: '',
  signUrl: '/api/qz/sign',
  algorithm: 'SHA512',
  host: 'localhost',
  backupPrinter: '',
  forceRaw: false,
  spool: false,
};

const QZ_SETTINGS_KEY = 'openlabel:qz';

export function loadQzSettings(): QzSettings {
  try {
    const parsed = JSON.parse(readLocal(QZ_SETTINGS_KEY) ?? '{}') as Partial<QzSettings>;
    const str = (v: unknown, fallback: string) => (typeof v === 'string' ? v : fallback);
    const merged: QzSettings = {
      ...QZ_DEFAULT_SETTINGS,
      certMode: parsed.certMode === 'pem' || parsed.certMode === 'url' || parsed.certMode === 'none' ? parsed.certMode : QZ_DEFAULT_SETTINGS.certMode,
      certPem: str(parsed.certPem, QZ_DEMO_CHAIN_PEM),
      certUrl: str(parsed.certUrl, QZ_DEFAULT_SETTINGS.certUrl),
      signMode: parsed.signMode === 'local' || parsed.signMode === 'server' ? parsed.signMode : 'none',
      privateKeyPem: str(parsed.privateKeyPem, ''),
      signUrl: str(parsed.signUrl, QZ_DEFAULT_SETTINGS.signUrl),
      algorithm: parsed.algorithm === 'SHA256' || parsed.algorithm === 'SHA1' ? parsed.algorithm : 'SHA512',
      host: str(parsed.host, QZ_DEFAULT_SETTINGS.host),
      backupPrinter: str(parsed.backupPrinter, ''),
      forceRaw: parsed.forceRaw === true,
      spool: parsed.spool === true,
    };
    return merged;
  } catch { return { ...QZ_DEFAULT_SETTINGS }; }
}

export function saveQzSettings(s: QzSettings): void {
  writeLocal(QZ_SETTINGS_KEY, JSON.stringify(s));
}

let qzPromise: Promise<QzTrayApi> | undefined;

async function loadQz(): Promise<QzTrayApi> {
  if (!qzPromise) {
    qzPromise = import('qz-tray').then((m) => {
      const api = (m as { default?: QzTrayApi }).default ?? (globalThis as { qz?: QzTrayApi }).qz;
      if (!api) throw new Error('QZ Tray library failed to initialise');
      return api;
    }).catch((e) => { qzPromise = undefined; throw e; });
  }
  return qzPromise;
}

function authHeadersFor(url: URL): Record<string, string> {
  // Only ever send our API token to our own origin — signing/cert URLs may be external.
  const token = url.origin === location.origin ? storedToken() : null;
  return token ? { authorization: `Bearer ${token}` } : {};
}

async function signViaServer(signUrl: string, toSign: string, algorithm: QzSignAlgorithm): Promise<string> {
  let url: URL;
  try { url = new URL(signUrl, location.origin); }
  catch { throw new Error(`Invalid signing server URL: ${signUrl}`); }
  url.searchParams.set('request', toSign);
  url.searchParams.set('alg', algorithm);
  const res = await fetch(url, { cache: 'no-store', headers: { accept: 'text/plain', ...authHeadersFor(url) }, signal: timeoutSignal(30_000) });
  const text = (await res.text()).trim();
  if (!res.ok) throw new Error(`Signing server HTTP ${res.status}${text ? `: ${text.slice(0, 160)}` : ''}`);
  // Official sample servers return the bare base64 signature; tolerate {signature} JSON too.
  let sig = text;
  if (sig.startsWith('{')) {
    try { sig = String((JSON.parse(sig) as { signature?: unknown }).signature ?? sig); } catch { /* keep raw text */ }
  }
  sig = sig.replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/=]+$/.test(sig)) throw new Error('Signing server did not return a base64 signature');
  return sig;
}

/** Wire certificate + signature handlers from settings. Call before connecting. */
function applySecurity(qz: QzTrayApi, s: QzSettings): void {
  if (s.certMode === 'pem' && s.certPem.trim()) {
    const pem = s.certPem.trim();
    qz.security.setCertificatePromise(async () => pem);
  } else if (s.certMode === 'url' && s.certUrl.trim()) {
    const certUrl = s.certUrl.trim();
    qz.security.setCertificatePromise(async () => {
      const url = new URL(certUrl, location.origin);
      const res = await fetch(url, { cache: 'no-store', headers: { accept: 'text/plain', ...authHeadersFor(url) }, signal: timeoutSignal(30_000) });
      if (!res.ok) throw new Error(`Certificate HTTP ${res.status}`);
      return res.text();
    });
  } else {
    // Explicitly clear any handler from an earlier configuration in this session:
    // rejecting makes the library fall back to a null certificate (prompt per call).
    qz.security.setCertificatePromise(async () => { throw new Error('No QZ certificate configured'); });
  }
  if (s.signMode === 'local') {
    if (!s.privateKeyPem.trim()) throw new Error('QZ signing mode is "local" but no private key is configured (Settings in the Print dialog)');
    const pem = s.privateKeyPem;
    qz.security.setSignatureAlgorithm(s.algorithm);
    qz.security.setSignaturePromise(async (toSign) => signWithPrivateKeyPem(pem, toSign, s.algorithm));
  } else if (s.signMode === 'server') {
    if (!s.signUrl.trim()) throw new Error('QZ signing mode is "server" but no sign URL is configured');
    const { signUrl, algorithm } = s;
    qz.security.setSignatureAlgorithm(algorithm);
    qz.security.setSignaturePromise(async (toSign) => signViaServer(signUrl, toSign, algorithm));
  } else {
    qz.security.setSignaturePromise(async () => ''); // unsigned: QZ Tray prompts per call
  }
}

let connectPromise: Promise<QzTrayApi> | undefined;
let connectKey = '';
/** Bumped by disconnectQz: an attempt started before a disconnect must not resurrect the connection when it settles. */
let connectGen = 0;
let appliedSecurityKey = '';
const securityKey = (s: QzSettings) => JSON.stringify([s.certMode, s.certPem, s.certUrl, s.signMode, s.privateKeyPem, s.signUrl, s.algorithm, s.host]);

/**
 * Connect to the local QZ Tray app (applying cert/signing settings first).
 * Concurrent callers with the same settings share one attempt; a caller whose settings
 * changed mid-attempt waits for that attempt to settle, then connects with its own
 * settings — it never silently joins the old attempt with the old certificate/signer.
 * If the security settings changed since the connection was made, it is torn down and
 * re-established so the new certificate/signer actually takes effect (certificates are
 * only sent during connect).
 */
export async function ensureQzConnected(s: QzSettings): Promise<QzTrayApi> {
  const qz = await loadQz();
  const key = securityKey(s);
  const gen0 = connectGen;
  // Loop: wait out a different-settings attempt, join a same-settings one, or break to
  // start our own. A disconnect anywhere in the wait invalidates this caller entirely —
  // it must not resurrect the connection the user just tore down.
  for (;;) {
    if (connectGen !== gen0) throw new Error('QZ connection cancelled (disconnected)');
    const cur = connectPromise;
    if (cur && connectKey === key) {
      const joinedGen = connectGen;
      const joinedQz = await cur;
      if (joinedGen !== connectGen) throw new Error('QZ connection cancelled (disconnected)');
      return joinedQz;
    }
    if (cur) { await cur.catch(() => undefined); continue; }
    break;
  }
  if (qz.websocket.isActive() && key === appliedSecurityKey) return qz;
  // Assign the shared promise synchronously (before any await) so concurrent callers —
  // e.g. version + printer-list fired together — join this attempt instead of racing it.
  connectKey = key;
  const gen = ++connectGen;
  const attempt = (async () => {
    if (qz.websocket.isActive()) {
      await qz.websocket.disconnect().catch(() => undefined);
      appliedSecurityKey = '';
    }
    applySecurity(qz, s);
    appliedSecurityKey = key;
    try {
      // Bounded: certificate exchange can wait on the tray's trust prompt, which would
      // otherwise leave the dialog on "Connecting…" forever.
      // Host normalization like the QZ demo page: accept pasted URLs ("https://host"),
      // strip any path/port, and derive the secure flag from the scheme when given.
      const rawHost = s.host.trim() || 'localhost';
      let host = rawHost.replace(/\/.*$/, '');
      let usingSecure: boolean | undefined;
      if (/^(https|wss):\/\//i.test(rawHost)) { usingSecure = true; host = rawHost.replace(/^(?:\w+:)?\/\/([^/]+).*/i, '$1'); }
      else if (/^(ws|http):\/\//i.test(rawHost)) { usingSecure = false; host = rawHost.replace(/^(?:\w+:)?\/\/([^/]+).*/i, '$1'); }
      host = host.replace(/:\d+$/, '');
      await withTimeout(
        qz.websocket.connect({ host, retries: 1, delay: 1, ...(usingSecure !== undefined ? { usingSecure } : {}) }),
        15_000,
        'Connection timed out — click Allow in QZ Tray if prompted, then Connect again',
      );
    } catch (e) {
      appliedSecurityKey = '';
      const raw = e instanceof Error ? e.message : String(e);
      const hint = /blocked|closed|timed out/i.test(raw)
        ? ' QZ Tray may be waiting for you to Allow this site/certificate in its window (or it rejected the certificate) — approve it there, or configure your own certificate in Settings, then Connect again.'
        : '';
      throw new Error(`Could not connect to QZ Tray at ${s.host || 'localhost'} — is QZ Tray running on this computer? (https://qz.io/download) ${raw}.${hint}`);
    }
    return qz;
  })();
  connectPromise = attempt;
  try {
    const qz = await attempt;
    if (gen !== connectGen) { // disconnectQz raced us: tear down what we just brought up,
      // but only while this attempt is still the current one — never tear down a newer attempt's connection.
      if (connectPromise === attempt) {
        await qz.websocket.disconnect().catch(() => undefined);
        appliedSecurityKey = '';
      }
      throw new Error('QZ connection cancelled (disconnected)');
    }
    return qz;
  } finally {
    if (connectPromise === attempt) { connectPromise = undefined; connectKey = ''; }
  }
}

/** Ask the OS to launch QZ Tray via its registered `qz:` protocol handler (as the demo page does). */
export function launchQzTray(): void {
  try { window.location.assign('qz:launch'); } catch { /* browser refused the protocol jump */ }
}

/** Disconnect from QZ Tray (the next print/connect will re-establish with current settings). */
export async function disconnectQz(): Promise<void> {
  connectGen++; // invalidate any in-flight attempt so its completion cannot reconnect
  connectPromise = undefined;
  connectKey = '';
  const qz = await loadQz().catch(() => undefined);
  appliedSecurityKey = '';
  // Unconditional: disconnect() also handles the CONNECTING state, which isActive() misses.
  if (qz) await qz.websocket.disconnect().catch(() => undefined);
}

function withTimeout<T>(p: Promise<T>, ms: number, message: string): Promise<T> {
  return Promise.race([p, new Promise<never>((_, reject) => setTimeout(() => reject(new Error(message)), ms))]);
}

/** AbortSignal.timeout where available, so a hung signer/cert fetch cannot hang printing forever. */
function timeoutSignal(ms: number): AbortSignal | undefined {
  return typeof AbortSignal !== 'undefined' && 'timeout' in AbortSignal ? AbortSignal.timeout(ms) : undefined;
}

export interface QzPrinterList { names: string[]; defaultPrinter?: string }

export async function listQzPrinters(s: QzSettings): Promise<QzPrinterList> {
  const qz = await ensureQzConnected(s);
  // A pending trust prompt makes find() hang — bound it and say so, instead of leaving
  // the dialog on "Connecting…" with an empty printer list forever.
  const found = await withTimeout(qz.printers.find(), 20_000, 'Printer list timed out — click Allow in QZ Tray if prompted, then Connect again');
  const names = [...new Set(
    (Array.isArray(found) ? found : [found])
      .map((n) => (typeof n === 'string' ? n : (n as { name?: unknown; printerName?: unknown } | null)?.name ?? (n as { printerName?: unknown } | null)?.printerName))
      .filter((n): n is string => typeof n === 'string' && !!n),
  )];
  let defaultPrinter: string | undefined;
  try {
    const d = await withTimeout(qz.printers.getDefault(), 3000, 'getDefault timed out');
    if (typeof d === 'string' && d) defaultPrinter = d;
  } catch { /* optional: older tray versions, or a second prompt we decline to wait on */ }
  if (!names.length) {
    // Some tray/printer setups answer find() with nothing — details() is the richer listing.
    try {
      const details = await withTimeout(qz.printers.details(), 5000, 'details timed out');
      for (const d of Array.isArray(details) ? details : []) {
        const name = (d as { name?: unknown })?.name;
        if (typeof name === 'string' && name) names.push(name);
      }
    } catch { /* keep whatever find() gave us */ }
  }
  if (defaultPrinter && !names.includes(defaultPrinter)) names.push(defaultPrinter);
  return { names, defaultPrinter };
}

export async function qzVersion(s: QzSettings): Promise<string> {
  const qz = await ensureQzConnected(s);
  return qz.api.getVersion();
}

/**
 * One-shot printer status: start listening to the printer (or all), then ask QZ for the
 * most recent status. Resolves with a human-readable summary (never rejects on timeout),
 * plus the reporting printer's name when the event carries one.
 */
let statusChain: Promise<unknown> = Promise.resolve();

export function getQzPrinterStatus(s: QzSettings, printer: string): Promise<{ text: string; printerName?: string }> {
  // Serialized: the status callback is a single global slot, so concurrent checks
  // would overwrite each other's callback and doom the first to a false timeout.
  const run = async (): Promise<{ text: string; printerName?: string }> => {
    const qz = await ensureQzConnected(s);
    return await new Promise<{ text: string; printerName?: string }>((resolve) => {
      let settled = false;
      const finish = (text: string, printerName?: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        // One-shot check: unregister and stop listening instead of leaving the tray
        // broadcasting status events into a stale, settled closure forever.
        try { qz.printers.setPrinterCallbacks([] as unknown as (evt: Record<string, unknown>) => void); } catch { /* older tray builds */ }
        void qz.printers.stopListening().catch(() => undefined);
        resolve({ text, printerName });
      };
      const timer = setTimeout(() => finish('Connected — no status event reported (this printer may not report status)'), 4000);
      qz.printers.setPrinterCallbacks((evt) => {
        const status = String(evt.statusText ?? evt.status ?? evt.eventType ?? 'status');
        const message = evt.message ? `: ${String(evt.message)}` : '';
        const name = evt.printerName ? `${String(evt.printerName)} · ` : '';
        finish(`${name}${status}${message}`, typeof evt.printerName === 'string' ? evt.printerName : undefined);
      });
      (async () => {
        try {
          await qz.printers.startListening(printer.trim() || null);
          await qz.printers.getStatus();
        } catch (e) {
          finish(`Status unavailable: ${e instanceof Error ? e.message : String(e)}`);
        }
      })();
    });
  };
  const next = statusChain.then(run, run);
  statusChain = next.catch(() => undefined);
  return next;
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  const sep = new Uint8Array([0x0a]);
  const total = parts.reduce((n, p) => n + p.length, 0) + Math.max(0, parts.length - 1);
  const out = new Uint8Array(total);
  let off = 0;
  parts.forEach((p, i) => { if (i) out.set(sep, off++); out.set(p, off); off += p.length; });
  return out;
}

export interface QzPrintJob {
  doc: LabelDocument;
  format: PrinterLanguageFormat | 'pdf' | 'png';
  printer: string;
  copies: number;
  dpi: number;
  /** Records to print (defaults merged in); falls back to `record`. */
  records?: Record<string, unknown>[];
  record?: Record<string, unknown>;
  settings: QzSettings;
}

async function printToPrinter(qz: QzTrayApi, job: QzPrintJob, printerName: string, list: Record<string, unknown>[], fromIndex = 0): Promise<number> {
  const { doc, format, copies, dpi, settings } = job;
  const jobName = doc.name || 'OpenLabel label';
  if (format === 'pdf' || format === 'png') {
    const sheet = sheetGrid(doc.page);
    const config = qz.configs.create(printerName, {
      copies, jobName, colorType: 'grayscale', density: String(dpi),
      size: { width: sheet.width / 25.4, height: sheet.height / 25.4 }, units: 'in',
      interpolation: 'nearest-neighbor',
      ...(settings.forceRaw ? { forceRaw: true } : {}),
    });
    for (let i = fromIndex; i < list.length; i++) {
      const record = list[i]!;
      const bytes = format === 'pdf' ? await buildPdfBytes(doc, record, list, dpi) : await buildPngBytes(doc, record, list, dpi);
      const data = [{ type: 'pixel', format, flavor: 'base64', data: bytesToBase64(bytes) }];
      try {
        await qz.print(config, data);
      } catch (e) {
        // Tag how many records this job already printed, so failover resumes at the
        // failed record instead of reprinting 1…N on the backup printer.
        throw Object.assign(e instanceof Error ? e : new Error(String(e)), { printedRecords: i });
      }
    }
    return list.length * copies;
  }
  const parts: Uint8Array[] = [];
  const bitmapCache = new Map<string, Bitmap1>();
  for (let i = fromIndex; i < list.length; i++) parts.push(await buildPrinterBytes(doc, format, list[i]!, list, dpi, copies, bitmapCache));
  const configOpts: Record<string, unknown> = { jobName };
  if (settings.forceRaw) configOpts.forceRaw = true;
  if (settings.spool && format !== 'epl') {
    // One spool job per label — steadier for large batches over the websocket.
    configOpts.spool = { end: format === 'zpl' ? '^XZ' : 'PRINT 1,', size: 1 };
  }
  const config = qz.configs.create(printerName, configOpts);
  const data = [{ type: 'raw', format: 'command', flavor: 'base64', data: bytesToBase64(concatBytes(parts)) }];
  await qz.print(config, data);
  return list.length * copies;
}

/**
 * Print through QZ Tray, trying the configured backup printer if the primary fails.
 * Note: this renders in the browser, so server-side print automations and the
 * document print-password (checked by the server print path) do not run here.
 */
export async function printViaQz(job: QzPrintJob): Promise<{ labels: number; printer: string }> {
  const { doc, settings } = job;
  if (doc.security?.printPassword) {
    throw new Error('This label is protected by a print password, which only the server print path can check. Print it via network/system/file instead of QZ Tray.');
  }
  const qz = await ensureQzConnected(settings);
  const list = (job.records?.length ? job.records : [job.record ?? {}]).map((r) => ({ ...(doc.defaults ?? {}), ...r }));
  const candidates = [job.printer.trim(), settings.backupPrinter.trim()].filter(Boolean);
  const unique = [...new Set(candidates)];
  if (!unique.length) {
    try { unique.push(await qz.printers.getDefault()); } catch { /* fall through to the error below */ }
  }
  if (!unique.length) throw new Error('No QZ printer selected (connect to QZ Tray and pick a printer, or leave the name empty to use the system default)');
  const errors: string[] = [];
  let resumeAt = 0;
  for (const printerName of unique) {
    try {
      await printToPrinter(qz, job, printerName, list, resumeAt);
      return { labels: list.length * job.copies, printer: printerName };
    } catch (e) {
      const done = (e as { printedRecords?: unknown })?.printedRecords;
      if (typeof done === 'number') resumeAt = Math.max(resumeAt, done);
      errors.push(`${printerName}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  throw new Error(`QZ Tray printing failed — ${errors.join(' · ')}`);
}

/** Small raw test label, so the connection/signing/printer path can be verified quickly. */
export async function qzTestPrint(settings: QzSettings, printer: string): Promise<string> {
  const qz = await ensureQzConnected(settings);
  const name = printer.trim() || await qz.printers.getDefault().catch(() => '');
  if (!name) throw new Error('No QZ printer selected');
  const config = qz.configs.create(name, { jobName: 'OpenLabel QZ test' });
  const zpl = '^XA^FO20,20^A0N,28,28^FDQZ TRAY TEST^FS^XZ';
  await qz.print(config, [{ type: 'raw', format: 'command', flavor: 'base64', data: bytesToBase64(new TextEncoder().encode(zpl)) }]);
  return name;
}

/**
 * Read a serial scale through QZ Tray (for browsers without Web Serial): opens the first
 * serial port at the configured baud rate, collects streamed output for a few seconds.
 */
let scaleReadChain: Promise<unknown> = Promise.resolve();

/** Serialized: concurrent scale reads share the one serial callback slot and port. */
export function readScaleViaQz(settings: QzSettings, baudRate: number, collectMs = 2500): Promise<{ port: string; text: string }> {
  const run = scaleReadChain.then(() => readScaleViaQzOnce(settings, baudRate, collectMs), () => readScaleViaQzOnce(settings, baudRate, collectMs));
  scaleReadChain = run.catch(() => undefined);
  return run;
}

async function readScaleViaQzOnce(settings: QzSettings, baudRate: number, collectMs = 2500): Promise<{ port: string; text: string }> {
  const qz = await ensureQzConnected(settings);
  const ports = await qz.serial.findPorts();
  if (!ports?.length) throw new Error('QZ Tray found no serial ports (is the scale connected? On Linux the user needs the dialout group)');
  const port = ports[0]!;
  let text = '';
  qz.serial.setSerialCallbacks((evt) => { if (evt.type !== 'ERROR' && evt.output) text += evt.output; });
  try {
    await qz.serial.openPort(port, {
      baudRate, dataBits: 8, stopBits: 1, parity: 'NONE', flowControl: 'NONE',
      rx: { start: '\x02', end: '\r', width: null },
    });
    await new Promise((r) => setTimeout(r, collectMs));
  } finally {
    try { await qz.serial.closePort(port); } catch { /* already closed */ }
    qz.serial.setSerialCallbacks(() => undefined); // don't keep collecting into a dead reader
  }
  return { port, text };
}
