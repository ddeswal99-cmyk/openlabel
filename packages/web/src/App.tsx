import { useEffect, useRef, useState } from 'preact/hooks';
import { TEMPLATE_LIBRARY, toMm, type RenderFormat } from '@openlabel/core';
import { readLocal, useStore } from './store';
import { EXPORT_FORMATS, exportDocument, importFile, saveJson } from './io';
import { LANGUAGES, useT } from './i18n';
import { loadServerFonts } from './fonts';
import { Icon, IconButton } from './ui';
import { Canvas, onSide } from './components/Canvas';
import { Inspector } from './components/Inspector';
import { LibraryDialog, PrintDialog, WizardDialog } from './components/Dialogs';
import { FormPage } from './components/FormPage';
import { tools, type ToolId } from './components/tools';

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
  const theme0 = useStore((s) => s.theme);
  useEffect(() => { document.documentElement.dataset.theme = theme0; }, [theme0]);
  const form = /^#\/form\/(.+)$/.exec(hash);
  if (form) {
    // A malformed percent-escape must show the not-found page, not crash the app.
    let id = form[1]!;
    try { id = decodeURIComponent(id); } catch { /* keep the raw id */ }
    return <FormPage id={id} />;
  }
  return <Designer />;
}

function Designer() {
  const theme = useStore((s) => s.theme);
  const dialog = useStore((s) => s.dialog);
  const [tool, setTool] = useState<ToolId>('select');
  const s = useStore.getState;

  useEffect(() => { document.documentElement.dataset.theme = theme; }, [theme]);
  useEffect(() => { void loadServerFonts(); }, []);
  useLiveUpdates();

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const st = s();
      const mod = e.ctrlKey || e.metaKey;
      const key = e.key.toLowerCase();
      if (mod && key === 's') { e.preventDefault(); st.set({ dialog: 'library' }); return; }
      if (mod && key === 'p') { e.preventDefault(); st.set({ dialog: 'print' }); return; }
      if (typing(e.target) || st.dialog) return;
      if (mod && key === 'z' && !e.shiftKey) { e.preventDefault(); st.undo(); }
      else if (mod && (key === 'y' || (key === 'z' && e.shiftKey))) { e.preventDefault(); st.redo(); }
      else if (mod && key === 'c') st.copy();
      else if (mod && key === 'v') st.paste();
      else if (mod && key === 'd') { e.preventDefault(); st.duplicateSelected(); }
      else if (mod && key === 'a') { e.preventDefault(); st.select(st.doc.objects.filter((o) => !o.locked && onSide(o, st.doc, st.side)).map((o) => o.id)); }
      else if (key === 'delete' || key === 'backspace') { e.preventDefault(); st.removeSelected(); }
      else if (key === 'escape') { st.select(null); setTool('select'); }
      else if (key.startsWith('arrow') && st.selected.length) {
        e.preventDefault();
        const step = e.shiftKey ? 5 : e.altKey ? 0.1 : st.grid;
        const dx = key === 'arrowleft' ? -step : key === 'arrowright' ? step : 0;
        const dy = key === 'arrowup' ? -step : key === 'arrowdown' ? step : 0;
        const patches = Object.fromEntries(st.doc.objects.filter((o) => st.selected.includes(o.id) && !o.locked)
          .map((o) => [o.id, { x: +(o.x + dx / toMm(1, o.unit)).toFixed(3), y: +(o.y + dy / toMm(1, o.unit)).toFixed(3) }]));
        st.updateObjects(patches, 'nudge');
      } else if (!mod && !e.altKey) {
        const t = tools.find((x) => x.key === key);
        if (t) setTool(t.id);
      }
    };
    const onUnload = (e: BeforeUnloadEvent) => { if (s().dirty) e.preventDefault(); };
    const onDrop = async (e: DragEvent) => {
      const file = e.dataTransfer?.files[0];
      if (!file) return;
      e.preventDefault();
      await handleImport(file);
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
      <div class="workspace">
        <ToolRail tool={tool} setTool={setTool} />
        <main class="canvas-area"><Canvas tool={tool} setTool={setTool} /></main>
        <Inspector />
      </div>
      <StatusBar />
      <Toasts />
      {dialog === 'print' && <PrintDialog />}
      {dialog === 'library' && <LibraryDialog />}
      {dialog === 'wizard' && <WizardDialog />}
    </div>
  );
}

async function handleImport(file: File) {
  const st = useStore.getState();
  try {
    const res = await importFile(file);
    if (res.doc) st.openDocument(res.doc);
    if (res.records) st.setRecords(res.records);
    st.toast(res.note, 'success');
  } catch (e) {
    st.toast(`Could not import ${file.name}: ${(e as Error).message}`, 'error');
  }
}

function TopBar() {
  const doc = useStore((s) => s.doc);
  const canUndo = useStore((s) => s.history.length > 0);
  const canRedo = useStore((s) => s.future.length > 0);
  const theme = useStore((s) => s.theme);
  const dirty = useStore((s) => s.dirty);
  const lang = useStore((s) => s.lang);
  // A browser language or old stored code we do not translate must not leave the select blank.
  const uiLang = LANGUAGES.some(([code]) => code === lang) ? lang : 'en';
  const t = useT();
  const s = useStore.getState;
  const fileRef = useRef<HTMLInputElement>(null);
  const [menu, setMenu] = useState<null | 'file' | 'export'>(null);

  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    const t = setTimeout(() => addEventListener('pointerdown', close, { once: true }));
    return () => { clearTimeout(t); removeEventListener('pointerdown', close); };
  }, [menu]);

  const doExport = async (f: RenderFormat) => {
    setMenu(null);
    const st = s();
    try {
      await exportDocument(st.doc, f, { ...(st.doc.defaults ?? {}), ...(st.records[st.activeRecord] ?? {}) }, 300, st.records.map((r) => ({ ...(st.doc.defaults ?? {}), ...r })));
      st.toast(`Exported ${f.toUpperCase()}`, 'success');
    } catch (e) { st.toast(`Export failed: ${(e as Error).message}`, 'error'); }
  };

  return (
    <header class="topbar">
      <div class="brand"><Icon name="logo" size={20} /><span>OpenLabel</span></div>
      <div class="menu-wrap">
        <button class="btn ghost" onClick={() => setMenu(menu === 'file' ? null : 'file')} aria-expanded={menu === 'file'}><Icon name="folder" size={15} /> {t('File')}</button>
        {menu === 'file' && (
          <div class="menu" onPointerDown={(e) => e.stopPropagation()}>
            <button onClick={() => { setMenu(null); s().newDocument(); }}><Icon name="file" size={15} /> {t('New label')}</button>
            <button onClick={() => { setMenu(null); fileRef.current?.click(); }}><Icon name="upload" size={15} /> {t('Open / import…')} <kbd>.json .btw .xml</kbd></button>
            <button onClick={() => { setMenu(null); s().set({ dialog: 'library' }); }}><Icon name="save" size={15} /> {t('Library…')} <kbd>Ctrl S</kbd></button>
            <button onClick={() => { setMenu(null); saveJson(s().doc); s().markSaved(); }}><Icon name="download" size={15} /> {t('Download .label.json')}</button>
            <hr />
            <span class="menu-label">{t('Templates')}</span>
            {TEMPLATE_LIBRARY.map((t) => (
              <button key={t.id} title={t.description} onClick={() => { setMenu(null); s().loadTemplate(t.id); }}>{t.name}</button>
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
      <div class="doc-title" title={doc.name}>{doc.name}{dirty && <span class="dot" title="Unsaved changes" />}</div>
      <div class="spacer" />
      <select class="mini lang" value={uiLang} aria-label={t('Language')} title={t('Language')} onChange={(e) => s().set({ lang: (e.target as HTMLSelectElement).value })}>
        {LANGUAGES.map(([code, label]) => <option key={code} value={code}>{label}</option>)}
      </select>
      <IconButton icon={theme === 'dark' ? 'sun' : 'moon'} label="Toggle dark mode" onClick={() => s().set({ theme: theme === 'dark' ? 'light' : 'dark' })} />
      <div class="menu-wrap">
        <button class="btn" onClick={() => setMenu(menu === 'export' ? null : 'export')}><Icon name="download" size={15} /> {t('Export')}</button>
        {menu === 'export' && (
          <div class="menu right" onPointerDown={(e) => e.stopPropagation()}>
            {EXPORT_FORMATS.map(({ format, hint }) => (
              <button key={format} onClick={() => void doExport(format)}>{format.toUpperCase()}<kbd>{hint}</kbd></button>
            ))}
          </div>
        )}
      </div>
      <button class="btn primary" onClick={() => s().set({ dialog: 'print' })}><Icon name="print" size={15} /> {t('Print')}</button>
    </header>
  );
}

function ToolRail({ tool, setTool }: { tool: ToolId; setTool: (t: ToolId) => void }) {
  const tr = useT();
  return (
    <nav class="toolrail" aria-label="Tools">
      {tools.map((t) => (
        <button key={t.id} class={tool === t.id ? 'active' : ''} title={`${tr(t.label)} (${t.key.toUpperCase()})`} aria-label={tr(t.label)} aria-pressed={tool === t.id} onClick={() => setTool(t.id)}>
          <Icon name={t.icon} size={20} />
        </button>
      ))}
    </nav>
  );
}

function StatusBar() {
  const zoom = useStore((s) => s.zoom);
  const grid = useStore((s) => s.grid);
  const snap = useStore((s) => s.snap);
  const showGrid = useStore((s) => s.showGrid);
  const side = useStore((s) => s.side);
  const sides = useStore((s) => s.doc.page.sides);
  const page = useStore((s) => s.doc.page);
  const count = useStore((s) => s.doc.objects.length);
  const sel = useStore((s) => s.selected.length);
  const s = useStore.getState;
  const t = useT();
  const fit = () => {
    const area = document.querySelector('.canvas-area')!.getBoundingClientRect();
    const w = toMm(page.width, page.unit) * (96 / 25.4), h = toMm(page.height, page.unit) * (96 / 25.4);
    s().set({ zoom: Math.max(0.25, Math.min(12, Math.min((area.width - 140) / w, (area.height - 140) / h))) });
  };
  return (
    <footer class="statusbar">
      <span>{+page.width.toFixed(2)} × {+page.height.toFixed(2)} {page.unit}{page.columns * page.rows > 1 ? ` · ${page.columns}×${page.rows} sheet` : ''}</span>
      <span>{count} {t('objects')}{sel ? ` · ${sel} ${t('selected')}` : ''}</span>
      {sides === 2 && (
        <div class="seg small">
          <button class={side === 'front' ? 'active' : ''} onClick={() => s().set({ side: 'front' })}>{t('Front')}</button>
          <button class={side === 'back' ? 'active' : ''} onClick={() => s().set({ side: 'back' })}>{t('Back')}</button>
        </div>
      )}
      <div class="spacer" />
      <IconButton icon="grid" label="Show grid" active={showGrid} onClick={() => s().set({ showGrid: !showGrid })} />
      <IconButton icon="magnet" label="Snap to grid" active={snap} onClick={() => s().set({ snap: !snap })} />
      <select class="mini" value={grid} aria-label="Grid size" onChange={(e) => s().set({ grid: Number((e.target as HTMLSelectElement).value) })}>
        {[0.5, 1, 2, 2.5, 5].map((g) => <option key={g} value={g}>{g} mm</option>)}
      </select>
      <span class="divider" />
      <IconButton icon="minus" label="Zoom out" onClick={() => s().set({ zoom: Math.max(0.25, zoom / 1.25) })} />
      <button class="zoom-label" onClick={() => s().set({ zoom: 1 })} title="Actual size">{Math.round(zoom * 100)}%</button>
      <IconButton icon="plus" label="Zoom in" onClick={() => s().set({ zoom: Math.min(12, zoom * 1.25) })} />
      <IconButton icon="fit" label="Fit to window" onClick={fit} />
    </footer>
  );
}

function Toasts() {
  const toasts = useStore((s) => s.toasts);
  return (
    <div class="toasts" role="status" aria-live="polite">
      {toasts.map((t) => (
        <div key={t.id} class={`toast ${t.kind}`} onClick={() => useStore.getState().dismiss(t.id)}>{t.text}</div>
      ))}
    </div>
  );
}

/** Follow the open library document: tell the user when somebody else saves a newer revision. */
function useLiveUpdates() {
  const id = useStore((s) => s.remote?.id);
  useEffect(() => {
    if (!id) return;
    const ctl = new AbortController();
    const token = readLocal('openlabel:token');
    (async () => {
      try {
        const res = await fetch(`/api/documents/${encodeURIComponent(id)}/events`, { signal: ctl.signal, headers: token ? { authorization: `Bearer ${token}` } : {} });
        const reader = res.body?.getReader();
        if (!reader) return;
        const decoder = new TextDecoder();
        let buf = '';
        for (;;) {
          const { value, done } = await reader.read();
          if (done) return;
          buf += decoder.decode(value, { stream: true });
          let i: number;
          while ((i = buf.indexOf('\n\n')) >= 0) {
            const chunk = buf.slice(0, i); buf = buf.slice(i + 2);
            const data = /^data: (.*)$/m.exec(chunk)?.[1];
            if (!data || !chunk.startsWith('event: change')) continue;
            const e = JSON.parse(data) as { rev?: number; deleted?: boolean };
            const st = useStore.getState();
            if (e.deleted) st.toast('This label was deleted on the server', 'error');
            else if (e.rev !== undefined && st.remote && e.rev > st.remote.rev) st.set({ staleRev: e.rev });
          }
        }
      } catch { /* closed or unauthorised: live updates are optional */ }
    })();
    return () => ctl.abort();
  }, [id]);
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
