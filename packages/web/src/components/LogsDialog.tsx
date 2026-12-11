import { useEffect, useRef, useState } from 'preact/hooks';
import { ApiError, api, useStore } from '../store';
import { CLIENT_LEVELS, clearClientLog, clientLogEntries, getClientLogLevel, onClientLog, setClientLogLevel, type ClientLevel } from '../log';
import { Modal, Select, TextField, Toggle } from '../ui';
import { download } from '../io';

const SERVER_LEVELS = ['error', 'warn', 'info', 'debug', 'trace'] as const;
type ServerLevel = (typeof SERVER_LEVELS)[number];
interface ServerEntry { seq: number; t: string; level: ServerLevel; scope: string; msg: string; [k: string]: unknown }

const LEVEL_COLOR: Record<string, string> = { error: 'var(--danger)', warn: 'var(--warn)', info: 'var(--accent)', debug: 'var(--text-2)', trace: 'var(--muted)' };

function Line({ t, level, scope, msg, data }: { t: string; level: string; scope: string; msg: string; data?: unknown }) {
  const extra = data && typeof data === 'object' && Object.keys(data).length ? JSON.stringify(data) : '';
  return (
    <div class="log-line mono">
      <span class="log-time">{t.slice(11, 23)}</span>{' '}
      <b style={{ color: LEVEL_COLOR[level] }}>{level.toUpperCase().padEnd(5)}</b>{' '}
      <span class="log-scope">[{scope}]</span> {msg}
      {extra && <span class="log-data"> {extra}</span>}
    </div>
  );
}

/** File → Logs…: this browser's debug log, and (admins) the server log with its runtime level. */
export function LogsDialog() {
  const account = useStore((s) => s.account);
  const authState = useStore((s) => s.authState);
  // Admins and loopback/token mode (no accounts) can read the server log.
  // With a non-admin bearer token the server answers 403: fall back to the browser log.
  const [denied, setDenied] = useState(false);
  const serverAllowed = !denied && (account?.role === 'admin' || authState === 'off');
  const [tab, setTab] = useState<'browser' | 'server'>(serverAllowed ? 'server' : 'browser');
  const close = () => useStore.getState().set({ dialog: null });
  return (
    <Modal title="Logs" onClose={close} wide footer={<button class="btn primary" onClick={close}>Close</button>}>
      {serverAllowed && (
        <div class="seg wide" role="tablist" aria-label="Log source">
          <button role="tab" aria-selected={tab === 'server'} class={tab === 'server' ? 'active' : ''} onClick={() => setTab('server')}>Server</button>
          <button role="tab" aria-selected={tab === 'browser'} class={tab === 'browser' ? 'active' : ''} onClick={() => setTab('browser')}>This browser</button>
        </div>
      )}
      {tab === 'server' && serverAllowed ? <ServerLogs onDenied={() => { setDenied(true); setTab('browser'); }} /> : <BrowserLogs />}
    </Modal>
  );
}

function BrowserLogs() {
  const [, bump] = useState(0);
  useEffect(() => onClientLog(() => bump((n) => n + 1)), []);
  const [min, setMin] = useState<ServerLevel>('trace');
  const [q, setQ] = useState('');
  const level = getClientLogLevel();
  const rank = (l: string) => SERVER_LEVELS.indexOf(l as ServerLevel);
  const needle = q.toLowerCase();
  const entries = clientLogEntries().reverse()
    .filter((e) => rank(e.level) <= rank(min) && (!needle || JSON.stringify(e).toLowerCase().includes(needle)))
    .slice(0, 500);
  return (
    <div>
      <p class="hint">Also printed to the browser console (F12). Warnings and errors are sent to the server log. Secrets are redacted.</p>
      <div class="grid2">
        <Select<ClientLevel> label="Record level (saved in this browser)" value={level} options={[...CLIENT_LEVELS]} onChange={(v) => setClientLogLevel(v)} />
        <Select<ServerLevel> label="Show" value={min} options={SERVER_LEVELS.map((l) => [l, `${l} and above`] as [ServerLevel, string])} onChange={setMin} />
      </div>
      <TextField label="Filter" value={q} onChange={setQ} placeholder="text to find" />
      <div class="btn-row">
        <button class="btn" onClick={() => clearClientLog()}>Clear</button>
        <button class="btn" onClick={() => download(new Blob([clientLogEntries().map((e) => JSON.stringify(e)).join('\n') + '\n'], { type: 'application/x-ndjson' }), 'openlabel-browser-log.jsonl')}>Download</button>
      </div>
      <div class="log-view" role="log" aria-label="Browser log">
        {entries.length ? entries.map((e) => <Line key={e.seq} {...e} />) : <p class="hint">No entries{level === 'off' ? ' — logging is off' : ''}.</p>}
      </div>
    </div>
  );
}

function ServerLogs({ onDenied }: { onDenied: () => void }) {
  const [entries, setEntries] = useState<ServerEntry[]>([]);
  const [level, setLevel] = useState<ServerLevel>('debug');
  const [file, setFile] = useState<string | null>(null);
  const [min, setMin] = useState<ServerLevel>('debug');
  const [scope, setScope] = useState('');
  const [q, setQ] = useState('');
  const [auto, setAuto] = useState(true);
  const [error, setError] = useState('');
  const loadSeq = useRef(0);

  const load = async () => {
    const seq = ++loadSeq.current;
    const p = new URLSearchParams({ level: min, limit: '500' });
    if (scope.trim()) p.set('scope', scope.trim());
    if (q.trim()) p.set('q', q.trim());
    try {
      const r = await api<{ level: ServerLevel; file: string | null; entries: ServerEntry[] }>(`/api/logs?${p}`);
      if (loadSeq.current !== seq) return; // a newer load superseded this one
      setEntries(r.entries); setLevel(r.level); setFile(r.file); setError('');
    } catch (e) {
      if (loadSeq.current !== seq) return;
      if (e instanceof ApiError && e.status === 403) { onDenied(); return; }
      setError((e as Error).message);
    }
  };
  useEffect(() => {
    // Debounced: typing in Scope/Filter used to fire a request (and reset the poll timer)
    // on every keystroke.
    const t = setTimeout(() => void load(), 300);
    if (!auto) return () => clearTimeout(t);
    const id = setInterval(() => { if (document.visibilityState === 'visible') void load(); }, 3000);
    return () => { clearTimeout(t); clearInterval(id); };
  }, [min, scope, q, auto]);

  const changeLevel = async (next: ServerLevel) => {
    try { await api('/api/logs/level', { level: next }); setLevel(next); void load(); }
    catch (e) { setError((e as Error).message); }
  };
  const downloadFile = async () => {
    try {
      const res = await api<Response>('/api/logs/download', undefined, true);
      download(await res.blob(), 'openlabel-server-log.jsonl');
    } catch (e) { setError((e as Error).message); }
  };

  return (
    <div>
      <p class="hint">{file ? <>Written to <code>{file}</code> (rotated). </> : 'The log file is off; this view shows the recent entries kept in memory. '}Secrets are redacted.</p>
      <div class="grid2">
        <Select<ServerLevel> label="Server log level (until restart)" value={level} options={[...SERVER_LEVELS]} onChange={(v) => void changeLevel(v)} />
        <Select<ServerLevel> label="Show" value={min} options={SERVER_LEVELS.map((l) => [l, `${l} and above`] as [ServerLevel, string])} onChange={setMin} />
        <TextField label="Scope" value={scope} onChange={setScope} placeholder="print, auth, http, plugin:…" />
        <TextField label="Filter" value={q} onChange={setQ} placeholder="text, user, request id" />
      </div>
      <div class="btn-row">
        <Toggle label="Auto-refresh" checked={auto} onChange={setAuto} />
        <button class="btn" onClick={() => void load()}>Refresh</button>
        <button class="btn" onClick={() => void downloadFile()}>Download log file</button>
      </div>
      {error && <p class="warn" role="alert">{error}</p>}
      <div class="log-view" role="log" aria-label="Server log">
        {entries.length ? entries.map(({ seq, t, level: l, scope: sc, msg, ...data }) => <Line key={seq} t={t} level={l} scope={sc} msg={msg} data={data} />) : <p class="hint">No entries.</p>}
      </div>
    </div>
  );
}
