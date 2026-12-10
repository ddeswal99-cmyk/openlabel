import { EventEmitter } from 'node:events';
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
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
  if (typeof s.updatedAt !== 'string') throw new InvalidStoredDocument('stored.updatedAt must be a string');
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
        const tmp = `${this.file}.tmp`;
        writeFileSync(tmp, this.jobs.map((j) => JSON.stringify(j)).join('\n') + '\n', { mode: 0o600 });
        renameSync(tmp, this.file);
        try { chmodSync(this.file, 0o600); } catch { /* not supported (Windows) */ }
        this.lines = this.jobs.length;
      }
    } catch { /* history is best-effort: never fail a print because it could not be recorded */ }
  }
}

export class DocumentStore extends EventEmitter {
  private readonly dir: string;
  private index = new Map<string, { name: string; updatedAt: string; rev: number; status: DocStatus }>();
  private readonly audit: AuditLog;
  private readonly history: PersistentPrintHistory;
  readonly counters: CounterStore;

  constructor(readonly dataDir: string) {
    super();
    this.dir = join(dataDir, 'documents');
    mkdirSync(this.dir, { recursive: true });
    this.history = new PersistentPrintHistory(join(dataDir, 'print-history.jsonl'), 200);
    const countersFile = join(dataDir, 'counters.json');
    let initial: Record<string, number> = {};
    try {
      if (existsSync(countersFile)) {
        const parsed = JSON.parse(readFileSync(countersFile, 'utf8')) as unknown;
        if (isObj(parsed)) initial = parsed as Record<string, number>;
      }
    } catch {
      // A damaged counters file must not stop the server: keep it aside and start from zero.
      try { renameSync(countersFile, `${countersFile}.corrupt`); } catch { /* ignore */ }
    }
    this.counters = new CounterStore({ initial, onChange: () => this.writeAtomic(countersFile, JSON.stringify(this.counters.snapshot())) });

    const auditFile = join(dataDir, 'audit.jsonl');
    const entries: AuditEntry[] = existsSync(auditFile)
      ? readFileSync(auditFile, 'utf8').split('\n').filter(Boolean).flatMap((l) => { try { return [JSON.parse(l) as AuditEntry]; } catch { return []; } })
      : [];
    this.audit = new AuditLog(5000, entries.slice(-5000), (e) => appendFileSync(auditFile, `${JSON.stringify(e)}\n`));

    for (const f of readdirSync(this.dir).filter((n) => n.endsWith('.json'))) {
      try {
        const s = JSON.parse(readFileSync(join(this.dir, f), 'utf8')) as StoredDocument;
        // Files written by older versions used a lossy name; move them to the current one.
        const want = documentFileName(s.id);
        if (f !== want && !existsSync(join(this.dir, want))) renameSync(join(this.dir, f), join(this.dir, want));
        this.index.set(s.id, { name: s.document.name, updatedAt: s.updatedAt, rev: s.rev ?? s.revisions.length, status: s.status ?? 'draft' });
      } catch { /* skip unreadable file */ }
    }
  }

  private writeAtomic(file: string, text: string): void {
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, text);
    renameSync(tmp, file);
  }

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
    const history = existing?.document.metadata?.revisions ?? document.metadata?.revisions ?? [];
    const meta = { ...document.metadata, revisions: [...history, { at, by: opts.by, note: opts.note ?? 'save' }].slice(-MAX_META_REVISIONS) };
    const doc: LabelDocument = { ...document, metadata: meta };
    const stored: StoredDocument = {
      id: doc.id, document: doc, rev, updatedAt: at,
      status: !existing ? 'draft' : changed ? 'draft' : existing.status,
      signatures: existing?.signatures ?? [],
      revisions: [...(existing?.revisions ?? []), { at, by: opts.by, note: opts.note ?? 'save', document: doc }].slice(-MAX_REVISIONS),
    };
    this.save(stored);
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
    const updated = { ...stored, status: next, signatures: [...stored.signatures, signature] };
    this.save(updated);
    this.audit.record({ user: by, action: `sign:${action}`, documentId: id, reason: signature.reason, documentHash });
    this.emit('change', { id, rev: stored.rev, by, at: signature.at, status: next });
    return updated;
  }

  /** Replace a document wholesale (used by sync); keeps revision, status and signatures as sent. */
  putSynced(stored: StoredDocument, by?: string): void {
    assertStoredDocument(stored);
    this.save(stored);
    this.audit.record({ user: by, action: 'sync', documentId: stored.id, detail: `rev ${stored.rev}`, documentHash: hashDocument(stored.document) });
    this.emit('change', { id: stored.id, rev: stored.rev, by, at: stored.updatedAt, status: stored.status });
  }

  get(id: string): StoredDocument | undefined {
    if (!this.index.has(id)) return undefined;
    try {
      const s = JSON.parse(readFileSync(join(this.dir, documentFileName(id)), 'utf8')) as StoredDocument;
      if (s.id !== id) return undefined;
      return { ...s, rev: s.rev ?? s.revisions.length, status: s.status ?? 'draft', signatures: s.signatures ?? [] };
    } catch { return undefined; }
  }

  list() {
    return [...this.index.entries()]
      .map(([id, v]) => ({ id, ...v, revisions: v.rev }))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  delete(id: string, by?: string): boolean {
    if (!this.index.delete(id)) return false;
    rmSync(join(this.dir, documentFileName(id)), { force: true });
    this.audit.record({ user: by, action: 'delete', documentId: id });
    this.emit('change', { id, deleted: true, by, at: new Date().toISOString() });
    return true;
  }

  auditLog() { return this.audit; }
  printHistory() { return this.history; }
}
