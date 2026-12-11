/** Document encryption, print passwords, roles and a tamper-evident audit log. Node only. */
import { createCipheriv, createDecipheriv, createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

const MAGIC = 'OPENLABEL-ENC1:';

export function encryptDocument(plaintext: string, password: string): string {
  if (typeof password !== 'string' || password.length === 0) throw new Error('A non-empty password is required to encrypt a document');
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = scryptSync(password, salt, 32);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return MAGIC + Buffer.concat([salt, iv, tag, enc]).toString('base64');
}

export function decryptDocument(payload: string, password: string): string {
  if (typeof payload !== 'string' || !payload.startsWith(MAGIC)) throw new Error('Not an encrypted OpenLabel document');
  if (typeof password !== 'string' || password.length === 0) throw new Error('Could not decrypt the document (wrong password or damaged payload)');
  const raw = Buffer.from(payload.slice(MAGIC.length), 'base64');
  if (raw.length < 44) throw new Error('Invalid encrypted payload: too short (damaged or truncated)');
  const salt = raw.subarray(0, 16);
  const iv = raw.subarray(16, 28);
  const tag = raw.subarray(28, 44);
  const data = raw.subarray(44);
  const key = scryptSync(password, salt, 32);
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  try {
    return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
  } catch {
    throw new Error('Could not decrypt the document (wrong password or damaged payload)');
  }
}

export function isEncrypted(payload: string): boolean {
  return payload.startsWith(MAGIC);
}

/** `scrypt$salt$hash` (hex) for storing a print password inside a document. */
export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  return `scrypt$${salt.toString('hex')}$${scryptSync(password, salt, 32).toString('hex')}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  // Fail closed on a mistyped password or a malformed stored hash.
  if (typeof password !== 'string' || typeof stored !== 'string') return false;
  const [scheme, saltHex, hashHex] = stored.split('$');
  if (scheme !== 'scrypt' || !saltHex || !hashHex) return false;
  // Malformed hex would decode to an empty key, and two empty keys compare equal: fail closed.
  const hex = /^(?:[0-9a-f]{2})+$/i;
  if (!hex.test(saltHex) || !hex.test(hashHex) || hashHex.length < 32) return false;
  const expected = Buffer.from(hashHex, 'hex');
  const actual = scryptSync(password, Buffer.from(saltHex, 'hex'), expected.length);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export type Role = 'viewer' | 'operator' | 'designer' | 'admin';

const RANK: Record<Role, number> = { viewer: 0, operator: 1, designer: 2, admin: 3 };

export function hasPermission(role: Role, required: Role): boolean {
  return RANK[role] >= RANK[required];
}

export const sha256 = (data: string | Uint8Array): string => createHash('sha256').update(data).digest('hex');

/** Stable JSON (sorted keys) so a document hash does not depend on key order. */
export function canonicalJson(value: unknown): string {
  const seen = new Set<object>();
  const enc = (v: unknown, depth = 0): string => {
    if (depth > 200) throw new TypeError('canonicalJson: structure nested too deeply');
    if (typeof v === 'bigint') throw new TypeError('canonicalJson: BigInt is not JSON-serializable');
    if (Array.isArray(v)) {
      if (seen.has(v)) throw new TypeError('canonicalJson: circular structure is not JSON-serializable');
      seen.add(v);
      try { return `[${v.map((x) => enc(x, depth + 1)).join(',')}]`; } finally { seen.delete(v); }
    }
    if (v && typeof v === 'object') {
      if (seen.has(v)) throw new TypeError('canonicalJson: circular structure is not JSON-serializable');
      seen.add(v);
      try {
        const o = v as Record<string, unknown>;
        return `{${Object.keys(o).sort().filter((k) => o[k] !== undefined).map((k) => `${JSON.stringify(k)}:${enc(o[k], depth + 1)}`).join(',')}}`;
      } finally { seen.delete(v); }
    }
    return JSON.stringify(v) ?? 'null';
  };
  return enc(value);
}

export interface AuditEntry {
  seq: number;
  at: string;
  user?: string;
  action: string;
  documentId?: string;
  detail?: string;
  /** Electronic-signature reason (21 CFR Part 11 style). */
  reason?: string;
  /** SHA-256 of the signed document content, for signature entries. */
  documentHash?: string;
  prev: string;
  hash: string;
}

const GENESIS = '0'.repeat(64);

const entryHash = (e: Omit<AuditEntry, 'hash'>) => sha256(canonicalJson(e));

/**
 * Append-only audit log. Every entry embeds the hash of the previous one, so editing or
 * deleting any past entry breaks the chain and `verify()` reports where.
 */
export class AuditLog {
  private entries: AuditEntry[] = [];
  private head = GENESIS;
  private seq = 0;

  constructor(private limit = 5000, initial: AuditEntry[] = [], private onAppend?: (e: AuditEntry) => void, private beforeRecord?: () => void, private lock?: () => void, private unlock?: () => void) {
    this.seed(initial);
  }

  /** (Re)initialise seq/head/entries from persisted entries. */
  seed(initial: AuditEntry[]): void {
    // Defensive copies, well-shaped entries only, trimmed to the limit; the sequence
    // continues past the largest retained seq so numbers are never reused.
    const valid = (initial ?? []).filter((e) => !!e && Number.isFinite(e.seq) && typeof e.hash === 'string' && typeof e.prev === 'string');
    const kept = this.limit > 0 ? valid.slice(-this.limit) : [];
    let entries = kept.map((e) => ({ ...e }));
    let head = kept.length ? kept[kept.length - 1]!.hash : GENESIS;
    let seq = valid.length ? Math.max(...valid.map((e) => e.seq)) : 0;
    // Preserve in-memory entries that never reached disk (a failed append is
    // best-effort by design) when they chain directly onto the file head — reseeding
    // from disk alone would silently drop them and reuse their sequence numbers.
    const tail = this.entries.filter((e) => e.seq > seq);
    if (tail.length && tail[0]!.prev === head) {
      entries = [...entries, ...tail.map((e) => ({ ...e }))];
      head = tail[tail.length - 1]!.hash;
      seq = tail[tail.length - 1]!.seq;
    }
    this.entries = this.limit > 0 ? entries.slice(-this.limit) : [];
    this.head = head;
    this.seq = seq;
  }

  /**
   * Resume seq/head from a persisted checkpoint that is ahead of the retained entries
   * (the audit file lost its tail to truncation/rollback). Sequence numbers are then
   * never reused, and the next entry's `prev` points at the checkpoint hash — a link
   * verify() reports as broken instead of silently continuing a shortened chain.
   */
  resume(seq: number, hash: string): boolean {
    if (!Number.isFinite(seq) || seq <= this.seq || typeof hash !== 'string' || !hash) return false;
    this.seq = seq;
    this.head = hash;
    return true;
  }

  record(entry: Omit<AuditEntry, 'at' | 'seq' | 'prev' | 'hash'>): AuditEntry {
    // The reseed→hash→append sequence runs under the caller's lock (when provided):
    // two processes sharing one audit file must not interleave inside that window
    // and fork the chain with duplicate sequence numbers.
    this.lock?.();
    try {
      // Another process (the CLI) may have appended since this log was seeded: re-read
      // the tail first so seq/head continue the on-disk chain instead of forking it.
      this.beforeRecord?.();
      const base = { seq: this.seq + 1, at: new Date().toISOString(), ...entry, prev: this.head };
      const full: AuditEntry = { ...base, hash: entryHash(base) };
      // Persist first: if onAppend fails, nothing is committed in memory either (no
      // half-committed entry, no consumed sequence number, chain stays intact).
      this.onAppend?.({ ...full });
      this.seq = full.seq;
      this.head = full.hash;
      this.entries.push(full);
      if (this.entries.length > this.limit) this.entries.splice(0, this.entries.length - this.limit);
      return { ...full };
    } finally {
      this.unlock?.();
    }
  }

  list(limit = 100): AuditEntry[] {
    // slice(-0), slice(-NaN) and slice(-(-1)) all return MORE than asked for; only a positive
    // whole number can be a meaningful page size. Callers get copies: mutating a returned
    // entry must not rewrite the log's history.
    const n = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 0;
    return n ? this.entries.slice(-n).reverse().map((e) => ({ ...e })) : [];
  }

  /** Check hashes and links of every retained entry. */
  verify(): { ok: boolean; entries: number; brokenAt?: number } {
    let prev: string | undefined;
    for (const e of this.entries) {
      const { hash, ...rest } = e;
      if (entryHash(rest) !== hash) return { ok: false, entries: this.entries.length, brokenAt: e.seq };
      if (prev !== undefined && e.prev !== prev) return { ok: false, entries: this.entries.length, brokenAt: e.seq };
      prev = hash;
    }
    return { ok: true, entries: this.entries.length };
  }
}
