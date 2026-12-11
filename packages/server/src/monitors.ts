/**
 * Database monitoring: poll a document's data source and hand every NEW record (by key
 * field) to a callback. Seen keys persist on disk so a restart does not reprint old rows.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';

export interface MonitorConfig {
  id: string;
  documentId: string;
  /** Record field that uniquely identifies a row. */
  keyField: string;
  intervalSec: number;
  /** Print rows that already exist when the monitor first starts (default: only new ones). */
  printExisting?: boolean;
  /** Where to print; passed through to the print routine. */
  target?: { transport: 'tcp' | 'cups' | 'windows' | 'file'; host?: string; port?: number; name?: string; path?: string };
  format?: 'zpl' | 'epl' | 'tspl' | 'tspl2' | 'pdf' | 'png';
}

export interface MonitorState { config: MonitorConfig; lastRun?: string; lastError?: string; printed: number; seen: number; dropped?: number }

type Fetch = (config: MonitorConfig) => Promise<Record<string, unknown>[]>;
type Handle = (config: MonitorConfig, rows: Record<string, unknown>[]) => Promise<void>;

const SEEN_LIMIT = 20_000;

export class Monitors {
  private timers = new Map<string, ReturnType<typeof setInterval>>();
  private state = new Map<string, MonitorState>();
  private seen = new Map<string, Set<string>>();
  /** Configs to restart after a server restart (persisted alongside the seen keys). */
  private configs = new Map<string, MonitorConfig>();
  /** Poll in flight per monitor, keyed by generation (state identity): a replacement
   *  generation can poll even if its predecessor's fetch is hung forever. Duplicate
   *  prints across generations are prevented separately: fresh keys are reserved in
   *  the seen set BEFORE handle() runs (see poll), so a concurrent new generation
   *  already sees them as printed. */
  private busy = new Map<string, MonitorState>();
  private readonly configFile: string;

  constructor(private file: string, private fetchRows: Fetch, private handle: Handle) {
    this.configFile = join(dirname(file), 'monitors-config.json');
    if (existsSync(file)) {
      try {
        const saved = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
        for (const [id, keys] of Object.entries(saved)) {
          if (Array.isArray(keys)) this.seen.set(id, new Set(keys.filter((k): k is string => typeof k === 'string').slice(-1_000_000)));
        }
      } catch { /* start fresh */ }
    }
    if (existsSync(this.configFile)) {
      try {
        const raw = JSON.parse(readFileSync(this.configFile, 'utf8')) as unknown;
        if (Array.isArray(raw)) for (const c of raw) {
          if (!!c && typeof c === 'object' && typeof (c as MonitorConfig).id === 'string' && typeof (c as MonitorConfig).documentId === 'string' && typeof (c as MonitorConfig).keyField === 'string') {
            this.configs.set((c as MonitorConfig).id, c as MonitorConfig);
          }
        }
      } catch { /* no saved configs */ }
    }
  }

  private persistConfigs(): void {
    try {
      mkdirSync(dirname(this.configFile), { recursive: true });
      const tmp = `${this.configFile}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
      writeFileSync(tmp, JSON.stringify([...this.configs.values()]));
      renameSync(tmp, this.configFile);
    } catch { /* persistence is best-effort */ }
  }

  /** Configs persisted by earlier runs — the server restarts these on boot. */
  savedConfigs(): MonitorConfig[] { return [...this.configs.values()]; }

  /** Keep the seen set bounded, but NEVER evict a key still present in the latest fetch:
   *  evicting live rows makes the next poll "discover" them again and reprint forever. */
  private trimSeen(keys: Set<string>, protect: ReadonlySet<string> = new Set()): void {
    if (keys.size <= SEEN_LIMIT) return;
    for (const k of keys) {
      if (keys.size <= SEEN_LIMIT) break;
      if (!protect.has(k)) keys.delete(k);
    }
  }

  private persistedSigs = new Map<string, string>();
  private persist(): void {
    // Skip the write entirely when no seen set changed: an idle monitor with a huge
    // source would otherwise rewrite its whole seen file (potentially MBs) every poll.
    let changed = false;
    for (const [id, keys] of this.seen) {
      const sig = JSON.stringify([...keys]);
      if (this.persistedSigs.get(id) !== sig) { this.persistedSigs.set(id, sig); changed = true; }
    }
    if (!changed) return;
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    // Full sets (already trimmed against the latest fetch): slicing here is what caused
    // the >20k-row reprint cycle across restarts.
    writeFileSync(tmp, JSON.stringify(Object.fromEntries([...this.seen].map(([k, v]) => [k, [...v]]))), { mode: 0o600 });
    renameSync(tmp, this.file);
  }

  /** One poll. Exposed so tests (and a "check now" button) need no timers. */
  async poll(id: string): Promise<number> {
    const st = this.state.get(id);
    if (!st || this.busy.get(id) === st) return 0;
    this.busy.set(id, st);
    let reservedKeys: Set<string> | undefined;
    let reservedFresh: string[] | undefined;
    const { config } = st;
    try {
      // Fetch deadline: a hung data load must not wedge this generation forever
      // (the abandoned fetch is ignored via the generation check below when it settles).
      const rows = await new Promise<Record<string, unknown>[]>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`monitor ${config.id} poll timed out after 120s`)), 120_000);
        timer.unref?.();
        this.fetchRows(config).then((r) => { clearTimeout(timer); resolve(r); }, (e) => { clearTimeout(timer); reject(e); });
      });
      // Stopped or reconfigured while fetching: this generation must not print or
      // mutate the (possibly new) monitor's seen set.
      if (this.state.get(id) !== st) return 0;
      const known = this.seen.get(id);
      const fresh: Record<string, unknown>[] = [];
      const freshKeys = new Set<string>();
      const currentKeys = new Set<string>();
      const keys = new Set(known ?? []);
      let dropped = 0;
      for (const r of rows) {
        const key = String(r[config.keyField] ?? '');
        if (!key) { dropped++; continue; }
        currentKeys.add(key);
        if (keys.has(key) || freshKeys.has(key)) continue;
        freshKeys.add(key);
        fresh.push(r);
      }
      if (dropped) {
        // A missing/empty key must surface, not silently skip labels forever (a keyField
        // typo or schema drift would otherwise look exactly like "no new rows").
        st.dropped = dropped;
        if (rows.length && dropped === rows.length) throw new Error(`monitor ${config.id}: no row has key field '${config.keyField}' (${dropped} row(s) skipped)`);
        st.lastError = `${dropped} row(s) without key field '${config.keyField}' skipped`;
      }
      // First run establishes a baseline unless printExisting is set.
      const toPrint = known === undefined && !config.printExisting ? [] : fresh;
      // Reserve the fresh keys in the seen set BEFORE printing: if this generation is
      // replaced mid-handle, the new generation's concurrent poll must already see
      // these rows as printed (otherwise it prints them a second time). The
      // reservation is in-memory only until the print succeeds (persist below);
      // a failed print rolls it back so the next poll retries the rows.
      if (toPrint.length) {
        reservedKeys = this.seen.get(id) ?? new Set<string>();
        reservedFresh = toPrint.map((r) => String(r[config.keyField] ?? ''));
        for (const k of reservedFresh) reservedKeys.add(k);
        this.seen.set(id, reservedKeys);
      }
      if (toPrint.length) await this.handle(config, toPrint);
      reservedKeys = undefined; // printed: the reservation stands
      reservedFresh = undefined;
      if (this.state.get(id) !== st) {
        // Stopped/reconfigured while printing: the rows DID print, so record them in the
        // id's seen set (a later generation must not reprint them) without touching the
        // new generation's state.
        const cur = this.seen.get(id) ?? new Set<string>();
        for (const k of freshKeys) cur.add(k);
        this.trimSeen(cur, currentKeys);
        this.seen.set(id, cur);
        this.persist();
        return toPrint.length;
      }
      for (const k of freshKeys) keys.add(k);
      this.trimSeen(keys, currentKeys);
      this.seen.set(id, keys);
      this.persist();
      st.printed += toPrint.length;
      st.seen = keys.size;
      if (!dropped) st.lastError = undefined;
      if (keys.size > SEEN_LIMIT) st.lastError = `seen set has ${keys.size} keys (source returns more rows than the ${SEEN_LIMIT}-row seen limit; persistence file is growing)`;
      return toPrint.length;
    } catch (e) {
      // Print failed: un-reserve this poll's keys so the next poll retries them.
      // (Nothing was persisted yet — persist() runs only after a successful print.)
      if (reservedKeys && reservedFresh && this.seen.get(id) === reservedKeys) {
        for (const k of reservedFresh) reservedKeys.delete(k);
      }
      st.lastError = e instanceof Error ? e.message : String(e);
      return 0;
    } finally {
      st.lastRun = new Date().toISOString();
      if (this.busy.get(id) === st) this.busy.delete(id);
    }
  }

  async start(config: MonitorConfig): Promise<MonitorState> {
    this.stop(config.id, false);
    const st: MonitorState = { config, printed: 0, seen: this.seen.get(config.id)?.size ?? 0 };
    this.state.set(config.id, st);
    this.configs.set(config.id, config);
    this.persistConfigs();
    // Run the first poll now so the returned state reports what actually happened.
    const printed = await this.poll(config.id);
    st.printed = printed;
    // Stopped (or replaced) while the first poll ran: do not install a zombie timer
    // for a monitor that no longer exists.
    if (this.state.get(config.id) !== st) return st;
    // A non-numeric interval must not become a 1 ms polling loop (setInterval treats NaN as 1).
    const seconds = Number(config.intervalSec);
    // setInterval overflows past 2^31-1 ms (~24.8 days) and then fires every millisecond: clamp.
    const everyMs = Math.min(2_147_483_647, (Number.isFinite(seconds) ? Math.max(1, seconds) : 30) * 1000);
    this.timers.set(config.id, setInterval(() => void this.poll(config.id), everyMs));
    return st;
  }

  stop(id: string, forget = true): boolean {
    const t = this.timers.get(id);
    if (t) clearInterval(t);
    this.timers.delete(id);
    if (forget && this.configs.delete(id)) this.persistConfigs();
    return this.state.delete(id);
  }

  list(): MonitorState[] { return [...this.state.values()]; }

  async stopAll(): Promise<void> {
    // Shutdown only: configs stay persisted so the next boot restarts the monitors.
    for (const id of [...this.state.keys()]) this.stop(id, false);
    for (const id of [...this.timers.keys()]) this.stop(id, false);
    // Drain polls in flight (a print may be running) so shutdown/restart cannot
    // complete against the old store while they finish. Bounded.
    const deadline = Date.now() + (Number(process.env.OPENLABEL_SHUTDOWN_DRAIN_MS) || 60_000);
    while (this.busy.size && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
  }
}
