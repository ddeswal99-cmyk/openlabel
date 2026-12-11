/** Minimal, dependency-free BTXML print-script reader (XMLScript 2.0). */

import type { DataSource } from '@openlabel/core';
import { DOMParser as XmlDomParser } from '@xmldom/xmldom';

export interface BtxmlJob {
  version: string;
  id?: string;
  command?: string;
  format?: string;
  records: Record<string, string>[];
  copies: number;
  printer?: string;
  printToFile?: string;
}

const children = (el: Element): Element[] => Array.from(el.children) as Element[];
const text = (el: Element, tag: string): string | undefined =>
  children(el).find((c) => c.tagName.toLowerCase() === tag.toLowerCase())?.textContent?.trim() || undefined;

function parse(xml: string): Document {
  const Native = (globalThis as { DOMParser?: typeof DOMParser }).DOMParser;
  if (Native) {
    const doc = new Native().parseFromString(xml, 'application/xml');
    const err = doc.getElementsByTagName('parsererror')[0];
    if (err) throw new Error(`Invalid BTXML: ${err.textContent}`);
    return doc;
  }
  let fatal: string | undefined;
  const parser = new XmlDomParser({
    onError: (level: string, msg: string) => {
      if (level !== 'warning') fatal ??= msg;
    },
  } as never);
  const parsed = parser.parseFromString(xml, 'application/xml');
  if (fatal) throw new Error(`Invalid BTXML: ${fatal}`);
  return parsed as unknown as Document;
}

const setField = (rec: Record<string, string>, key: string, value: string): void => {
  if (key === '__proto__') Object.defineProperty(rec, key, { value, enumerable: true, writable: true, configurable: true });
  else rec[key] = value;
};
const dedupeField = (rec: Record<string, string>, key: string, value: string): void => {
  let name = key;
  for (let n = 2; Object.prototype.hasOwnProperty.call(rec, name); n++) name = `${key}_${n}`;
  setField(rec, name, value);
};

export function parseBTXML(xml: string): BtxmlJob {
  const doc = parse(xml);
  const root = doc.documentElement;
  if (!root || root.tagName.toLowerCase() !== 'xmlscript') throw new Error(`Not a BTXML file: root element is <${root?.tagName ?? '?'}>, expected <XMLScript>`);
  const job: BtxmlJob = {
    version: root.getAttribute('Version') ?? '2.0',
    id: root.getAttribute('ID') ?? undefined,
    records: [{}],
    copies: 1,
  };
  const command = children(root).find((c) => c.tagName.toLowerCase() === 'command');
  if (!command) throw new Error('Not a BTXML file: missing <Command>');
  job.command = command.getAttribute('Name') ?? undefined;
  const print = children(command).find((c) => c.tagName.toLowerCase() === 'print');
  if (!print) return job;
  job.format = text(print, 'Format');

  const named: Record<string, string> = {};
  for (const el of children(print).filter((c) => c.tagName.toLowerCase() === 'namedsubstring')) {
    const name = el.getAttribute('Name') ?? '';
    if (name) dedupeField(named, name, text(el, 'Value') ?? el.textContent?.trim() ?? '');
  }
  const recordSet = children(print).find((c) => c.tagName.toLowerCase() === 'recordset');
  if (recordSet) {
    const rows = children(recordSet).filter((c) => c.tagName.toLowerCase() === 'record');
    if (rows.length > 100_001) throw new Error(`BTXML has too many records (${rows.length}; at most 100001)`);
    job.records = rows.length
      ? rows.map((row) => {
        const rec: Record<string, string> = {};
        for (const f of children(row)) dedupeField(rec, f.tagName, f.textContent?.trim() ?? '');
        return { ...named, ...rec };
      })
      : [{ ...named }];
  } else if (Object.keys(named).length) {
    job.records = [named];
  }

  const setup = children(print).find((c) => c.tagName.toLowerCase() === 'printsetup');
  if (setup) {
    const copies = Number(text(setup, 'IdenticalCopiesOfLabel') ?? 1);
    job.copies = Number.isInteger(copies) && copies >= 1 ? Math.min(copies, 9999) : 1;
    job.printer = text(setup, 'Printer');
    const file = text(setup, 'PrintToFileName');
    if (text(setup, 'PrintToFile')?.toLowerCase() === 'true' && file) job.printToFile = file;
  }
  return job;
}

export function btxmlToDataSource(job: BtxmlJob): DataSource {
  return { kind: 'inline', records: job.records };
}
