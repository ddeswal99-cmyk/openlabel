/** Document encryption, print passwords, roles and a tamper-evident audit log. Node only. */
import { createCipheriv, createDecipheriv, createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

const MAGIC = 'OPENLABEL-ENC1:';

export function encryptDocument(plaintext: string, password: string): string {
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = scryptSync(password, salt, 32);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return MAGIC + Buffer.concat([salt, iv, tag, enc]).toString('base64');
}

export function decryptDocument(payload: string, password: string): string {
  if (!payload.startsWith(MAGIC)) throw new Error('Not an encrypted OpenLabel document');
  const raw = Buffer.from(payload.slice(MAGIC.length), 'base64');
  const salt = raw.subarray(0, 16);
  const iv = raw.subarray(16, 28);
  const tag = raw.subarray(28, 44);
  const data = raw.subarray(44);
  const key = scryptSync(password, salt, 32);
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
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
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const o = value as Record<string, unknown>;
    return `{${Object.keys(o).sort().filter((k) => o[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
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

  constructor(private limit = 5000, initial: AuditEntry[] = [], private onAppend?: (e: AuditEntry) => void) {
    for (const e of initial) { this.entries.push(e); this.head = e.hash; this.seq = e.seq; }
  }

  record(entry: Omit<AuditEntry, 'at' | 'seq' | 'prev' | 'hash'>): AuditEntry {
    const base = { seq: this.seq + 1, at: new Date().toISOString(), ...entry, prev: this.head };
    const full: AuditEntry = { ...base, hash: entryHash(base) };
    this.seq = full.seq;
    this.head = full.hash;
    this.entries.push(full);
    if (this.entries.length > this.limit) this.entries.splice(0, this.entries.length - this.limit);
    this.onAppend?.(full);
    return full;
  }

  list(limit = 100): AuditEntry[] {
    // slice(-0), slice(-NaN) and slice(-(-1)) all return MORE than asked for; only a positive
    // whole number can be a meaningful page size.
    const n = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 0;
    return n ? this.entries.slice(-n).reverse() : [];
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
