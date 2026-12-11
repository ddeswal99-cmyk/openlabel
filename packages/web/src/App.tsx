import { useEffect, useRef, useState } from 'preact/hooks';
import type { ComponentChildren } from 'preact';
import { TEMPLATE_LIBRARY, toMm, type RenderFormat } from '@openlabel/core';
import { api, getCsrfToken, isReloading, loadPluginContributions, printSubmit, readLocal, storedToken, useStore, writeLocal } from './store';
import { EXPORT_FORMATS, exportDocument, importFile, saveJson } from './io';
import { useLanguages, useT } from './i18n';
import { loadPlugin, startPluginRuntime } from './pluginHooks';
import { ensureFontFaces } from './fonts';
import { Icon, IconButton, Modal } from './ui';
import { Canvas, onSide } from './components/Canvas';
import { AccountDialog, LoginGate, UsersDialog, initAuth } from './components/Auth';
import { LogsDialog } from './components/LogsDialog';
import { logFor } from './log';

const appLog = logFor('app');
import { CellFormatPanel, Inspector, ObjectPanel } from './components/Inspector';
import { pluginToolId, tools, type ToolId } from './components/tools';

type DialogsModule = typeof import('./components/Dialogs');
type FormPageComponent = import('preact').FunctionComponent<{ id: string }>;

const typing = (t: EventTarget | null) => {
  const el = t as HTMLElement | null;
  return !!el && (['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName) || el.isContentEditable);
};

function useHashRoute(): string {
  const [hash, setHash] = useState(location.hash);
  useEffect(() => { const f = () => setHash(location.hash); addEventListener('hashchange', f); return () => removeEventListener('hashchange', f); }, []);
  return hash;
}

export default function App() {
  const hash = useHashRoute();
  const theme = useStore((s) => s.theme);
  const pluginTheme = useStore((s) => s.pluginTheme);
  const themes = useStore((s) => s.plugins.themes);
  const authState = useStore((s) => s.authState);
  const account = useStore((s) => s.account);
  const [contribLoaded, setContribLoaded] = useState(false);
  // Resolve sign-in once at startup; the designer (and plugin contributions) wait for it
  // so an anonymous visitor sees the sign-in gate instead of a half-loaded designer.
  useEffect(() => { void initAuth(); }, []);
  // Only a successful load marks contributions as loaded: a failed fetch must not let
  // the theme effect below clear a persisted plugin theme against an empty list.
  useEffect(() => {
    if (authState !== 'authed' && authState !== 'off') return;
    void loadPluginContributions().then((ok) => { if (ok) { setContribLoaded(true); startPluginRuntime(useStore.getState().plugins); } });
  }, [authState]);
  // A plugin theme sets its base (light/dark) plus validated colour tokens as inline CSS variables.
  useEffect(() => {
    // A persisted theme the (now loaded) plugin list no longer has: clear it instead of
    // silently falling back with no chip selected in the dialog.
    if (contribLoaded && pluginTheme && !themes.find((x) => x.id === pluginTheme)) useStore.getState().set({ pluginTheme: null });
    const root = document.documentElement;
    const pt = pluginTheme ? themes.find((x) => x.id === pluginTheme) : undefined;
    root.dataset.theme = pt ? pt.base : theme;
    const applied = Object.entries(pt?.colors ?? {});
    for (const [k, v] of applied) root.style.setProperty(k, v);
    return () => { for (const [k] of applied) root.style.removeProperty(k); };
  }, [theme, pluginTheme, themes, contribLoaded]);
  const [FormPage, setFormPage] = useState<FormPageComponent | null>(null);
  const form = printSubmit.inFlight ? null : /^#\/form\/(.+)$/.exec(hash); // never mount the form (and its second print path) under an in-flight job

  useEffect(() => {
    if (!form || FormPage) return;
    let live = true;
    import('./components/FormPage').then((m) => { if (live) setFormPage(() => m.FormPage); }).catch(() => { if (live) useStore.getState().toast('Failed to load the print form — reload the page.', 'error'); });
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [form?.[1]]);

  if (authState === 'checking') return <main class="form-page"><p class="hint">Loading…</p></main>;
  if (authState === 'anon' || (authState === 'authed' && account?.mustChangePassword)) return <><LoginGate /><Toasts /></>;

  if (form) {
    // A malformed percent-escape must show the not-found page, not crash the app.
    let id = form[1]!;
    try { id = decodeURIComponent(id); } catch { /* keep the raw id */ }
    if (!FormPage) return <main class="form-page"><p class="hint">Loading…</p></main>;
    return <FormPage id={id} />;
  }
  return <Designer />;
}

function Designer() {
  const dialog = useStore((s) => s.dialog);
  const [tool, setTool] = useState<ToolId>('select');
  const [dialogs, setDialogs] = useState<DialogsModule | null>(null);
  const [inspW, setInspW] = useState<number>(() => {
    const v = Number(readLocal('openlabel:inspw'));
    return v >= 260 && v <= 560 ? v : 342;
  });
  const [inspOpen, setInspOpen] = useState(() => readLocal('openlabel:inspopen') !== '0');
  const workspaceRef = useRef<HTMLDivElement>(null);
  const splitWRef = useRef(inspW);
  const s = useStore.getState;

  const toggleInspector = () => {
    const next = !inspOpen;
    setInspOpen(next);
    writeLocal('openlabel:inspopen', next ? '1' : '0');
  };
  const startSplit = (e: PointerEvent) => {
    e.preventDefault();
    const x0 = e.clientX;
    splitWRef.current = inspW;
    const move = (ev: PointerEvent) => {
      if (ev.buttons === 0) { up(); return; } // released outside the window: don't stick to the mouse
      const w = Math.min(560, Math.max(260, inspW + (x0 - ev.clientX)));
      splitWRef.current = w;
      workspaceRef.current?.style.setProperty('--inspw', `${w}px`);
    };
    const up = () => {
      removeEventListener('pointermove', move);
      removeEventListener('pointerup', up);
      removeEventListener('pointercancel', up);
      setInspW(splitWRef.current);
      writeLocal('openlabel:inspw', String(splitWRef.current));
    };
    addEventListener('pointermove', move);
    addEventListener('pointerup', up);
    addEventListener('pointercancel', up);
  };
  const splitKey = (e: KeyboardEvent) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    e.stopPropagation(); // the designer would otherwise also nudge the selection
    const w = Math.min(560, Math.max(260, inspW + (e.key === 'ArrowLeft' ? 16 : -16)));
    setInspW(w);
    writeLocal('openlabel:inspw', String(w));
  };

  useEffect(() => {
    document.title = 'OpenLabel Designer'; // returning from a standalone form page
    // Load uploaded font FILES only for families this document actually uses (the list is
    // cached separately): a library of brand fonts must not tax every startup.
    let lastKey = '';
    const ensure = (doc: import('@openlabel/core').LabelDocument) => {
      const fams = new Set<string>();
      const scan = (objs: readonly object[]) => {
        for (const o of objs) {
          const ff = (o as { fontFamily?: string }).fontFamily;
          if (ff) fams.add(ff);
        }
      };
      scan(doc.objects);
      for (const t of doc.templates ?? []) scan(t.objects ?? []); // template-only fonts render too
      const key = [...fams].sort().join('|');
      if (key === lastKey) return;
      lastKey = key;
      void ensureFontFaces(fams);
    };
    ensure(useStore.getState().doc);
    return useStore.subscribe((s, prev) => { if (s.doc !== prev.doc) ensure(s.doc); });
  }, []);

  // Dialogs are big and rarely open: fetch their chunk only when one is first requested.
  useEffect(() => {
    if (!dialog || dialogs) return;
    let live = true;
    import('./components/Dialogs').then((m) => { if (live) setDialogs(m); }).catch(() => { if (live) useStore.getState().toast('Failed to load the dialog — reload the page.', 'error'); });
    return () => { live = false; };
  }, [dialog, dialogs]);

  useLiveUpdates();

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const st = s();
      const mod = e.ctrlKey || e.metaKey;
      const key = e.key.toLowerCase();
      if (mod && key === 's') { e.preventDefault(); if (st.txn || (st.dialog === 'print' && printSubmit.inFlight)) return; st.set({ dialog: 'library' }); return; }
      if (mod && key === 'p') { e.preventDefault(); if (st.txn || (st.dialog === 'print' && printSubmit.inFlight)) return; st.set({ dialog: 'print' }); return; }
      if (typing(e.target) || st.dialog) return;
      if (mod && key === 'z' && !e.shiftKey) { e.preventDefault(); st.undo(); }
      else if (mod && (key === 'y' || (key === 'z' && e.shiftKey))) { e.preventDefault(); st.redo(); }
      else if (mod && key === 'c') st.copy();
      else if (mod && key === 'v') st.paste();
      else if (mod && key === 'd') { e.preventDefault(); st.duplicateSelected(); }
      else if (mod && key === 'a') { e.preventDefault(); st.select(st.doc.objects.filter((o) => !o.locked && onSide(o, st.doc, st.side)).map((o) => o.id)); }
      else if (key === 'delete' || key === 'backspace') { e.preventDefault(); st.removeSelected(); }
      else if (key === 'escape') {
        if (st.txn) { dispatchEvent(new CustomEvent('openlabel:cancel-gesture')); return; }
        if (st.editorFor) { st.set({ editorFor: null }); return; }
        if (st.cellFormatOpen) { st.set({ cellFormatOpen: false }); return; }
        st.select(null); setTool('select');
      }
      else if (key.startsWith('arrow') && st.selected.length) {
        e.preventDefault();
        const step = e.shiftKey ? 5 : e.altKey ? 0.1 : st.grid;
        const dx = key === 'arrowleft' ? -step : key === 'arrowright' ? step : 0;
        const dy = key === 'arrowup' ? -step : key === 'arrowdown' ? step : 0;
        const pageWmm = toMm(st.doc.page.width, st.doc.page.unit), pageHmm = toMm(st.doc.page.height, st.doc.page.unit);
        const patches = Object.fromEntries(st.doc.objects.filter((o) => st.selected.includes(o.id) && !o.locked)
          .map((o) => {
            const nxMm = Math.min(Math.max(0, toMm(o.x, o.unit) + dx), Math.max(0, pageWmm - toMm(o.width, o.unit)));
            const nyMm = Math.min(Math.max(0, toMm(o.y, o.unit) + dy), Math.max(0, pageHmm - toMm(o.height, o.unit)));
            return [o.id, { x: +(nxMm / toMm(1, o.unit)).toFixed(4), y: +(nyMm / toMm(1, o.unit)).toFixed(4) }];
          }));
        st.updateObjects(patches, 'nudge');
      } else if (!mod && (key === '[' || key === ']' || key === '{' || key === '}') && st.selected.length) {
        // Rotate the selection: [ / ] by 15°, with Alt by 1°, with Shift by 45°.
        // (Shift+[ types "{" on US layouts, hence both spellings.)
        e.preventDefault();
        const deg = e.shiftKey ? 45 : e.altKey ? 1 : 15;
        const delta = (key === ']' || key === '}') ? deg : -deg;
        const norm = (d: number) => ((Math.round(d * 10) / 10) % 360 + 360) % 360;
        const patches = Object.fromEntries(st.doc.objects
          .filter((o) => st.selected.includes(o.id) && !o.locked)
          .map((o) => [o.id, { rotation: norm((o.rotation ?? 0) + delta) }]));
        st.updateObjects(patches);
      } else if (!mod && !e.altKey) {
        if (key === '?') { st.set({ dialog: 'help' }); return; }
        const t = tools.find((x) => x.key === key);
        if (t) setTool(t.id);
      }
    };
    const onUnload = (e: BeforeUnloadEvent) => { if (s().dirty && !isReloading()) e.preventDefault(); };
    const onDrop = async (e: DragEvent) => {
      const file = e.dataTransfer?.files[0];
      if (!file) return;
      e.preventDefault();
      await handleImport(file, true);
    };
    const onDragOver = (e: DragEvent) => { if (e.dataTransfer?.types.includes('Files')) e.preventDefault(); };
    addEventListener('keydown', onKey);
    addEventListener('beforeunload', onUnload);
    addEventListener('drop', onDrop);
    addEventListener('dragover', onDragOver);
    return () => {
      removeEventListener('keydown', onKey);
      removeEventListener('beforeunload', onUnload);
      removeEventListener('drop', onDrop);
      removeEventListener('dragover', onDragOver);
    };
  }, []);

  return (
    <div class="app">
      <TopBar />
      <StaleBanner />
      <div class={`workspace${inspOpen ? '' : ' insp-collapsed'}`} ref={workspaceRef} style={{ '--inspw': inspOpen ? `${inspW}px` : '38px' } as never}>
        <ToolRail tool={tool} setTool={setTool} />
        <main class="canvas-area"><Canvas tool={tool} setTool={setTool} /></main>
        {inspOpen
          ? <Inspector />
          : <div class="inspector collapsed"><IconButton icon="chevL" label="Show inspector" onClick={toggleInspector} /></div>}
        {inspOpen && (
          <div
            class="panel-splitter" role="separator" aria-orientation="vertical" aria-label="Resize inspector panel"
            tabIndex={0} title="Drag to resize · double-click to collapse · arrow keys resize"
            onPointerDown={startSplit as never} onDblClick={toggleInspector} onKeyDown={splitKey as never}
          />
        )}
      </div>
      <StatusBar />
      <Toasts />
      {!dialog && <ObjectWindow />}
      {!dialog && <CellFormatWindow />}
      {dialog === 'print' && (dialogs ? <dialogs.PrintDialog /> : <DialogLoading title="Print" />)}
      {dialog === 'library' && (dialogs ? <dialogs.LibraryDialog /> : <DialogLoading title="Label library" />)}
      {dialog === 'wizard' && (dialogs ? <dialogs.WizardDialog /> : <DialogLoading title="New label" />)}
      {dialog === 'plugins' && (dialogs ? <dialogs.PluginsDialog /> : <DialogLoading title="Plugins" />)}
      {dialog === 'help' && <HelpDialog />}
      {dialog === 'account' && <AccountDialog />}
      {dialog === 'users' && <UsersDialog />}
      {dialog === 'logs' && <LogsDialog />}
    </div>
  );
}

function DialogLoading({ title }: { title: string }) {
  const close = () => useStore.getState().set({ dialog: null });
  return <Modal title={title} onClose={close}><p class="hint">Loading…</p></Modal>;
}

/** A floating, draggable tool window (object properties, cell format). */
function FloatingWindow({ title, label, onClose, x, y, className, children }: {
  title: string; label: string; onClose: () => void; x: number; y: number; className?: string; children: ComponentChildren;
}) {
  const [pos, setPos] = useState({ x, y });
  const startDrag = (e: PointerEvent) => {
    if ((e.target as HTMLElement).closest('button')) return;
    e.preventDefault();
    const x0 = e.clientX, y0 = e.clientY, start = pos;
    const move = (ev: PointerEvent) => {
      if (ev.buttons === 0) { up(); return; } // released outside the window: don't stick to the mouse
      setPos({
        x: Math.min(innerWidth - 120, Math.max(8, start.x + ev.clientX - x0)),
        y: Math.min(innerHeight - 80, Math.max(8, start.y + ev.clientY - y0)),
      });
    };
    const up = () => {
      removeEventListener('pointermove', move);
      removeEventListener('pointerup', up);
      removeEventListener('pointercancel', up);
    };
    addEventListener('pointermove', move);
    addEventListener('pointerup', up);
    addEventListener('pointercancel', up);
  };
  return (
    <div class={`object-window${className ? ` ${className}` : ''}`} role="dialog" aria-label={label} style={{ left: `${pos.x}px`, top: `${pos.y}px` }}
      onKeyDown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); onClose(); } }}>
      <div class="object-window-head" onPointerDown={startDrag as never}>
        <span>{title}</span>
        <IconButton icon="x" label={`Close ${label}`} onClick={onClose} />
      </div>
      <div class="object-window-body">{children}</div>
    </div>
  );
}

/** Floating, draggable properties window for one object (double-click / context menu). */
function ObjectWindow() {
  const editorFor = useStore((s) => s.editorFor);
  const obj = useStore((s) => (s.editorFor ? s.doc.objects.find((o) => o.id === s.editorFor) : undefined));
  useEffect(() => {
    if (editorFor && !obj) useStore.getState().set({ editorFor: null });
  }, [editorFor, obj]);
  if (!editorFor || !obj) return null;
  return (
    <FloatingWindow key={editorFor} title={`${obj.name ?? obj.type} · Properties`} label={`Properties: ${obj.name ?? obj.type}`}
      x={Math.max(8, (innerWidth - 380) / 2)} y={84} onClose={() => useStore.getState().set({ editorFor: null })}>
      <ObjectPanel o={obj} />
    </FloatingWindow>
  );
}

/** Floating "Cell format" window: formatting for the selected table cell, kept apart from
 *  the table's own properties. It follows the cell selection and closes with it. */
function CellFormatWindow() {
  const open = useStore((s) => s.cellFormatOpen);
  const cell = useStore((s) => s.tableCell);
  const table = useStore((s) => (s.tableCell ? s.doc.objects.find((o) => o.id === s.tableCell!.id) : undefined));
  const valid = !!cell && table?.type === 'table' && cell.r < table.rows && cell.c < table.columns;
  useEffect(() => {
    if (open && !valid) useStore.getState().set({ cellFormatOpen: false });
  }, [open, valid]);
  if (!open || !valid || table?.type !== 'table') return null;
  return (
    <FloatingWindow title={`Cell format · row ${cell!.r + 1}, column ${cell!.c + 1}`} label="Cell format" className="cell-format-window"
      x={Math.max(8, innerWidth - 340 - 360 - 24)} y={96} onClose={() => useStore.getState().set({ cellFormatOpen: false })}>
      <p class="hint cell-format-of">{table.name ?? 'Table'} — click another cell on the canvas to format it instead.</p>
      <CellFormatPanel o={table} r={cell!.r} c={cell!.c} />
    </FloatingWindow>
  );
}

const SHORTCUTS: [string, string][] = [
  ['Ctrl/⌘ S', 'Open the library (save)'], ['Ctrl/⌘ P', 'Print dialog'],
  ['Ctrl/⌘ Z · Ctrl/⌘ ⇧ Z', 'Undo · redo'], ['Ctrl/⌘ C · Ctrl/⌘ V', 'Copy · paste'],
  ['Ctrl/⌘ D', 'Duplicate selection'], ['Ctrl/⌘ A', 'Select all on this side'],
  ['Delete / Backspace', 'Remove selection'], ['Arrow keys', 'Nudge (⇧ ×5 · ⌥ ×0.1 mm)'],
  ['Esc', 'Clear selection, select tool'], ['Ctrl/⌘ + wheel', 'Zoom at pointer'],
  ['Space / middle-drag', 'Pan the canvas'], ['Alt (while dragging)', 'Move without snapping'],
  ['Shift (while resizing)', 'Keep proportions'], ['Shift (while rotating)', '15° steps (handle)'],
  ['[ / ]', 'Rotate selection 15° (⌥ 1° · ⇧ 45°)'], ['? ', 'This shortcuts list'],
  ['V T B Q R E L Y I G', 'Tools: select, text, barcode, QR, rect, ellipse, line, symbol, image, table'],
];

function HelpDialog() {
  const close = () => useStore.getState().set({ dialog: null });
  return (
    <Modal title="Keyboard shortcuts" onClose={close} footer={<button class="btn primary" onClick={close}>Done</button>}>
      <dl class="shortcuts">
        {SHORTCUTS.map(([k, what]) => <div key={k}><dt><kbd>{k}</kbd></dt><dd>{what}</dd></div>)}
      </dl>
      <p class="hint">Hold <kbd>Alt</kbd> to move without snapping and double-click the inspector divider to collapse it.</p>
    </Modal>
  );
}

let importSeq = 0;
async function handleImport(file: File, confirmDrop = false) {
  const st = useStore.getState();
  if (printSubmit.inFlight) { st.toast('Wait for the current print to finish before opening another file.', 'error'); return; }
  if (file.size > 64 * 1024 * 1024) { appLog.warn('import refused: file too large', { file: file.name, bytes: file.size }); st.toast(`Could not import ${file.name}: file is larger than 64 MB.`, 'error'); return; }
  // A file dropped by accident must not silently replace unsaved work (the file picker is
  // an explicit choice and does not ask; a stray drag onto the canvas is not).
  if (confirmDrop && st.dirty && !confirm(`Open “${file.name}” and discard unsaved changes to “${st.doc.name}”?`)) return;
  // Concurrent imports (a slow .btw picked first, a .json second) must land in pick order,
  // and an import must never discard edits made while it was decoding.
  const seq = ++importSeq;
  const docAtStart = useStore.getState().doc;
  const recordsAtStart = useStore.getState().recordsVersion;
  try {
    appLog.debug('import started', { file: file.name, bytes: file.size });
    const res = await importFile(file);
    appLog.info('imported', { file: file.name, note: res.note, document: res.doc?.name, objects: res.doc?.objects.length, records: res.records?.length });
    if (seq !== importSeq) return; // a newer import superseded this one
    if (useStore.getState().doc !== docAtStart) {
      st.toast(`Import of ${file.name} discarded: the label changed while it was being read.`, 'error');
      return;
    }
    // Record edits made while decoding (on a non-inline source they don't touch `doc`) must
    // not be silently overwritten by a records-only import.
    if (!res.doc && res.records && useStore.getState().recordsVersion !== recordsAtStart) {
      st.toast(`Import of ${file.name} discarded: the records changed while the file was being read.`, 'error');
      return;
    }
    if (res.doc) st.openDocument(res.doc);
    if (res.records) st.setRecords(res.records);
    st.toast(res.note, 'success');
  } catch (e) {
    appLog.warn('import failed', { file: file.name, error: e });
    if (seq === importSeq) st.toast(`Could not import ${file.name}: ${(e as Error).message}`, 'error');
  }
}

function TopBar() {
  const account = useStore((s) => s.account);
  const pluginsAllowed = !account || account.role === 'admin' || account.features.plugins !== false;
  const printingAllowed = !account || ((account.role === 'operator' || account.role === 'designer' || account.role === 'admin') && (account.role === 'admin' || account.features.printing !== false));
  const docName = useStore((s) => s.doc.name);
  const canUndo = useStore((s) => s.history.length > 0);
  const canRedo = useStore((s) => s.future.length > 0);
  const theme = useStore((s) => s.theme);
  const dirty = useStore((s) => s.dirty);
  const lang = useStore((s) => s.lang);
  const languages = useLanguages();
  // A browser language or old stored code we do not translate must not leave the select blank.
  const uiLang = languages.some(([code]) => code === lang) ? lang : 'en';
  const t = useT();
  const s = useStore.getState;
  const fileRef = useRef<HTMLInputElement>(null);
  const [menu, setMenu] = useState<null | 'file' | 'export'>(null);
  const [nameDraft, setNameDraft] = useState<string | null>(null); // committed on blur/Enter, like CommitTextField
  const nameEscapeRef = useRef(false);
  const [exporting, setExporting] = useState(false);

  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    // Capture phase + stopPropagation: Escape closes ONLY the menu, not also the
    // canvas selection/tool in the designer's own (bubble-phase) handler.
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); setMenu(null); } };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const arm = () => addEventListener('pointerdown', close, { once: true });
    timer = setTimeout(arm, 0);
    addEventListener('keydown', onKey, true);
    return () => {
      clearTimeout(timer);
      removeEventListener('pointerdown', close);
      removeEventListener('keydown', onKey, true);
    };
  }, [menu]);

  // At phone widths the Export menu anchors to the button's left edge and can run past
  // the right edge of the viewport (body overflow is hidden): nudge it back inside.
  useEffect(() => {
    if (!menu) return;
    const raf = requestAnimationFrame(() => {
      const el = document.querySelector<HTMLElement>('.topbar .menu.right');
      if (!el || innerWidth > 700) return;
      // The menu's `pop` scale animation shrinks its rect mid-flight: derive the
      // unscaled right edge from the (scale-invariant) centre plus layout width.
      const r = el.getBoundingClientRect();
      const overflow = (r.left + r.width / 2 + el.offsetWidth / 2) - (innerWidth - 8);
      if (overflow > 0) el.style.left = `${-overflow}px`;
    });
    return () => cancelAnimationFrame(raf);
  }, [menu]);

  const doExport = async (f: RenderFormat) => {
    if (exporting) return;
    setMenu(null);
    setExporting(true);
    const st = s();
    try {
      const started = performance.now();
      appLog.debug(`export ${f}`, { document: st.doc.name, records: st.records.length });
      await exportDocument(st.doc, f, { ...(st.doc.defaults ?? {}), ...(st.records[st.activeRecord] ?? {}) }, 300, st.records.map((r) => ({ ...(st.doc.defaults ?? {}), ...r })));
      appLog.info(`exported ${f}`, { document: st.doc.name, ms: Math.round(performance.now() - started) });
      st.toast(`Exported ${f.toUpperCase()}`, 'success');
    } catch (e) { appLog.warn(`export ${f} failed`, { document: st.doc.name, error: e }); st.toast(`Export failed: ${(e as Error).message}`, 'error'); }
    finally { setExporting(false); }
  };

  return (
    <header class="topbar">
      <div class="brand"><img class="brand-mark" src="/logo.png" alt="" width={30} height={30} /><span class="brand-name">OpenLabel</span></div>
      <div class="menu-wrap">
        <button class="btn ghost" onPointerDown={(e) => e.stopPropagation()} onClick={() => setMenu(menu === 'file' ? null : 'file')} aria-expanded={menu === 'file'} aria-haspopup="menu"><Icon name="folder" size={15} /> {t('File')}</button>
        {menu === 'file' && (
          <div class="menu" role="menu" onPointerDown={(e) => e.stopPropagation()}>
            <button role="menuitem" onClick={() => { setMenu(null); s().newDocument(); }}><Icon name="file" size={15} /> {t('New label')}</button>
            <button role="menuitem" onClick={() => { setMenu(null); fileRef.current?.click(); }}><Icon name="upload" size={15} /> {t('Open / import…')} <kbd>.json .btw .xml</kbd></button>
            <button role="menuitem" onClick={() => { setMenu(null); s().set({ dialog: 'library' }); }}><Icon name="save" size={15} /> {t('Library…')} <kbd>Ctrl S</kbd></button>
            <button role="menuitem" onClick={() => { setMenu(null); saveJson(s().doc); }}><Icon name="download" size={15} /> {t('Download .label.json')}</button>
            {pluginsAllowed && <button role="menuitem" onClick={() => { setMenu(null); s().set({ dialog: 'plugins' }); }}><Icon name="layers" size={15} /> {t('Plugins…')}</button>}
            <button role="menuitem" onClick={() => { setMenu(null); s().set({ dialog: 'logs' }); }}><Icon name="file" size={15} /> {t('Logs…')}</button>
            <hr />
            <span class="menu-label">{t('Templates')}</span>
            {TEMPLATE_LIBRARY.map((tp) => (
              <button key={tp.id} role="menuitem" title={tp.description} onClick={() => { setMenu(null); if (s().dirty && !confirm(`Open the “${tp.name}” template and discard unsaved changes to “${s().doc.name}”?`)) return; s().loadTemplate(tp.id); }}>{tp.name}</button>
            ))}
          </div>
        )}
      </div>
      <input ref={fileRef} type="file" accept=".json,.btw,.xml" hidden onChange={async (e) => {
        const f = (e.target as HTMLInputElement).files?.[0];
        (e.target as HTMLInputElement).value = '';
        if (f) await handleImport(f);
      }} />
      <div class="btn-row tight">
        <IconButton icon="undo" label={`${t('Undo')} (Ctrl+Z)`} disabled={!canUndo} onClick={() => s().undo()} />
        <IconButton icon="redo" label={`${t('Redo')} (Ctrl+Shift+Z)`} disabled={!canRedo} onClick={() => s().redo()} />
      </div>
      <div class="doc-title" title={docName}>
        <input
          class="doc-name" value={nameDraft ?? docName} aria-label="Document name" spellcheck={false}
          onFocus={() => setNameDraft(docName)}
          onInput={(e) => setNameDraft((e.target as HTMLInputElement).value)}
          onBlur={() => {
            if (!nameEscapeRef.current && nameDraft !== null && nameDraft.trim() && nameDraft !== docName) s().patchDoc({ name: nameDraft }, 'name');
            nameEscapeRef.current = false;
            setNameDraft(null);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') (e.currentTarget as HTMLInputElement).blur();
            if (e.key === 'Escape') { e.preventDefault(); nameEscapeRef.current = true; setNameDraft(docName); (e.currentTarget as HTMLInputElement).value = docName; (e.currentTarget as HTMLInputElement).blur(); }
          }}
        />
        {dirty && <span class="dot" title="Unsaved changes" />}
      </div>
      <div class="spacer" />
      <button class="btn ghost account-btn" title={account ? `${account.username} · ${account.role} — your account` : 'Your account'} onClick={() => s().set({ dialog: 'account' })}><Icon name="user" size={15} /><span>{account?.username ?? 'Account'}</span></button>
      {account?.role === 'admin' && <button class="btn ghost" title="Manage users" onClick={() => s().set({ dialog: 'users' })}>Users</button>}
      <IconButton icon="help" label="Keyboard shortcuts (?)" onClick={() => s().set({ dialog: 'help' })} />
      <select class="mini lang" value={uiLang} aria-label={t('Language')} title={t('Language')} onChange={(e) => s().set({ lang: (e.target as HTMLSelectElement).value })}>
        {languages.map(([code, label]) => <option key={code} value={code}>{label}</option>)}
      </select>
      <IconButton icon={theme === 'dark' ? 'sun' : 'moon'} label="Toggle dark mode" onClick={() => s().set({ theme: theme === 'dark' ? 'light' : 'dark', pluginTheme: null })} />
      <div class="menu-wrap">
        <button class="btn" disabled={exporting} onPointerDown={(e) => e.stopPropagation()} onClick={() => setMenu(menu === 'export' ? null : 'export')} aria-expanded={menu === 'export'} aria-haspopup="menu"><Icon name="download" size={15} /> {exporting ? 'Exporting…' : t('Export')}</button>
        {menu === 'export' && (
          <div class="menu right" role="menu" onPointerDown={(e) => e.stopPropagation()}>
            {EXPORT_FORMATS.map(({ format, hint }) => (
              <button key={format} role="menuitem" disabled={exporting} onClick={() => void doExport(format)}>{format.toUpperCase()}<kbd>{hint}</kbd></button>
            ))}
          </div>
        )}
      </div>
      <button class="btn primary" disabled={!printingAllowed} title={printingAllowed ? undefined : 'Printing is disabled for your account'} onClick={() => s().set({ dialog: 'print' })}><Icon name="print" size={15} /> {t('Print')}</button>
    </header>
  );
}

function ToolRail({ tool, setTool }: { tool: ToolId; setTool: (t: ToolId) => void }) {
  const tr = useT();
  const pluginTypes = useStore((s) => s.plugins.objectTypes);
  return (
    <nav class="toolrail" aria-label="Tools">
      {tools.map((t) => (
        <button key={t.id} class={tool === t.id ? 'active' : ''} title={`${tr(t.label)} (${t.key.toUpperCase()})`} aria-label={tr(t.label)} aria-pressed={tool === t.id} onClick={() => setTool(t.id)}>
          <Icon name={t.icon} size={20} />
          <span>{tr(t.label)}</span>
        </button>
      ))}
      {pluginTypes.length > 0 && <hr class="toolrail-sep" />}
      {pluginTypes.map((pt) => {
        const id = pluginToolId(pt.type);
        return (
          <button key={id} class={`plugin-tool${tool === id ? ' active' : ''}`} title={`${tr(pt.label)} — from ${pt.pluginName}`} aria-label={tr(pt.label)} aria-pressed={tool === id}
            onClick={() => { loadPlugin(pt.pluginId); setTool(id); }}>
            <svg class="icon" width={20} height={20} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d={pt.icon ?? 'M4 4h16v16H4z'} />
            </svg>
            <span>{tr(pt.label)}</span>
          </button>
        );
      })}
    </nav>
  );
}

function StatusBar() {
  const grid = useStore((s) => s.grid);
  const snap = useStore((s) => s.snap);
  const showGrid = useStore((s) => s.showGrid);
  const side = useStore((s) => s.side);
  const sides = useStore((s) => s.doc.page.sides);
  const page = useStore((s) => s.doc.page);
  const count = useStore((s) => s.doc.objects.length);
  const sel = useStore((s) => s.selected.length);
  const selObj = useStore((s) => (s.selected.length === 1 ? s.doc.objects.find((o) => o.id === s.selected[0]) : undefined));
  const s = useStore.getState;
  const t = useT();
  return (
    <footer class="statusbar">
      <span class="status-size">{+page.width.toFixed(2)} × {+page.height.toFixed(2)} {page.unit}{page.columns * page.rows > 1 ? ` · ${page.columns}×${page.rows} sheet` : ''}</span>
      <span>{count} {t('objects')}{sel ? ` · ${sel} ${t('selected')}` : ''}</span>
      {selObj && <span class="status-size">{selObj.name ?? selObj.type}: {+selObj.width.toFixed(2)} × {+selObj.height.toFixed(2)} {selObj.unit}</span>}
      {sides === 2 && (
        <div class="seg small" role="group" aria-label="Label side">
          <button class={side === 'front' ? 'active' : ''} aria-pressed={side === 'front'} onClick={() => s().set({ side: 'front' })}>{t('Front')}</button>
          <button class={side === 'back' ? 'active' : ''} aria-pressed={side === 'back'} onClick={() => s().set({ side: 'back' })}>{t('Back')}</button>
        </div>
      )}
      <div class="spacer" />
      <span class="status-hint">Ctrl+wheel to zoom</span>
      <IconButton icon="grid" label="Show grid" active={showGrid} onClick={() => s().set({ showGrid: !showGrid })} />
      <IconButton icon="magnet" label="Snap to grid" active={snap} onClick={() => s().set({ snap: !snap })} />
      <select class="mini" value={grid} aria-label="Grid size" onChange={(e) => s().set({ grid: Number((e.target as HTMLSelectElement).value) })}>
        {[0.5, 1, 2, 2.5, 5].map((g) => <option key={g} value={g}>{g} mm</option>)}
      </select>
    </footer>
  );
}

function Toasts() {
  const toasts = useStore((s) => s.toasts);
  return (
    <div class="toasts" role="status" aria-live="polite">
      {toasts.map((t) => (
        <div key={t.id} class={`toast ${t.kind}`} onClick={() => useStore.getState().dismiss(t.id)}>
          <span>{t.text}</span>
          <button type="button" class="toast-x" aria-label="Dismiss notification" onClick={(e) => { e.stopPropagation(); useStore.getState().dismiss(t.id); }}>
            <Icon name="x" size={13} />
          </button>
        </div>
      ))}
    </div>
  );
}

/** Follow the open library document: tell the user when somebody else saves a newer revision. */
function useLiveUpdates() {
  const id = useStore((s) => s.remote?.id);
  const authVersion = useStore((s) => s.authVersion);
  useEffect(() => {
    if (!id) return;
    let stopped = false;
    let ctl: AbortController | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let delay = 1000;
    const connect = async () => {
      if (stopped) return;
      ctl = new AbortController();
      let fatal = false;
      let gotData = false;
      try {
        const token = getCsrfToken() ? null : storedToken();
        const res = await fetch(`/api/documents/${encodeURIComponent(id)}/events`, { signal: ctl.signal, credentials: 'same-origin', headers: token ? { authorization: `Bearer ${token}` } : {} });
        if (!res.ok || !res.body) {
          if (res.status === 401 || res.status === 403) fatal = true; // retrying without credentials will never succeed (a token fix bumps authVersion and restarts us)
          throw new Error(`events HTTP ${res.status}`);
        }
        // The stream carries only future changes: catch up on saves made while disconnected.
        void api<{ rev: number }>(`/api/documents/${encodeURIComponent(id)}`).then((r) => {
          const st = useStore.getState();
          if (st.remote?.id === id && r.rev > st.remote.rev) st.set({ staleRev: Math.max(st.staleRev ?? 0, r.rev) });
        }).catch(() => undefined);
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buf = '';
        for (;;) {
          if (stopped) { await reader.cancel().catch(() => undefined); return; }
          const { value, done } = await reader.read();
          if (done) break;
          // Only a stream that actually delivered data earns a backoff reset: a proxy
          // that accepts then immediately closes must keep backing off, not loop at 1 s.
          if (!gotData) { gotData = true; delay = 1000; }
          buf += decoder.decode(value, { stream: true });
          if (buf.length > 1_000_000) buf = buf.slice(-1000); // never let a chatty stream grow unbounded
          let i: number;
          while ((i = buf.indexOf('\n\n')) >= 0) {
            const chunk = buf.slice(0, i); buf = buf.slice(i + 2);
            if (!chunk.startsWith('event: change')) continue;
            const data = /^data: (.*)$/m.exec(chunk)?.[1];
            if (!data) continue;
            let e: { rev?: number; deleted?: boolean };
            try { e = JSON.parse(data) as { rev?: number; deleted?: boolean }; } catch { continue; } // one bad event must not kill the stream
            const st = useStore.getState();
            if (e.deleted) {
              st.toast('This label was deleted on the server', 'error');
              stopped = true; // terminal for this id: following a deleted document only 404-loops
              await reader.cancel().catch(() => undefined);
              return;
            }
            if (e.rev !== undefined && st.remote?.id === id && e.rev > st.remote.rev) st.set({ staleRev: Math.max(st.staleRev ?? 0, e.rev) });
          }
        }
        throw new Error('event stream closed');
      } catch {
        if (stopped || fatal) return;
      }
      retry = setTimeout(() => void connect(), delay);
      delay = Math.min(delay * 2, 30_000);
    };
    void connect();
    return () => { stopped = true; ctl?.abort(); if (retry) clearTimeout(retry); };
  }, [id, authVersion]);
}

function StaleBanner() {
  const rev = useStore((s) => s.staleRev);
  if (rev === null) return null;
  return (
    <div class="banner" role="alert">
      Someone saved a newer version of this label (revision {rev}).
      <button class="btn small" onClick={() => useStore.getState().set({ dialog: 'library' })}>Open library</button>
      <button class="btn small ghost" onClick={() => useStore.getState().set({ staleRev: null })}>Dismiss</button>
    </div>
  );
}
