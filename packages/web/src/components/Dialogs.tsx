import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { MAX_DIMENSION_MM, STOCK_PRESETS, TEMPLATE_LIBRARY, applyStock, emptyDocument, newId, sheetGrid, type LabelDocument, type StockPreset } from '@openlabel/core';
import { ApiError, api, printSubmit, readLocal, reloadApp, removeLocal, repairMargins, storedToken, useStore, writeLocal } from '../store';
import { useT } from '../i18n';
import { download } from '../io';
import { disconnectQz, getQzPrinterStatus, launchQzTray, listQzPrinters, loadQzSettings, printViaQz, qzTestPrint, qzVersion, saveQzSettings, type QzSettings } from '../qz';
import { QZ_DEMO_CERTIFICATE_PEM, QZ_DEMO_PRIVATE_KEY_PEM } from '../qzDemo';
import { QZ_DEMO_CHAIN_PEM } from '../qzDemoChain';
import { Field, Icon, Modal, NumberField, Select, TextField, Toggle } from '../ui';

type Transport = 'tcp' | 'cups' | 'windows' | 'file' | 'qz';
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
  const stock = useMemo(() => allStock.filter((p) => !q || p.label.toLowerCase().includes(q)), [q, allStock]);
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
  const [cfg, setCfg] = useState(saved('openlabel:print', {
    transport: 'tcp' as Transport, format: 'zpl' as PFormat, host: '', port: 9100, printer: '', path: '', backup: '', dpi: 203,
  }));
  const [copies, setCopies] = useState(1);
  const [scope, setScope] = useState<'current' | 'all' | 'source'>('current');
  const [system, setSystem] = useState<{ names: string[]; platform: string }>({ names: [], platform: 'linux' });
  const [busy, setBusy] = useState(false);
  const [testBusy, setTestBusy] = useState(false);
  const [password, setPassword] = useState('');
  const [needPassword, setNeedPassword] = useState(false);
  const [check, setCheck] = useState<{ ok: boolean; text: string } | null>(null);
  const checkSeq = useRef(0);
  const launchTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => { if (launchTimer.current) clearTimeout(launchTimer.current); }, []);
  const [qzSettings, setQzSettings] = useState<QzSettings>(() => loadQzSettings());
  const [qzPrinters, setQzPrinters] = useState<string[]>([]);
  const [qzStatus, setQzStatus] = useState('Not connected');
  const [qzBusy, setQzBusy] = useState(false);
  const updQz = (p: Partial<QzSettings>) => {
    checkSeq.current++; // QZ settings edits invalidate an in-flight status answer, like cfg edits
    setQzSettings((prev) => { const next = { ...prev, ...p }; saveQzSettings(next); return next; });
  };
  // Any config edit invalidates an in-flight printer check (its answer names the old host/port).
  const up = (p: Partial<typeof cfg>) => { checkSeq.current++; setCfg((prev) => ({ ...prev, ...p })); };
  /** Fill in a learned default printer without overwriting one the user picked meanwhile. */
  const setDefaultPrinter = (name?: string) => { if (name) setCfg((prev) => (prev.printer ? prev : { ...prev, printer: name })); };
  const sysTransport: Transport = system.platform === 'win32' ? 'windows' : 'cups';
  const active: Transport = cfg.transport === 'cups' || cfg.transport === 'windows' ? sysTransport : cfg.transport;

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

  const connectQz = async () => {
    if (qzBusy) return;
    setQzBusy(true);
    setQzStatus('Connecting… (click Allow in QZ Tray if prompted)');
    try {
      let version: string;
      try {
        version = await qzVersion(qzSettings);
      } catch (e) {
        setQzStatus(`Error: ${(e as Error).message}`);
        return;
      }
      try {
        const list = await listQzPrinters(qzSettings);
        setQzPrinters(list.names);
        setDefaultPrinter(list.defaultPrinter);
        setQzStatus(`Connected · QZ Tray ${version}${list.names.length ? ` · ${list.names.length} printer(s)` : ' · no printers found'}`);
      } catch (e) {
        setQzStatus(`Connected · QZ Tray ${version} — printer list failed (${(e as Error).message}). Click Allow in QZ Tray if prompted, then Connect again.`);
      }
    } finally { setQzBusy(false); }
  };

  // Opening the dialog with QZ already selected must connect (and list printers) without
  // waiting for a segment click — otherwise the dropdown sits on "System default" forever.
  const initialTransport = active;
  useEffect(() => {
    if (initialTransport === 'qz') void connectQz();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** Merge a printer name learned from a successful call (status/test) into the dropdown. */
  const mergeQzPrinter = (name?: string) => {
    if (name) setQzPrinters((prev) => (prev.includes(name) ? prev : [...prev, name]));
  };
  /** Re-list printers in the background (e.g. after the user allows the trust prompt). */
  const refreshQzList = () => {
    void listQzPrinters(qzSettings).then((l) => {
      setQzPrinters(l.names);
      setDefaultPrinter(l.defaultPrinter);
    }).catch(() => undefined);
  };

  const submitQz = async () => {
    if (busy) return;
    setBusy(true);
    printSubmit.inFlight = true;
    writeLocal('openlabel:print', JSON.stringify(cfg));
    const st = s();
    try {
      let recs: Record<string, unknown>[];
      if (scope === 'source') {
        const res = await api<{ records: Record<string, unknown>[] }>('/api/data/query', { document: st.doc });
        recs = Array.isArray(res.records) ? res.records : [];
        if (!recs.length) throw new Error('The data source returned no records');
      } else {
        recs = scope === 'all' ? st.records : [st.records[st.activeRecord] ?? {}];
      }
      const merged = recs.map((r) => ({ ...(st.doc.defaults ?? {}), ...r }));
      const result = await printViaQz({ doc: st.doc, format: cfg.format, printer: cfg.printer, copies, dpi: cfg.dpi, records: merged, settings: qzSettings });
      mergeQzPrinter(result.printer);
      setDefaultPrinter(result.printer);
      st.toast(`Printed ${result.labels} label(s) → QZ Tray: ${result.printer}`, 'success');
      st.set({ dialog: null });
    } catch (e) {
      if (e instanceof ApiError && e.code === 'PRINT_PASSWORD') { setNeedPassword(true); st.toast('This label needs its print password', 'error'); }
      else st.toast(`Print failed: ${(e as Error).message}`, 'error');
    } finally { setBusy(false); printSubmit.inFlight = false; }
  };

  const submit = async () => {
    if (busy) return;
    if (active === 'qz') return submitQz();
    setBusy(true);
    printSubmit.inFlight = true;
    writeLocal('openlabel:print', JSON.stringify(cfg));
    const st = s();
    const failover = [
      { transport: active, host: cfg.host || undefined, port: cfg.port, name: cfg.printer || undefined, path: cfg.path || undefined },
      ...(cfg.backup ? cfg.backup.split(',').map((h) => h.trim()).filter(Boolean).map((h) => {
        const [host, portText] = h.split(':');
        const port = Number(portText);
        return { transport: 'tcp' as const, host: host!.trim(), port: Number.isInteger(port) && port >= 1 && port <= 65535 ? port : 9100 };
      }) : []),
    ];
    try {
      const job = await api<{ labels: number; target?: string; automationErrors?: string[]; pluginDrift?: string[] }>('/api/print', {
        document: st.doc, format: cfg.format, copies, dpi: cfg.dpi, failover, printPassword: password || undefined,
        ...(scope === 'current' ? { records: [st.records[st.activeRecord] ?? {}] } : scope === 'all' ? { records: st.records } : { allRecords: true }),
      });
      st.toast(`Printed ${job.labels} label(s) → ${job.target ?? active}${job.automationErrors?.length ? ` (${job.automationErrors.length} automation warning(s))` : ''}`, job.automationErrors?.length ? 'info' : 'success');
      // Printed, but the plugins that shape this label changed since it was approved (audited on the server).
      if (job.pluginDrift?.length) st.toast(`Plugin changes since approval — check the output: ${job.pluginDrift.join('; ')}`, 'error');
      st.set({ dialog: null });
    } catch (e) {
      if (e instanceof ApiError && e.code === 'PRINT_PASSWORD') { setNeedPassword(true); st.toast(password ? 'Wrong print password' : 'This label needs its print password', 'error'); }
      else st.toast(`Print failed: ${(e as Error).message}`, 'error');
    } finally { setBusy(false); printSubmit.inFlight = false; }
  };

  // Closing while a job runs does not cancel it (the request continues), and a reopened
  // dialog could submit a second job — so the dialog stays put until the job settles.
  const close = () => { if (!busy) s().set({ dialog: null }); };
  return (
    <Modal title={t('Print')} onClose={close} footer={<>
      <button class="btn" disabled={busy} onClick={close}>{t('Cancel')}</button>
      <button class="btn primary" disabled={busy || (active === 'tcp' && !cfg.host)} onClick={submit}><Icon name="print" size={15} /> {busy ? '…' : t('Print')}</button>
    </>}>
      <div class="seg wide" role="group" aria-label={t('Printer')}>
        {([['tcp', t('Network printer')], [sysTransport, t('System printer')], ['qz', 'QZ Tray'], ['file', t('Save to file')]] as const).map(([v, l]) => (
          <button key={v} class={active === v ? 'active' : ''} onClick={() => { up({ transport: v as Transport }); setCheck(null); if (v === 'qz') void connectQz(); }}>{l}</button>
        ))}
      </div>
      <div class="grid2">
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
        {active === 'file' && <TextField label="File name (server output folder)" value={cfg.path} placeholder="label.zpl" onChange={(v) => up({ path: v })} />}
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
      {active === 'qz' && (
        <>
          <div class="grid2">
            <Field label="Printer (QZ Tray)">
              <select value={cfg.printer} aria-label="QZ printer" onChange={(e) => up({ printer: (e.target as HTMLSelectElement).value })}>
                <option value="">{qzPrinters.length ? 'System default' : 'System default — connect to list printers'}</option>
                {cfg.printer && !qzPrinters.includes(cfg.printer) && <option value={cfg.printer}>{cfg.printer} (custom)</option>}
                {qzPrinters.map((p) => <option key={p} value={p}>{p}</option>)}
              </select>
            </Field>
            <Field label="Backup printer (optional)">
              <select value={qzSettings.backupPrinter} aria-label="QZ backup printer" onChange={(e) => updQz({ backupPrinter: (e.target as HTMLSelectElement).value })}>
                <option value="">(none)</option>
                {qzSettings.backupPrinter && !qzPrinters.includes(qzSettings.backupPrinter) && <option value={qzSettings.backupPrinter}>{qzSettings.backupPrinter} (custom)</option>}
                {qzPrinters.map((p) => <option key={p} value={p}>{p}</option>)}
              </select>
            </Field>
          </div>
          <div class="btn-row">
            <button class="btn small" disabled={qzBusy || busy} onClick={() => void connectQz()}>{qzBusy ? 'Connecting…' : 'Connect to QZ Tray'}</button>
            <button class="btn small" disabled={qzBusy || busy} onClick={() => { launchQzTray(); setQzStatus('Launching QZ Tray…'); if (launchTimer.current) clearTimeout(launchTimer.current); launchTimer.current = setTimeout(() => void connectQz(), 1500); }}>Launch QZ Tray</button>
            <button class="btn small" disabled={qzBusy || busy} onClick={async () => { if (qzBusy || busy) return; if (launchTimer.current) clearTimeout(launchTimer.current); setQzBusy(true); try { await disconnectQz(); setQzPrinters([]); setQzStatus('Disconnected'); } finally { setQzBusy(false); } }}>Disconnect</button>
            <button class="btn small" disabled={qzBusy || busy} onClick={async () => {
              if (qzBusy || busy) return;
              setQzBusy(true);
              try {
                const name = await qzTestPrint(qzSettings, cfg.printer);
                mergeQzPrinter(name);
                setDefaultPrinter(name);
                refreshQzList();
                s().toast(`Test label sent → ${name}`, 'success');
              }
              catch (e) { s().toast(`Test failed: ${(e as Error).message}`, 'error'); }
              finally { setQzBusy(false); }
            }}>Print test label</button>
            <button class="btn small" disabled={qzBusy || busy} onClick={async () => {
              if (qzBusy || busy) return;
              const seq = ++checkSeq.current;
              setQzBusy(true);
              setCheck(null);
              try {
                const res = await getQzPrinterStatus(qzSettings, cfg.printer);
                if (checkSeq.current !== seq) return; // config edited (or a newer check started) meanwhile
                setCheck({ ok: !/unavailable/i.test(res.text), text: res.text });
                // A working status call proves the connection/trust — refresh the list so
                // the dropdown catches up even if the first connect attempt raced the prompt.
                if (res.printerName) {
                  mergeQzPrinter(res.printerName);
                  setDefaultPrinter(res.printerName);
                }
                refreshQzList();
              }
              catch (e) { if (checkSeq.current === seq) setCheck({ ok: false, text: (e as Error).message }); }
              finally { setQzBusy(false); }
            }}>Check printer status</button>
            <span class={check ? (check.ok ? 'ok-text' : 'warn') : 'hint'} role="status">{check ? `${check.ok ? '● ' : '▲ '}${check.text}` : qzStatus}</span>
          </div>
          <div class="btn-row tight" style="margin-top:2px">
            <Toggle label="Spool each label (ZPL/TSPL)" checked={qzSettings.spool} onChange={(v) => updQz({ spool: v })} />
            <Toggle label="Force raw (bypass driver, Linux/macOS)" checked={qzSettings.forceRaw} onChange={(v) => updQz({ forceRaw: v })} />
          </div>
          <details class="settings">
            <summary>QZ Tray certificate &amp; signing</summary>
            <div class="grid2">
              <Select label="Certificate" value={qzSettings.certMode} options={[['none', 'None — QZ Tray prompts'], ['pem', 'Paste certificate (PEM)'], ['url', 'Fetch certificate URL']]} onChange={(v) => updQz({ certMode: v as QzSettings['certMode'] })} />
              <Select label="Signing" value={qzSettings.signMode} options={[['none', 'None — prompt each print'], ['local', 'Private key in this browser (dev)'], ['server', 'Signing server (recommended)']]} onChange={(v) => updQz({ signMode: v as QzSettings['signMode'] })} />
              <Select label="Signature algorithm" value={qzSettings.algorithm} options={[['SHA512', 'SHA-512'], ['SHA256', 'SHA-256'], ['SHA1', 'SHA-1 (QZ 2.0)']]} onChange={(v) => updQz({ algorithm: v as QzSettings['algorithm'] })} />
              <TextField label="QZ Tray host" value={qzSettings.host} placeholder="localhost" onChange={(v) => updQz({ host: v })} />
            </div>
            {qzSettings.certMode === 'pem' && (
              <Field label="Certificate PEM (public)" wide>
                <textarea class="mono" rows={5} value={qzSettings.certPem} placeholder="-----BEGIN CERTIFICATE-----" onInput={(e) => updQz({ certPem: (e.target as HTMLTextAreaElement).value })} />
              </Field>
            )}
            {qzSettings.certMode === 'url' && <TextField label="Certificate URL (digital-certificate.txt)" value={qzSettings.certUrl} onChange={(v) => updQz({ certUrl: v })} mono wide placeholder="/api/qz/cert" />}
            {qzSettings.signMode === 'local' && (
              <>
                <Field label="Private key PEM — stored only in this browser" wide>
                  <textarea class="mono" rows={5} value={qzSettings.privateKeyPem} placeholder="-----BEGIN PRIVATE KEY-----" onInput={(e) => updQz({ privateKeyPem: (e.target as HTMLTextAreaElement).value })} />
                </Field>
                <p class="warn">Dev/demo only: a private key in the browser can be copied by anyone who opens this page. For production use signing-server mode and keep the key on the server.</p>
              </>
            )}
            {qzSettings.signMode === 'server' && (
              <div class="grid2">
                <TextField label="Sign URL (?request=…&alg=… → base64 signature)" value={qzSettings.signUrl} onChange={(v) => updQz({ signUrl: v })} mono wide placeholder="/api/qz/sign" />
              </div>
            )}
            <div class="btn-row">
              <button class="btn small" onClick={() => { updQz({ certMode: 'pem', certPem: QZ_DEMO_CHAIN_PEM, signMode: 'none' }); s().toast('QZ demo certificate chain loaded (same as demo.qz.io)', 'info'); }}>Use QZ demo certificate chain</button>
              <button class="btn small" onClick={() => { updQz({ certMode: 'pem', certPem: QZ_DEMO_CERTIFICATE_PEM, signMode: 'local', privateKeyPem: QZ_DEMO_PRIVATE_KEY_PEM, algorithm: 'SHA512' }); s().toast('Flask-app demo certificate + key loaded (dev only — the pair is public)', 'info'); }}>Use Flask-app demo cert + key</button>
              <button class="btn small" onClick={() => {
                const pem = qzSettings.certMode === 'pem' && qzSettings.certPem.trim() ? qzSettings.certPem.trim() : QZ_DEMO_CHAIN_PEM;
                download(new Blob([pem], { type: 'text/plain' }), 'digital-certificate.txt');
              }}>Download certificate (.txt)</button>
              {qzSettings.signMode === 'server' && <button class="btn small" onClick={() => updQz({ signUrl: '/api/qz/sign' })}>Use OpenLabel signing server</button>}
            </div>
            <p class="hint">QZ printing happens in this browser: server automations and print-password checks do not run. For silent (prompt-free) printing QZ Tray must trust your certificate — install it in QZ Tray (Site Manager / override.crt) or use QZ's demo certificate, which it trusts on the machine where it was issued.</p>
          </details>
        </>
      )}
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
    try {
      let baseRev = st.remote?.id === st.doc.id ? st.remote.rev : undefined;
      // No known base revision (reloaded/imported document): learn the server's current
      // revision first so a save based on stale content conflicts instead of overwriting.
      if (baseRev === undefined && !force) {
        try { baseRev = (await api<{ rev: number }>(`/api/documents/${encodeURIComponent(st.doc.id)}`)).rev; } catch { /* not stored yet */ }
      }
      const r = await api<{ rev: number; status: string }>('/api/documents', { document: st.doc, note: 'saved from designer', baseRev, force });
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
      s().toast(`Saved to library (revision ${r.rev})${r.status !== 'draft' ? ` · ${r.status}` : ''}`, 'success');
      void load();
    } catch (e) {
      const rev = Number(e instanceof ApiError ? e.data?.currentRev : undefined);
      if (e instanceof ApiError && e.code === 'CONFLICT' && Number.isFinite(rev)) setConflict(rev);
      else s().toast(`Save failed: ${(e as Error).message}`, 'error');
    } finally { setSaveBusy(false); }
  };

  const openDoc = async (d: ListedDoc) => {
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
      <button class="btn primary" disabled={saveBusy} onClick={() => void save()}><Icon name="save" size={15} /> {t('Save current label')}</button>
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
                    {(NEXT[d.status] ?? []).map(([action, label]) => (
                      <button key={action} class={`btn small${action === 'approve' ? ' primary' : ''}`} onClick={() => { setSigning({ id: d.id, action }); setReason(''); }}>{label}</button>
                    ))}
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
    <TextField label="Bearer token (only needed when the server uses OPENLABEL_TOKENS)" value={token} wide mono onChange={(v) => {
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
  status: 'active' | 'disabled' | 'error'; errors: string[]; warnings: string[]; contributes: string[]; permissions: string[]; code?: string[]; settings?: boolean;
  pending?: 'install' | 'update' | 'enable' | 'disable' | 'remove'; loadedVersion?: string;
}
interface PluginsState { safeMode: boolean; restartRequired: boolean; canRestart: boolean; plugins: PluginRow[] }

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
      s().toast(`${info.displayName} ${info.version} ${replaceExisting ? 'updated' : 'installed'} — restart the server to load it`, 'success');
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
  return (
    <Modal title={t('Plugins')} onClose={close} wide footer={<>
      <button class="btn" onClick={close} disabled={restarting}>{t('Close')}</button>
      {state?.canRestart && (
        <button class={`btn${state.restartRequired ? ' primary' : ''}`} disabled={restarting} onClick={() => void restart()}>
          <Icon name="undo" size={15} /> {restarting ? 'Restarting…' : 'Restart server'}
        </button>
      )}
      <button class="btn primary" disabled={busyIds.length > 0 || restarting} onClick={() => fileRef.current?.click()}>
        <Icon name="upload" size={15} /> {busyIds.includes('install') ? 'Installing…' : 'Install plugin…'}
      </button>
    </>}>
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
                <span class={`badge plugin-${p.status}`}>{p.status === 'active' ? 'Active' : p.status === 'disabled' ? 'Disabled' : 'Error'}</span>
                {p.pending && <span class="badge pending">{PENDING_TEXT[p.pending]}</span>}
                {!!p.code?.length && <span class="badge full-access" title={`Runs ${p.code.join('/')} code with full access to the server and to this page. Start with --safe-mode (server) or ?safe=1 (browser) to skip plugin code.`}>Full access</span>}
              </div>
              <div class="plugin-meta"><code>{p.id}</code>{p.publisher ? ` · by ${p.publisher}` : ''}{p.contributes.length ? ` · adds ${p.contributes.join(', ')}` : ''}</div>
              {p.description && <p class="plugin-desc">{p.description}</p>}
              {p.permissions.length > 0 && <div class="plugin-meta">Permissions: {p.permissions.map((x) => <code key={x}>{x}</code>)}</div>}
              {p.errors.length > 0 && <ul class="plugin-errors">{p.errors.map((x, i) => <li key={i}>{x}</li>)}</ul>}
              {p.warnings.length > 0 && <ul class="plugin-warnings">{p.warnings.map((x, i) => <li key={i}>{x}</li>)}</ul>}
              {p.pending !== 'remove' && (
                <div class="btn-row">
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
