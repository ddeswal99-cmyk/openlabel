import { EventEmitter } from 'node:events';
import { appendFileSync, chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { AuditLog, CounterStore, PrintHistory, canonicalJson, sha256, type AuditEntry, type LabelDocument, type PrintJobRecord } from '@openlabel/core/node';

export type DocStatus = 'draft' | 'review' | 'approved' | 'retired';

export interface Revision { at: string; by?: string; note?: string; document: LabelDocument }

export interface Signature {
  at: string;
  by: string;
  action: 'submit' | 'approve' | 'reject' | 'retire';
  reason: string;
  /** SHA-256 of the document content that was signed. */
  documentHash: string;
  rev: number;
  /** On approval: the plugins the label used then (output also depends on their code). */
  plugins?: { id: string; version: string; sha256: string }[];
}

export interface StoredDocument {
  id: string;
  document: LabelDocument;
  /** Monotonic revision number (the retained revisions list is capped). */
  rev: number;
  updatedAt: string;
  status: DocStatus;
  signatures: Signature[];
  revisions: Revision[];
}

export class ConflictError extends Error {
  readonly statusCode = 409;
  constructor(public readonly current: number, public readonly expected: number) {
    super(`Document was changed by someone else (now at revision ${current}, you edited ${expected}). Reload it or save with force.`);
  }
}

export class TransitionError extends Error {
  readonly statusCode = 409;
}

/** A synced record with broken metadata would corrupt the local index and break later requests. */
export class InvalidStoredDocument extends Error {
  readonly statusCode = 400;
}

const STATUSES: DocStatus[] = ['draft', 'review', 'approved', 'retired'];
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

function assertStoredDocument(s: StoredDocument): void {
  if (!isObj(s)) throw new InvalidStoredDocument('stored document is required');
  if (typeof s.id !== 'string' || !s.id) throw new InvalidStoredDocument('stored.id must be a non-empty string');
  if (!isObj(s.document)) throw new InvalidStoredDocument('stored.document must be an object');
  if (s.document.id !== s.id) throw new InvalidStoredDocument('stored.id must match the document id');
  if (!Number.isSafeInteger(s.rev) || s.rev < 0) throw new InvalidStoredDocument('stored.rev must be a non-negative integer');
  if (typeof s.updatedAt !== 'string' || Number.isNaN(Date.parse(s.updatedAt))) throw new InvalidStoredDocument('stored.updatedAt must be an ISO timestamp');
  const metaRevs = (s.document as { metadata?: { revisions?: unknown } }).metadata?.revisions;
  if (metaRevs !== undefined && !Array.isArray(metaRevs)) throw new InvalidStoredDocument('stored.document.metadata.revisions must be an array');
  if (!STATUSES.includes(s.status)) throw new InvalidStoredDocument(`stored.status must be one of ${STATUSES.join(', ')}`);
  if (!Array.isArray(s.signatures) || s.signatures.some((x) => !isObj(x))) throw new InvalidStoredDocument('stored.signatures must be a list of objects');
  if (!Array.isArray(s.revisions) || s.revisions.some((x) => !isObj(x))) throw new InvalidStoredDocument('stored.revisions must be a list of objects');
}

const MAX_REVISIONS = 25;
const MAX_META_REVISIONS = 50;
/**
 * File name of a document. Plain lower-case ids keep a readable name; any other id (upper
 * case, '/', '?', very long…) uses a hash, so two ids can never share a file, also on
 * case-insensitive file systems. '~' cannot appear in a plain name, so the two never clash.
 */
export const documentFileName = (id: string) =>
  /^[a-z0-9][a-z0-9_.-]{0,119}$/.test(id) ? `${id}.json` : `~${sha256(id).slice(0, 40)}.json`;

export const hashDocument = (doc: LabelDocument): string => sha256(canonicalJson({ ...doc, metadata: { ...doc.metadata, revisions: undefined } }));

/** Allowed workflow moves and the minimum role-independent preconditions. */
const TRANSITIONS: Record<DocStatus, Partial<Record<Signature['action'], DocStatus>>> = {
  draft: { submit: 'review' },
  review: { approve: 'approved', reject: 'draft' },
  approved: { retire: 'retired' },
  retired: { submit: 'review' },
};

/**
 * Centralized document storage. Documents (with their last 25 revisions) are kept on disk as
 * one JSON file each; only an index is in memory. The audit log is appended to disk as a
 * hash chain so it survives restarts and stays verifiable.
 */
/**
 * Print history that survives restarts (the Reprint list, and the plugin set each job used):
 * one JSON line appended per job, compacted to the newest `limit` jobs once the file holds
 * twice as many. The file can hold record data, so it is created owner-only (0600).
 */
export class PersistentPrintHistory extends PrintHistory {
  private lines = 0;
  constructor(private file: string, limit = 200) {
    super(limit);
    // History is best-effort: an unreadable file (a directory, no permission…) must not stop the server starting.
    try {
      if (!existsSync(file) || !statSync(file).isFile()) return;
      try { chmodSync(file, 0o600); } catch { /* not supported (Windows) */ }
      for (const line of readFileSync(file, 'utf8').split('\n')) {
        if (!line.trim()) continue;
        try { const j = JSON.parse(line) as PrintJobRecord; if (j && typeof j.id === 'string') { this.jobs.push(j); this.lines++; } } catch { /* torn last line after a crash */ }
      }
      if (this.jobs.length > this.limit) this.jobs.splice(0, this.jobs.length - this.limit);
    } catch { /* start empty */ }
  }
  override add(job: PrintJobRecord): void {
    super.add(job);
    try {
      appendFileSync(this.file, `${JSON.stringify(job)}\n`, { mode: 0o600 });
      if (++this.lines > this.limit * 2) {
        // Compaction rewrites the whole file: merge in jobs another process sharing
        // this data dir appended since our boot, or the rewrite would silently drop
        // their history (their jobs exist only in the file we are about to replace).
        const byId = new Map<string, PrintJobRecord>();
        try {
          for (const line of readFileSync(this.file, 'utf8').split('\n')) {
            if (!line.trim()) continue;
            try { const j = JSON.parse(line) as PrintJobRecord; if (j && typeof j.id === 'string') byId.set(j.id, j); } catch { /* torn line */ }
          }
        } catch { /* unreadable: compact from memory only */ }
        for (const j of this.jobs) byId.set(j.id, j);
        const merged = [...byId.values()]
          .sort((a, b) => String(a.at ?? '').localeCompare(String(b.at ?? '')) || a.id.localeCompare(b.id))
          .slice(-this.limit);
        this.jobs = merged;
        const tmp = `${this.file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
        writeFileSync(tmp, merged.map((j) => JSON.stringify(j)).join('\n') + '\n', { mode: 0o600 });
        renameSync(tmp, this.file);
        try { chmodSync(this.file, 0o600); } catch { /* not supported (Windows) */ }
        this.lines = merged.length;
      }
    } catch { /* history is best-effort: never fail a print because it could not be recorded */ }
  }
}

const AUDIT_KEEP = 5000;

/**
 * Load the retained audit tail without reading a huge log into memory whole: small files
 * are read directly; large ones are scanned backwards in chunks (bounded) until enough
 * lines are found. Malformed lines (including a torn final fragment) are dropped, and a
 * missing trailing newline is repaired so the next append does not glue onto a fragment.
 */
function readAuditEntries(file: string): AuditEntry[] {
  let size = 0;
  try {
    if (!existsSync(file) || !statSync(file).isFile()) return [];
    size = statSync(file).size;
    try { chmodSync(file, 0o600); } catch { /* not supported (Windows) */ }
  } catch { return []; }
  try {
    if (size > 0) {
      const fd = openSync(file, 'r');
      const last = Buffer.alloc(1);
      readSync(fd, last, 0, 1, size - 1);
      closeSync(fd);
      if (last[0] !== 0x0a) appendFileSync(file, '\n');
    }
  } catch { /* repair is best-effort */ }
  const parseLines = (text: string): AuditEntry[] => text.split('\n').filter(Boolean).flatMap((l) => {
    try {
      const e = JSON.parse(l) as AuditEntry;
      return e && Number.isFinite(e.seq) && typeof e.hash === 'string' && typeof e.prev === 'string' ? [e] : [];
    } catch { return []; }
  });
  try {
    if (size <= 4 * 1024 * 1024) return parseLines(readFileSync(file, 'utf8')).slice(-AUDIT_KEEP);
    const fd = openSync(file, 'r');
    const chunks: Buffer[] = [];
    let pos = size;
    let scanned = 0;
    let newlines = 0;
    while (pos > 0 && scanned < 32 * 1024 * 1024 && newlines <= AUDIT_KEEP) {
      const n = Math.min(256 * 1024, pos);
      pos -= n;
      const buf = Buffer.alloc(n);
      readSync(fd, buf, 0, n, pos);
      chunks.unshift(buf);
      scanned += n;
      for (const b of buf) if (b === 0x0a) newlines++;
    }
    closeSync(fd);
    return parseLines(Buffer.concat(chunks).toString('utf8')).slice(-AUDIT_KEEP);
  } catch { return []; }
}

export class DocumentStore extends EventEmitter {
  private readonly dir: string;
  private index = new Map<string, { name: string; updatedAt: string; rev: number; status: DocStatus }>();
  private readonly audit: AuditLog;
  private readonly history: PersistentPrintHistory;
  /** Deletion tombstones (id → deleted-at ISO): sync must not resurrect these from a peer. */
  private tombstones = new Map<string, string>();
  /** When this process cleared a tombstone by recreating the document (id → clear ISO):
   *  disk entries at or before that instant are the pre-clear deletion and must not be
   *  merged back after persistTombstones() (which merges before writing). */
  private tombstoneClears = new Map<string, string>();
  private fileSigs = new Map<string, string>();
  private parsedCache = new Map<string, { id: string; file: string; name: string; updatedAt: string; rev: number; status: DocStatus }>();
  readonly counters: CounterStore;

  constructor(readonly dataDir: string) {
    super();
    this.setMaxListeners(1000); // SSE viewers each add one 'change' listener (capped in index.ts)
    this.dir = join(dataDir, 'documents');
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    this.history = new PersistentPrintHistory(join(dataDir, 'print-history.jsonl'), 200);
    try {
      const raw = JSON.parse(readFileSync(join(dataDir, 'deleted.json'), 'utf8')) as unknown;
      if (isObj(raw)) for (const [id, at] of Object.entries(raw)) if (typeof at === 'string') this.tombstones.set(id, at);
    } catch { /* no tombstones yet */ }
    const countersFile = join(dataDir, 'counters.json');
    const countersBak = `${countersFile}.bak`;
    const readCounters = (file: string): Record<string, number> | undefined => {
      try {
        const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown;
        return isObj(parsed) ? (Object.fromEntries(Object.entries(parsed).filter(([, v]) => Number.isFinite(v))) as Record<string, number>) : undefined;
      } catch { return undefined; }
    };
    let initial: Record<string, number> = {};
    if (existsSync(countersFile)) {
      const parsed = readCounters(countersFile);
      if (parsed) initial = parsed;
      else {
        // Torn/corrupt counters: keep the wreck aside, restore the last good backup rather
        // than silently restarting every serial from zero, and say so on the console.
        try { renameSync(countersFile, `${countersFile}.corrupt`); } catch { /* ignore */ }
        const bak = readCounters(countersBak);
        if (bak) { initial = bak; console.warn('OpenLabel: counters.json was corrupt; restored serial counters from counters.json.bak'); }
        else console.warn('OpenLabel: counters.json was corrupt and no backup exists; serial counters restart from zero');
      }
    }
    // Cross-process file lock factory (counters + audit): token-owned release (a waiter
    // that times out must never delete the HOLDER's lock). Stale-lock stealing: when the
    // recorded holder pid is dead, OR the lock is older than 30s regardless of pid —
    // pid 1 always tests "alive" (EPERM) and pids get reused, so pid-liveness alone can
    // wedge every later acquirer forever. Holders here are short synchronous sections.
    const makeFileLock = (file: string, opts: { throwOnTimeout?: boolean } = {}) => {
      let token: string | undefined;
      const sleep = (ms: number): void => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };
      const alive = (pid: number): boolean => {
        try { process.kill(pid, 0); return true; } catch (e) { return (e as { code?: string }).code === 'EPERM'; }
      };
      const acquire = (): void => {
        token = randomBytes(8).toString('hex');
        const deadline = Date.now() + 5000;
        for (;;) {
          try {
            const fd = openSync(file, 'wx');
            try { writeFileSync(fd, `${process.pid}:${token}:${Date.now()}`); } finally { closeSync(fd); }
            return;
          } catch {
            try {
              const content = readFileSync(file, 'utf8');
              const [pidRaw, , atRaw] = content.split(':');
              const pid = Number(pidRaw);
              let at = Number(atRaw);
              if (!Number.isFinite(at)) { try { at = statSync(file).mtimeMs; } catch { at = NaN; } }
              const deadPid = Number.isInteger(pid) && pid > 0 && pid !== process.pid && !alive(pid);
              const aged = Number.isFinite(at) && Date.now() - at > 30_000;
              // Re-read before unlinking: if the content changed, a new holder took
              // over after our first read and the file is theirs, not stale.
              if ((deadPid || aged) && readFileSync(file, 'utf8') === content) rmSync(file, { force: true });
            } catch { /* raced release */ }
            if (Date.now() > deadline) {
              token = undefined;
              if (opts.throwOnTimeout) throw new Error(`Timed out waiting for the serial counter lock (${file})`);
              return; // audit path proceeds unheld rather than failing the mutation it protects
            }
            sleep(10);
          }
        }
      };
      const release = (): void => {
        if (!token) return;
        const mine = token;
        token = undefined;
        try {
          if (readFileSync(file, 'utf8').includes(`:${mine}:`)) rmSync(file, { force: true });
        } catch { /* already gone */ }
      };
      return { acquire, release };
    };
    // Serials: reload+reserve+persist must be atomic across processes sharing this data
    // dir, so serials cannot duplicate. On lock timeout the reserve FAILS (a refused
    // print is recoverable; a duplicated serial is not).
    const countersLockFile = join(dataDir, 'counters.lock');
    const counterLock = makeFileLock(countersLockFile, { throwOnTimeout: true });
    const acquireCounterLock = counterLock.acquire;
    const releaseCounterLock = counterLock.release;
    this.counters = new CounterStore({
      initial,
      reload: () => readCounters(countersFile),
      lock: { acquire: acquireCounterLock, release: releaseCounterLock },
      onChange: () => {
        const text = JSON.stringify(this.counters.snapshot());
        this.writeAtomic(countersFile, text);
        try { this.writeAtomic(countersBak, text); } catch { /* backup is best-effort */ }
      },
    });

    const auditFile = join(dataDir, 'audit.jsonl');
    // Stat-gated reseed: only re-read the audit file when another process changed it
    // (our own appends update the key), so recording stays O(1) on a busy server.
    const auditStatKey = (): string => {
      try { const s = statSync(auditFile); return `${s.size}:${s.mtimeMs}`; } catch { return ''; }
    };
    let lastAuditStat = auditStatKey();
    // Cross-process lock around reseed+append: the CLI and the server share this data
    // dir, and interleaving inside that window would fork the chain (duplicate seqs).
    const auditLockFile = join(dataDir, 'audit.lock');
    const auditLock = makeFileLock(auditLockFile);
    const acquireAuditLock = auditLock.acquire;
    const releaseAuditLock = auditLock.release;
    // Head checkpoint {seq, hash} of the last persisted entry, written beside the log:
    // if audit.jsonl is later truncated from the tail (rollback), the checkpoint is
    // ahead of the retained entries and resume() continues seq/head from it instead
    // of reusing sequence numbers on a shortened chain that verify() would pass.
    const auditCheckpointFile = join(dataDir, 'audit-head.json');
    const writeAuditCheckpoint = (seq: number, hash: string): void => {
      try { this.writeAtomic(auditCheckpointFile, JSON.stringify({ seq, hash })); } catch { /* best-effort */ }
    };
    this.audit = new AuditLog(AUDIT_KEEP, readAuditEntries(auditFile), (e) => {
      // Persistence is best-effort: a failed append (full/read-only disk) must not turn an
      // already-committed mutation into a reported failure. The entry stays in memory for
      // this process (seed() preserves it); on restart the chain resumes from disk.
      try { appendFileSync(auditFile, `${JSON.stringify(e)}\n`, { mode: 0o600 }); lastAuditStat = auditStatKey(); writeAuditCheckpoint(e.seq, e.hash); }
      catch (err) { console.warn(`OpenLabel: could not persist audit entry (${err instanceof Error ? err.message : String(err)})`); }
    }, () => {
      // Another process sharing this data dir (the CLI) may have appended since we
      // seeded: refresh seq/head from disk so the chain continues instead of forking.
      // A missing/unreadable file leaves the in-memory chain untouched.
      const k = auditStatKey();
      if (k && k !== lastAuditStat) {
        lastAuditStat = k;
        this.audit.seed(readAuditEntries(auditFile));
      }
    }, acquireAuditLock, releaseAuditLock);
    {
      // Reconcile with the head checkpoint: ahead of the retained tail means the log
      // file was truncated — resume seq/head so numbers are never reused, and say so.
      // Behind/equal means the checkpoint is stale (crash between append and write):
      // bring it up to the retained head.
      let checkpoint: { seq?: unknown; hash?: unknown } | undefined;
      try { checkpoint = JSON.parse(readFileSync(auditCheckpointFile, 'utf8')) as { seq?: unknown; hash?: unknown }; } catch { /* none yet */ }
      const retained = this.audit.list(1)[0];
      const cpSeq = typeof checkpoint?.seq === 'number' && Number.isFinite(checkpoint.seq) ? checkpoint.seq : undefined;
      const cpHash = typeof checkpoint?.hash === 'string' && checkpoint.hash ? checkpoint.hash : undefined;
      if (cpSeq !== undefined && cpHash !== undefined && retained && cpSeq > retained.seq) {
        if (this.audit.resume(cpSeq, cpHash)) console.warn(`OpenLabel: audit log ends at seq ${retained.seq} but the head checkpoint is at seq ${cpSeq}; resuming sequence numbers from the checkpoint (the log file appears truncated)`);
      } else if (retained && (cpSeq === undefined || cpSeq < retained.seq)) {
        writeAuditCheckpoint(retained.seq, retained.hash);
      }
    }

    // Index documents by id. When duplicate copies of one id exist, the newest valid
    // copy wins (canonical filename breaks ties), so list() and get() cannot disagree
    // about which copy is current even if a stray copy is newer than the canonical file.
    const found = new Map<string, { file: string; stored: StoredDocument }>();
    const corrupt = new Set<string>();
    for (const f of readdirSync(this.dir).filter((n) => n.endsWith('.json'))) {
      let s: StoredDocument;
      try {
        s = JSON.parse(readFileSync(join(this.dir, f), 'utf8')) as StoredDocument;
      } catch {
        corrupt.add(f);
        continue;
      }
      // A copy whose document is missing/misshapen must not win selection (and then fail
      // index.set below, hiding an older valid copy): treat it as corrupt and move on.
      if (!s || typeof s.id !== 'string' || !s.id || !s.document || typeof s.document !== 'object' || Array.isArray(s.document)) { corrupt.add(f); continue; }
      const prev = found.get(s.id);
      const newer = !prev
        || (s.updatedAt ?? '') > (prev.stored.updatedAt ?? '')
        || ((s.updatedAt ?? '') === (prev.stored.updatedAt ?? '') && (s.rev ?? 0) > (prev.stored.rev ?? 0))
        || ((s.updatedAt ?? '') === (prev.stored.updatedAt ?? '') && (s.rev ?? 0) === (prev.stored.rev ?? 0)
          && f === documentFileName(s.id) && prev.file !== documentFileName(s.id));
      if (newer) found.set(s.id, { file: f, stored: s });
    }
    for (const [id, { file, stored: s }] of found) {
      try {
        const want = documentFileName(id);
        // Files written by older versions used a lossy name; move them to the current one.
        // A corrupt canonical file is quarantined first so the valid copy can take its place.
        if (file !== want) {
          if (corrupt.has(want)) renameSync(join(this.dir, want), join(this.dir, `${want}.corrupt`));
          renameSync(join(this.dir, file), join(this.dir, want));
        }
        this.index.set(id, { name: s.document.name, updatedAt: s.updatedAt, rev: s.rev ?? s.revisions?.length ?? 0, status: s.status ?? 'draft' });
      } catch { /* skip unreadable entry */ }
    }
  }

  private writeAtomic(file: string, text: string): void {
    // Unique temp names: two processes sharing one data directory must not rename
    // each other's in-flight temp file. fsync file + directory so a crash cannot leave
    // a torn/empty file behind (0600: stored documents are not world-readable).
    const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    const fd = openSync(tmp, 'w', 0o600);
    try { writeFileSync(fd, text); fsyncSync(fd); } finally { closeSync(fd); }
    try { renameSync(tmp, file); } catch (e) { try { rmSync(tmp, { force: true }); } catch { /* ignore */ } throw e; }
    try { const dfd = openSync(dirname(file), 'r'); try { fsyncSync(dfd); } finally { closeSync(dfd); } } catch { /* Windows: directory fsync unsupported */ }
  }

  /** Merge tombstones written by another process sharing this data dir (later stamp wins),
   *  so persisting never resurrects a peer's deletions by overwriting its tombstones. */
  private mergeTombstonesFromDisk(): void {
    try {
      const raw = JSON.parse(readFileSync(join(this.dataDir, 'deleted.json'), 'utf8')) as unknown;
      if (!isObj(raw)) return;
      for (const [id, at] of Object.entries(raw)) {
        if (typeof at !== 'string') continue;
        const clearedAt = this.tombstoneClears.get(id);
        if (clearedAt !== undefined && at <= clearedAt) continue; // superseded by our recreate
        const cur = this.tombstones.get(id);
        if (cur === undefined || at > cur) this.tombstones.set(id, at);
      }
    } catch { /* none yet */ }
  }

  private persistTombstones(): void {
    this.mergeTombstonesFromDisk();
    try { this.writeAtomic(join(this.dataDir, 'deleted.json'), JSON.stringify(Object.fromEntries(this.tombstones))); }
    catch (e) { console.warn(`OpenLabel: could not persist deletion tombstones (${e instanceof Error ? e.message : String(e)})`); }
  }

  /** When this document was deleted locally (sync uses it to avoid resurrection), if ever. */
  tombstone(id: string): string | undefined { this.mergeTombstonesFromDisk(); return this.tombstones.get(id); }
  listTombstones(): [string, string][] { this.mergeTombstonesFromDisk(); return [...this.tombstones.entries()]; }

  private save(stored: StoredDocument): void {
    this.writeAtomic(join(this.dir, documentFileName(stored.id)), JSON.stringify(stored));
    this.index.set(stored.id, { name: stored.document.name, updatedAt: stored.updatedAt, rev: stored.rev, status: stored.status });
  }

  /**
   * Save a document. `baseRev` (the revision the editor started from) turns on conflict
   * detection; a changed document falls back to `draft` so approvals never carry over to
   * content nobody signed.
   */
  put(document: LabelDocument, opts: { by?: string; note?: string; baseRev?: number; updatedAt?: string } = {}): StoredDocument {
    const existing = this.get(document.id);
    if (existing && opts.baseRev !== undefined && opts.baseRev !== existing.rev) throw new ConflictError(existing.rev, opts.baseRev);
    const at = opts.updatedAt ?? new Date().toISOString();
    const rev = (existing?.rev ?? 0) + 1;
    const changed = !existing || hashDocument(existing.document) !== hashDocument(document);
    // The embedded history is built from the STORED copy, so a client that sends a document
    // without (or with an old) history block can neither erase nor fork it.
    const rawHistory = existing?.document.metadata?.revisions ?? document.metadata?.revisions;
    const history = (Array.isArray(rawHistory) ? rawHistory : []).filter((h) => !!h && typeof h === 'object');
    const meta = { ...document.metadata, revisions: [...history, { at, by: opts.by, note: opts.note ?? 'save' }].slice(-MAX_META_REVISIONS) };
    const doc: LabelDocument = { ...document, metadata: meta };
    const stored: StoredDocument = {
      id: doc.id, document: doc, rev, updatedAt: at,
      status: !existing ? 'draft' : changed ? 'draft' : existing.status,
      signatures: existing?.signatures ?? [],
      revisions: [...(existing?.revisions ?? []), { at, by: opts.by, note: opts.note ?? 'save', document: doc }].slice(-MAX_REVISIONS),
    };
    this.save(stored);
    // Recreating a deleted id clears its tombstone — record the clear time BEFORE
    // persisting, or persist's merge-from-disk re-reads the not-yet-written stale
    // entry and writes it straight back (tombstones were effectively never cleared).
    this.mergeTombstonesFromDisk();
    if (this.tombstones.delete(doc.id)) { this.tombstoneClears.set(doc.id, at); this.persistTombstones(); }
    this.audit.record({ user: opts.by, action: existing ? 'update' : 'create', documentId: doc.id, reason: opts.note, documentHash: hashDocument(doc) });
    this.emit('change', { id: doc.id, rev, by: opts.by, at, status: stored.status });
    return stored;
  }

  /** Signed workflow step. Throws TransitionError for moves the state machine does not allow. */
  transition(id: string, action: Signature['action'], by: string, reason: string, fourEyes = false, extra: { plugins?: Signature['plugins'] } = {}): StoredDocument {
    const stored = this.get(id);
    if (!stored) throw new TransitionError(`Document not found: ${id}`);
    const next = TRANSITIONS[stored.status][action];
    if (!next) throw new TransitionError(`Cannot ${action} a document that is ${stored.status}`);
    if (!reason.trim()) throw new TransitionError('A reason is required to sign this step');
    if (fourEyes && (action === 'approve' || action === 'reject') && stored.signatures.at(-1)?.action === 'submit' && stored.signatures.at(-1)?.by === by) {
      throw new TransitionError('The author who submitted a document cannot approve it');
    }
    const documentHash = hashDocument(stored.document);
    const signature: Signature = {
      at: new Date().toISOString(), by, action, reason: reason.trim(), documentHash, rev: stored.rev,
      ...(action === 'approve' && extra.plugins ? { plugins: extra.plugins } : {}),
    };
    // A transition changes the document's state, so it moves updatedAt: sync's
    // last-writer-wins must see an approval as newer than a later-saved draft elsewhere.
    const updated = { ...stored, status: next, updatedAt: signature.at, signatures: [...stored.signatures, signature] };
    this.save(updated);
    this.audit.record({ user: by, action: `sign:${action}`, documentId: id, reason: signature.reason, documentHash });
    this.emit('change', { id, rev: stored.rev, by, at: signature.at, status: next });
    return updated;
  }

  /** Replace a document wholesale (used by sync); keeps revision, status and signatures as sent. Returns false when a newer local deletion kept the document deleted. */
  putSynced(stored: StoredDocument, by?: string): boolean {
    assertStoredDocument(stored);
    this.mergeTombstonesFromDisk();
    const tomb = this.tombstones.get(stored.id);
    if (tomb !== undefined && stored.updatedAt <= tomb) return false; // older than our deletion: stay deleted
    // A copy dated implausibly far in the future cannot be trusted to outrank a local
    // deletion on timestamps alone (clock skew resurrecting deleted documents).
    const CLOCK_GRACE_MS = 5 * 60_000;
    const incomingAt = Date.parse(stored.updatedAt);
    const futureDated = Number.isFinite(incomingAt) && incomingAt > Date.now() + CLOCK_GRACE_MS;
    if (tomb !== undefined && futureDated) return false;
    // Never roll back a newer local copy with a stale incoming one. Revision beats
    // wall-clock: a stale rev with a skewed-future timestamp must not overwrite a
    // newer approved rev (and then block the legitimate next rev for good).
    const existing = this.get(stored.id);
    if (existing) {
      const rank = (s?: string): number => (s === 'approved' ? 3 : s === 'review' ? 2 : s === 'retired' ? 1 : 0);
      const effTime = (t: string | undefined): number => {
        const ms = t ? Date.parse(t) : NaN;
        return Number.isFinite(ms) ? Math.min(ms, Date.now() + CLOCK_GRACE_MS) : 0;
      };
      const revCmp = (stored.rev ?? 0) - (existing.rev ?? 0);
      const cmp = revCmp !== 0 ? revCmp
        : effTime(stored.updatedAt) !== effTime(existing.updatedAt)
          ? effTime(stored.updatedAt) - effTime(existing.updatedAt)
          : rank(stored.status) - rank(existing.status);
      if (cmp <= 0) return false;
    }
    // Revisions are LOCAL history: never import the sender's embedded copies (25 full
    // documents — the payload blow-up that outgrows sync limits on image-heavy labels).
    // Keep ours; a brand-new document starts its own history here.
    const localMetaRev = existing?.document.metadata?.revisions;
    const metaRev = Array.isArray(localMetaRev) ? localMetaRev
      : Array.isArray(stored.document.metadata?.revisions) ? stored.document.metadata.revisions : [];
    const clean: StoredDocument = {
      ...stored,
      document: { ...stored.document, metadata: { ...stored.document.metadata, revisions: metaRev } },
      revisions: existing?.revisions ?? [],
    };
    this.save(clean);
    if (tomb !== undefined) {
      this.tombstones.delete(stored.id);
      this.tombstoneClears.set(stored.id, new Date().toISOString());
      this.persistTombstones();
    }
    this.audit.record({ user: by, action: 'sync', documentId: stored.id, detail: `rev ${stored.rev}`, documentHash: hashDocument(clean.document) });
    this.emit('change', { id: stored.id, rev: stored.rev, by, at: stored.updatedAt, status: stored.status });
    return true;
  }

  /** Re-scan the documents directory for copies this instance has not indexed (another
   *  process sharing the data dir may have saved/deleted documents since our boot). */
  private refreshIndexFromDisk(): void {
    try {
      const seen = new Set<string>();
      for (const f of readdirSync(this.dir).filter((n) => n.endsWith('.json'))) {
        let sig: string;
        // ctime+inode join the signature: a same-size rewrite with mtime deliberately
        // preserved (cp -p / backup restore) still changes ctime, and a replaced file
        // changes inode — mtime+size alone served a stale index that disagreed with get().
        try { const st = statSync(join(this.dir, f)); sig = `${st.size}:${st.mtimeMs}:${st.ctimeMs}:${st.ino}`; } catch { continue; }
        seen.add(f);
        if (this.fileSigs.get(f) === sig && this.parsedCache.has(f)) continue;
        this.fileSigs.set(f, sig);
        try {
          const s = JSON.parse(readFileSync(join(this.dir, f), 'utf8')) as StoredDocument;
          if (s && typeof s.id === 'string' && s.id && s.document && typeof s.document === 'object' && !Array.isArray(s.document)) {
            this.parsedCache.set(f, { id: s.id, file: f, name: s.document.name, updatedAt: s.updatedAt, rev: s.rev ?? s.revisions?.length ?? 0, status: s.status ?? 'draft' });
          } else this.parsedCache.delete(f);
        } catch { this.parsedCache.delete(f); }
      }
      for (const f of [...this.fileSigs.keys()]) if (!seen.has(f)) { this.fileSigs.delete(f); this.parsedCache.delete(f); }
      const found = new Map<string, { file: string; name: string; updatedAt: string; rev: number; status: DocStatus }>();
      for (const cand of this.parsedCache.values()) {
        const prev = found.get(cand.id);
        const newer = !prev
          || cand.updatedAt > prev.updatedAt
          || (cand.updatedAt === prev.updatedAt && cand.rev > prev.rev)
          || (cand.updatedAt === prev.updatedAt && cand.rev === prev.rev && cand.file === documentFileName(cand.id) && prev.file !== documentFileName(cand.id));
        if (newer) found.set(cand.id, cand);
      }
      this.index.clear();
      for (const [id, v] of found) this.index.set(id, { name: v.name, updatedAt: v.updatedAt, rev: v.rev, status: v.status });
    } catch { /* directory unreadable: keep the in-memory index */ }
  }

  get(id: string): StoredDocument | undefined {
    const normalize = (s: StoredDocument): StoredDocument => ({ ...s, rev: s.rev ?? s.revisions?.length ?? 0, status: s.status ?? 'draft', signatures: s.signatures ?? [] });
    const usable = (s: StoredDocument): boolean => !!s && s.id === id && !!s.document && typeof s.document === 'object' && !Array.isArray(s.document);
    try {
      const s = JSON.parse(readFileSync(join(this.dir, documentFileName(id)), 'utf8')) as StoredDocument;
      if (usable(s)) return normalize(s);
    } catch { /* fall through to a duplicate copy below */ }
    // Canonical file unreadable or mismatched: fall back to the newest valid copy of
    // this id (updatedAt, then rev — the same ordering the index scan uses) so get()
    // agrees with the index instead of returning an arbitrary readdir-order copy.
    try {
      let best: StoredDocument | undefined;
      for (const f of readdirSync(this.dir).filter((n) => n.endsWith('.json') && n !== documentFileName(id))) {
        try {
          const s = JSON.parse(readFileSync(join(this.dir, f), 'utf8')) as StoredDocument;
          if (!usable(s)) continue;
          if (!best || (s.updatedAt ?? '') > (best.updatedAt ?? '') || ((s.updatedAt ?? '') === (best.updatedAt ?? '') && (s.rev ?? 0) > (best.rev ?? 0))) best = s;
        } catch { /* not a document file */ }
      }
      return best ? normalize(best) : undefined;
    } catch { /* directory unreadable */ }
    return undefined;
  }

  list() {
    this.refreshIndexFromDisk();
    return [...this.index.entries()]
      .map(([id, v]) => ({ id, ...v, revisions: v.rev }))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  delete(id: string, by?: string): boolean {
    this.refreshIndexFromDisk();
    if (!this.index.has(id)) return false;
    // Remove the file before forgetting the index entry: if removal fails, the document
    // is still listed and the delete can be retried instead of resurrecting on restart.
    const canonical = join(this.dir, documentFileName(id));
    rmSync(canonical, { force: true });
    // Duplicate copies under other filenames must go too, or the document resurrects.
    try {
      for (const f of readdirSync(this.dir)) {
        if (!f.endsWith('.json')) continue;
        const full = join(this.dir, f);
        if (full === canonical) continue;
        try {
          const s = JSON.parse(readFileSync(full, 'utf8')) as StoredDocument;
          if (s && s.id === id) rmSync(full, { force: true });
        } catch { /* not a document file */ }
      }
    } catch { /* duplicate sweep is best-effort */ }
    this.index.delete(id);
    this.tombstones.set(id, new Date().toISOString());
    this.tombstoneClears.delete(id);
    this.persistTombstones();
    this.audit.record({ user: by, action: 'delete', documentId: id });
    this.emit('change', { id, deleted: true, by, at: new Date().toISOString() });
    return true;
  }

  auditLog() { return this.audit; }
  printHistory() { return this.history; }
}
