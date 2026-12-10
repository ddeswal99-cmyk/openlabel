/**
 * Dependency resolution (Jenkins-style): decides which enabled plugins can load and in what
 * order. Deterministic: ties are broken by plugin id so every host loads the same set the
 * same way. Problems disable the affected plugin (and, transitively, its dependents) with a
 * reason; they never stop the others from loading.
 */
import { compatibilityErrors, type HostInfo, type PluginManifest } from './manifest.js';
import { satisfies } from './semver.js';

export interface Resolution {
  /** Load order: every plugin appears after all of its (present) dependencies. */
  order: string[];
  disabled: { id: string; reasons: string[] }[];
}

export function resolveLoadOrder(manifests: PluginManifest[], host: HostInfo): Resolution {
  const reasons = new Map<string, string[]>();
  const fail = (id: string, why: string) => { const r = reasons.get(id) ?? []; if (!r.includes(why)) r.push(why); reasons.set(id, r); };

  const byId = new Map<string, PluginManifest>();
  const dupes = new Set<string>();
  for (const m of manifests) (byId.has(m.id) ? dupes.add(m.id) : byId.set(m.id, m));
  for (const id of dupes) fail(id, 'installed more than once');

  for (const m of byId.values()) for (const e of compatibilityErrors(m, host)) fail(m.id, e);

  // Required/optional edges with version checks.
  const deps = new Map<string, string[]>();
  for (const m of byId.values()) {
    const list: string[] = [];
    for (const [raw, range] of Object.entries(m.dependencies ?? {})) {
      const optional = raw.endsWith('?');
      const id = optional ? raw.slice(0, -1) : raw;
      const dep = byId.get(id);
      if (!dep) { if (!optional) fail(m.id, `requires plugin ${id} ${range}, which is not installed or not enabled`); continue; }
      if (!satisfies(dep.version, range)) { fail(m.id, `requires ${id} ${range}, but ${dep.version} is installed`); continue; }
      // The same dependency may be listed twice (required and optional): one edge only,
      // or Kahn's in-degree below would never reach zero and the plugin would vanish.
      if (!list.includes(id)) list.push(id);
    }
    deps.set(m.id, list);
  }

  // Cycles: every plugin on a cycle is disabled (load order would be undefined).
  const state = new Map<string, 1 | 2>();
  const stack: string[] = [];
  const visit = (id: string) => {
    state.set(id, 1);
    stack.push(id);
    for (const d of deps.get(id) ?? []) {
      if (state.get(d) === 1) {
        const cycle = stack.slice(stack.indexOf(d));
        for (const c of cycle) fail(c, `dependency cycle: ${[...cycle, d].join(' → ')}`);
      } else if (!state.has(d)) visit(d);
    }
    stack.pop();
    state.set(id, 2);
  };
  for (const id of [...byId.keys()].sort()) if (!state.has(id)) visit(id);

  // Cascade: a plugin whose (present) dependency is disabled cannot load either.
  let changed = true;
  while (changed) {
    changed = false;
    for (const [id, list] of deps) {
      if (reasons.has(id)) continue;
      const bad = list.find((d) => reasons.has(d));
      if (bad) { fail(id, `depends on ${bad}, which cannot load`); changed = true; }
    }
  }

  // Kahn's algorithm over the healthy set, smallest id first.
  const healthy = [...byId.keys()].filter((id) => !reasons.has(id));
  const indeg = new Map(healthy.map((id) => [id, (deps.get(id) ?? []).length]));
  const order: string[] = [];
  const ready = healthy.filter((id) => indeg.get(id) === 0).sort();
  while (ready.length) {
    const id = ready.shift()!;
    order.push(id);
    for (const other of healthy) {
      if ((deps.get(other) ?? []).includes(id)) {
        const n = indeg.get(other)! - 1;
        indeg.set(other, n);
        if (n === 0) { ready.push(other); ready.sort(); }
      }
    }
  }
  const disabled = [...reasons].map(([id, r]) => ({ id, reasons: r })).sort((a, b) => (a.id < b.id ? -1 : 1));
  return { order, disabled };
}
