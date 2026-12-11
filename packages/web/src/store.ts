import { create } from 'zustand';
import {
  assertDocument, newId, sampleLabel, syncRequires, TEMPLATE_LIBRARY,
  toMm, type LabelDocument, type LabelObject, type Side,
} from '@openlabel/core';
import { emptyContributions, type DeclarativeContributions } from '@openlabel/plugin-api';
import { repairMargins } from './pageMargins';
import { logFor, setLogReporter } from './log';

const apiLog = logFor('api');
export { repairMargins };

export interface Toast { id: number; kind: 'info' | 'success' | 'error'; text: string }

/** The signed-in account as the server reports it (features gate the UI; the server enforces). */
export interface AccountUser {
  id?: string;
  username: string;
  displayName?: string;
  role: string;
  status?: string;
  features: Record<string, boolean>;
  /** Plugins this account may use; absent = all installed plugins. */
  pluginAllow?: string[];
  mustChangePassword?: boolean;
  legacy?: boolean;
}

export type AuthState = 'checking' | 'anon' | 'authed' | 'off';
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
  /** Bumped on every record edit/import of records, so an in-flight file import can tell
   *  that record edits made while it decoded would be overwritten. */
  recordsVersion: number;
  history: HistoryEntry[];
  future: HistoryEntry[];
  dirty: boolean;
  toasts: Toast[];
  dialog: null | 'print' | 'library' | 'export' | 'wizard' | 'help' | 'plugins' | 'account' | 'users' | 'logs';
  /** Signed-in account (null in legacy-token/loopback mode, where `account` stays null but authState is 'off'). */
  account: AccountUser | null;
  /** 'checking' until /api/auth/config answers; 'off' when the server has no user accounts. */
  authState: AuthState;
  /** Declarative plugin content loaded by the server at its last start (stock, templates, phrases, themes). */
  plugins: DeclarativeContributions;
  /** Qualified id of the plugin theme in use, or null for the built-in light/dark theme. */
  pluginTheme: string | null;
  lang: string;
  /** Server revision the open document was loaded from / last saved as (for conflict detection). */
  remote: { id: string; rev: number } | null;
  /** Bumped whenever the bearer token changes, so token-dependent effects (live updates) restart. */
  authVersion: number;
  /** Set when another editor saved a newer revision of the open document. */
  staleRev: number | null;
  clipboard: LabelObject[];
  /** Object whose properties are open in the floating editor window (double-click / context menu). */
  editorFor: string | null;
  /** Cell selected on the canvas (for the table inspector's per-cell styling), if any. */
  tableCell: { id: string; r: number; c: number } | null;
  /** Whether the floating "Cell format" window is open (it follows `tableCell`). */
  cellFormatOpen: boolean;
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
  set: (patch: Partial<Pick<State, 'zoom' | 'grid' | 'snap' | 'showGrid' | 'side' | 'theme' | 'tab' | 'dialog' | 'lang' | 'remote' | 'staleRev' | 'editorFor' | 'tableCell' | 'cellFormatOpen' | 'pluginTheme' | 'plugins' | 'authVersion' | 'account' | 'authState'>>) => void;
  cancelTxn: () => void;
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
const REMOTE_KEY = 'openlabel:remote';
const SAVED_SNAPSHOT_KEY = 'openlabel:saved-snapshot';

/** Set by the Print dialog while a job is submitting; App reads it to block dialog-switch shortcuts mid-print (switching would unmount the dialog and lose the busy guard, allowing a duplicate job). */
export const printSubmit = { inFlight: false };

/** JSON fingerprint for dirty-by-equality checks (null when unserializable). */
const docKey = (d: LabelDocument): string | null => { try { return JSON.stringify(d); } catch { return null; } };
/** The document as last saved to the library (or opened); null = never saved (recovered/imported). */
let savedSnapshot: string | null = null;
const isDirty = (d: LabelDocument): boolean => savedSnapshot === null || docKey(d) !== savedSnapshot;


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

/**
 * CSRF token for cookie-session requests, held in memory only (a reload re-obtains one
 * from GET /api/auth/me, which rotates it). Its presence also means "signed in": the
 * legacy bearer token is then not sent, so a stale one cannot shadow the session.
 */
let csrfToken: string | null = null;
export const setCsrfToken = (t: string | null) => { csrfToken = t; };
export const getCsrfToken = (): string | null => csrfToken;

/** The API bearer token (trimmed: a paste with surrounding spaces must not 401 forever). */
export const storedToken = (): string | null => readLocal('openlabel:token')?.trim() || null;

/** The autosaved document; one that no longer validates is kept aside, never silently thrown away. */
function restore(): { doc: LabelDocument; warning?: string; hadAutosave?: boolean } {
  const raw = readLocal(AUTOSAVE_KEY);
  if (!raw) return { doc: sampleLabel() };
  try {
    const parsed = assertDocument(JSON.parse(raw)) as LabelDocument;
    if (parsed.security?.printPassword === 'stored:hidden') {
      const { printPassword: _pw, ...security } = parsed.security;
      parsed.security = Object.keys(security).length ? security : undefined;
    }
    return { doc: parsed, hadAutosave: true };
  } catch (e) {
    // Distinct backup slots: a second unreadable autosave must not overwrite the first.
    const key = readLocal(AUTOSAVE_BACKUP_KEY) ? `${AUTOSAVE_BACKUP_KEY}:${Date.now()}` : AUTOSAVE_BACKUP_KEY;
    const kept = writeLocal(key, raw);
    if (kept) removeLocal(AUTOSAVE_KEY);
    return {
      doc: sampleLabel(),
      warning: kept
        ? `The autosaved label could not be opened (${(e as Error).message}). It was kept in localStorage under “${key}”.`
        : `The autosaved label could not be opened (${(e as Error).message}), and it could NOT be backed up because browser storage is unavailable.`,
    };
  }
}

function restoreRemote(docId: string): { id: string; rev: number } | null {
  try {
    const r = JSON.parse(readLocal(REMOTE_KEY) ?? 'null') as { id?: unknown; rev?: unknown } | null;
    return r && r.id === docId && typeof r.rev === 'number' && Number.isFinite(r.rev) ? { id: docId, rev: r.rev } : null;
  } catch { return null; }
}

const prefersDark = typeof matchMedia !== 'undefined' && matchMedia('(prefers-color-scheme: dark)').matches;
let toastSeq = 0;

export const useStore = create<State>((set, get) => {
  /** Apply a new document; consecutive edits with the same key inside MERGE_MS form one undo step. */
  // Every edit keeps doc.requires in step with the plugins the label uses (same object when unchanged).
  const apply = (next: LabelDocument, key?: string) => set((s) => {
    const doc = syncRequires(next);
    if (doc === s.doc) return {};
    // Mid-transaction every drag frame lands here: dirty:true without stringifying the
    // whole document per frame; commit()/cancelTxn() recompute equality at the end.
    if (s.txn) return { doc, dirty: true };
    // A no-op edit (identical values, missing object id, alignment that changes
    // nothing) must not spend an undo step, clear redo, or dirty the document.
    if (docKey(doc) !== null && docKey(doc) === docKey(s.doc)) return {};
    const last = s.history[s.history.length - 1];
    const now = Date.now();
    const merge = key && last?.key === key && now - last.at < MERGE_MS;
    const history = merge
      ? [...s.history.slice(0, -1), { ...last!, at: now }]
      : [...s.history, { doc: s.doc, key, at: now }].slice(-HISTORY_LIMIT);
    return { doc, history, future: [], dirty: isDirty(doc) };
  });
  const mapObjects = (fn: (o: LabelObject) => LabelObject) => ({ ...get().doc, objects: get().doc.objects.map(fn) });
  /** Keep an embedded (inline) data source in step with edits made in the Data tab, so they survive save/reopen. */
  const withRecords = (doc: LabelDocument, records: Record<string, unknown>[]) =>
    doc.data?.kind === 'inline' ? { ...doc, data: { ...doc.data, records } } : doc;
  const inlineRecords = (doc: LabelDocument): Record<string, unknown>[] | undefined =>
    doc.data?.kind === 'inline' && Array.isArray(doc.data.records) ? (doc.data.records.length ? doc.data.records : [{}]) : undefined;

  const restored = restore();
  // The last saved/opened snapshot is persisted (on save/open) and restored as the
  // dirty baseline: a clean save reopens clean, and reverting edits by hand returns
  // to clean instead of staying dirty for the whole session.
  const restoredKey = docKey(restored.doc);
  const persistedSnap = readLocal(SAVED_SNAPSHOT_KEY);
  // Keep the persisted snapshot as the baseline even when the autosave differs from it:
  // dirty is then doc-vs-saved equality for the whole session (edit → dirty, manually
  // revert to the saved content → clean again, across reloads too). A snapshot from a
  // different document can only read as dirty, which is the safe direction.
  savedSnapshot = restored.hadAutosave ? (persistedSnap ?? null) : restoredKey;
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
    recordsVersion: 0,
    history: [],
    future: [],
    dirty: savedSnapshot === null ? restored.hadAutosave === true : restoredKey !== savedSnapshot,
    toasts: restored.warning ? [{ id: ++toastSeq, kind: 'error', text: restored.warning }] : [],
    dialog: null,
    plugins: emptyContributions(),
    pluginTheme: readLocal('openlabel:plugin-theme'),
    lang: readLocal('openlabel:lang') ?? (navigator.language || 'en').slice(0, 2),
    remote: restored.hadAutosave ? restoreRemote(restored.doc.id) : null,
    authVersion: 0,
    account: null,
    authState: 'checking',
    staleRev: null,
    clipboard: [],
    editorFor: null,
    tableCell: null,
    cellFormatOpen: false,
    txn: null,

    setDoc: (doc, key) => apply(doc, key),
    patchDoc: (patch, key) => apply({ ...get().doc, ...patch }, key),
    patchPage: (patch, key = 'page') => {
      const page = { ...get().doc.page, ...patch };
      const repaired = repairMargins(page);
      if (repaired) page.margin = repaired;
      apply({ ...get().doc, page }, key);
    },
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
      // Offset each copy by 2 mm from the ORIGINAL clipboard contents (repeated pastes
      // stack at the same offset instead of marching away), clamped onto the page.
      const pageW = toMm(doc.page.width, doc.page.unit), pageH = toMm(doc.page.height, doc.page.unit);
      const copies = clipboard.map((o) => {
        const unit = toMm(1, o.unit);
        const nx = Math.min(Math.max(0, toMm(o.x, o.unit) + 2), Math.max(0, pageW - toMm(o.width, o.unit)));
        const ny = Math.min(Math.max(0, toMm(o.y, o.unit) + 2), Math.max(0, pageH - toMm(o.height, o.unit)));
        const copy = { ...structuredClone(o), id: newId(), x: +(nx / unit).toFixed(4), y: +(ny / unit).toFixed(4), locked: false };
        // A line's endpoint is absolute: shift it by the same delta as the box.
        if (copy.type === 'shape' && copy.shape === 'line' && copy.x2 !== undefined) copy.x2 = +(copy.x2 + (nx - toMm(o.x, o.unit)) / unit).toFixed(4);
        if (copy.type === 'shape' && copy.shape === 'line' && copy.y2 !== undefined) copy.y2 = +(copy.y2 + (ny - toMm(o.y, o.unit)) / unit).toFixed(4);
        return copy;
      });
      apply({ ...doc, objects: [...doc.objects, ...copies] });
      set({ selected: copies.map((c) => c.id) });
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
        const patch: Partial<LabelObject> & { x2?: number; y2?: number } = {};
        if (how === 'left') patch.x = unit(bounds.x0);
        if (how === 'right') patch.x = unit(bounds.x1 - g.w);
        if (how === 'hcenter') patch.x = unit((bounds.x0 + bounds.x1 - g.w) / 2);
        if (how === 'top') patch.y = unit(bounds.y0);
        if (how === 'bottom') patch.y = unit(bounds.y1 - g.h);
        if (how === 'vcenter') patch.y = unit((bounds.y0 + bounds.y1 - g.h) / 2);
        if (o.type === 'shape' && o.shape === 'line') {
          if (patch.x !== undefined && o.x2 !== undefined) patch.x2 = +(o.x2 + patch.x - o.x).toFixed(4);
          if (patch.y !== undefined && o.y2 !== undefined) patch.y2 = +(o.y2 + patch.y - o.y).toFixed(4);
        }
        patches[o.id] = patch;
      }
      get().updateObjects(patches, 'align');
    },
    begin: () => { if (!get().txn) set({ txn: get().doc }); },
    commit: () => set((s) => {
      if (!s.txn) return s;
      if (s.txn === s.doc) return { txn: null, dirty: isDirty(s.doc) };
      // A drag that ends where it started (or snapped back) is not an edit.
      try { if (JSON.stringify(s.txn) === JSON.stringify(s.doc)) return { txn: null, dirty: isDirty(s.doc) }; } catch { /* fall through */ }
      return { txn: null, history: [...s.history, { doc: s.txn, at: Date.now() }].slice(-HISTORY_LIMIT), future: [], dirty: isDirty(s.doc) };
    }),
    cancelTxn: () => set((s) => (s.txn ? { doc: s.txn, txn: null, dirty: isDirty(s.txn) } : s)),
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
        doc: prev.doc, history: s.history.slice(0, -1), future: [{ doc: s.doc, at: Date.now() }, ...s.future], dirty: isDirty(prev.doc),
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
        doc: next.doc, history: [...s.history, { doc: s.doc, at: Date.now() }], future: s.future.slice(1), dirty: isDirty(next.doc),
        selected: s.selected.filter((id) => alive.has(id)),
        records, activeRecord: Math.max(0, Math.min(records.length - 1, s.activeRecord)),
      };
    }),
    set: (patch) => {
      if (patch.theme) writeLocal('openlabel:theme', patch.theme);
      if (patch.lang) writeLocal('openlabel:lang', patch.lang);
      if (patch.pluginTheme !== undefined) (patch.pluginTheme ? writeLocal('openlabel:plugin-theme', patch.pluginTheme) : removeLocal('openlabel:plugin-theme'));
      if (patch.remote !== undefined) {
        if (patch.remote) writeLocal(REMOTE_KEY, JSON.stringify(patch.remote));
        else removeLocal(REMOTE_KEY);
      }
      set(patch);
    },
    setRecords: (records) => {
      const list = records.length ? records : [{}];
      const doc = get().doc;
      // Skip the sync when the doc already carries this exact array (the Data tab loads a
      // CSV/JSON file by patching the doc and then setting the same records): applying twice
      // would spend two undo steps on one import.
      if (doc.data?.kind === 'inline' && doc.data.records !== (records as never)) apply(withRecords(doc, list), 'records');
      set((s) => ({ records: list, activeRecord: 0, recordsVersion: s.recordsVersion + 1 }));
    },
    setActiveRecord: (i) => set((s) => ({ activeRecord: Math.max(0, Math.min(s.records.length - 1, i)) })),
    patchRecord: (values) => {
      const s = get();
      const records = [...s.records];
      records[s.activeRecord] = { ...(records[s.activeRecord] ?? {}), ...values };
      if (s.doc.data?.kind === 'inline') apply(withRecords(s.doc, records), 'record');
      set((s) => ({ records, recordsVersion: s.recordsVersion + 1 }));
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
      // records and library revision. The opened document is the clean baseline until saved
      // to the library (markSaved moves the baseline); the persisted remote revision is
      // cleared here and re-set by the library opener.
      savedSnapshot = docKey(doc);
      if (savedSnapshot) writeLocal(SAVED_SNAPSHOT_KEY, savedSnapshot); else removeLocal(SAVED_SNAPSHOT_KEY);
      removeLocal(REMOTE_KEY);
      const inline = inlineRecords(doc) ?? [{ ...(doc.defaults ?? {}) }];
      set({ doc, history: [], future: [], txn: null, editorFor: null, tableCell: null, cellFormatOpen: false, selected: [], records: inline, activeRecord: 0, side: 'front', dirty: false, remote: null, staleRev: null });
      if (label) get().toast(label, 'success');
    },
    markSaved: () => {
      savedSnapshot = docKey(get().doc);
      if (savedSnapshot) writeLocal(SAVED_SNAPSHOT_KEY, savedSnapshot); else removeLocal(SAVED_SNAPSHOT_KEY);
      set({ dirty: false });
    },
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
    if (!writeLocal(AUTOSAVE_KEY, autosaveText(useStore.getState().doc)) && !autosaveWarned) {
      autosaveWarned = true;
      useStore.getState().toast('Autosave failed: browser storage is full or unavailable — save to the library or download a .label.json copy of this label.', 'error');
    }
  }, 600);
});

/** Load the server's plugin contributions; resolves true only when they actually loaded. */
export async function loadPluginContributions(): Promise<boolean> {
  try {
    const c = await api<DeclarativeContributions>('/api/plugins/contributions');
    // An older server sends fewer kinds: fill in the rest. Theme entries are normalized
    // so a missing `colors` object can never crash the dialog render.
    if (c && Array.isArray(c.stockPresets)) {
      const themes = (c.themes ?? []).map((th) => ({ ...th, colors: th.colors && typeof th.colors === 'object' ? th.colors : {} }));
      useStore.getState().set({ plugins: { ...emptyContributions(), ...c, themes } });
      return true;
    }
    return false;
  } catch { /* offline, older server or no access: built-ins only */ return false; }
}

let reloading = false;
/** True while the app reloads itself on purpose (no "unsaved changes" prompt: the label is autosaved). */
export const isReloading = () => reloading;
/** Autosave text with the non-admin print-password placeholder stripped: the placeholder is
 *  per-session server state, and persisting it would poison another account's restored copy. */
function autosaveText(doc: LabelDocument): string {
  if (doc.security?.printPassword === 'stored:hidden') {
    const { printPassword: _pw, ...security } = doc.security;
    return JSON.stringify({ ...doc, security: Object.keys(security).length ? security : undefined });
  }
  return JSON.stringify(doc);
}

/** Write the current document to the autosave slot synchronously; false when storage is unavailable/full. */
export function flushAutosave(): boolean {
  clearTimeout(autosaveTimer);
  return writeLocal(AUTOSAVE_KEY, autosaveText(useStore.getState().doc));
}

/** Reload the page after flushing the autosave, e.g. once the server restarted with new plugins. False when the reload was cancelled. */
export function reloadApp(): boolean {
  // Never reload over an unflushed edit: if the autosave write fails, stay put and say so.
  if (!flushAutosave()) {
    useStore.getState().toast('Could not autosave before reloading (browser storage unavailable) — reload cancelled so your label is not lost. Download a .label.json copy instead.', 'error');
    return false;
  }
  reloading = true;
  location.reload();
  return true;
}

if (typeof window !== 'undefined') {
  // The 600 ms debounce must not be a loss window: flush synchronously when the page goes away.
  window.addEventListener('pagehide', () => { flushAutosave(); });
  let lastStorageWarn = 0;
  window.addEventListener('storage', (e) => {
    // Another tab autosaved over ours. Keep our unsaved document aside (first backup slot
    // only, never clobbering an unreadable-autosave backup) and warn once in a while.
    if (e.key !== AUTOSAVE_KEY || !e.newValue) return;
    const st = useStore.getState();
    if (!st.dirty) return;
    const kept = !readLocal(AUTOSAVE_BACKUP_KEY) && writeLocal(AUTOSAVE_BACKUP_KEY, JSON.stringify(st.doc));
    if (Date.now() - lastStorageWarn > 10_000) {
      lastStorageWarn = Date.now();
      st.toast(kept
        ? 'Another designer tab autosaved over this document. Your unsaved copy was kept in local storage under “openlabel:autosave:unreadable”.'
        : 'Another designer tab autosaved over this document. The backup slot was already occupied, so this tab’s unsaved copy was NOT backed up — save or download it now.', 'error');
    }
  });
}

export class ApiError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string, readonly data?: Record<string, unknown>) { super(message); }
}

/** fetch wrapper for the OpenLabel API (adds the optional bearer token, surfaces errors with their code). */
async function apiOnce<T = unknown>(path: string, body?: unknown, raw = false, method?: string): Promise<T> {
  const token = csrfToken ? null : storedToken();
  const verb = method ?? (body === undefined ? 'GET' : 'POST');
  // The log endpoints are not logged themselves (the viewer polls; reports must not loop).
  const quiet = path.startsWith('/api/logs');
  const started = performance.now();
  const bare = path.split('?')[0];
  if (!quiet) apiLog.trace(`→ ${verb} ${bare}`);
  // Bound every request: a hung server (or a printer that never answers) must surface as an
  // error the user can see, not as a spinner that never ends. Rendering/printing large
  // batches legitimately takes a while, hence the generous ceiling.
  let res: Response;
  try {
   res = await fetch(path, {
    method: verb,
    credentials: 'same-origin',
    headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...(csrfToken && verb !== 'GET' ? { 'x-csrf-token': csrfToken } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
    // Prints can legitimately render for minutes server-side; aborting at 120s would tell
    // the user "failed" while the job still completes (and a retry would duplicate it).
    signal: typeof AbortSignal !== 'undefined' && 'timeout' in AbortSignal ? AbortSignal.timeout(path.startsWith('/api/print') ? 600_000 : 120_000) : undefined,
   });
  } catch (e) {
    if (!quiet) apiLog.warn(`${verb} ${bare} failed: no response`, { ms: Math.round(performance.now() - started), error: (e as Error).message });
    throw e;
  }
  const ms = Math.round(performance.now() - started);
  const reqId = res.headers.get('x-request-id') ?? undefined;
  if (!res.ok) {
    // Error bodies in the wild are not always JSON objects: null, a bare string, an empty
    // body or a proxy's HTML page must still surface as an ApiError (callers branch on .code).
    const parsed: unknown = await res.json().catch(() => undefined);
    const err = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as { error?: unknown; code?: unknown } : {};
    // A 401 outside the auth endpoints means the session was revoked or expired under
    // this tab: forget it locally so the sign-in gate replaces the stale designer
    // (and the retained CSRF token stops suppressing a freshly pasted bearer token).
    // PRINT_PASSWORD is exempt: it is a per-label prompt, not a session failure.
    if (res.status === 401 && err.code !== 'PRINT_PASSWORD' && !path.startsWith('/api/auth/') && useStore.getState().authState === 'authed') {
      setCsrfToken(null);
      useStore.getState().set({ account: null, authState: 'anon', dialog: null });
      useStore.getState().toast('Your session has ended — sign in again. The action you were doing may not have completed.', 'error');
    }
    const message = typeof err.error === 'string' && err.error ? err.error : res.statusText || `HTTP ${res.status}`;
    if (!quiet) {
      // Expected refusals (bad input, conflicts, sign-in) are info; server faults are errors.
      const lvl = res.status >= 500 ? 'error' : res.status === 401 || res.status === 409 || res.status === 400 || res.status === 404 ? 'info' : 'warn';
      apiLog[lvl](`${verb} ${bare} → ${res.status}`, { ms, reqId, error: message, ...(typeof err.code === 'string' ? { code: err.code } : {}) });
    }
    throw new ApiError(message, res.status, typeof err.code === 'string' ? err.code : undefined, err as Record<string, unknown>);
  }
  if (!quiet) apiLog.debug(`${verb} ${bare} → ${res.status}`, { ms, reqId });
  if (raw) return res as unknown as Promise<T>;
  if (!res.headers.get('content-type')?.includes('json')) return res.text() as unknown as Promise<T>;
  const text = await res.text();
  if (!text) return text as unknown as Promise<T>;
  try { return JSON.parse(text) as T; } catch { return text as unknown as Promise<T>; }
}

/**
 * API call with session recovery: a 403 CSRF (another tab rotated the token — e.g. a password
 * change in tab A leaves tab B holding the stale one) or MUST_CHANGE_PASSWORD (an admin reset
 * the password mid-session) is refused by the auth hook BEFORE the handler runs, so refreshing
 * the session via /api/auth/me and retrying once cannot double-apply anything.
 */
export async function api<T = unknown>(path: string, body?: unknown, raw = false, method?: string): Promise<T> {
  try { return await apiOnce<T>(path, body, raw, method); }
  catch (e) {
    if (!(e instanceof ApiError) || (e.code !== 'CSRF' && e.code !== 'MUST_CHANGE_PASSWORD')) throw e;
    if (path.startsWith('/api/auth/me') || path.startsWith('/api/auth/config')) throw e;
    try {
      const me = await apiOnce<{ user?: AccountUser; csrfToken?: string | null }>('/api/auth/me');
      if (me?.csrfToken !== undefined) setCsrfToken(me.csrfToken ?? null);
      if (me?.user && useStore.getState().account) useStore.getState().set({ account: me.user });
    } catch { throw e; }
    return apiOnce<T>(path, body, raw, method);
  }
}

// Browser warnings/errors go to the server log (dropped silently when signed out or offline).
setLogReporter((entries) => api('/api/logs/client', { entries }));
