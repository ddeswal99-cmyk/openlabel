import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { MAX_DIMENSION_MM, STOCK_PRESETS, TEMPLATE_LIBRARY, applyStock, emptyDocument, newId, sheetGrid, type LabelDocument, type StockPreset } from '@openlabel/core';
import { ApiError, api, printSubmit, readLocal, reloadApp, removeLocal, repairMargins, storedToken, useStore, writeLocal } from '../store';
import { useT } from '../i18n';
import { download } from '../io';
import { logFor } from '../log';

const printLog = logFor('print');
const libLog = logFor('library');
import { availableTransports, ensureTransport, isPluginTransportId, normalizeTransportId, transportRender } from '../transports';
import type { PrintTransportDef } from '@openlabel/core';
import { Field, Icon, Modal, NumberField, Select, TextField, Toggle } from '../ui';

type Transport = string;
type PFormat = 'zpl' | 'epl' | 'tspl' | 'tspl2' | 'pdf' | 'png';

const saved = <T,>(key: string, fallback: T): T => {
  try {
    const raw = readLocal(key);
    if (!raw) return fallback;
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? { ...fallback, ...(parsed as Partial<T>) } : fallback;
  } catch { return fallback; }
};

// ---------------------------------------------------------------------------------------------
// New label wizard: 1) choose the label stock, 2) choose what to start with
// ---------------------------------------------------------------------------------------------
export function WizardDialog() {
  const s = useStore.getState;
  const t = useT();
  const [stockId, setStockId] = useState<string>('keep');
  const [templateId, setTemplateId] = useState<string>('blank');
  const [query, setQuery] = useState('');
  const [custom, setCustom] = useState({ w: 100, h: 50 });
  const [customMargin, setCustomMargin] = useState({ top: 0, right: 1.3, bottom: 0, left: 1.3 });
  const customPreset = (): StockPreset => ({
    id: 'custom', group: 'Thermal roll', label: 'Custom', width: custom.w, height: custom.h,
    // Margins must leave a design area even after the size was reduced below them.
    margin: { ...customMargin, ...repairMargins({ width: custom.w, height: custom.h, margin: customMargin, columns: 1, rows: 1 }) },
  });
  const [creating, setCreating] = useState(false);
  const createSeq = useRef(0);
  useEffect(() => () => { createSeq.current++; }, []);
  const close = () => { createSeq.current++; s().set({ dialog: null }); };
  const q = query.trim().toLowerCase();
  // Built-in presets plus those contributed by plugins (ids qualified as <plugin>:<id>).
  const pluginStock = useStore((st) => st.plugins.stockPresets);
  const allStock = useMemo<StockPreset[]>(() => [...STOCK_PRESETS, ...pluginStock], [pluginStock]);
  const stock = useMemo(() => allStock.filter((p) => !q || p.label.toLowerCase().includes(q) || p.group.toLowerCase().includes(q)), [q, allStock]);
  const groups = ['Thermal roll', 'Sheet', 'Tag'] as const;
  const [userTemplates, setUserTemplates] = useState<{ id: string; name: string; description: string }[]>([]);
  useEffect(() => {
    let live = true;
    api<{ id: string; name: string; description: string }[]>('/api/templates').then((l) => { if (live) setUserTemplates(l.filter((x) => x.id.startsWith('user:') || x.id.startsWith('plugin:'))); }).catch(() => undefined);
    return () => { live = false; };
  }, []);

  // Rough shape preview: the physical sheet (with margins/gaps and the label grid) scaled
  // to fit — updates live when a stock preset is picked or custom dimensions change.
  const preview = useMemo(() => {
    const entry = TEMPLATE_LIBRARY.find((x) => x.id === templateId);
    let preset: StockPreset | undefined;
    if (stockId === 'custom') preset = customPreset();
    else if (stockId !== 'keep') preset = allStock.find((p) => p.id === stockId);
    const basePage = entry ? entry.build().page : emptyDocument('preview').page;
    if (!entry && !preset) return null;
    const page = preset ? applyStock(basePage, preset) : basePage;
    return { g: sheetGrid(page), preset };
  }, [stockId, templateId, custom.w, custom.h, customMargin, allStock]);
  const fmtMm = (n: number) => `${+n.toFixed(1)} mm`;

  const create = async () => {
    if (creating) return;
    if (s().dirty && !confirm(`Create a new label and discard unsaved changes to “${s().doc.name}”?`)) return;
    const seq = ++createSeq.current;
    setCreating(true);
    try {
      let doc: LabelDocument;
      const entry = TEMPLATE_LIBRARY.find((x) => x.id === templateId);
      if (templateId.startsWith('user:') || templateId.startsWith('plugin:')) doc = await api<LabelDocument>(`/api/templates/${encodeURIComponent(templateId)}`);
      else doc = entry ? entry.build() : emptyDocument('Untitled label');
      if (createSeq.current !== seq) return; // cancelled (or superseded) while fetching
      let preset: StockPreset | undefined;
      if (stockId === 'custom') preset = customPreset();
      else if (stockId !== 'keep') preset = allStock.find((p) => p.id === stockId);
      if (preset) doc = { ...doc, page: applyStock(doc.page, preset) };
      // newId() has a fallback outside secure contexts (crypto.randomUUID is missing on plain LAN HTTP).
      s().openDocument({ ...doc, id: newId(), name: templateId === 'blank' && preset ? preset.label.split(' — ')[0]! : doc.name }, 'New label created');
      close();
    } catch (e) {
      if (createSeq.current === seq) s().toast(`Could not create the label: ${(e as Error).message}`, 'error');
    } finally {
      if (createSeq.current === seq) setCreating(false);
    }
  };

  return (
    <Modal title={t('New label')} onClose={close} wide footer={<>
      <button class="btn" onClick={close}>{t('Cancel')}</button>
      <button class="btn primary" disabled={creating} onClick={() => void create()}>{t('Create')}</button>
    </>}>
      <div class="wizard">
        {/* Disabled while creating: the create closure captured the selections at click
            time, so changing them mid-fetch must not silently create the old choice. */}
        <fieldset disabled={creating} style={{ border: 0, padding: 0, margin: 0, minWidth: 0, display: 'contents' }}>
        <div>
          <h3>1 · {t('Label stock')}</h3>
          <input type="search" placeholder={t('Search…')} value={query} onInput={(e) => setQuery((e.target as HTMLInputElement).value)} aria-label={t('Search…')} />
          <div class="stock-list" role="listbox">
            <button type="button" class={`stock${stockId === 'keep' ? ' active' : ''}`} role="option" aria-selected={stockId === 'keep'} onClick={() => setStockId('keep')}>Keep the template’s own size</button>
            {groups.map((g) => {
              const items = stock.filter((p) => p.group === g);
              return items.length ? (
                <div key={g}>
                  <div class="menu-label">{g}</div>
                  {items.map((p) => (
                    <button key={p.id} type="button" role="option" aria-selected={stockId === p.id} class={`stock${stockId === p.id ? ' active' : ''}`} onClick={() => setStockId(p.id)}>
                      <span>{p.label}</span>{(p.columns ?? 1) * (p.rows ?? 1) > 1 && <em>{(p.columns ?? 1) * (p.rows ?? 1)}-up</em>}
                    </button>
                  ))}
                </div>
              ) : null;
            })}
            {!stock.length && q && <p class="hint">No stock preset matches “{query}”.</p>}
            <button type="button" role="option" aria-selected={stockId === 'custom'} class={`stock${stockId === 'custom' ? ' active' : ''}`} onClick={() => setStockId('custom')}>{t('Custom size')}</button>
          </div>
          {stockId === 'custom' && (
            <>
              <div class="grid2" style="margin-top:8px">
                <NumberField label={`${t('Width')} (mm)`} value={custom.w} min={5} max={MAX_DIMENSION_MM} onChange={(v) => setCustom({ ...custom, w: v })} />
                <NumberField label={`${t('Height')} (mm)`} value={custom.h} min={5} max={MAX_DIMENSION_MM} onChange={(v) => setCustom({ ...custom, h: v })} />
              </div>
              <div class="menu-label" style="margin-top:10px">{t('Margins')} (mm)</div>
              <div class="grid2">
                <NumberField label={t('Top')} suffix="mm" value={customMargin.top} min={0} max={Math.max(0, custom.h - customMargin.bottom - 0.1)} step={0.1}
                  onChange={(v) => setCustomMargin({ ...customMargin, top: v })} />
                <NumberField label={t('Right')} suffix="mm" value={customMargin.right} min={0} max={Math.max(0, custom.w - customMargin.left - 0.1)} step={0.1}
                  onChange={(v) => setCustomMargin({ ...customMargin, right: v })} />
                <NumberField label={t('Bottom')} suffix="mm" value={customMargin.bottom} min={0} max={Math.max(0, custom.h - customMargin.top - 0.1)} step={0.1}
                  onChange={(v) => setCustomMargin({ ...customMargin, bottom: v })} />
                <NumberField label={t('Left')} suffix="mm" value={customMargin.left} min={0} max={Math.max(0, custom.w - customMargin.right - 0.1)} step={0.1}
                  onChange={(v) => setCustomMargin({ ...customMargin, left: v })} />
              </div>
              <p class="hint">{t('Margins are inside the page size — the design area is the size minus margins.')}</p>
            </>
          )}
        </div>
        <div>
          <h3>2 · {t('Start with')}</h3>
          <div class="stock-list" role="listbox">
            <button type="button" role="option" aria-selected={templateId === 'blank'} class={`stock${templateId === 'blank' ? ' active' : ''}`} onClick={() => setTemplateId('blank')}>{t('Blank label')}</button>
            {[...TEMPLATE_LIBRARY.filter((x) => x.id !== 'blank'), ...userTemplates.map((u) => ({ ...u, build: () => emptyDocument(u.name) }))].map((x) => (
              <button key={x.id} type="button" role="option" aria-selected={templateId === x.id} class={`stock${templateId === x.id ? ' active' : ''}`} onClick={() => setTemplateId(x.id)} title={x.description}>
                <span>{x.name}<small>{x.description}</small></span>
              </button>
            ))}
          </div>
        </div>
        </fieldset>
      </div>
      <div class="wizard-preview" aria-live="polite">
        {preview ? (() => {
          const { g, preset } = preview;
          const scale = Math.min(260 / Math.max(1, g.width), 108 / Math.max(1, g.height));
          const cells = g.cols * g.rows;
          return (
            <>
              <div class="wizard-preview-stage">
                <div class={`wizard-sheet${cells === 1 ? ' single' : ''}`} style={{ width: `${g.width * scale}px`, height: `${g.height * scale}px` }}>
                  {cells <= 120
                    ? Array.from({ length: g.rows }, (_, r) => Array.from({ length: g.cols }, (_, c) => (
                      <span
                        key={`${r}-${c}`}
                        class={`wizard-cell${r === 0 && c === 0 ? ' first' : ''}`}
                        style={{
                          left: `${(g.left + c * (g.cellW + g.gapX)) * scale}px`,
                          top: `${(g.top + r * (g.cellH + g.gapY)) * scale}px`,
                          width: `${g.cellW * scale}px`, height: `${g.cellH * scale}px`,
                        }}
                      >
                        {r === 0 && c === 0 && <span class="wizard-cell-arrow" aria-hidden="true" />}
                      </span>
                    )))
                    : <span class="wizard-sheet-note">{cells}-up sheet</span>}
                </div>
              </div>
              <p class="hint">
                {fmtMm(g.cellW)} × {fmtMm(g.cellH)} label
                {cells > 1 || g.left > 0 || g.right > 0 || g.top > 0 || g.bottom > 0 || g.gapX > 0 || g.gapY > 0
                  ? ` · sheet ${fmtMm(g.width)} × ${fmtMm(g.height)}${cells > 1 ? ` (${g.cols} × ${g.rows} per sheet)` : ''} · ▼ label you design`
                  : ''}
                {preset ? ` · ${preset.label}` : ''}
              </p>
            </>
          );
        })() : <p class="hint">No preview for server templates — the size comes from the template.</p>}
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------------------------------------
// Print
// ---------------------------------------------------------------------------------------------
export function PrintDialog() {
  const s = useStore.getState;
  const t = useT();
  const records = useStore((st) => st.records);
  const [cfg, setCfg] = useState(() => {
    const c = saved('openlabel:print', {
      transport: 'tcp' as Transport, format: 'zpl' as PFormat, host: '', port: 9100, printer: '', path: '', backup: '', dpi: 203,
      fileMode: 'download' as 'download' | 'server',
    });
    // The label's own printer resolution (page settings) wins: stretched barcodes are previewed at it.
    const pageDpi = useStore.getState().doc.page.printer?.dpi;
    return { ...c, transport: normalizeTransportId(String(c.transport)), ...(pageDpi ? { dpi: pageDpi } : {}) };
  });
  const [copies, setCopies] = useState(1);
  const [scope, setScope] = useState<'current' | 'all' | 'source'>('current');
  const [system, setSystem] = useState<{ names: string[]; platform: string }>({ names: [], platform: 'linux' });
  const [busy, setBusy] = useState(false);
  const [testBusy, setTestBusy] = useState(false);
  const [password, setPassword] = useState('');
  const [needPassword, setNeedPassword] = useState(false);
  const [check, setCheck] = useState<{ ok: boolean; text: string } | null>(null);
  const checkSeq = useRef(0);
  const cfgRef = useRef(cfg);
  cfgRef.current = cfg;
  const [transportDef, setTransportDef] = useState<PrintTransportDef | undefined>(undefined);
  const [transportMissing, setTransportMissing] = useState(false);
  const [pluginBusy, setPluginBusy] = useState(false);
  const panelRef = useRef<HTMLDivElement>(null);
  // Any config edit invalidates an in-flight printer check (its answer names the old host/port).
  const up = (p: Partial<typeof cfg>) => { checkSeq.current++; setCfg((prev) => ({ ...prev, ...p })); };
  const sysTransport: Transport = system.platform === 'win32' ? 'windows' : 'cups';
  // Print destinations the account may use (the server enforces the same switches).
  const account = useStore((st) => st.account);
  const can = (f: string) => !account || account.role === 'admin' || account.features[f] !== false;
  const canDownload = can('printDownload');
  const canServerFile = can('printFile');
  const builtins = ([['tcp', t('Network printer'), can('printNetwork')], [sysTransport, t('System printer'), can('printSystem')], ['file', t('Save to file'), canDownload || canServerFile]] as const)
    .filter(([, , ok]) => ok).map(([v, l]) => [v, l] as const);
  // Plugin transports print from the browser (the server cannot gate them): offered only with printing on.
  const plugins = can('printing') ? availableTransports() : [];
  const wantedTransport: Transport = cfg.transport === 'cups' || cfg.transport === 'windows' ? sysTransport : normalizeTransportId(cfg.transport);
  // A remembered destination the account can no longer use falls back to the first allowed one.
  const active: Transport = builtins.some(([v]) => v === wantedTransport) || isPluginTransportId(wantedTransport)
    ? wantedTransport : (builtins[0]?.[0] ?? plugins[0]?.id ?? wantedTransport);
  const isPlugin = isPluginTransportId(active);
  // Re-render when the server's transport contributions arrive/change.
  useStore((st) => st.plugins.printTransports);

  // Load the selected plugin transport's code (once), then mount its settings panel.
  useEffect(() => {
    if (!isPlugin) { setTransportDef(undefined); setTransportMissing(false); return; }
    let live = true;
    setTransportMissing(false);
    setTransportDef(undefined); // never show the previous transport's panel while this one loads
    void ensureTransport(active).then((d) => {
      if (!live) return;
      setTransportDef(d);
      if (!d) setTransportMissing(true);
    }).catch(() => { if (live) { setTransportDef(undefined); setTransportMissing(true); } });
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active]);
  useEffect(() => {
    const el = panelRef.current;
    if (!el || !transportDef?.mountSettings) return;
    const cleanup = transportDef.mountSettings(el, {
      get printer() { return cfgRef.current.printer; },
      setPrinter: (name) => up({ printer: name }),
      toast: (text, kind) => s().toast(text, kind),
      setBusy: (b) => setPluginBusy(b),
    });
    return () => { if (typeof cleanup === 'function') cleanup(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [transportDef]);

  useEffect(() => {
    let live = true;
    api<{ system: string[]; platform?: string }>('/api/printers').then((r) => { if (live) setSystem({ names: r.system, platform: r.platform ?? 'linux' }); }).catch(() => undefined);
    return () => { live = false; };
  }, []);

  const checkPrinter = async () => {
    const seq = ++checkSeq.current;
    const done = (v: { ok: boolean; text: string }) => { if (checkSeq.current === seq) setCheck(v); };
    setCheck(null);
    try {
      const r = await api<{ reachable: boolean; latencyMs?: number; error?: string; zebra?: { ready: boolean; problems: string[]; labelsRemaining: number } }>('/api/printers/status', { host: cfg.host, port: cfg.port, language: cfg.format === 'zpl' ? 'zpl' : 'other' });
      if (!r.reachable) done({ ok: false, text: r.error ?? 'Unreachable' });
      else if (r.zebra) done({ ok: r.zebra.ready, text: r.zebra.ready ? `Ready · ${r.latencyMs} ms` : r.zebra.problems.join(', ') });
      else done({ ok: !r.error, text: r.error ?? `Reachable · ${r.latencyMs} ms` });
    } catch (e) { done({ ok: false, text: (e as Error).message }); }
  };

  const submitPluginTransport = async () => {
    if (busy || printSubmit.inFlight) return;
    // Claim the job synchronously, BEFORE any await: ensureTransport can take a network
    // round-trip + chunk import, and a second click (or Cancel) in that window must not
    // start a duplicate print or abandon this one mid-flight.
    setBusy(true);
    printSubmit.inFlight = true;
    writeLocal('openlabel:print', JSON.stringify(cfg));
    const st = s();
    // Snapshot the document/records now: an import or edit landing during the awaits below
    // must not swap the label under the in-flight job.
    const docSnap = st.doc;
    const recordsSnap = st.records;
    const activeSnap = st.activeRecord;
    try {
      const def = transportDef ?? (await ensureTransport(active));
      if (!def) { st.toast('Print transport plugin could not be loaded', 'error'); return; }
      let recs: Record<string, unknown>[];
      if (scope === 'source') {
        const res = await api<{ records: Record<string, unknown>[] }>('/api/data/query', { document: docSnap });
        recs = Array.isArray(res.records) ? res.records : [];
        if (!recs.length) throw new Error('The data source returned no records');
      } else {
        recs = scope === 'all' ? recordsSnap : [recordsSnap[activeSnap] ?? {}];
      }
      const merged = recs.map((r) => ({ ...(docSnap.defaults ?? {}), ...r }));
      printLog.info('printing via plugin transport', { transport: active, format: cfg.format, printer: cfg.printer, copies, records: merged.length });
      const result = await def.print({ doc: docSnap, format: cfg.format, printer: cfg.printer, copies, dpi: cfg.dpi, records: merged, render: transportRender() });
      printLog.info('printed via plugin transport', { transport: active, labels: result.labels, printer: result.printer });
      st.toast(`Printed ${result.labels} label(s) \u2192 ${def.label}: ${result.printer}`, 'success');
      st.set({ dialog: null });
    } catch (e) {
      printLog.warn('plugin transport print failed', { transport: active, error: e });
      st.toast(`Print failed: ${(e as Error).message}`, 'error');
    } finally { setBusy(false); printSubmit.inFlight = false; }
  };

  const printDisabled = busy || (active === 'tcp' && !cfg.host) || (!builtins.length && !isPlugin);
  const submit = async (fileMode: 'download' | 'server' = canDownload && (cfg.fileMode !== 'server' || !canServerFile) ? 'download' : 'server') => {
    if (busy || printSubmit.inFlight || (active !== 'file' && printDisabled)) return;
    if (isPlugin) return submitPluginTransport();
    setBusy(true);
    printSubmit.inFlight = true;
    // Remember what was actually used (the form page prints with these settings).
    writeLocal('openlabel:print', JSON.stringify({ ...cfg, transport: active, ...(active === 'file' ? { fileMode } : {}) }));
    const st = s();
    const downloading = active === 'file' && fileMode === 'download';
    const started = performance.now();
    try {
      // Built inside the try: a malformed remembered config (e.g. a non-string `backup` from
      // an older shape) must surface as a print failure toast, not wedge the dialog busy.
      const backupText = typeof cfg.backup === 'string' ? cfg.backup : '';
      const parseBackup = (h: string): { host: string; port: number } => {
        const bracket = /^\[(.+)\](?::(\d+))?$/.exec(h);
        if (bracket) return { host: bracket[1]!, port: bracket[2] && Number(bracket[2]) >= 1 && Number(bracket[2]) <= 65535 ? Number(bracket[2]) : 9100 };
        const parts = h.split(':');
        if (parts.length > 2) return { host: h, port: 9100 }; // bare IPv6 without brackets/port
        const port = Number(parts[1]);
        return { host: (parts[0] ?? '').trim(), port: Number.isInteger(port) && port >= 1 && port <= 65535 ? port : 9100 };
      };
      const failover = [
        { transport: downloading ? 'download' : active, host: cfg.host || undefined, port: cfg.port, name: cfg.printer || undefined, path: cfg.path || undefined },
        // Backup printers only apply to network printing (a remembered list must not follow a file/system job).
        ...(active === 'tcp' && backupText ? backupText.split(',').map((h) => h.trim()).filter(Boolean).map((h) => ({ transport: 'tcp' as const, ...parseBackup(h) })) : []),
      ];
      printLog.info('print submitted', { document: st.doc.name, transport: downloading ? 'download' : active, format: cfg.format, copies, dpi: cfg.dpi, scope, targets: failover.length });
      const job = await api<{ labels: number; target?: string; automationErrors?: string[]; pluginDrift?: string[]; files?: { name: string; mime: string; data: string }[] }>('/api/print', {
        document: st.doc, format: cfg.format, copies, dpi: cfg.dpi, failover, printPassword: password || undefined,
        ...(scope === 'current' ? { records: [st.records[st.activeRecord] ?? {}] } : scope === 'all' ? { records: st.records } : { allRecords: true }),
      });
      printLog.info('print done', { labels: job.labels, target: job.target, ms: Math.round(performance.now() - started), files: job.files?.map((f) => f.name), automationErrors: job.automationErrors, pluginDrift: job.pluginDrift });
      for (const f of job.files ?? []) download(new Blob([Uint8Array.from(atob(f.data), (c) => c.charCodeAt(0))], { type: f.mime }), f.name);
      const where = downloading ? `downloaded ${job.files?.map((f) => f.name).join(', ') ?? ''}` : `→ ${job.target ?? active}`;
      st.toast(`${downloading ? 'Rendered' : active === 'file' ? 'Saved' : 'Printed'} ${job.labels} label(s) ${where}${job.automationErrors?.length ? ` (${job.automationErrors.length} automation warning(s))` : ''}`, job.automationErrors?.length ? 'info' : 'success');
      // Printed, but the plugins that shape this label changed since it was approved (audited on the server).
      if (job.pluginDrift?.length) st.toast(`Plugin changes since approval — check the output: ${job.pluginDrift.join('; ')}`, 'error');
      st.set({ dialog: null });
    } catch (e) {
      printLog[e instanceof ApiError && e.status < 500 ? 'info' : 'warn']('print failed', { ms: Math.round(performance.now() - started), error: (e as Error).message, ...(e instanceof ApiError ? { status: e.status, code: e.code } : {}) });
      if (e instanceof ApiError && e.code === 'PRINT_PASSWORD') { setNeedPassword(true); st.toast(password ? 'Wrong print password' : 'This label needs its print password', 'error'); }
      else st.toast(`Print failed: ${(e as Error).message}`, 'error');
    } finally { setBusy(false); printSubmit.inFlight = false; }
  };

  // Closing while a job runs does not cancel it (the request continues), and a reopened
  // dialog could submit a second job — so the dialog stays put until the job settles.
  const close = () => { if (!busy && !pluginBusy) s().set({ dialog: null }); };
  return (
    <Modal title={t('Print')} onClose={close} footer={<>
      <button class="btn" disabled={busy} onClick={close}>{t('Cancel')}</button>
      {active === 'file' ? <>
        {canServerFile && <button class={`btn${canDownload ? '' : ' primary'}`} disabled={busy} title="Write the file into the server's output folder" onClick={() => void submit('server')}><Icon name="save" size={15} /> {t('Save to server')}</button>}
        {canDownload && <button class="btn primary" disabled={busy} title="Download the printer file to this computer" onClick={() => void submit('download')}><Icon name="download" size={15} /> {busy ? '…' : t('Download')}</button>}
      </> : (
        <button class="btn primary" disabled={printDisabled} onClick={() => void submit()}><Icon name="print" size={15} /> {busy ? '…' : t('Print')}</button>
      )}
    </>}>
      <div class="seg wide tabs" role="group" aria-label={t('Printer')}>
        {builtins.map(([v, l]) => (
          <button key={v} class={active === v ? 'active' : ''} aria-pressed={active === v} onClick={() => { up({ transport: v as Transport }); setCheck(null); }}>{l}</button>
        ))}
        {plugins.map((tr) => (
          <button key={tr.id} class={active === tr.id ? 'active' : ''} aria-pressed={active === tr.id} title={`Via the ${tr.pluginId} plugin`} onClick={() => { up({ transport: tr.id }); setCheck(null); }}>{tr.label}</button>
        ))}
      </div>
      <div class="grid2 stack-narrow">
        {active === 'tcp' && <>
          <TextField label="Printer address" value={cfg.host} placeholder="192.168.1.50" onChange={(v) => { up({ host: v }); setCheck(null); }} />
          <NumberField label="Port" value={cfg.port} step={1} onChange={(v) => up({ port: v })} />
        </>}
        {(active === 'cups' || active === 'windows') && (
          <Field label={t('Printer')}>
            <select value={cfg.printer} onChange={(e) => up({ printer: (e.target as HTMLSelectElement).value })}>
              <option value="">System default</option>
              {system.names.map((p) => <option key={p}>{p}</option>)}
            </select>
          </Field>
        )}
        {active === 'file' && <TextField label="File name" value={cfg.path} placeholder={`${(useStore.getState().doc.name || 'label').replace(/[^\w.-]+/g, '-')}.${cfg.format}`} onChange={(v) => up({ path: v })} />}
        {isPlugin && transportDef && !transportDef.mountSettings && <TextField label="Printer" value={cfg.printer} placeholder="(transport default)" onChange={(v) => up({ printer: v })} />}
        <Select<PFormat> label={t('Printer language')} value={cfg.format} onChange={(v) => up({ format: v, ...(v === 'pdf' || v === 'png' ? { dpi: 300 } : {}) })}
          options={[['zpl', 'ZPL (Zebra)'], ['epl', 'EPL2 (Eltron/Zebra)'], ['tspl', 'TSPL (TSC, Xprinter…)'], ['tspl2', 'TSPL2 (TSC)'], ['pdf', 'PDF (any printer)'], ['png', 'PNG image']]} />
        {['zpl', 'epl', 'tspl', 'tspl2'].includes(cfg.format) && <Select label="Printer resolution" value={String(cfg.dpi)} options={[['203', '203 dpi'], ['300', '300 dpi'], ['600', '600 dpi']]} onChange={(v) => up({ dpi: Number(v) })} />}
        <NumberField label={t('Copies')} value={copies} step={1} min={1} max={9999} onChange={(v) => setCopies(Math.round(v))} />
        <Select label={t('Records')} value={scope} onChange={setScope}
          options={[['current', 'Current record'], ['all', `All loaded records (${records.length})`], ['source', 'All from data source']]} />
      </div>
      {active === 'tcp' && (
        <>
          <TextField label="Backup printers if this one fails (host:port, comma separated)" value={cfg.backup} onChange={(v) => up({ backup: v })} wide />
          <div class="btn-row">
            <button class="btn small" disabled={!cfg.host} onClick={checkPrinter}>Check printer</button>
            <button class="btn small" disabled={!cfg.host || testBusy} onClick={async () => {
              if (testBusy) return;
              setTestBusy(true);
              try { await api('/api/printers/test', { host: cfg.host, port: cfg.port, format: cfg.format === 'pdf' || cfg.format === 'png' ? 'zpl' : cfg.format }); s().toast('Test label sent', 'success'); }
              catch (e) { s().toast(`Test failed: ${(e as Error).message}`, 'error'); }
              finally { setTestBusy(false); }
            }}>Print test label</button>
            {check && <span class={check.ok ? 'ok-text' : 'warn'} role="status">{check.ok ? '● ' : '▲ '}{check.text}</span>}
          </div>
        </>
      )}
      {isPlugin && (transportDef?.mountSettings
        ? <div ref={panelRef} style={{ marginTop: '10px', pointerEvents: busy ? 'none' : 'auto', opacity: busy ? 0.6 : undefined }} />
        : <p class="hint">{transportMissing
          ? 'This print transport’s plugin is not installed or not enabled on this server. Pick another transport, or install it from Plugins.'
          : transportDef ? 'This transport has no settings panel.' : 'Loading print transport\u2026'}</p>)}
      {active === 'file' && <p class="hint">{canDownload && canServerFile
        ? 'Download saves the printer file on this computer; Save to server writes it into the server\'s output folder.'
        : canDownload ? 'The printer file downloads to this computer.' : 'The file is written into the server\'s output folder.'}</p>}
      {!builtins.length && !plugins.length && <p class="warn">Printing to every destination is turned off for your account. Ask an administrator.</p>}
      {needPassword && <Field label="Print password" wide><input type="password" autoFocus autoComplete="off" value={password} onInput={(e) => setPassword((e.target as HTMLInputElement).value)} onKeyDown={(e) => { if (e.key === 'Enter') void submit(); }} /></Field>}
    </Modal>
  );
}

// ---------------------------------------------------------------------------------------------
// Library: save/open, approval workflow, signatures, templates, conflicts
// ---------------------------------------------------------------------------------------------
interface ListedDoc { id: string; name: string; updatedAt: string; rev: number; status: 'draft' | 'review' | 'approved' | 'retired' }
interface Sig { at: string; by: string; action: string; reason: string; documentHash: string; rev: number }

const NEXT: Record<ListedDoc['status'], [action: string, label: string][]> = {
  draft: [['submit', 'Submit for review']],
  review: [['approve', 'Approve'], ['reject', 'Reject']],
  approved: [['retire', 'Retire']],
  retired: [['submit', 'Resubmit']],
};

export function LibraryDialog() {
  const s = useStore.getState;
  const account = useStore((st) => st.account);
  const t = useT();
  const remote = useStore((st) => st.remote);
  const [docs, setDocs] = useState<ListedDoc[] | null>(null);
  const [error, setError] = useState('');
  const [open, setOpen] = useState<string | null>(null);
  const openRef = useRef<string | null>(null);
  const [sigs, setSigs] = useState<Sig[]>([]);
  const [signing, setSigning] = useState<{ id: string; action: string } | null>(null);
  const [reason, setReason] = useState('');
  const [conflict, setConflict] = useState<number | null>(null);
  const loadSeq = useRef(0);
  const load = () => {
    const seq = ++loadSeq.current;
    return api<ListedDoc[]>('/api/documents')
      .then((d) => { if (loadSeq.current === seq) { setDocs(d); setError(''); } })
      .catch((e) => { if (loadSeq.current === seq) setError((e as Error).message); });
  };
  useEffect(() => { void load(); }, []);
  const [saveBusy, setSaveBusy] = useState(false);
  const [signBusy, setSignBusy] = useState(false);
  const [templateBusy, setTemplateBusy] = useState(false);
  const openSeq = useRef(0);
  useEffect(() => () => { openSeq.current++; }, []);
  const close = () => { openSeq.current++; s().set({ dialog: null }); };

  const save = async (force = false) => {
    if (saveBusy) return;
    setSaveBusy(true);
    const st = s();
    const statusBefore = docs?.find((x) => x.id === st.doc.id)?.status;
    try {
      let baseRev = st.remote?.id === st.doc.id ? st.remote.rev : undefined;
      // No known base revision (reloaded/imported document): learn the server's current
      // revision first so a save based on stale content conflicts instead of overwriting.
      if (baseRev === undefined && !force) {
        try { baseRev = (await api<{ rev: number }>(`/api/documents/${encodeURIComponent(st.doc.id)}`)).rev; } catch { /* not stored yet */ }
      }
      libLog.debug('saving to library', { id: st.doc.id, name: st.doc.name, baseRev, force: !!force });
      const r = await api<{ rev: number; status: string }>('/api/documents', { document: st.doc, note: 'saved from designer', baseRev, force });
      libLog.info('saved to library', { id: st.doc.id, rev: r.rev, status: r.status });
      // The dialog may have closed and another label opened (or this one been edited)
      // while the save was in flight: only the exact document that was saved may be
      // marked clean / pointed at the new revision — never whatever is open now.
      const live = s();
      if (live.doc === st.doc) {
        live.set({ remote: { id: st.doc.id, rev: r.rev }, staleRev: null });
        live.markSaved();
      }
      // Otherwise the open document changed (or was edited) during the save: leave its
      // revision baseline alone — the next save re-learns the current server rev and
      // conflicts properly instead of overwriting an intervening save.
      setConflict(null);
      const resetNote = r.status === 'draft' && statusBefore && statusBefore !== 'draft' ? ' · back to Draft — submit again for approval' : '';
      s().toast(`Saved to library (revision ${r.rev})${r.status !== 'draft' ? ` · ${r.status}` : ''}${resetNote}`, 'success');
      void load();
    } catch (e) {
      const rev = Number(e instanceof ApiError ? e.data?.currentRev : undefined);
      if (e instanceof ApiError && e.code === 'CONFLICT' && Number.isFinite(rev)) setConflict(rev);
      else s().toast(`Save failed: ${(e as Error).message}`, 'error');
    } finally { setSaveBusy(false); }
  };

  const openDoc = async (d: ListedDoc) => {
    const st = s();
    if (st.dirty && !confirm(`Open “${d.name}” and discard unsaved changes to “${st.doc.name}”?`)) return;
    const seq = ++openSeq.current;
    try {
      const stored = await api<{ document: LabelDocument; rev: number }>(`/api/documents/${encodeURIComponent(d.id)}`);
      if (openSeq.current !== seq) return; // closed or a newer open superseded this fetch
      s().openDocument(stored.document, `Opened ${d.name}`);
      s().set({ remote: { id: d.id, rev: stored.rev }, staleRev: null });
      close();
    } catch (e) { if (openSeq.current === seq) s().toast((e as Error).message, 'error'); }
  };

  const expand = async (d: ListedDoc) => {
    if (open === d.id) { setOpen(null); openRef.current = null; return; }
    setOpen(d.id); openRef.current = d.id; setSigning(null); setSigs([]); // never show the previous document's signatures
    try {
      const sigs = (await api<{ signatures: Sig[] }>(`/api/documents/${encodeURIComponent(d.id)}`)).signatures;
      if (openRef.current === d.id) setSigs(sigs); // a slower earlier fetch must not overwrite this one
    } catch { if (openRef.current === d.id) setSigs([]); }
  };

  const sign = async () => {
    if (!signing || signBusy) return;
    setSignBusy(true);
    const target = signing;
    try {
      await api(`/api/documents/${encodeURIComponent(target.id)}/transition`, { action: target.action, reason });
      s().toast(`Signed: ${target.action}`, 'success');
      setSigning(null); setReason('');
      await load();
      const freshSigs = (await api<{ signatures: Sig[] }>(`/api/documents/${encodeURIComponent(target.id)}`)).signatures;
      if (openRef.current === target.id) setSigs(freshSigs); // re-checked after the await: the user may have expanded another doc meanwhile
    } catch (e) { s().toast((e as Error).message, 'error'); }
    finally { setSignBusy(false); }
  };

  return (
    <Modal title="Label library" onClose={close} wide footer={<>
      <button class="btn" onClick={close}>{t('Close')}</button>
      <button class="btn" title="Make the current label available in the New label wizard" disabled={templateBusy} onClick={async () => {
        if (templateBusy) return;
        setTemplateBusy(true);
        try { const r = await api<{ id: string }>('/api/templates', { document: s().doc }); s().toast(`Saved as template ${r.id}`, 'success'); } catch (e) { s().toast((e as Error).message, 'error'); }
        finally { setTemplateBusy(false); }
      }}>Save as template</button>
      <button class="btn primary" disabled={saveBusy || account?.role === 'viewer'} title={account?.role === 'viewer' ? 'Designer role required to save' : undefined} onClick={() => void save()}><Icon name="save" size={15} /> {t('Save current label')}</button>
    </>}>
      {conflict !== null && (
        <div class="callout warn-box" role="alert">
          <b>Someone else saved this label (now revision {conflict}).</b> Saving would overwrite their changes.
          <div class="btn-row">
            <button class="btn small danger" onClick={() => void save(true)}>Overwrite with my version</button>
            <button class="btn small" onClick={() => { const d = docs?.find((x) => x.id === s().doc.id); if (d) void openDoc(d); }}>Load theirs (discard mine)</button>
            <button class="btn small" onClick={() => setConflict(null)}>Cancel</button>
          </div>
        </div>
      )}
      {error && <p class="warn">Library unavailable: {error}. {error === 'Unauthorized' ? <>Sign in with the account button (top right), or set the server token in “Server access token” below — it must match the token the server was started with (OPENLABEL_TOKEN / OPENLABEL_TOKENS).</> : <>Start the server with <code>openlabel serve</code>.</>}</p>}
      {docs && !docs.length && <p class="hint">No saved labels yet.</p>}
      {docs && docs.length > 0 && (
        <ul class="library">
          {docs.map((d) => (
            <li key={d.id} class={remote?.id === d.id ? 'current' : ''}>
              <div class="lib-row">
                <button class="lib-open" onClick={() => void openDoc(d)}>
                  <Icon name="file" size={16} />
                  <span><b>{d.name}</b><small>{new Date(d.updatedAt).toLocaleString()} · revision {d.rev}</small></span>
                </button>
                <span class={`badge ${d.status}`}>{d.status}</span>
                <button class="btn small" aria-expanded={open === d.id} onClick={() => void expand(d)}>Approval</button>
              </div>
              {open === d.id && (
                <div class="lib-detail">
                  <div class="btn-row">
                    {(NEXT[d.status] ?? []).map(([action, label]) => {
                      const needsAdmin = action === 'approve' || action === 'reject' || action === 'retire';
                      const disabled = needsAdmin ? account?.role !== 'admin' : account?.role === 'viewer';
                      const why = needsAdmin ? 'Admin role required' : 'Designer role required';
                      return <button key={action} class={`btn small${action === 'approve' ? ' primary' : ''}`} disabled={disabled} title={disabled ? why : undefined} onClick={() => { setSigning({ id: d.id, action }); setReason(''); }}>{label}</button>;
                    })}
                    {account?.role === 'admin' && docs && (
                      <button class="btn small danger" onClick={async () => {
                        if (!confirm(`Delete “${d.name}” permanently? This cannot be undone from the UI.`)) return;
                        try {
                          await api(`/api/documents/${encodeURIComponent(d.id)}`, undefined, false, 'DELETE');
                          s().toast(`Deleted ${d.name}`, 'success');
                          if (open === d.id) setOpen(null);
                          void load();
                        } catch (e) { s().toast(`Delete failed: ${(e as Error).message}`, 'error'); }
                      }}>Delete</button>
                    )}
                  </div>
                  {signing?.id === d.id && (
                    <div class="sign-box">
                      <TextField label={`Reason for “${signing.action}” (recorded with your name and the label’s fingerprint)`} value={reason} onChange={setReason} wide />
                      <button class="btn small primary" disabled={!reason.trim() || signBusy} onClick={() => void sign()}>Sign</button>
                    </div>
                  )}
                  {sigs.length > 0 ? (
                    <ul class="sigs">{sigs.map((g, i) => <li key={i}><b>{g.action}</b> by {g.by} · {new Date(g.at).toLocaleString()} · rev {g.rev}<br /><span class="muted">“{g.reason}” · <code>{g.documentHash.slice(0, 12)}…</code></span></li>)}</ul>
                  ) : <p class="hint">No signatures yet.</p>}
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
      <details class="settings">
        <summary>Server access token</summary>
        <TokenField />
      </details>
    </Modal>
  );
}

function TokenField() {
  const [token, setToken] = useState(storedToken() ?? '');
  const [error, setError] = useState('');
  const initialToken = useRef(storedToken());
  // Restart credential-dependent effects (live updates) once, when the field unmounts
  // with a different token than it opened with — not on every keystroke.
  useEffect(() => () => {
    if (storedToken() !== initialToken.current) {
      const st = useStore.getState();
      st.set({ authVersion: st.authVersion + 1 });
    }
  }, []);
  return <>
    <TextField password label="Bearer token (only needed when the server uses OPENLABEL_TOKENS)" value={token} wide mono onChange={(v) => {
      setToken(v);
      const trimmed = v.trim();
      if (trimmed) {
        setError(writeLocal('openlabel:token', trimmed) ? '' : 'Could not save the token (browser storage unavailable) — it will not survive a reload.');
      } else { removeLocal('openlabel:token'); setError(''); }
    }} />
    {error && <p class="warn">{error}</p>}
  </>;
}

// ---------------------------------------------------------------------------------------------
// Plugins: install (.zip/.olplugin/plugin.json), enable/disable, uninstall, restart the server
// ---------------------------------------------------------------------------------------------
interface PluginRow {
  id: string; version: string; displayName: string; description?: string; publisher?: string;
  status: 'active' | 'disabled' | 'error' | 'blocked'; errors: string[]; warnings: string[]; contributes: string[]; permissions: string[]; code?: string[]; settings?: boolean;
  pending?: 'install' | 'update' | 'enable' | 'disable' | 'remove'; loadedVersion?: string;
  signature?: 'valid' | 'unsigned' | 'invalid' | 'untrusted'; signer?: string; approved?: boolean; override?: boolean; blocked?: string; sha256?: string;
}
interface PluginsState {
  safeMode: boolean; restartRequired: boolean; canRestart: boolean; plugins: PluginRow[];
  /** Older servers omit these: treat the caller as an admin who may install. */
  admin?: boolean; canInstall?: boolean; requireSigned?: boolean; allowUnapproved?: boolean;
}
interface PolicyView {
  approved: string[]; allowUnapproved: boolean; requireSigned: boolean;
  trustedKeys: { id: string; name: string; addedAt: string; publicKey: string }[];
  overrides: { id: string; sha256: string; by?: string; at: string }[];
}
const SIGNATURE_TEXT: Record<NonNullable<PluginRow['signature']>, string> = {
  valid: 'Signed', unsigned: 'Unsigned', invalid: 'Invalid signature', untrusted: 'Signed by an untrusted key',
};

/** Admin: approved plugin list, install/sign switches and trusted signing keys. */
function PluginPolicyPanel({ onChanged }: { onChanged: () => void }) {
  const s = useStore.getState;
  const [policy, setPolicy] = useState<PolicyView | null>(null);
  const [approvedText, setApprovedText] = useState('');
  const [keyName, setKeyName] = useState('');
  const [keyPem, setKeyPem] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const apply = (p: PolicyView) => { setPolicy(p); setApprovedText(p.approved.join('\n')); };
  useEffect(() => { api<PolicyView>('/api/plugins/policy').then(apply).catch((e) => setError((e as Error).message)); }, []);
  const call = async (path: string, body: unknown, done: string) => {
    setBusy(true);
    try { apply(await api<PolicyView>(path, body)); s().toast(done, 'success'); onChanged(); return true; }
    catch (e) { s().toast((e as Error).message, 'error'); return false; }
    finally { setBusy(false); }
  };
  if (error) return <p class="warn">{error}</p>;
  if (!policy) return <p class="hint">Loading policy…</p>;
  const approved = approvedText.split(/[\s,]+/).map((x) => x.trim()).filter(Boolean);
  return (
    <div class="policy-box">
      <div class="menu-label">Plugin policy</div>
      <Field label="Approved plugins (one id per line, e.g. acme.labels)" wide>
        <textarea value={approvedText} spellcheck={false} onInput={(e) => setApprovedText((e.target as HTMLTextAreaElement).value)} />
      </Field>
      <Toggle label="Allow installing plugins outside the approved list" checked={policy.allowUnapproved}
        onChange={(v) => void call('/api/plugins/policy', { allowUnapproved: v }, v ? 'Unlisted plugins may be installed' : 'Only approved plugins may be installed')} />
      <Toggle label="Run signed plugins only (trusted keys below; admins can allow a specific version)" checked={policy.requireSigned}
        onChange={(v) => void call('/api/plugins/policy', { requireSigned: v }, `Signed-only mode ${v ? 'on' : 'off'} — restart to apply`)} />
      {policy.requireSigned && !policy.trustedKeys.length && <p class="warn">No trusted keys yet: every plugin without an admin override will be blocked after a restart.</p>}
      <div class="btn-row">
        <button class="btn small primary" disabled={busy || approved.join('\n') === policy.approved.join('\n')} onClick={() => void call('/api/plugins/policy', { approved }, 'Approved list saved')}>Save approved list</button>
      </div>
      <div class="menu-label">Trusted signing keys (Ed25519)</div>
      {policy.trustedKeys.length ? policy.trustedKeys.map((k) => (
        <div key={k.id} class="key-row">
          <b>{k.name}</b> <code>{k.id}</code> <span class="muted">added {k.addedAt.slice(0, 10)}</span>
          <button class="btn small danger" disabled={busy} onClick={() => { if (confirm(`Stop trusting ${k.name}? Plugins signed only by it are blocked after a restart in signed-only mode.`)) void call('/api/plugins/policy/keys/remove', { id: k.id }, `Removed ${k.name}`); }}>Remove</button>
        </div>
      )) : <p class="hint">None. Create a key with <code>openlabel plugin keygen</code> and sign a plugin folder with <code>openlabel plugin sign</code>.</p>}
      <div class="grid2 stack-narrow">
        <TextField label="Key name" value={keyName} placeholder="Acme release key" onChange={setKeyName} />
        <Field label="Public key (PEM)" wide>
          <textarea value={keyPem} spellcheck={false} placeholder="-----BEGIN PUBLIC KEY-----" onInput={(e) => setKeyPem((e.target as HTMLTextAreaElement).value)} />
        </Field>
      </div>
      <div class="btn-row">
        <button class="btn small" disabled={busy || !keyName.trim() || !keyPem.trim()} onClick={async () => {
          if (await call('/api/plugins/policy/keys', { name: keyName, publicKey: keyPem }, `Trusted ${keyName.trim()}`)) { setKeyName(''); setKeyPem(''); }
        }}>Trust key</button>
      </div>
      <p class="hint">Policy changes that affect which plugins run apply after a server restart.</p>
    </div>
  );
}

const PENDING_TEXT: Record<NonNullable<PluginRow['pending']>, string> = {
  install: 'Installed — restart to load', update: 'Updated — restart to load', enable: 'Enabled — restart to load',
  disable: 'Disabled — restart to unload', remove: 'Removed — restart to unload',
};

const readAsBase64 = (file: File) => new Promise<string>((resolve, reject) => {
  const r = new FileReader();
  r.onload = () => resolve(String(r.result).replace(/^data:[^,]*,/, ''));
  r.onerror = () => reject(r.error ?? new Error('Could not read the file'));
  r.readAsDataURL(file);
});

/** Wait until /health answers with a different boot id (the restarted instance), then reload. */
async function waitForRestart(previousBoot: string | undefined, timeoutMs = 60_000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    await new Promise((r) => setTimeout(r, 500));
    try {
      const h = await fetch('/health', { cache: 'no-store' }).then((r) => (r.ok ? r.json() as Promise<{ boot?: string }> : null));
      if (h && (previousBoot === undefined || h.boot !== previousBoot)) return;
    } catch { /* down while restarting */ }
  }
  throw new Error('The server did not come back within a minute — check that it is running');
}

export function PluginsDialog() {
  const s = useStore.getState;
  const t = useT();
  const themes = useStore((st) => st.plugins.themes);
  const pluginTheme = useStore((st) => st.pluginTheme);
  const [state, setState] = useState<PluginsState | null>(null);
  const [error, setError] = useState('');
  const [busyIds, setBusyIds] = useState<string[]>([]);
  const beginBusy = (id: string) => setBusyIds((p) => (p.includes(id) ? p : [...p, id]));
  const endBusy = (id: string) => setBusyIds((p) => p.filter((x) => x !== id));
  const [replace, setReplace] = useState<{ name: string; content: string; label: string } | null>(null);
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);
  const [panel, setPanel] = useState<{ id: string; kind: 'settings' | 'log' } | null>(null);
  const togglePanel = (id: string, kind: 'settings' | 'log') => setPanel((p) => (p?.id === id && p.kind === kind ? null : { id, kind }));
  const [restarting, setRestarting] = useState(false);
  const [showPolicy, setShowPolicy] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const close = () => { if (!restarting) s().set({ dialog: null }); };
  const loadSeq = useRef(0);
  const load = () => {
    const seq = ++loadSeq.current;
    return api<PluginsState>('/api/plugins')
      .then((r) => { if (loadSeq.current === seq) { setState(r); setError(''); } })
      .catch((e) => { if (loadSeq.current === seq) setError((e as Error).message); });
  };
  useEffect(() => { void load(); }, []);

  const install = async (name: string, content: string, replaceExisting = false) => {
    beginBusy('install');
    try {
      const info = await api<PluginRow>('/api/plugins/install', { name, content, replace: replaceExisting });
      s().toast(`${info.displayName} ${info.version} ${replaceExisting ? 'updated' : 'installed'} — ${state?.admin === false ? 'an administrator must restart the server to load it' : 'restart the server to load it'}${info.blocked ? '. It is blocked until signed or allowed by an administrator' : ''}`, info.blocked ? 'info' : 'success');
      setReplace(null);
      await load();
    } catch (e) {
      if (e instanceof ApiError && e.code === 'PLUGIN_EXISTS') {
        setReplace({ name, content, label: `${e.message}. Replace it with version ${String(e.data?.incoming ?? '?')}?` });
      } else s().toast(`Install failed: ${(e as Error).message}`, 'error');
    } finally { endBusy('install'); }
  };
  const onFile = async (file: File | undefined) => {
    if (!file) return;
    if (file.size > 20 * 1024 * 1024) { s().toast('Plugin file is larger than 20 MB', 'error'); return; }
    beginBusy('install'); // cover the (up to 20 MB) read too, not just the POST after it
    try { await install(file.name, await readAsBase64(file)); } catch (e) { s().toast((e as Error).message, 'error'); }
    finally { endBusy('install'); }
  };
  const act = async (id: string, path: string, body: unknown, done: string) => {
    if (busyIds.includes(id)) return;
    beginBusy(id);
    try { await api(path, body); s().toast(done, 'success'); setConfirmRemove(null); await load(); }
    catch (e) { s().toast((e as Error).message, 'error'); }
    finally { endBusy(id); }
  };
  const restart = async () => {
    setRestarting(true);
    try {
      const before = await fetch('/health', { cache: 'no-store' }).then((r) => r.json() as Promise<{ boot?: string }>).catch(() => ({ boot: undefined }));
      await api('/api/server/restart', {});
      await waitForRestart(before.boot);
      // reloadApp refuses (and toasts) when the autosave flush fails: unblock the dialog
      // instead of leaving it in "Restarting…" with every close path disabled.
      if (!reloadApp()) setRestarting(false);
    } catch (e) {
      setRestarting(false);
      s().toast(`Restart failed: ${(e as Error).message}`, 'error');
    }
  };

  const plugins = state?.plugins ?? [];
  const isAdmin = state?.admin !== false;
  const canInstall = state?.canInstall !== false;
  const setApproved = async (p: PluginRow, on: boolean) => {
    try {
      const pol = await api<PolicyView>('/api/plugins/policy');
      const next = on ? [...pol.approved, p.id] : pol.approved.filter((x) => x !== p.id);
      await act(p.id, '/api/plugins/policy', { approved: next }, `${p.displayName} ${on ? 'approved' : 'removed from the approved list'}`);
    } catch (e) { s().toast((e as Error).message, 'error'); }
  };
  return (
    <Modal title={t('Plugins')} onClose={close} wide footer={<>
      <button class="btn" onClick={close} disabled={restarting}>{t('Close')}</button>
      {isAdmin && state && <button class={`btn${showPolicy ? ' active' : ''}`} onClick={() => setShowPolicy(!showPolicy)}>Policy</button>}
      {state?.canRestart && (
        <button class={`btn${state.restartRequired ? ' primary' : ''}`} disabled={restarting} onClick={() => void restart()}>
          <Icon name="undo" size={15} /> {restarting ? 'Restarting…' : 'Restart server'}
        </button>
      )}
      {canInstall && <button class="btn primary" disabled={busyIds.length > 0 || restarting} onClick={() => fileRef.current?.click()}>
        <Icon name="upload" size={15} /> {busyIds.includes('install') ? 'Installing…' : 'Install plugin…'}
      </button>}
    </>}>
      {isAdmin && showPolicy && <PluginPolicyPanel onChanged={() => void load()} />}
      {state?.requireSigned && <p class="hint">This server runs signed plugins only.</p>}
      <input ref={fileRef} type="file" accept=".zip,.olplugin,.json,application/zip,application/json" hidden onChange={(e) => {
        const input = e.target as HTMLInputElement;
        const f = input.files?.[0];
        input.value = '';
        void onFile(f);
      }} />
      {restarting && (
        <div class="callout info-box" role="status"><b>Restarting the server…</b> The designer reloads when it is back. Your label is autosaved.</div>
      )}
      {state?.safeMode && <div class="callout warn-box" role="status"><b>Safe mode:</b> the server was started without loading plugins (<code>--safe-mode</code> or <code>OPENLABEL_PLUGINS=off</code>). You can still manage them here.</div>}
      {state?.restartRequired && !restarting && (
        <div class="callout warn-box" role="status">
          <b>Restart required.</b> Plugin changes take effect when the server restarts.
          {state.canRestart
            ? <div class="btn-row"><button class="btn small primary" onClick={() => void restart()}>Restart now</button></div>
            : <> This server was not started by <code>openlabel serve</code>, so restart its process manually.</>}
        </div>
      )}
      {replace && (
        <div class="callout warn-box" role="alert">
          {replace.label}
          <div class="btn-row">
            <button class="btn small primary" disabled={busyIds.length > 0} onClick={() => void install(replace.name, replace.content, true)}>Replace</button>
            <button class="btn small" onClick={() => setReplace(null)}>{t('Cancel')}</button>
          </div>
        </div>
      )}
      {error && <p class="warn">Plugins unavailable: {error}{error === 'Unauthorized' ? '. Sign in with the account button (top right), or set the server token under Library → Server access token — it must match the token the server was started with.' : ''}</p>}
      {state && !plugins.length && (
        <div class="plugin-empty">
          <p><b>No plugins installed.</b></p>
          <p class="hint">Plugins add label stock presets, templates, translations and themes. Install a <code>.zip</code>/<code>.olplugin</code> archive or a <code>plugin.json</code>; see <code>docs/PLUGINS.md</code> for the format.</p>
        </div>
      )}
      {plugins.length > 0 && (
        <ul class="plugin-list">
          {plugins.map((p) => (
            <li key={p.id} class={`plugin-card ${p.status}`}>
              <div class="plugin-head">
                <span class="plugin-title"><b>{p.displayName}</b> <span class="muted">{p.version}{p.loadedVersion ? ` (running ${p.loadedVersion})` : ''}</span></span>
                <span class={`badge plugin-${p.status}`}>{p.status === 'active' ? 'Active' : p.status === 'disabled' ? 'Disabled' : p.status === 'blocked' ? 'Blocked' : 'Error'}</span>
                {p.pending && <span class="badge pending">{PENDING_TEXT[p.pending]}</span>}
                {p.signature && <span class={`badge ${p.signature === 'valid' ? 'sig-valid' : p.signature === 'unsigned' ? '' : 'sig-bad'}`} title={p.signer ? `Signed by ${p.signer}` : undefined}>{SIGNATURE_TEXT[p.signature]}{p.signer ? `: ${p.signer}` : ''}</span>}
                {p.override && <span class="badge" title="An administrator allowed this exact version to run without a trusted signature">Allowed by admin</span>}
                {isAdmin && p.approved !== undefined && <span class="badge">{p.approved ? 'Approved' : 'Not on approved list'}</span>}
                {!!p.code?.length && <span class="badge full-access" title={`Runs ${p.code.join('/')} code with full access to the server and to this page. Start with --safe-mode (server) or ?safe=1 (browser) to skip plugin code.`}>Full access</span>}
              </div>
              <div class="plugin-meta"><code>{p.id}</code>{p.publisher ? ` · by ${p.publisher}` : ''}{p.contributes.length ? ` · adds ${p.contributes.join(', ')}` : ''}</div>
              {p.description && <p class="plugin-desc">{p.description}</p>}
              {p.permissions.length > 0 && <div class="plugin-meta">Permissions: {p.permissions.map((x) => <code key={x}>{x}</code>)}</div>}
              {p.errors.length > 0 && <ul class="plugin-errors">{p.errors.map((x, i) => <li key={i}>{x}</li>)}</ul>}
              {p.blocked && <ul class="plugin-errors"><li>{p.blocked}</li></ul>}
              {p.warnings.length > 0 && <ul class="plugin-warnings">{p.warnings.map((x, i) => <li key={i}>{x}</li>)}</ul>}
              {p.pending !== 'remove' && isAdmin && (
                <div class="btn-row">
                  {(p.blocked || p.override) && (
                    <button class="btn small" disabled={busyIds.includes(p.id) || restarting} title="Pinned to the plugin's current files: any change needs a new signature or a new decision"
                      onClick={() => void act(p.id, '/api/plugins/policy/override', { id: p.id, allow: !p.override, sha256: p.sha256 }, p.override ? `${p.displayName}: override removed — restart to apply` : `${p.displayName} ${p.version} allowed — restart to load it`)}>
                      {p.override ? 'Revoke override' : 'Allow this version'}
                    </button>
                  )}
                  {p.approved !== undefined && (
                    <button class="btn small" disabled={busyIds.includes(p.id) || restarting} onClick={() => void setApproved(p, !p.approved)}>{p.approved ? 'Unapprove' : 'Approve'}</button>
                  )}
                  {p.status !== 'error' && (
                    <button class="btn small" disabled={busyIds.includes(p.id) || restarting} onClick={() => void act(p.id, '/api/plugins/enable', { id: p.id, enabled: p.status === 'disabled' }, `${p.displayName} ${p.status === 'disabled' ? 'enabled' : 'disabled'} — restart to apply`)}>
                      {p.status === 'disabled' ? 'Enable' : 'Disable'}
                    </button>
                  )}
                  {p.settings && <button class={`btn small${panel?.id === p.id && panel.kind === 'settings' ? ' active' : ''}`} onClick={() => togglePanel(p.id, 'settings')}>Settings</button>}
                  <button class={`btn small${panel?.id === p.id && panel.kind === 'log' ? ' active' : ''}`} onClick={() => togglePanel(p.id, 'log')}>Log</button>
                  {confirmRemove === p.id ? (
                    <>
                      <button class="btn small danger" disabled={busyIds.includes(p.id) || restarting} onClick={() => void act(p.id, '/api/plugins/uninstall', { id: p.id }, `${p.displayName} removed — restart to unload`)}>Confirm uninstall</button>
                      <button class="btn small" onClick={() => setConfirmRemove(null)}>{t('Cancel')}</button>
                    </>
                  ) : <button class="btn small" disabled={restarting} onClick={() => setConfirmRemove(p.id)}><Icon name="trash" size={14} /> Uninstall</button>}
                </div>
              )}
              {panel?.id === p.id && panel.kind === 'settings' && <PluginSettings id={p.id} running={p.status === 'active' && !p.pending} />}
              {panel?.id === p.id && panel.kind === 'log' && <PluginLog id={p.id} />}
            </li>
          ))}
        </ul>
      )}
      {themes.length > 0 && (
        <div class="plugin-themes">
          <div class="menu-label">Themes</div>
          <div class="btn-row">
            <button class={`chip${pluginTheme ? '' : ' active'}`} onClick={() => s().set({ pluginTheme: null })}>Built-in</button>
            {themes.map((th) => (
              <button key={th.id} class={`chip${pluginTheme === th.id ? ' active' : ''}`} title={`${th.base} theme from ${th.pluginId}`} onClick={() => s().set({ pluginTheme: th.id })}>
                <span class="theme-swatch" style={{ background: th.colors?.['--accent'] ?? 'var(--accent)' }} /> {th.label}
              </button>
            ))}
          </div>
        </div>
      )}
    </Modal>
  );
}

interface ConfigProp { type: 'string' | 'number' | 'integer' | 'boolean'; default?: unknown; description?: string; enum?: (string | number)[]; minimum?: number; maximum?: number; secret?: boolean; order?: number }
interface ConfigView { id: string; title: string; properties: Record<string, ConfigProp>; values: Record<string, unknown>; secretsSet: string[] }

/** Settings form generated from the plugin's `configuration`. Secrets are write-only (never sent back). */
function PluginSettings({ id, running }: { id: string; running: boolean }) {
  const s = useStore.getState;
  const [view, setView] = useState<ConfigView | null>(null);
  const [draft, setDraft] = useState<Record<string, unknown>>({});
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    api<ConfigView>(`/api/plugins/config?id=${encodeURIComponent(id)}`).then((v) => { setView(v); setDraft({}); setError(''); }).catch((e) => setError((e as Error).message));
  }, [id]);
  if (error) return <p class="warn">{error}</p>;
  if (!view) return <p class="hint">Loading settings…</p>;
  const entries = Object.entries(view.properties).sort(([a, x], [b, y]) => (x.order ?? 0) - (y.order ?? 0) || a.localeCompare(b));
  const value = (k: string) => (k in draft ? draft[k] : view.values[k]);
  const set = (k: string, v: unknown) => setDraft((d) => ({ ...d, [k]: v }));
  const save = async () => {
    setSaving(true);
    try {
      const r = await api<ConfigView & { changed: string[] }>('/api/plugins/config', { id, values: draft });
      s().toast(r.changed.length ? `Saved ${r.changed.length} setting(s)${running ? ' — applied now' : ''}` : 'No changes', 'success');
      setView({ ...view, values: r.values, secretsSet: r.secretsSet });
      setDraft({});
    } catch (e) { s().toast((e as Error).message, 'error'); }
    finally { setSaving(false); }
  };
  return (
    <div class="plugin-panel">
      <div class="menu-label">{view.title}</div>
      <div class="grid2">
        {entries.map(([k, p]) => {
          const label = p.description ? `${k} — ${p.description}` : k;
          if (p.secret) {
            const isSet = view.secretsSet.includes(k);
            return (
              <Field key={k} label={`${label}${isSet ? ' (set)' : ''}`} wide>
                <div class="secret-row">
                  <input type="password" autoComplete="new-password" placeholder={isSet ? 'Saved — type to replace' : 'Not set'} value={typeof draft[k] === 'string' ? (draft[k] as string) : ''}
                    onInput={(e) => { const v = (e.target as HTMLInputElement).value; setDraft((d) => { const n = { ...d }; if (v) n[k] = v; else delete n[k]; return n; }); }} />
                  {isSet && <button type="button" class="btn small" onClick={() => set(k, null)} disabled={draft[k] === null}>{draft[k] === null ? 'Will clear' : 'Clear'}</button>}
                </div>
              </Field>
            );
          }
          if (p.type === 'boolean') return <Toggle key={k} label={label} checked={!!value(k)} onChange={(v) => set(k, v)} />;
          if (p.enum) return <Select key={k} label={label} value={String(value(k) ?? '')} options={p.enum.map((e) => [String(e), String(e)] as [string, string])} onChange={(v) => set(k, p.type === 'string' ? v : Number(v))} />;
          if (p.type === 'number' || p.type === 'integer') return <NumberField key={k} label={label} value={typeof value(k) === 'number' ? (value(k) as number) : 0} step={p.type === 'integer' ? 1 : 0.1} min={p.minimum} max={p.maximum} onChange={(v) => set(k, p.type === 'integer' ? Math.round(v) : v)} />;
          return <TextField key={k} label={label} value={String(value(k) ?? '')} onChange={(v) => set(k, v)} wide />;
        })}
      </div>
      <div class="btn-row">
        <button class="btn small primary" disabled={saving || !Object.keys(draft).length} onClick={() => void save()}>{saving ? 'Saving…' : 'Save settings'}</button>
        {Object.keys(draft).length > 0 && <button class="btn small" onClick={() => setDraft({})}>Discard</button>}
      </div>
    </div>
  );
}

function PluginLog({ id }: { id: string }) {
  const [lines, setLines] = useState<{ at: string; level: string; message: string }[] | null>(null);
  const [error, setError] = useState('');
  const load = () => api<{ lines: { at: string; level: string; message: string }[] }>(`/api/plugins/logs?id=${encodeURIComponent(id)}`).then((r) => setLines(r.lines)).catch((e) => setError((e as Error).message));
  useEffect(() => { void load(); }, [id]);
  if (error) return <p class="warn">{error}</p>;
  return (
    <div class="plugin-panel">
      <div class="menu-label">Log (since the server started) <button class="btn small" onClick={() => void load()}>Refresh</button></div>
      {lines && !lines.length && <p class="hint">Nothing logged.</p>}
      {lines && lines.length > 0 && (
        <pre class="plugin-log">{lines.map((l, i) => <div key={i} class={`log-${l.level}`}>{l.at.slice(11, 19)} {l.level === 'info' ? '' : `${l.level.toUpperCase()} `}{l.message}</div>)}</pre>
      )}
    </div>
  );
}
