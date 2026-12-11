import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { defaultValues, recordFromForm, validateForm, type FormValues, type LabelDocument, type RenderOptions } from '@openlabel/core';
import { ApiError, api, printSubmit, readLocal, useStore } from '../store';
import { download } from '../io';
import { availableTransports, ensureTransport, isPluginTransportId, normalizeTransportId, transportRender } from '../transports';
import { Icon, NumberField } from '../ui';
import { FormFields } from './FormFields';

type PrintCfg = Record<string, string | number>;

/** The transport the designer's Print dialog last used; the dialog keeps old fields (a host) after switching. */
function printTransport(cfg: PrintCfg): string {
  const raw = String(cfg.transport ?? '');
  if (raw === 'qz' || isPluginTransportId(raw)) return normalizeTransportId(raw); // browser-local plugin transport: handled in print() below, never sent to the server
  if (cfg.transport === 'file') return cfg.fileMode === 'server' ? 'file' : 'download';
  if (cfg.transport === 'windows' || cfg.transport === 'cups') return cfg.transport;
  return cfg.host ? 'tcp' : 'file';
}

function printerLabel(cfg: PrintCfg): string {
  const t = printTransport(cfg);
  if (isPluginTransportId(t)) {
    const label = availableTransports().find((x) => x.id === t)?.label ?? 'Print plugin';
    return `${label}: ${cfg.printer || '(system default)'}`;
  }
  if (t === 'tcp') return `${cfg.host}:${cfg.port ?? 9100}`;
  if (t === 'file') return `server file ${cfg.path || '(default name)'}`;
  if (t === 'download') return `download ${cfg.path || '(default name)'}`;
  return String(cfg.printer || 'system default');
}

/**
 * Operator-facing print form, served at `#/form/<document id>`: shows only the document's form
 * and a live preview, then prints with the printer last used in the designer. No design tools.
 */
export function FormPage({ id }: { id: string }) {
  useStore((s) => s.plugins.printTransports); // re-render the printer label once contributions land
  const [doc, setDoc] = useState<LabelDocument | null>(null);
  const [status, setStatus] = useState<string>('');
  const [loadError, setLoadError] = useState('');
  const [values, setValues] = useState<FormValues>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [copies, setCopies] = useState(1);
  const [password, setPassword] = useState('');
  const [needPassword, setNeedPassword] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const printSeq = useRef(0);

  useEffect(() => {
    printSeq.current++; // invalidate any print still in flight for the previous document
    let live = true;
    // A new id must not present (or print) the previous document/values while loading.
    setDoc(null); setStatus(''); setValues({}); setErrors({}); setMessage(null); setLoadError(''); setPassword(''); setNeedPassword(false); setBusy(false);
    api<{ document: LabelDocument; status: string }>(`/api/documents/${encodeURIComponent(id)}`)
      .then((r) => {
        if (!live) return; // navigated away mid-fetch: don't touch state or the tab title
        setDoc(r.document); setStatus(r.status); document.title = `${r.document.name} · OpenLabel`;
        // Show field defaults, the same values the preview and the record use.
        const raw = r.document.form;
        setValues(raw && Array.isArray(raw.fields)
          ? defaultValues({ ...raw, fields: raw.fields.filter((f) => !!f && typeof f === 'object') })
          : {});
      })
      .catch((e) => { if (live) setLoadError((e as Error).message); });
    return () => { live = false; };
  }, [id]);

  // Memoized: a fresh `form` object every render would make `record` a new object every
  // render, and the debounce effect below would loop forever re-rendering the preview.
  const form = useMemo(() => (doc?.form && Array.isArray(doc.form.fields)
    ? { ...doc.form, fields: doc.form.fields.filter((f) => !!f && typeof f === 'object') }
    : undefined), [doc]);
  const record = useMemo(() => (doc && form ? recordFromForm({ ...doc, form }, values) : {}), [doc, form, values]);
  // Debounce the live preview: re-encoding every barcode on every keystroke is the page's
  // main cost, and a ~120 ms settle delay is imperceptible while typing.
  const [settledRecord, setSettledRecord] = useState(record);
  useEffect(() => {
    const t = setTimeout(() => setSettledRecord(record), 120);
    return () => clearTimeout(t);
  }, [record]);
  const [renderSvg, setRenderSvg] = useState<((doc: LabelDocument, options?: RenderOptions) => string) | null>(null);
  useEffect(() => {
    let live = true;
    import('../../../core/dist/index.js').then((m) => { if (live) setRenderSvg(() => m.renderSVG); })
      .catch(() => { if (live) setMessage({ ok: false, text: 'The label preview failed to load — reload the page.' }); });
    return () => { live = false; };
  }, []);
  const svg = useMemo(() => (doc && renderSvg ? renderSvg(doc, { record: { ...(doc.defaults ?? {}), ...settledRecord }, single: true, dpi: 96 }) : ''), [doc, settledRecord, renderSvg]);

  // Before every early return: hook order must not depend on which document loaded.
  const cfg = useMemo<PrintCfg>(() => {
    try {
      const parsed: unknown = JSON.parse(readLocal('openlabel:print') ?? '{}');
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as PrintCfg : {};
    } catch { return {}; }
  }, []);

  if (loadError) return <main class="form-page"><h1>Label not found</h1><p class="warn">{loadError}</p><p class="hint">Save the label to the library from the designer first, and sign in if the server requires it (open the designer home page and use the account button there).</p><p><a class="btn" href="/">Open the designer</a></p></main>;
  if (!doc) return <main class="form-page"><p class="hint">Loading…</p></main>;
  if (!form?.fields.length) return <main class="form-page"><h1>{doc.name}</h1><p class="hint">This label has no print form yet. Add fields in the designer (Data → Print-time form).</p><p><a class="btn" href="/">Open the designer</a></p></main>;

  const print = async () => {
    if (busy || printSubmit.inFlight) return;
    const seq = ++printSeq.current;
    const live = () => printSeq.current === seq;
    const errs = validateForm(form!, values);
    setErrors(Object.fromEntries(errs.map((e) => [e.field, e.message])));
    if (errs.length) { setMessage({ ok: false, text: 'Please fix the highlighted fields.' }); return; }
    setBusy(true); setMessage(null);
    printSubmit.inFlight = true;
    try {
      const transport = printTransport(cfg);
      if (isPluginTransportId(transport)) {
        const fmt = (['zpl', 'epl', 'tspl', 'tspl2', 'pdf', 'png'].includes(String(cfg.format)) ? String(cfg.format) : 'zpl') as 'zpl';
        const def = await ensureTransport(transport);
        if (!def) throw new Error('The print transport plugin could not be loaded (is it installed and enabled for this server?)');
        const res = await def.print({
          doc: doc!, format: fmt, printer: String(cfg.printer || ''), copies, dpi: Number(cfg.dpi ?? 203),
          records: [record], render: transportRender(),
        });
        if (live()) setMessage({ ok: true, text: `Printed ${res.labels} label(s) \u2192 ${def.label}: ${res.printer}` });
        return;
      }
      const backupText = typeof cfg.backup === 'string' ? cfg.backup : '';
      const parseBackup = (h: string): { host: string; port: number } => {
        const bracket = /^\[(.+)\](?::(\d+))?$/.exec(h);
        if (bracket) return { host: bracket[1]!, port: bracket[2] && Number(bracket[2]) >= 1 && Number(bracket[2]) <= 65535 ? Number(bracket[2]) : 9100 };
        const parts = h.split(':');
        if (parts.length > 2) return { host: h, port: 9100 };
        const port = Number(parts[1]);
        return { host: (parts[0] ?? '').trim(), port: Number.isInteger(port) && port >= 1 && port <= 65535 ? port : 9100 };
      };
      const job = await api<{ labels: number; target?: string; pluginDrift?: string[]; files?: { name: string; mime: string; data: string }[] }>('/api/print', {
        documentId: id, formValues: values, copies, format: cfg.format ?? 'zpl', dpi: cfg.dpi ?? 203, printPassword: password || undefined,
        failover: [
          { transport, host: cfg.host || undefined, port: cfg.port || undefined, name: cfg.printer || undefined, path: cfg.path || undefined },
          ...(transport === 'tcp' && backupText ? backupText.split(',').map((h) => h.trim()).filter(Boolean).map((h) => ({ transport: 'tcp' as const, ...parseBackup(h) })) : []),
        ],
      });
      for (const f of job.files ?? []) download(new Blob([Uint8Array.from(atob(f.data), (c) => c.charCodeAt(0))], { type: f.mime }), f.name);
      if (live()) setMessage({ ok: true, text: `${job.files ? 'Downloaded' : 'Printed'} ${job.labels} label(s) → ${job.target ?? transport}${job.pluginDrift?.length ? `. Warning — plugins changed since approval: ${job.pluginDrift.join('; ')}` : ''}` });
    } catch (e) {
      if (!live()) return;
      if (e instanceof ApiError && e.code === 'PRINT_PASSWORD') { setNeedPassword(true); setMessage({ ok: false, text: password ? 'Wrong print password.' : 'This label needs its print password.' }); }
      else setMessage({ ok: false, text: (e as Error).message });
    } finally { printSubmit.inFlight = false; if (live()) setBusy(false); }
  };

  return (
    <main class="form-page">
      <header><img class="brand-mark" src="/logo.png" alt="" width={30} height={30} /><h1>{doc.name}</h1><span class={`badge ${status}`}>{status}</span></header>
      <div class="form-page-body">
        <section>
          <FormFields form={form!} values={values} errors={errors} onChange={(name, v) => { setValues((prev) => ({ ...prev, [name]: v })); setMessage(null); setErrors((prev) => { if (!(name in prev)) return prev; const next = { ...prev }; delete next[name]; return next; }); }} />
          <NumberField label="Copies" value={copies} step={1} min={1} max={9999} onChange={(v) => setCopies(Math.round(v))} />
          {needPassword && <label class="field"><span>Print password</span><input type="password" autoComplete="off" autoFocus value={password} onInput={(e) => setPassword((e.target as HTMLInputElement).value)} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void print(); } }} /></label>}
          <button class="btn primary big" disabled={busy} onClick={() => void print()}><Icon name="print" size={18} /> {busy ? 'Printing…' : 'Print'}</button>
          {message && <p class={message.ok ? 'ok-text' : 'warn'} role="status">{message.text}</p>}
          <p class="hint">Printer: {printerLabel(cfg)} ({String(cfg.format ?? 'zpl').toUpperCase()}). Change it in the designer’s Print dialog.</p>
        </section>
        <aside aria-label="Preview"><div class="preview" dangerouslySetInnerHTML={{ __html: svg }} /></aside>
      </div>
    </main>
  );
}
