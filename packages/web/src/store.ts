import { create } from 'zustand';
import {
  assertDocument, newId, sampleLabel, syncRequires, TEMPLATE_LIBRARY,
  toMm, type LabelDocument, type LabelObject, type Side,
} from '@openlabel/core';
import { emptyContributions, type DeclarativeContributions } from '@openlabel/plugin-api';

export interface Toast { id: number; kind: 'info' | 'success' | 'error'; text: string }
export type Tab = 'design' | 'data' | 'layers';

interface HistoryEntry { doc: LabelDocument; key?: string; at: number }

interface State {
  doc: LabelDocument;
  selected: string[];
  zoom: number;
  grid: number;
  snap: boolean;
  showGrid: boolean;
  side: Side;
  theme: 'light' | 'dark';
  tab: Tab;
  records: Record<string, unknown>[];
  activeRecord: number;
  history: HistoryEntry[];
  future: HistoryEntry[];
  dirty: boolean;
  toasts: Toast[];
  dialog: null | 'print' | 'library' | 'export' | 'wizard' | 'help' | 'plugins';
  /** Declarative plugin content loaded by the server at its last start (stock, templates, phrases, themes). */
  plugins: DeclarativeContributions;
  /** Qualified id of the plugin theme in use, or null for the built-in light/dark theme. */
  pluginTheme: string | null;
  lang: string;
  /** Server revision the open document was loaded from / last saved as (for conflict detection). */
  remote: { id: string; rev: number } | null;
  /** Set when another editor saved a newer revision of the open document. */
  staleRev: number | null;
  clipboard: LabelObject[];
  /** Object whose properties are open in the floating editor window (double-click / context menu). */
  editorFor: string | null;
  /** Snapshot taken when a drag/resize starts; committed as one undo step. */
  txn: LabelDocument | null;

  setDoc: (doc: LabelDocument, key?: string) => void;
  patchDoc: (patch: Partial<LabelDocument>, key?: string) => void;
  patchPage: (patch: Partial<LabelDocument['page']>, key?: string) => void;
  addObject: (obj: LabelObject) => void;
  updateObject: (id: string, patch: Partial<LabelObject>, key?: string) => void;
  updateObjects: (patches: Record<string, Partial<LabelObject>>, key?: string) => void;
  removeSelected: () => void;
  duplicateSelected: () => void;
  copy: () => void;
  paste: () => void;
  reorder: (id: string, dir: 'up' | 'down' | 'top' | 'bottom') => void;
  align: (how: 'left' | 'hcenter' | 'right' | 'top' | 'vcenter' | 'bottom') => void;
  begin: () => void;
  commit: () => void;
  select: (ids: string[] | string | null, additive?: boolean) => void;
  undo: () => void;
  redo: () => void;
  set: (patch: Partial<Pick<State, 'zoom' | 'grid' | 'snap' | 'showGrid' | 'side' | 'theme' | 'tab' | 'dialog' | 'lang' | 'remote' | 'staleRev' | 'editorFor' | 'pluginTheme' | 'plugins'>>) => void;
  setRecords: (records: Record<string, unknown>[]) => void;
  setActiveRecord: (i: number) => void;
  patchRecord: (values: Record<string, unknown>) => void;
  toast: (text: string, kind?: Toast['kind']) => void;
  dismiss: (id: number) => void;
  newDocument: () => void;
  loadTemplate: (id: string) => void;
  openDocument: (doc: LabelDocument, label?: string) => void;
  markSaved: () => void;
}

const HISTORY_LIMIT = 200;
const MERGE_MS = 800;
const AUTOSAVE_KEY = 'openlabel:autosave';

const AUTOSAVE_BACKUP_KEY = 'openlabel:autosave:unreadable';

/** localStorage can be unavailable (private mode, blocked cookies): never let that stop the app. */
export function readLocal(key: string): string | null {
  try { return localStorage.getItem(key); } catch { return null; }
}
export function writeLocal(key: string, value: string): boolean {
  try { localStorage.setItem(key, value); return true; } catch { return false; /* storage disabled or full */ }
}
export function removeLocal(key: string): void {
  try { localStorage.removeItem(key); } catch { /* storage disabled */ }
}

/** The API bearer token (trimmed: a paste with surrounding spaces must not 401 forever). */
export const storedToken = (): string | null => readLocal('openlabel:token')?.trim() || null;

/** The autosaved document; one that no longer validates is kept aside, never silently thrown away. */
function restore(): { doc: LabelDocument; warning?: string } {
  const raw = readLocal(AUTOSAVE_KEY);
  if (!raw) return { doc: sampleLabel() };
  try {
    return { doc: assertDocument(JSON.parse(raw)) };
  } catch (e) {
    writeLocal(AUTOSAVE_BACKUP_KEY, raw);
    return { doc: sampleLabel(), warning: `The autosaved label could not be opened (${(e as Error).message}). It was kept in localStorage under “${AUTOSAVE_BACKUP_KEY}”.` };
  }
}

const prefersDark = typeof matchMedia !== 'undefined' && matchMedia('(prefers-color-scheme: dark)').matches;
let toastSeq = 0;

export const useStore = create<State>((set, get) => {
  /** Apply a new document; consecutive edits with the same key inside MERGE_MS form one undo step. */
  // Every edit keeps doc.requires in step with the plugins the label uses (same object when unchanged).
  const apply = (next: LabelDocument, key?: string) => set((s) => {
    const doc = syncRequires(next);
    if (s.txn) return { doc, dirty: true };
    const last = s.history[s.history.length - 1];
    const now = Date.now();
    const merge = key && last?.key === key && now - last.at < MERGE_MS;
    const history = merge
      ? [...s.history.slice(0, -1), { ...last!, at: now }]
      : [...s.history, { doc: s.doc, key, at: now }].slice(-HISTORY_LIMIT);
    return { doc, history, future: [], dirty: true };
  });
  const mapObjects = (fn: (o: LabelObject) => LabelObject) => ({ ...get().doc, objects: get().doc.objects.map(fn) });
  /** Keep an embedded (inline) data source in step with edits made in the Data tab, so they survive save/reopen. */
  const withRecords = (doc: LabelDocument, records: Record<string, unknown>[]) =>
    doc.data?.kind === 'inline' ? { ...doc, data: { ...doc.data, records } } : doc;
  const inlineRecords = (doc: LabelDocument): Record<string, unknown>[] | undefined =>
    doc.data?.kind === 'inline' && Array.isArray(doc.data.records) ? (doc.data.records.length ? doc.data.records : [{}]) : undefined;

  const restored = restore();
  return {
    doc: restored.doc,
    selected: [],
    zoom: 1, // 100% at load (zoom is not persisted)
    grid: 1,
    snap: true,
    showGrid: true,
    side: 'front',
    theme: (() => {
      const saved = readLocal('openlabel:theme');
      return saved === 'light' || saved === 'dark' ? saved : (prefersDark ? 'dark' : 'light');
    })(),
    tab: 'design',
    // Restore the records that belong to the autosaved document, not a blank record.
    records: inlineRecords(restored.doc) ?? [{ ...(restored.doc.defaults ?? {}) }],
    activeRecord: 0,
    history: [],
    future: [],
    dirty: false,
    toasts: restored.warning ? [{ id: ++toastSeq, kind: 'error', text: restored.warning }] : [],
    dialog: null,
    plugins: emptyContributions(),
    pluginTheme: readLocal('openlabel:plugin-theme'),
    lang: readLocal('openlabel:lang') ?? (navigator.language || 'en').slice(0, 2),
    remote: null,
    staleRev: null,
    clipboard: [],
    editorFor: null,
    txn: null,

    setDoc: (doc, key) => apply(doc, key),
    patchDoc: (patch, key) => apply({ ...get().doc, ...patch }, key),
    patchPage: (patch, key = 'page') => apply({ ...get().doc, page: { ...get().doc.page, ...patch } }, key),
    addObject: (obj) => { apply({ ...get().doc, objects: [...get().doc.objects, obj] }); set({ selected: [obj.id] }); },
    updateObject: (id, patch, key = `edit:${id}`) => {
      if (!Object.keys(patch).length) return;
      apply(mapObjects((o) => (o.id === id ? ({ ...o, ...patch } as LabelObject) : o)), key);
    },
    updateObjects: (patches, key) => {
      if (!Object.keys(patches).length) return; // e.g. arrow-nudging only locked objects: not an edit
      apply(mapObjects((o) => (patches[o.id] ? ({ ...o, ...patches[o.id] } as LabelObject) : o)), key);
    },
    removeSelected: () => {
      const { selected, doc } = get();
      if (!selected.length) return;
      const ids = new Set(selected);
      // Locked objects stay; if nothing was actually removed, do not spend a history
      // step (or the dirty flag) on it — pressing Delete on a locked object is a no-op.
      if (!doc.objects.some((o) => ids.has(o.id) && !o.locked)) return;
      apply({ ...doc, objects: doc.objects.filter((o) => !ids.has(o.id) || o.locked) });
      set({ selected: [] });
    },
    duplicateSelected: () => { const s = get(); if (!s.selected.length) return; s.copy(); s.paste(); },
    copy: () => {
      const { doc, selected } = get();
      if (!selected.length) return; // an empty copy must not wipe a previous clipboard
      const ids = new Set(selected);
      const items = structuredClone(doc.objects.filter((o) => ids.has(o.id)));
      if (items.length) set({ clipboard: items });
    },
    paste: () => {
      const { clipboard, doc } = get();
      if (!clipboard.length) return;
      // Offset each copy by 2 mm, whatever unit the object is measured in.
      const copies = clipboard.map((o) => { const d = 2 / toMm(1, o.unit); return { ...structuredClone(o), id: newId(), x: o.x + d, y: o.y + d, locked: false }; });
      apply({ ...doc, objects: [...doc.objects, ...copies] });
      set({ selected: copies.map((c) => c.id), clipboard: copies });
    },
    reorder: (id, dir) => {
      const objects = [...get().doc.objects];
      const i = objects.findIndex((o) => o.id === id);
      if (i < 0) return;
      const [o] = objects.splice(i, 1);
      const j = dir === 'top' ? objects.length : dir === 'bottom' ? 0 : dir === 'up' ? Math.min(objects.length, i + 1) : Math.max(0, i - 1);
      objects.splice(j, 0, o!);
      apply({ ...get().doc, objects });
    },
    align: (how) => {
      const { doc, selected } = get();
      const sel = doc.objects.filter((o) => selected.includes(o.id) && !o.locked);
      if (!sel.length) return;
      // Compare everything in millimetres: the page is in page.unit, each object in its own unit.
      const direct = (o: LabelObject) => toMm(1, o.unit);
      const geo = sel.map((o) => ({ o, x: toMm(o.x, o.unit), y: toMm(o.y, o.unit), w: toMm(o.width, o.unit), h: toMm(o.height, o.unit) }));
      // One object aligns to the page; several align to their common bounds.
      const bounds = geo.length === 1
        ? { x0: 0, y0: 0, x1: toMm(doc.page.width, doc.page.unit), y1: toMm(doc.page.height, doc.page.unit) }
        : { x0: Math.min(...geo.map((g) => g.x)), y0: Math.min(...geo.map((g) => g.y)), x1: Math.max(...geo.map((g) => g.x + g.w)), y1: Math.max(...geo.map((g) => g.y + g.h)) };
      const patches: Record<string, Partial<LabelObject>> = {};
      for (const g of geo) {
        const o = g.o;
        const unit = (mm: number) => +(mm / direct(o)).toFixed(4);
        if (how === 'left') patches[o.id] = { x: unit(bounds.x0) };
        if (how === 'right') patches[o.id] = { x: unit(bounds.x1 - g.w) };
        if (how === 'hcenter') patches[o.id] = { x: unit((bounds.x0 + bounds.x1 - g.w) / 2) };
        if (how === 'top') patches[o.id] = { y: unit(bounds.y0) };
        if (how === 'bottom') patches[o.id] = { y: unit(bounds.y1 - g.h) };
        if (how === 'vcenter') patches[o.id] = { y: unit((bounds.y0 + bounds.y1 - g.h) / 2) };
      }
      get().updateObjects(patches, 'align');
    },
    begin: () => { if (!get().txn) set({ txn: get().doc }); },
    commit: () => set((s) => {
      if (!s.txn) return s;
      if (s.txn === s.doc) return { txn: null };
      // A drag that ends where it started (or snapped back) is not an edit.
      try { if (JSON.stringify(s.txn) === JSON.stringify(s.doc)) return { txn: null }; } catch { /* fall through */ }
      return { txn: null, history: [...s.history, { doc: s.txn, at: Date.now() }].slice(-HISTORY_LIMIT), future: [] };
    }),
    select: (ids, additive) => set((s) => {
      const list = ids === null ? [] : Array.isArray(ids) ? ids : [ids];
      if (!additive) return { selected: list };
      const next = new Set(s.selected);
      for (const id of list) next.has(id) ? next.delete(id) : next.add(id);
      return { selected: [...next] };
    }),
    undo: () => set((s) => {
      if (s.txn) return s; // never swap the document out from under an active drag
      const prev = s.history[s.history.length - 1];
      if (!prev) return s;
      const records = inlineRecords(prev.doc) ?? s.records;
      // Prune the selection: it can point at objects the undo just removed.
      const alive = new Set(prev.doc.objects.map((o) => o.id));
      return {
        doc: prev.doc, history: s.history.slice(0, -1), future: [{ doc: s.doc, at: Date.now() }, ...s.future], dirty: true,
        selected: s.selected.filter((id) => alive.has(id)),
        records, activeRecord: Math.max(0, Math.min(records.length - 1, s.activeRecord)),
      };
    }),
    redo: () => set((s) => {
      if (s.txn) return s;
      const next = s.future[0];
      if (!next) return s;
      const records = inlineRecords(next.doc) ?? s.records;
      const alive = new Set(next.doc.objects.map((o) => o.id));
      return {
        doc: next.doc, history: [...s.history, { doc: s.doc, at: Date.now() }], future: s.future.slice(1), dirty: true,
        selected: s.selected.filter((id) => alive.has(id)),
        records, activeRecord: Math.max(0, Math.min(records.length - 1, s.activeRecord)),
      };
    }),
    set: (patch) => {
      if (patch.theme) writeLocal('openlabel:theme', patch.theme);
      if (patch.lang) writeLocal('openlabel:lang', patch.lang);
      if (patch.pluginTheme !== undefined) (patch.pluginTheme ? writeLocal('openlabel:plugin-theme', patch.pluginTheme) : removeLocal('openlabel:plugin-theme'));
      set(patch);
    },
    setRecords: (records) => {
      const list = records.length ? records : [{}];
      const doc = get().doc;
      // Skip the sync when the doc already carries this exact array (the Data tab loads a
      // CSV/JSON file by patching the doc and then setting the same records): applying twice
      // would spend two undo steps on one import.
      if (doc.data?.kind === 'inline' && doc.data.records !== (records as never)) apply(withRecords(doc, list), 'records');
      set({ records: list, activeRecord: 0 });
    },
    setActiveRecord: (i) => set((s) => ({ activeRecord: Math.max(0, Math.min(s.records.length - 1, i)) })),
    patchRecord: (values) => {
      const s = get();
      const records = [...s.records];
      records[s.activeRecord] = { ...(records[s.activeRecord] ?? {}), ...values };
      if (s.doc.data?.kind === 'inline') apply(withRecords(s.doc, records), 'record');
      set({ records });
    },
    toast: (text, kind = 'info') => {
      const id = ++toastSeq;
      set((s) => ({ toasts: [...s.toasts.slice(-3), { id, kind, text }] }));
      setTimeout(() => get().dismiss(id), kind === 'error' ? 7000 : 3500);
    },
    dismiss: (id) => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })),
    newDocument: () => set({ dialog: 'wizard' }),
    loadTemplate: (id) => {
      const entry = TEMPLATE_LIBRARY.find((t) => t.id === id);
      if (entry) get().openDocument(entry.build(), `Template: ${entry.name}`);
    },
    openDocument: (doc, label) => {
      // Opening starts a fresh history: undo must not swap in another document under this one's
      // records and library revision.
      const inline = inlineRecords(doc) ?? [{ ...(doc.defaults ?? {}) }];
      set({ doc, history: [], future: [], txn: null, editorFor: null, selected: [], records: inline, activeRecord: 0, side: 'front', dirty: false, remote: null, staleRev: null });
      if (label) get().toast(label, 'success');
    },
    markSaved: () => set({ dirty: false }),
  };
});

// Autosave the working document so a crash or closed tab never loses work.
let autosaveTimer: ReturnType<typeof setTimeout> | undefined;
let autosaveWarned = false;
// Toasts seeded at startup (the autosave-restore warning) get the same auto-dismiss as
// toasts raised later — otherwise that warning would sit on screen forever.
for (const t of useStore.getState().toasts) setTimeout(() => useStore.getState().dismiss(t.id), 7000);
useStore.subscribe((s, prev) => {
  if (s.doc === prev.doc) return;
  clearTimeout(autosaveTimer);
  autosaveTimer = setTimeout(() => {
    if (!writeLocal(AUTOSAVE_KEY, JSON.stringify(useStore.getState().doc)) && !autosaveWarned) {
      autosaveWarned = true;
      useStore.getState().toast('Autosave failed: browser storage is full or unavailable — save to the library or download a .label.json copy of this label.', 'error');
    }
  }, 600);
});

/** Load the server's plugin contributions; a server without plugins (or older) leaves them empty. */
export async function loadPluginContributions(): Promise<void> {
  try {
    const c = await api<DeclarativeContributions>('/api/plugins/contributions');
    // An older server sends fewer kinds: fill in the rest.
    if (c && Array.isArray(c.stockPresets)) useStore.getState().set({ plugins: { ...emptyContributions(), ...c } });
  } catch { /* offline, older server or no access: built-ins only */ }
}

let reloading = false;
/** True while the app reloads itself on purpose (no "unsaved changes" prompt: the label is autosaved). */
export const isReloading = () => reloading;
/** Reload the page after flushing the autosave, e.g. once the server restarted with new plugins. */
export function reloadApp(): void {
  clearTimeout(autosaveTimer);
  writeLocal(AUTOSAVE_KEY, JSON.stringify(useStore.getState().doc));
  reloading = true;
  location.reload();
}

export class ApiError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string, readonly data?: Record<string, unknown>) { super(message); }
}

/** fetch wrapper for the OpenLabel API (adds the optional bearer token, surfaces errors with their code). */
export async function api<T = unknown>(path: string, body?: unknown, raw = false): Promise<T> {
  const token = storedToken();
  // Bound every request: a hung server (or a printer that never answers) must surface as an
  // error the user can see, not as a spinner that never ends. Rendering/printing large
  // batches legitimately takes a while, hence the generous ceiling.
  const res = await fetch(path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: typeof AbortSignal !== 'undefined' && 'timeout' in AbortSignal ? AbortSignal.timeout(120_000) : undefined,
  });
  if (!res.ok) {
    // Error bodies in the wild are not always JSON objects: null, a bare string, an empty
    // body or a proxy's HTML page must still surface as an ApiError (callers branch on .code).
    const parsed: unknown = await res.json().catch(() => undefined);
    const err = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as { error?: unknown; code?: unknown } : {};
    const message = typeof err.error === 'string' && err.error ? err.error : res.statusText || `HTTP ${res.status}`;
    throw new ApiError(message, res.status, typeof err.code === 'string' ? err.code : undefined, err as Record<string, unknown>);
  }
  if (raw) return res as unknown as Promise<T>;
  if (!res.headers.get('content-type')?.includes('json')) return res.text() as unknown as Promise<T>;
  const text = await res.text();
  if (!text) return text as unknown as Promise<T>;
  try { return JSON.parse(text) as T; } catch { return text as unknown as Promise<T>; }
}
