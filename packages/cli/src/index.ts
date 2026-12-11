#!/usr/bin/env node
import { Command } from 'commander';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname } from 'node:path';
import {
  SYMBOLOGIES, assertDocument, parseDocument, sampleLabel,
  type LabelDocument, type RenderFormat,
} from '@openlabel/core';
import { isBTW, parseBTW, parseBTXML, scanBlobs, scanStrings, summarize } from '@openlabel/btw';

// Heavy modules (resvg, pdf-lib, fastify) load only for the commands that need them,
// keeping start-up fast and memory low.
const nodeCore = () => import('@openlabel/core/node');
const importBTW: typeof import('@openlabel/btw/node').importBTW = (...a) => btwNode!.importBTW(...a);
let btwNode: typeof import('@openlabel/btw/node') | undefined;

const cliVersion = ((): string => {
  try { return JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version ?? '0.3.0'; } catch { return '0.3.0'; }
})();

const program = new Command();
program.name('openlabel').description('OpenLabel — open-source label and barcode software').version(cliVersion);
program.hook('preAction', async (_cmd, action) => {
  if (['import', 'info', 'extract'].includes(action.name())) btwNode = await import('@openlabel/btw/node');
});

function parseRecord(values: string[] | undefined): Record<string, string> {
  const rec: Record<string, string> = {};
  for (const v of values ?? []) {
    const i = v.indexOf('=');
    if (i <= 0) throw new Error(`Invalid record '${v}': expected key=value (e.g. -r sku=ABC-1)`);
    rec[v.slice(0, i)] = v.slice(i + 1);
  }
  return rec;
}

const ENCRYPTED = 'OPENLABEL-ENC1:';

async function readDoc(path: string, password?: string): Promise<LabelDocument> {
  let text = await readFile(path, 'utf8');
  if (text.startsWith(ENCRYPTED)) {
    const { decryptDocument } = await nodeCore();
    const pw = password ?? process.env.OPENLABEL_PASSWORD;
    if (!pw) throw new Error('Document is encrypted: pass --password or set OPENLABEL_PASSWORD');
    try { text = decryptDocument(text, pw); } catch { throw new Error(`Cannot decrypt ${path}: wrong password or damaged file`); }
  }
  return parseDocument(text);
}

const RENDER_FORMATS = ['svg', 'png', 'pdf', 'jpg', 'bmp', 'tiff', 'pbm', 'zpl', 'epl', 'tspl', 'tspl2'];
const PRINT_FORMATS = ['zpl', 'epl', 'tspl', 'tspl2', 'pdf', 'png'];
const TRANSPORTS = ['tcp', 'cups', 'windows', 'file'];
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

function oneOf(name: string, value: string, allowed: string[]): void {
  if (!allowed.includes(value)) throw new Error(`${name} must be one of ${allowed.join(', ')} (got '${value}')`);
}

function positiveInt(name: string, value: string, max = Number.MAX_SAFE_INTEGER): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > max) throw new Error(`${name} must be a whole number from 1 to ${max} (got '${value}')`);
  return n;
}

const cliRestHosts = (): string[] => (process.env.OPENLABEL_REST_HOSTS ?? '').split(',').map((s) => s.trim()).filter(Boolean);

async function recordsFrom(doc: LabelDocument, opts: { record?: string[]; data?: string; all?: boolean }) {
  if (opts.all) {
    const { recordsForDocument } = await nodeCore();
    const records = await recordsForDocument(doc, { allowHosts: cliRestHosts() });
    if (!records.length) throw new Error('No records: the data source returned nothing or the filter matched no record');
    return records;
  }
  let record: Record<string, unknown> = parseRecord(opts.record);
  if (opts.data) {
    const parsed = JSON.parse(await readFile(opts.data, 'utf8'));
    if (Array.isArray(parsed)) {
      if (!parsed.length) throw new Error(`${opts.data}: the record array is empty`);
      if (!parsed.every(isObj)) throw new Error(`${opts.data}: every record must be a JSON object`);
      return parsed.map((r) => ({ ...(doc.defaults ?? {}), ...r, ...record }));
    }
    if (!isObj(parsed)) throw new Error(`${opts.data}: expected a JSON object or a list of objects`);
    record = { ...parsed, ...record };
  }
  return [{ ...(doc.defaults ?? {}), ...record }];
}

async function writeOut(path: string | undefined, data: string | Buffer): Promise<void> {
  if (!path) {
    process.stdout.write(data);
    return;
  }
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, data);
  console.error(`Wrote ${path}`);
}

program.command('new')
  .description('Create a label document: the sample, or an empty one sized to a stock preset')
  .option('-o, --out <path>', 'output file', 'label.json')
  .option('--stock <id>', 'start from a stock preset (see `openlabel stock`)')
  .action(async (opts, cmd) => {
    // The default output name must not silently clobber an existing label.json (an explicit
    // -o is the operator's deliberate choice).
    if (cmd.getOptionValueSource('out') === 'default' && existsSync(opts.out)) throw new Error(`${opts.out} already exists; choose another --out or remove it`);
    if (opts.stock) {
      const { getStock, documentFromStock } = await import('@openlabel/core');
      const stock = getStock(opts.stock);
      if (!stock) throw new Error(`Unknown stock '${opts.stock}'. Run \`openlabel stock\` for the list.`);
      await writeOut(opts.out, `${JSON.stringify(documentFromStock(stock, stock.label), null, 2)}\n`);
      return;
    }
    await writeOut(opts.out, `${JSON.stringify(sampleLabel(), null, 2)}\n`);
  });

program.command('symbologies')
  .description('List supported barcode symbologies')
  .action(() => {
    for (const s of SYMBOLOGIES) console.log(`${s.id.padEnd(20)} ${s.family.padEnd(8)} ${s.label}`);
  });

program.command('templates')
  .description('List built-in label templates, or write one with --out')
  .option('-o, --out <path>', 'write a template document')
  .option('-i, --id <id>', 'template id')
  .action(async (opts) => {
    if (opts.id && !opts.out) throw new Error('--id needs --out (without it, templates are only listed)');
    if (opts.out) {
      const { TEMPLATE_LIBRARY } = await import('@openlabel/core');
      const entry = TEMPLATE_LIBRARY.find((t) => t.id === (opts.id ?? 'address'));
      if (!entry) throw new Error(`Unknown template: ${opts.id}`);
      await writeOut(opts.out, `${JSON.stringify(entry.build(), null, 2)}\n`);
      return;
    }
    const { TEMPLATE_LIBRARY } = await import('@openlabel/core');
    for (const t of TEMPLATE_LIBRARY) console.log(`${t.id.padEnd(16)} ${t.name.padEnd(28)} ${t.description}`);
  });

program.command('gs1 <action>')
  .description('GS1 helpers: encode or parse application identifiers')
  .option('-a, --ai <kv...>', 'AI=value pairs for encode, e.g. -a 01=09501101530003 10=BATCH')
  .option('-d, --data <data>', 'GS1 data string for parse')
  .action(async (action, opts) => {
    const gs1 = await import('@openlabel/core');
    if (action === 'encode') {
      const values: Record<string, string> = {};
      for (const kv of opts.ai ?? []) { const i = kv.indexOf('='); if (i <= 0) throw new Error(`Invalid AI pair '${kv}': expected AI=value`); values[kv.slice(0, i)] = kv.slice(i + 1); }
      if (!Object.keys(values).length) throw new Error('encode needs at least one AI=value pair (-a 01=09501101530003)');
      console.log(gs1.encodeGS1(values).replace(/\x1d/g, '<FNC1>'));
    } else if (action === 'parse') {
      if (!opts.data) throw new Error('parse needs the GS1 data string (-d "(01095…)")');
      const parsed = gs1.parseGS1(opts.data);
      for (const [ai, value] of Object.entries(parsed)) console.log(`${ai}\t${value}`);
    } else if (action === 'gtin') {
      console.log(gs1.makeGtin(opts.data ?? ''));
    } else {
      throw new Error('action must be encode, parse or gtin');
    }
  });

program.command('info <file>')
  .description('Inspect a BarTender .btw file')
  .option('--strings', 'dump recovered strings')
  .action(async (file, opts) => {
    const data = await readFile(file);
    if (!isBTW(data)) throw new Error('Not a BTW file');
    const info = parseBTW(data);
    console.log(`Version:       ${info.metadata.Version ?? 'unknown'}`);
    console.log(`Format version:${info.metadata['Format Version'] ?? 'unknown'}`);
    console.log(`Preview:       ${info.preview.width}x${info.preview.height} px`);
    console.log(`Container:     ${info.container.length} bytes (${info.container.compressed ? 'zlib' : 'raw'})`);
    console.log(`Objects:       ${summarize(info).objects.join(', ')}`);
    if (opts.strings) {
      for (const s of scanStrings(info.container.data, 1)) console.log(`${s.offset.toString(16).padStart(8, '0')}  ${s.value}`);
    }
  });

program.command('extract <file>')
  .description('Extract BTW internals into a directory')
  .requiredOption('-o, --out <dir>', 'output directory')
  .action(async (file, opts) => {
    const data = await readFile(file);
    const info = parseBTW(data);
    await mkdir(opts.out, { recursive: true });
    await writeFile(`${opts.out}/header.txt`, info.header);
    await writeFile(`${opts.out}/preview.png`, info.preview.data);
    await writeFile(`${opts.out}/mask.png`, info.mask.data);
    await writeFile(`${opts.out}/container.bin`, info.container.data);
    await writeFile(`${opts.out}/strings.txt`, scanStrings(info.container.data, 1)
      .map((s) => `${s.offset.toString(16)}\t${s.value}`).join('\n'));
    await writeFile(`${opts.out}/blobs.txt`, scanBlobs(info.container.data)
      .map((b) => `${b.offset}\t${b.type}\t${b.length}`).join('\n'));
    console.log(`Extracted to ${opts.out}`);
  });

program.command('import <file>')
  .description('Import a .btw or BTXML script into an OpenLabel document')
  .requiredOption('-o, --out <path>', 'output document')
  .action(async (file, opts) => {
    const text = await readFile(file);
    let doc: LabelDocument;
    if (isBTW(text)) {
      doc = assertDocument(importBTW(parseBTW(text), basename(file).replace(/\.btw$/i, '')));
    } else if (file.toLowerCase().endsWith('.xml') || text.toString('utf8').trimStart().startsWith('<')) {
      const job = parseBTXML(text.toString('utf8'));
      doc = sampleLabel();
      doc.name = job.format ?? 'BTXML import';
      doc.data = { kind: 'inline', records: job.records };
      doc.metadata = { fidelity: 'approximate', importedFrom: 'BTXML', notes: ['Replace the sample objects with your label design.'] };
    } else throw new Error('Unsupported input: expected .btw or BTXML .xml');
    await writeOut(opts.out, `${JSON.stringify(doc, null, 2)}\n`);
  });

program.command('render <file>')
  .description('Render a label to svg, png, pdf, zpl, epl, tspl or tspl2')
  .requiredOption('-o, --out <path>', 'output file')
  .option('-f, --format <format>', 'override format from extension')
  .option('-d, --data <json>', 'record JSON file (object, or array for a batch)')
  .option('-r, --record <kv...>', 'record key=value pairs')
  .option('-a, --all', 'render every record from the document data source (PDF: one page each)')
  .option('--dpi <dpi>', 'output dpi (default 96 svg, 300 png/pdf, 203 printer languages)')
  .option('--side <side>', 'front | back for two-sided templates')
  .option('--locale <locale>', 'phrase-library locale')
  .option('--single', 'render one label cell, not the whole sheet')
  .option('--password <pw>', 'password for an encrypted document')
  .action(async (file, opts) => {
    const doc = await readDoc(file, opts.password);
    const fromName = basename(opts.out);
    const dotExt = fromName.includes('.') ? fromName.slice(fromName.lastIndexOf('.') + 1) : '';
    const ext = (opts.format ?? (dotExt || 'svg')).toLowerCase();
    const fmt = (({ jpeg: 'jpg', tif: 'tiff' } as Record<string, string>)[ext] ?? ext) as RenderFormat;
    oneOf('format', fmt, RENDER_FORMATS);
    if (opts.side !== undefined) oneOf('--side', opts.side, ['front', 'back']);
    if (opts.dpi !== undefined) positiveInt('--dpi', opts.dpi, 4800);
    const records = await recordsFrom(doc, opts);
    const dpi = opts.dpi ? Number(opts.dpi) : fmt === 'svg' ? 96 : ['png', 'pdf', 'jpg', 'bmp', 'tiff', 'pbm'].includes(fmt) ? 300 : 203;
    const { renderBatch } = await nodeCore();
    const result = await renderBatch(doc, fmt, records, { dpi, side: opts.side, single: opts.single, locale: opts.locale });
    await writeOut(opts.out, result);
  });

program.command('form <file>')
  .description('Show the data-entry form fields of a document')
  .option('--password <pw>', 'password for an encrypted document')
  .action(async (file, opts) => {
    const doc = await readDoc(file, opts.password);
    if (!doc.form) { console.error('This document has no form'); process.exitCode = 1; return; }
    console.log(`Form: ${doc.form.title ?? doc.name}`);
    for (const f of doc.form.fields) {
      console.log(`  ${f.name.padEnd(16)} ${f.type.padEnd(9)} ${f.required ? 'required ' : '         '}${f.label ?? ''}`);
    }
  });

program.command('data <file>')
  .description('Load and print the records bound to a document (CSV/JSON/XML/XLSX/SQLite/REST)')
  .option('--limit <n>', 'maximum records to print', '20')
  .option('--password <pw>', 'password for an encrypted document')
  .action(async (file, opts) => {
    const limit = positiveInt('--limit', opts.limit);
    const { recordsForDocument } = await nodeCore();
    const doc = await readDoc(file, opts.password);
    const records = await recordsForDocument(doc, { allowHosts: cliRestHosts() });
    console.log(`${records.length} record(s)`);
    for (const rec of records.slice(0, limit)) console.log(JSON.stringify(rec));
  });

program.command('print <file>')
  .description('Print a label via network printer, CUPS, or to a file')
  .option('-t, --transport <t>', 'tcp | cups | file', 'file')
  .option('-H, --host <host>', 'printer host for tcp')
  .option('-p, --port <port>', 'printer port for tcp', '9100')
  .option('--printer <name>', 'CUPS printer name')
  .option('-o, --out <path>', 'output path for file transport')
  .option('-f, --format <format>', 'zpl | epl | tspl | tspl2 | pdf | png', 'zpl')
  .option('-n, --copies <n>', 'copies', '1')
  .option('-r, --record <kv...>', 'record key=value pairs')
  .option('-d, --data <json>', 'record JSON file (object, or array for a batch)')
  .option('-a, --all', 'print every record from the document data source')
  .option('--dpi <dpi>', 'printer resolution in dpi', '203')
  .option('--failover <hosts...>', 'fallback network printers, host[:port]')
  .option('--password <pw>', 'password for an encrypted document')
  .action(async (file, opts) => {
    oneOf('--format', opts.format, PRINT_FORMATS);
    oneOf('--transport', opts.transport, TRANSPORTS);
    const port = positiveInt('--port', opts.port, 65535);
    const copies = positiveInt('--copies', opts.copies, 9999);
    const dpi = positiveInt('--dpi', opts.dpi, 4800);
    if (opts.transport === 'tcp' && !opts.host) throw new Error('--host is required for tcp');
    const doc = await readDoc(file, opts.password);
    const { printLabel } = await nodeCore();
    const failover = (opts.failover ?? []).map((h: string) => {
      const bracket = /^\[(.+)\](?::(\d+))?$/.exec(h.trim());
      if (bracket) return { transport: 'tcp' as const, host: bracket[1]!, port: bracket[2] ? positiveInt('--failover port', bracket[2], 65535) : 9100 };
      const parts = h.split(':');
      if (parts.length > 2) return { transport: 'tcp' as const, host: h.trim(), port: 9100 }; // bare IPv6, no port
      const host = (parts[0] ?? '').trim();
      if (!host) throw new Error(`--failover '${h}': host is required (use host, host:port, [ipv6] or [ipv6]:port)`);
      return { transport: 'tcp' as const, host, port: parts[1] ? positiveInt('--failover port', parts[1], 65535) : 9100 };
    });
    const job = await printLabel(doc, opts.format, {
      transport: opts.transport,
      host: opts.host,
      port,
      printer: opts.printer,
      path: opts.out,
      copies,
      dpi,
      records: await recordsFrom(doc, opts),
      // The failover list is the full ordered target list: the primary printer first, then the backups.
      failover: failover.length ? [{ transport: opts.transport, host: opts.host, port, name: opts.printer, path: opts.out }, ...failover] : undefined,
    });
    console.log(`Printed ${job.labels} label(s) via ${job.transport} → ${job.target ?? ''}`);
  });

program.command('encrypt <file>')
  .description('Encrypt a document with a password (AES-256-GCM)')
  .requiredOption('-o, --out <path>', 'output file')
  .option('--password <pw>', 'password (or OPENLABEL_PASSWORD)')
  .action(async (file, opts) => {
    const pw = opts.password ?? process.env.OPENLABEL_PASSWORD;
    if (!pw) throw new Error('A password is required');
    const { encryptDocument } = await nodeCore();
    const doc = await readDoc(file, pw);
    await writeOut(opts.out, encryptDocument(JSON.stringify(doc), pw));
  });

program.command('decrypt <file>')
  .description('Decrypt an encrypted document')
  .requiredOption('-o, --out <path>', 'output file')
  .option('--password <pw>', 'password (or OPENLABEL_PASSWORD)')
  .action(async (file, opts) => {
    const doc = await readDoc(file, opts.password);
    await writeOut(opts.out, `${JSON.stringify(doc, null, 2)}\n`);
  });

program.command('stock')
  .description('List label stock presets (rolls and sheets) usable with `new --stock`')
  .action(async () => {
    const { STOCK_PRESETS } = await import('@openlabel/core');
    for (const s of STOCK_PRESETS) console.log(`${s.id.padEnd(14)} ${s.group.padEnd(12)} ${s.label}`);
  });

program.command('printer-status <host>')
  .description('Check that a network printer is reachable and, for Zebra/ZPL printers, read its status')
  .option('-p, --port <port>', 'port', '9100')
  .option('--other', 'not a ZPL printer: only test the connection')
  .action(async (host, opts) => {
    const { probePrinter } = await nodeCore();
    const st = await probePrinter(host, Number(opts.port), opts.other ? 'other' : 'zpl');
    console.log(st.reachable ? `reachable (${st.latencyMs} ms)` : `UNREACHABLE: ${st.error}`);
    if (st.error && st.reachable) console.log(`note: ${st.error}`);
    if (st.zebra) console.log(st.zebra.ready ? 'status: ready' : `status: ${st.zebra.problems.join(', ')}`, `· labels waiting: ${st.zebra.labelsRemaining}`);
    process.exitCode = st.reachable && (st.zebra?.ready ?? true) ? 0 : 2;
  });

program.command('protect <file>')
  .description('Require a password to print this label (stored as a scrypt hash inside the document)')
  .requiredOption('--print-password <pw>', 'password operators must enter to print')
  .option('-o, --out <path>', 'output file (default: overwrite)')
  .option('--password <pw>', 'password for an encrypted document (or OPENLABEL_PASSWORD); the output stays encrypted')
  .action(async (file, opts) => {
    if (!opts.printPassword) throw new Error('A non-empty --print-password is required');
    const { hashPassword, encryptDocument } = await nodeCore();
    const encrypted = (await readFile(file, 'utf8')).startsWith(ENCRYPTED);
    const doc = await readDoc(file, opts.password);
    doc.security = { ...doc.security, printPassword: hashPassword(opts.printPassword) };
    // Never write an encrypted label back out in plain text.
    const json = `${JSON.stringify(doc, null, 2)}\n`;
    await writeOut(opts.out ?? file, encrypted ? encryptDocument(json, (opts.password ?? process.env.OPENLABEL_PASSWORD)!) : json);
  });

program.command('sync <url>')
  .description('Synchronise the document library with another OpenLabel server (last writer wins)')
  .option('-t, --token <token>', 'bearer token of the other server (or OPENLABEL_SYNC_TOKEN)')
  .option('-d, --direction <dir>', 'push | pull | both', 'both')
  .option('--data-dir <dir>', 'local data directory (default ~/.openlabel)')
  .action(async (url, opts) => {
    if (!['push', 'pull', 'both'].includes(opts.direction)) throw new Error('--direction must be push, pull or both');
    const { DocumentStore, syncDocuments } = await import('@openlabel/server');
    const { homedir } = await import('node:os');
    const { join } = await import('node:path');
    const store = new DocumentStore(opts.dataDir ?? process.env.OPENLABEL_DATA_DIR ?? join(homedir(), '.openlabel'));
    const r = await syncDocuments(store, url, opts.token ?? process.env.OPENLABEL_SYNC_TOKEN, opts.direction, 'cli-sync');
    console.log(`pushed ${r.pushed.length}, pulled ${r.pulled.length}, unchanged ${r.skipped}`);
    for (const e of r.errors) console.error(`error: ${e}`);
    process.exitCode = r.errors.length ? 1 : 0;
  });

// --- plugins: manage the plugins folder of a data directory (changes apply when the server restarts) ---
const plugin = program.command('plugin').description('Manage plugins (install, enable, disable, uninstall, check)');
const dataDirOf = async (d?: string) => d ?? process.env.OPENLABEL_DATA_DIR ?? (await import('node:path')).join((await import('node:os')).homedir(), '.openlabel');
async function pluginManager(dataDir?: string) {
  const { DocumentStore, PluginManager, OPENLABEL_VERSION } = await import('@openlabel/server');
  const { PLUGIN_API_VERSION } = await import('@openlabel/plugin-api');
  const dir = await dataDirOf(dataDir);
  // Not loaded (no code runs): the CLI only reads and changes files, like the Plugins dialog.
  const manager = new PluginManager(dir, { version: OPENLABEL_VERSION, apiVersion: PLUGIN_API_VERSION }, false);
  // The change has already been applied when audit runs: an audit failure must warn,
  // not report the (successful) mutation as failed.
  const audit = (action: string, detail: string) => {
    try { new DocumentStore(dir).auditLog().record({ user: 'cli', action, detail }); }
    catch (e) { console.error(`Warning: could not write the audit log (${e instanceof Error ? e.message : String(e)})`); }
  };
  return { manager, audit };
}
const restartNote = () => console.log('Restart the server (or use Restart in File → Plugins…) to apply.');

plugin.command('list')
  .description('List installed plugins with status, contributions and problems')
  .option('--data-dir <dir>', 'data directory (default ~/.openlabel)')
  .option('--json', 'machine-readable output')
  .action(async (opts) => {
    const { manager } = await pluginManager(opts.dataDir);
    const list = manager.list();
    if (opts.json) { console.log(JSON.stringify(list, null, 2)); return; }
    if (!list.length) { console.log('No plugins installed.'); return; }
    for (const p of list) {
      console.log(`${p.id} ${p.version}  ${p.status}${p.code.length ? `  [full access: ${p.code.join('+')} code]` : ''}  [${p.signature ?? 'unsigned'}${p.signer ? ` by ${p.signer}` : ''}${p.override ? ', allowed by admin' : ''}]`);
      if (p.blocked) console.log(`  ${p.blocked}`);
      if (p.contributes.length) console.log(`  adds ${p.contributes.join(', ')}`);
      for (const e of p.errors) console.log(`  error: ${e}`);
      for (const w of p.warnings) console.log(`  warning: ${w}`);
    }
  });

plugin.command('install <file>')
  .description('Install a .zip/.olplugin archive or a plugin.json (validated first)')
  .option('--data-dir <dir>', 'data directory (default ~/.openlabel)')
  .option('--replace', 'replace an installed plugin with the same id')
  .action(async (file, opts) => {
    const { manager, audit } = await pluginManager(opts.dataDir);
    let info;
    try {
      if (basename(file) === 'plugin.json') {
        // Installing the manifest alone would miss every sibling the plugin needs: bundle
        // its folder instead (the same bytes zipping it by hand would produce).
        const { zipSync } = await import('fflate');
        const { readdirSync, readFileSync: readSync, statSync } = await import('node:fs');
        const { join } = await import('node:path');
        const root = dirname(file);
        const entries: Record<string, Uint8Array> = {};
        const walk = (rel: string): void => {
          for (const name of readdirSync(join(root, rel))) {
            if (name === 'node_modules' || name === '.git') continue;
            const r = rel ? `${rel}/${name}` : name;
            const st = statSync(join(root, r));
            if (st.isDirectory()) walk(r);
            else if (st.isFile()) entries[r] = readSync(join(root, r));
          }
        };
        walk('');
        info = manager.install('plugin.zip', zipSync(entries), !!opts.replace);
      } else {
        info = manager.install(basename(file), new Uint8Array(await readFile(file)), !!opts.replace);
      }
    }
    catch (e) { if ((e as { code?: string }).code === 'PLUGIN_EXISTS') throw new Error(`${(e as Error).message} (use --replace to update it)`); throw e; }
    audit('plugin-installed', `${info.id} ${info.version}${opts.replace ? ' (replaced)' : ''}`);
    console.log(`Installed ${info.displayName} ${info.version} (${info.id})${info.code.length ? ` — runs ${info.code.join('+')} code with full access` : ''}`);
    for (const w of info.warnings) console.log(`warning: ${w}`);
    restartNote();
  });

for (const [name, enabled] of [['enable', true], ['disable', false]] as const) {
  plugin.command(`${name} <id>`)
    .description(`${enabled ? 'Enable' : 'Disable'} an installed plugin`)
    .option('--data-dir <dir>', 'data directory (default ~/.openlabel)')
    .action(async (id, opts) => {
      const { manager, audit } = await pluginManager(opts.dataDir);
      manager.setEnabled(id, enabled);
      audit(enabled ? 'plugin-enabled' : 'plugin-disabled', id);
      console.log(`${id} ${enabled ? 'enabled' : 'disabled'}.`);
      restartNote();
    });
}

plugin.command('uninstall <id>')
  .description('Remove an installed plugin (its settings and data folder are kept)')
  .option('--data-dir <dir>', 'data directory (default ~/.openlabel)')
  .action(async (id, opts) => {
    const { manager, audit } = await pluginManager(opts.dataDir);
    manager.uninstall(id);
    audit('plugin-uninstalled', id);
    console.log(`${id} removed.`);
    restartNote();
  });

plugin.command('keygen')
  .description('Create an Ed25519 key pair for signing plugins (<name>.key stays private; trust <name>.pub on servers)')
  .option('--out <name>', 'file name prefix', 'openlabel-plugin-signing')
  .action(async (opts) => {
    const { generateSigningKey } = await import('@openlabel/server');
    const { writeFileSync, lstatSync } = await import('node:fs');
    const k = generateSigningKey();
    for (const suffix of ['key', 'pub'] as const) {
      let st: ReturnType<typeof lstatSync> | undefined;
      try { st = lstatSync(`${opts.out}.${suffix}`); } catch { /* absent */ }
      if (st) {
        if (st.isSymbolicLink()) throw new Error(`${opts.out}.${suffix} is a symlink; refusing to write through it`);
        throw new Error(`${opts.out}.${suffix} already exists; pick another --out`);
      }
    }
    // Write both via temp files + rename, so a failure cannot strand an orphan .key
    // (which would make every retry with this --out refuse).
    const keyTmp = `${opts.out}.key.tmp-${process.pid}`;
    const pubTmp = `${opts.out}.pub.tmp-${process.pid}`;
    const { renameSync, rmSync } = await import('node:fs');
    try {
      writeFileSync(keyTmp, k.privateKey, { mode: 0o600, flag: 'wx' });
      writeFileSync(pubTmp, k.publicKey, { flag: 'wx' });
      renameSync(pubTmp, `${opts.out}.pub`);
      renameSync(keyTmp, `${opts.out}.key`);
    } catch (e) {
      try { rmSync(`${opts.out}.pub`, { force: true }); } catch { /* never published */ }
      try { rmSync(keyTmp, { force: true }); } catch { /* ignore */ }
      try { rmSync(pubTmp, { force: true }); } catch { /* ignore */ }
      throw e;
    }
    console.log(`Key ${k.keyId}: private key ${opts.out}.key (keep it secret), public key ${opts.out}.pub`);
    console.log(`Trust it on a server: File → Plugins… → Policy → Trust key, or: openlabel plugin policy --trust ${opts.out}.pub --name "<name>"`);
  });

plugin.command('sign <dir>')
  .description('Sign a plugin folder (writes openlabel-signature.json; sign after the last change, then zip the folder)')
  .requiredOption('--key <file>', 'Ed25519 private key (PEM) from `openlabel plugin keygen`')
  .action(async (dir, opts) => {
    const { signatureHash, signPluginHash, SIGNATURE_FILE } = await import('@openlabel/server');
    const { validateManifest } = await import('@openlabel/plugin-api');
    const { readFileSync, writeFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const r = validateManifest(JSON.parse(readFileSync(join(dir, 'plugin.json'), 'utf8')));
    if (!r.manifest) throw new Error(`plugin.json is invalid: ${r.errors.join('; ')}`);
    const sha = signatureHash(dir);
    const sig = signPluginHash(r.manifest.id, r.manifest.version, sha, readFileSync(opts.key, 'utf8'));
    writeFileSync(join(dir, SIGNATURE_FILE), JSON.stringify(sig, null, 2));
    console.log(`Signed ${r.manifest.id} ${r.manifest.version} (sha256 ${sha.slice(0, 16)}…) with key ${sig.keyId}`);
  });

const onOff = (v: string | undefined, name: string): boolean | undefined => {
  if (v === undefined) return undefined;
  if (v !== 'on' && v !== 'off') throw new Error(`${name} takes on or off`);
  return v === 'on';
};
plugin.command('policy')
  .description('Show or change the plugin policy (approved list, signed-only mode, trusted keys, overrides); applies at the next restart')
  .option('--data-dir <dir>', 'data directory (default ~/.openlabel)')
  .option('--require-signed <on|off>', 'run signed plugins only')
  .option('--allow-unapproved <on|off>', 'allow installing plugins outside the approved list')
  .option('--approve <ids...>', 'add plugin ids to the approved list')
  .option('--unapprove <ids...>', 'remove plugin ids from the approved list')
  .option('--trust <pubkey>', 'trust a public key file (PEM); needs --name')
  .option('--name <name>', 'name for --trust')
  .option('--untrust <keyId>', 'stop trusting a key')
  .option('--allow <id>', 'allow the installed build of a plugin to run without a trusted signature')
  .option('--disallow <id>', 'remove such an override')
  .action(async (opts) => {
    const { manager, audit } = await pluginManager(opts.dataDir);
    const pol = manager.policy;
    const { readFileSync } = await import('node:fs');
    const cur = pol.get();
    let approved = cur.approved;
    if (opts.approve) approved = [...new Set([...approved, ...opts.approve])];
    if (opts.unapprove) approved = approved.filter((x: string) => !opts.unapprove.includes(x));
    const patch = { approved, requireSigned: onOff(opts.requireSigned, '--require-signed'), allowUnapproved: onOff(opts.allowUnapproved, '--allow-unapproved') };
    const changed = opts.approve || opts.unapprove || patch.requireSigned !== undefined || patch.allowUnapproved !== undefined;
    // Validate everything (trust file readable, override targets installed) BEFORE applying
    // anything: a failed command must leave the policy untouched, not half-applied.
    const trustText = opts.trust ? readFileSync(String(opts.trust), 'utf8') : undefined;
    if (opts.trust && !opts.name) throw new Error('--trust needs --name');
    const overrideTargets: { id: string; allow: boolean; hash: string | undefined }[] = [];
    for (const [id, allow] of [[opts.allow, true], [opts.disallow, false]] as const) {
      if (!id) continue;
      if (!manager.installedManifest(id)) throw new Error(`Plugin not installed: ${id}`);
      const hash = manager.installedHash(id!);
      if (allow && !hash) throw new Error(`Plugin ${id} could not be hashed`);
      overrideTargets.push({ id: id!, allow, hash });
    }
    if (opts.untrust && !cur.trustedKeys.some((k) => k.id === opts.untrust)) throw new Error(`No trusted key with id ${opts.untrust}`);
    // Trust/untrust apply FIRST: addKey validates the PEM and duplicates before writing
    // anything, so a bad key cannot leave a half-applied policy-switch behind.
    if (opts.trust) {
      const k = pol.addKey(opts.name!, trustText!);
      audit('plugin-key-trusted', `${k.id} (${k.name})`);
    }
    if (opts.untrust) { pol.removeKey(opts.untrust); audit('plugin-key-removed', opts.untrust); }
    if (changed) { pol.update(patch); audit('plugin-policy', JSON.stringify({ ...patch, approved: approved.join(',') })); }
    for (const { id, allow, hash } of overrideTargets) {
      pol.setOverride(id, hash, allow, 'cli');
      audit(allow ? 'plugin-override-allowed' : 'plugin-override-removed', id);
    }
    const p = pol.get();
    console.log(`Signed plugins only: ${p.requireSigned ? 'on' : 'off'}`);
    console.log(`Install outside the approved list: ${p.allowUnapproved ? 'allowed' : 'refused'}`);
    console.log(`Approved: ${p.approved.join(', ') || '(none)'}`);
    console.log(`Trusted keys: ${p.trustedKeys.map((k) => `${k.name} [${k.id}]`).join(', ') || '(none)'}`);
    console.log(`Overrides: ${p.overrides.map((o) => `${o.id} @${o.sha256.slice(0, 12)}`).join(', ') || '(none)'}`);
    if (opts.trust || opts.untrust || opts.allow || opts.disallow || changed) restartNote();
  });

plugin.command('doctor [target]')
  .description('Check a plugin folder (default: current folder) or an installed plugin id; runs its code unless --no-run')
  .option('--data-dir <dir>', 'data directory, to check an installed plugin by id')
  .option('--no-run', 'only check files; do not activate the code')
  .action(async (target, opts) => {
    const { doctorPlugin, OPENLABEL_VERSION } = await import('@openlabel/server');
    const { PLUGIN_API_VERSION, isPluginId } = await import('@openlabel/plugin-api');
    const { existsSync } = await import('node:fs');
    const { join, resolve } = await import('node:path');
    let dir = resolve(target ?? '.');
    if (target && isPluginId(target) && !existsSync(join(dir, 'plugin.json'))) dir = join(await dataDirOf(opts.dataDir), 'plugins', target);
    const r = await doctorPlugin(dir, { version: OPENLABEL_VERSION, apiVersion: PLUGIN_API_VERSION }, { run: opts.run !== false });
    console.log(`${r.id ?? dir}${r.version ? ` ${r.version}` : ''}`);
    for (const n of r.notes) console.log(`  ok: ${n}`);
    for (const w of r.warnings) console.log(`  warning: ${w}`);
    for (const e of r.errors) console.log(`  error: ${e}`);
    console.log(r.errors.length ? `${r.errors.length} problem(s) found.` : r.warnings.length ? 'No errors (see warnings).' : 'No problems found.');
    process.exitCode = r.errors.length ? 1 : 0;
  });

// --- user administration (recovery path when locked out of the web UI) -----------------
// Operates directly on <data-dir>/users.json; the running server picks changes up on the
// next request (sessions are re-checked per request), except a brand-new admin seed.
const loadUserStore = async (dataDir?: string, seed = true) => {
  const { UserStore } = await import('@openlabel/server');
  const { homedir } = await import('node:os');
  const { join } = await import('node:path');
  return new UserStore(dataDir ?? process.env.OPENLABEL_DATA_DIR ?? join(homedir(), '.openlabel'), {
    seed,
    adminPassword: process.env.OPENLABEL_ADMIN_PASSWORD,
    onAdminCreated: (username, temporaryPassword) => {
      console.log(`Created administrator "${username}" with temporary password: ${temporaryPassword} (sign in and change it immediately)`);
    },
  });
};
const userIdByName = (store: Awaited<ReturnType<typeof loadUserStore>>, username: string): string => {
  const u = store.list().find((x) => x.username === username.trim().toLowerCase());
  if (!u) throw new Error(`No such user: ${username}`);
  return u.id;
};
const cliPassword = async (opts: { password?: string; generate?: boolean }): Promise<string> => {
  if (opts.generate && opts.password) throw new Error('--generate and --password cannot be used together');
  if (opts.generate) {
    const { generateTemporaryPassword } = await import('@openlabel/server');
    const pw = generateTemporaryPassword();
    console.log(`Generated password: ${pw}`);
    return pw;
  }
  const pw = opts.password ?? process.env.OPENLABEL_USER_PASSWORD;
  if (!pw) throw new Error('Provide --password, set OPENLABEL_USER_PASSWORD, or pass --generate (a command-line password is visible in shell history)');
  return pw;
};

const userCmd = program.command('user').description('Manage OpenLabel user accounts (sign-in users, roles and feature switches)');
userCmd.command('list')
  .description('List users with roles, status and features')
  .option('--data-dir <dir>', 'data directory (default ~/.openlabel)')
  .action(async (opts) => {
    const store = await loadUserStore(opts.dataDir, false);
    for (const u of store.list()) {
      const feats = Object.entries(u.features).filter(([, on]) => on).map(([k]) => k).join(',') || '(none)';
      console.log(`${u.username}\t${u.role}\t${u.status}${u.mustChangePassword ? '\tmust-change-password' : ''}\tfeatures: ${feats}`);
    }
  });
userCmd.command('create')
  .description('Create a user')
  .argument('<username>')
  .option('--data-dir <dir>', 'data directory (default ~/.openlabel)')
  .option('--password <password>', 'password (or set OPENLABEL_USER_PASSWORD)')
  .option('--generate', 'generate and print a temporary password')
  .option('--role <role>', 'viewer | operator | designer | admin', 'viewer')
  .option('--features <list>', 'comma list of features to enable, e.g. plugins,printing (default: all but plugins)')
  .action(async (username, opts) => {
    const { FEATURE_KEYS, validateUsername } = await import('@openlabel/server');
    // Validate everything before generating/printing a password: a rejected create must
    // not reveal one.
    validateUsername(username);
    oneOf('--role', opts.role, ['viewer', 'operator', 'designer', 'admin']);
    const store = await loadUserStore(opts.dataDir);
    const features: Record<string, boolean> = {};
    if (opts.features !== undefined) {
      for (const k of FEATURE_KEYS) features[k] = false;
      for (const name of String(opts.features).split(',').map((s: string) => s.trim()).filter(Boolean)) {
        if (!(FEATURE_KEYS as readonly string[]).includes(name)) throw new Error(`Unknown feature '${name}' (use ${FEATURE_KEYS.join(', ')})`);
        features[name] = true;
      }
    }
    const u = store.createUser({ username, password: await cliPassword(opts), role: opts.role, features });
    console.log(`Created ${u.username} (${u.role}, ${u.status})`);
  });
userCmd.command('reset-password')
  .description('Set a temporary password (user must change it at next sign-in; all their sessions end)')
  .argument('<username>')
  .option('--data-dir <dir>', 'data directory (default ~/.openlabel)')
  .option('--password <password>', 'password (or set OPENLABEL_USER_PASSWORD)')
  .option('--generate', 'generate and print a temporary password')
  .action(async (username, opts) => {
    const store = await loadUserStore(opts.dataDir, false);
    const id = userIdByName(store, username);
    store.resetPassword(id, await cliPassword(opts));
    console.log(`Temporary password set for ${username}`);
  });
for (const verb of ['enable', 'disable'] as const) {
  userCmd.command(verb)
    .description(`${verb === 'enable' ? 'Activate' : 'Disable'} a user (disabling ends their sessions)`)
    .argument('<username>')
    .option('--data-dir <dir>', 'data directory (default ~/.openlabel)')
    .action(async (username, opts) => {
      const store = await loadUserStore(opts.dataDir, false);
      store.updateUser(userIdByName(store, username), { status: verb === 'enable' ? 'active' : 'disabled' });
      console.log(`${username} ${verb === 'enable' ? 'enabled' : 'disabled'}`);
    });
}
userCmd.command('features')
  .description('Turn features on/off, e.g.: openlabel user features sam plugins=on printing=off')
  .argument('<username>')
  .argument('<settings...>', 'feature=on|off pairs')
  .option('--data-dir <dir>', 'data directory (default ~/.openlabel)')
  .action(async (username: string, settings: string[], opts) => {
    const { FEATURE_KEYS } = await import('@openlabel/server');
    const store = await loadUserStore(opts.dataDir, false);
    const id = userIdByName(store, username);
    const current = store.list().find((u) => u.id === id)!;
    const features: Record<string, boolean> = { ...current.features };
    for (const s of settings) {
      const [k, v] = s.split('=');
      if (!k || !(FEATURE_KEYS as readonly string[]).includes(k) || (v !== 'on' && v !== 'off')) throw new Error(`Expected feature=on|off with feature one of ${FEATURE_KEYS.join(', ')} (got '${s}')`);
      features[k] = v === 'on';
    }
    store.updateUser(id, { features });
    console.log(`${username}: ${Object.entries(features).map(([k, on]) => `${k}=${on ? 'on' : 'off'}`).join(' ')}`);
  });
userCmd.command('delete')
  .description('Delete a user')
  .argument('<username>')
  .option('--data-dir <dir>', 'data directory (default ~/.openlabel)')
  .action(async (username, opts) => {
    const store = await loadUserStore(opts.dataDir, false);
    store.deleteUser(userIdByName(store, username));
    console.log(`Deleted ${username}`);
  });

program.command('serve')
  .description('Run the headless REST server and web designer')
  .option('-p, --port <port>', 'port', process.env.PORT ?? '3000')
  .option('-H, --host <host>', 'bind address (0.0.0.0 serves remote sign-in with accounts on; with OPENLABEL_AUTH=off remote clients are refused)', process.env.HOST ?? '127.0.0.1')
  .option('--data-dir <dir>', 'documents, counters and print-to-file output (default ~/.openlabel)')
  .option('--safe-mode', 'start without loading any plugins (or set OPENLABEL_PLUGINS=off)')
  .option('--log-level <level>', 'error | warn | info | debug | trace (default debug, or OPENLABEL_LOG_LEVEL); written to <data-dir>/logs/openlabel.log')
  .option('--log-console <mode>', 'pretty | json | off (default pretty, or OPENLABEL_LOG_CONSOLE)')
  .action(async (opts) => {
    // Validate bind settings BEFORE startServer (which seeds the first admin and creates
    // the data dir): bad values must fail cleanly with no side effects. An empty host/port
    // would otherwise silently bind all interfaces / a random port.
    const port = String(opts.port) === '0' ? 0 : positiveInt('--port', String(opts.port), 65535); // 0 = ephemeral (probes/scripts); desktop uses its own path
    const host = typeof opts.host === 'string' ? opts.host.trim() : '';
    if (!host) throw new Error('--host must not be empty');
    const { startServer, LOG_LEVELS } = await import('@openlabel/server');
    if (opts.logLevel && !(LOG_LEVELS as readonly string[]).includes(opts.logLevel)) throw new Error(`--log-level must be one of ${LOG_LEVELS.join(', ')}`);
    if (opts.logConsole && !['pretty', 'json', 'off'].includes(opts.logConsole)) throw new Error('--log-console must be pretty, json or off');
    const { url } = await startServer({ port, host, dataDir: opts.dataDir, safeMode: !!opts.safeMode, logLevel: opts.logLevel, logConsole: opts.logConsole });
    console.log(`OpenLabel listening on ${url}`);
  });

program.command('desktop')
  .description('Start the designer locally and open it in an app window (system Chrome/Edge/Chromium, or the default browser)')
  .option('--data-dir <dir>', 'data directory (default ~/.openlabel)')
  .option('--safe-mode', 'start without loading any plugins')
  .action(async (opts) => {
    const { startServer } = await import('@openlabel/server');
    // The single-user desktop shell stays sign-in-free on loopback; served deployments use accounts.
    const { url } = await startServer({ port: 0, host: '127.0.0.1', dataDir: opts.dataDir, safeMode: !!opts.safeMode, auth: false });
    const { openAppWindow } = await import('./desktop.js');
    console.log(`OpenLabel running at ${url} — close this terminal or press Ctrl+C to quit`);
    const child = openAppWindow(url);
    child?.on('exit', () => { if (process.env.OPENLABEL_EXIT_WITH_WINDOW) process.exit(0); });
  });

program.parseAsync().catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : e);
  process.exitCode = 1;
});
