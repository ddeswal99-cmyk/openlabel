/**
 * Small always-loaded plugin helpers. The plugin runtime itself (`plugins.ts`: host, loader)
 * is a separate chunk, fetched only when the server has plugins with core contributions.
 */
import { useEffect, useState } from 'preact/hooks';
import { onRegistryChange, registryVersion } from '@openlabel/core';
import type { DeclarativeContributions } from '@openlabel/plugin-api';
import { useStore } from './store';

/** Re-render on registry changes (a plugin's code arrived or went): returns the registry version. */
export function useRegistryVersion(): number {
  const [v, setV] = useState(registryVersion());
  useEffect(() => {
    const d = onRegistryChange(() => setV(registryVersion()));
    setV(registryVersion());
    return () => d.dispose();
  }, []);
  return v;
}

const runtime = () => import('./plugins');

const fail = (what: string) => (e: unknown) => {
  useStore.getState().toast(`${what} failed to load (${e instanceof Error ? e.message : String(e)}) — reload the page to retry.`, 'error');
};

/** Start the plugin runtime when the server contributes object types, symbols, GS1 AIs or core code. */
export function startPluginRuntime(c: DeclarativeContributions): void {
  if (c.objectTypes.length || c.symbols.length || c.gs1Ais.length || c.coreModules.length) {
    void runtime().then((m) => m.initPluginRuntime(c)).catch(fail('The plugin runtime'));
  }
}

/** Load one plugin's core code now (e.g. its tool was picked). */
export function loadPlugin(id: string): void { void runtime().then((m) => m.loadPlugin(id)).catch(fail('The plugin runtime')); }
