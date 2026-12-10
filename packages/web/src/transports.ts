/**
 * Browser print transports contributed by plugins (the QZ Tray plugin is the first).
 * The Print dialog and operator forms list transports from the server's contributions,
 * load a plugin's browser code on demand when one is picked, and hand the registered
 * handler a job whose byte builders are the designer's own exporters.
 */
import { getPrintTransport, registeredTransports, type Bitmap1, type PrintTransportDef, type TransportRender } from '@openlabel/core';
import { buildPdfBytes, buildPngBytes, buildPrinterBytes, type PrinterLanguageFormat } from './io';
import { loadPluginContributions, useStore } from './store';

/** A saved print configuration from before QZ became a plugin. */
const LEGACY_QZ_ID = 'openlabel.qz-tray:qz';
export const normalizeTransportId = (id: string): string => (id === 'qz' ? LEGACY_QZ_ID : id);
export const isPluginTransportId = (id: string): boolean => id.includes(':');

export interface AvailableTransport { id: string; label: string; pluginId: string }

/** Declared (contributions) plus already-registered transports, de-duplicated by id. */
export function availableTransports(): AvailableTransport[] {
  const byId = new Map<string, AvailableTransport>();
  for (const t of useStore.getState().plugins.printTransports ?? []) byId.set(t.id, { id: t.id, label: t.label, pluginId: t.pluginId });
  for (const t of registeredTransports()) if (!byId.has(t.id)) byId.set(t.id, { id: t.id, label: t.label, pluginId: t.pluginId });
  return [...byId.values()];
}

/** Byte builders for one print job (one shared bitmap cache across its records). */
export function transportRender(): TransportRender {
  const cache = new Map<string, Bitmap1>();
  return {
    printerBytes: (doc, format, record, records, dpi, copies) => buildPrinterBytes(doc, format as PrinterLanguageFormat, record, records, dpi, copies, cache),
    pdfBytes: (doc, record, records, dpi) => buildPdfBytes(doc, record, records, dpi),
    pngBytes: (doc, record, records, dpi) => buildPngBytes(doc, record, records, dpi),
  };
}

/** The registered handler for a transport id, loading its plugin's code first if needed. */
export async function ensureTransport(id: string): Promise<PrintTransportDef | undefined> {
  const wanted = normalizeTransportId(id);
  const direct = getPrintTransport(wanted);
  if (direct) return direct;
  const pluginId = wanted.split(':')[0];
  if (!pluginId) return undefined;
  await loadPluginContributions().catch(() => undefined);
  // The awaitable runtime loader (pluginHooks.loadPlugin is fire-and-forget for tool clicks).
  const { loadPlugin } = await import('./plugins');
  await loadPlugin(pluginId);
  return getPrintTransport(wanted);
}

/** The first available transport offering a serial-scale bridge, loaded if necessary. */
export async function firstScaleTransport(): Promise<{ label: string; readScale: NonNullable<PrintTransportDef['readScale']> } | undefined> {
  if (!availableTransports().length) await loadPluginContributions().catch(() => undefined);
  for (const t of availableTransports()) {
    const def = await ensureTransport(t.id);
    if (def?.readScale) return { label: def.label, readScale: def.readScale };
  }
  return undefined;
}
