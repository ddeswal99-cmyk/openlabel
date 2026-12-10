/**
 * Plugin policy: which plugins may be installed and which may run.
 *
 * - **Approved list**: plugin ids an administrator has approved. With `allowUnapproved` off,
 *   installing (or updating to) a plugin outside the list is refused for everyone. Non-admin
 *   accounts with the `pluginInstall` feature may install approved plugins; installing
 *   unlisted ones additionally needs their `pluginInstallUnapproved` feature AND the
 *   server-wide `allowUnapproved` switch.
 * - **Signed plugins only** (`requireSigned`): a plugin runs only when its folder carries a
 *   valid Ed25519 signature by one of the trusted keys. An administrator can override this for
 *   one exact build: the override is pinned to the plugin's content hash, so any change to the
 *   files (an update, a tampered file) needs a fresh signature or a fresh override.
 *
 * Signature file: `openlabel-signature.json` at the plugin root, excluded from the content hash.
 * It signs `openlabel-plugin-signature/v1\n<id>\n<version>\n<sha256>\n`, where sha256 is the
 * plugin's content fingerprint (the same one recorded with approvals and print jobs).
 * Policy changes apply at the next (in-process) restart, like every other plugin change.
 */
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign, verify, type KeyObject } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isPluginId } from '@openlabel/plugin-api';

export const SIGNATURE_FILE = 'openlabel-signature.json';
const SIGNATURE_FORMAT = 'openlabel-plugin-signature/v2';
/** Files the installer drops from archives: never part of what is signed. */
const IGNORED = /^(__MACOSX|\.DS_Store)$/;

/**
 * What a signature covers: every file except the signature itself (and macOS archive
 * litter, which installs drop), each as `u32 path length, path, u64 size, sha256(bytes)` in
 * sorted path order. Length-prefixed, so no two different folders share a stream (the
 * fingerprint used for approvals/print jobs is a different, older hash). Symlinks are
 * refused: they could point at code outside what was signed.
 */
export function signatureHash(dir: string): string {
  const h = createHash('sha256');
  const walk = (d: string, rel: string) => {
    for (const name of readdirSync(d).sort()) {
      if (IGNORED.test(name) || (!rel && name === SIGNATURE_FILE)) continue;
      const full = join(d, name);
      const st = lstatSync(full);
      if (st.isSymbolicLink()) throw new Error(`symbolic link in plugin folder: ${rel}${name}`);
      if (st.isDirectory()) { walk(full, `${rel}${name}/`); continue; }
      const path = Buffer.from(`${rel}${name}`, 'utf8');
      const data = readFileSync(full);
      const head = Buffer.alloc(4); head.writeUInt32BE(path.length);
      const size = Buffer.alloc(8); size.writeBigUInt64BE(BigInt(data.length));
      h.update(head); h.update(path); h.update(size); h.update(createHash('sha256').update(data).digest());
    }
  };
  walk(dir, '');
  return h.digest('hex');
}

export interface TrustedKey { id: string; name: string; publicKey: string; addedAt: string }
export interface PluginOverride { id: string; sha256: string; by?: string; at: string }
export interface PluginPolicy {
  approved: string[];
  /** Install plugins outside the approved list (default on: an empty list then means "no restriction"). */
  allowUnapproved: boolean;
  /** Only plugins signed by a trusted key (or overridden by an admin) run. */
  requireSigned: boolean;
  trustedKeys: TrustedKey[];
  overrides: PluginOverride[];
}

export type SignatureStatus = 'valid' | 'unsigned' | 'invalid' | 'untrusted';
export interface SignatureCheck { status: SignatureStatus; keyId?: string; signer?: string; detail?: string }

export class PolicyError extends Error {
  constructor(public statusCode: number, message: string, public code?: string) { super(message); }
}

export const DEFAULT_POLICY = (): PluginPolicy => ({ approved: [], allowUnapproved: true, requireSigned: false, trustedKeys: [], overrides: [] });

export const signaturePayload = (id: string, version: string, sha256: string): string => `${SIGNATURE_FORMAT}\n${id}\n${version}\n${sha256}\n`;

/** Short, stable id of an Ed25519 public key (sha256 of its SPKI DER). */
export function keyIdOf(key: KeyObject): string {
  return createHash('sha256').update(key.export({ type: 'spki', format: 'der' })).digest('hex').slice(0, 16);
}

/** Parse an Ed25519 public key (PEM, or base64 SPKI DER); throws a PolicyError otherwise. */
export function parsePublicKey(text: string): KeyObject {
  let key: KeyObject;
  try {
    const t = text.trim();
    key = t.startsWith('-----') ? createPublicKey(t) : createPublicKey({ key: Buffer.from(t, 'base64'), format: 'der', type: 'spki' });
  } catch { throw new PolicyError(400, 'Not a readable public key (paste the PEM block of an Ed25519 public key)'); }
  if (key.asymmetricKeyType !== 'ed25519') throw new PolicyError(400, `Only Ed25519 keys are supported (got ${key.asymmetricKeyType ?? 'unknown'})`);
  return key;
}

/** A new Ed25519 signing key pair as PEM text. */
export function generateSigningKey(): { publicKey: string; privateKey: string; keyId: string } {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    publicKey: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    keyId: keyIdOf(publicKey),
  };
}

/** Signature file contents for a plugin build (write it to `<plugin>/openlabel-signature.json`). */
export function signPluginHash(id: string, version: string, sha256: string, privateKeyPem: string): { format: string; keyId: string; signature: string } {
  let key: KeyObject;
  try { key = createPrivateKey(privateKeyPem); } catch { throw new PolicyError(400, 'Not a readable private key (PEM)'); }
  if (key.asymmetricKeyType !== 'ed25519') throw new PolicyError(400, 'Only Ed25519 keys are supported');
  const signature = sign(null, Buffer.from(signaturePayload(id, version, sha256)), key).toString('base64');
  return { format: SIGNATURE_FORMAT, keyId: keyIdOf(createPublicKey(key)), signature };
}

/** Check a plugin folder's signature against the trusted keys. */
export function checkSignature(dir: string, id: string, version: string, sha256: string | undefined, keys: TrustedKey[]): SignatureCheck {
  // `sha256` is signatureHash(dir) (callers compute it once per scan).
  const file = join(dir, SIGNATURE_FILE);
  if (!existsSync(file)) return { status: 'unsigned' };
  let sig: { format?: unknown; keyId?: unknown; signature?: unknown };
  try { sig = JSON.parse(readFileSync(file, 'utf8')) as typeof sig; } catch { return { status: 'invalid', detail: `${SIGNATURE_FILE} is not valid JSON` }; }
  if (sig.format !== SIGNATURE_FORMAT || typeof sig.keyId !== 'string' || typeof sig.signature !== 'string') return { status: 'invalid', detail: `${SIGNATURE_FILE} has an unexpected shape` };
  if (!sha256) return { status: 'invalid', detail: 'the plugin folder could not be hashed' };
  const keyId = sig.keyId;
  const trusted = keys.find((k) => k.id === keyId);
  if (!trusted) return { status: 'untrusted', keyId, detail: `signed by key ${keyId}, which is not trusted on this server` };
  let ok = false;
  try { ok = verify(null, Buffer.from(signaturePayload(id, version, sha256)), parsePublicKey(trusted.publicKey), Buffer.from(sig.signature, 'base64')); } catch { ok = false; }
  return ok
    ? { status: 'valid', keyId, signer: trusted.name }
    : { status: 'invalid', keyId, signer: trusted.name, detail: 'the signature does not match the plugin files (modified after signing?)' };
}

const uniqIds = (raw: unknown, what: string): string[] => {
  if (!Array.isArray(raw)) throw new PolicyError(400, `${what} must be a list of plugin ids`);
  const out = new Set<string>();
  for (const v of raw) {
    if (typeof v !== 'string' || !isPluginId(v)) throw new PolicyError(400, `${what}: '${String(v)}' is not a plugin id (publisher.name)`);
    out.add(v);
  }
  return [...out].sort();
};

export class PluginPolicyStore {
  constructor(private file: string) {}

  /** True when policy.json exists but cannot be used (it is then enforced fail-closed). */
  unreadable(): boolean {
    if (!existsSync(this.file)) return false;
    try { return !this.parse(JSON.parse(readFileSync(this.file, 'utf8'))); } catch { return true; }
  }

  get(): PluginPolicy {
    if (!existsSync(this.file)) return DEFAULT_POLICY();
    let parsed: PluginPolicy | undefined;
    try { parsed = this.parse(JSON.parse(readFileSync(this.file, 'utf8'))); } catch { parsed = undefined; }
    // Fail closed: an unreadable or mis-shaped policy must not silently drop "signed plugins only".
    return parsed ?? { ...DEFAULT_POLICY(), allowUnapproved: false, requireSigned: true };
  }

  private parse(raw: unknown): PluginPolicy | undefined {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
    const r = raw as Record<string, unknown>;
    for (const k of ['allowUnapproved', 'requireSigned'] as const) if (r[k] !== undefined && typeof r[k] !== 'boolean') return undefined;
    for (const k of ['approved', 'trustedKeys', 'overrides'] as const) if (r[k] !== undefined && !Array.isArray(r[k])) return undefined;
    return this.normalize(r);
  }

  private normalize(raw: Record<string, unknown>): PluginPolicy {
    const d = DEFAULT_POLICY();
    const keys = Array.isArray(raw.trustedKeys) ? raw.trustedKeys.filter((k): k is TrustedKey =>
      !!k && typeof k === 'object' && typeof (k as TrustedKey).id === 'string' && typeof (k as TrustedKey).publicKey === 'string' && typeof (k as TrustedKey).name === 'string') : [];
    const overrides = Array.isArray(raw.overrides) ? raw.overrides.filter((o): o is PluginOverride =>
      !!o && typeof o === 'object' && isPluginId((o as PluginOverride).id) && typeof (o as PluginOverride).sha256 === 'string') : [];
    return {
      approved: Array.isArray(raw.approved) ? raw.approved.filter((x): x is string => typeof x === 'string' && isPluginId(x)) : d.approved,
      allowUnapproved: typeof raw.allowUnapproved === 'boolean' ? raw.allowUnapproved : d.allowUnapproved,
      requireSigned: typeof raw.requireSigned === 'boolean' ? raw.requireSigned : d.requireSigned,
      trustedKeys: keys, overrides,
    };
  }

  private write(p: PluginPolicy): PluginPolicy {
    // Never overwrite a file we could not read: that would erase its keys and approvals.
    if (this.unreadable()) throw new PolicyError(409, `The plugin policy file ${this.file} is unreadable; fix or remove it first (it is enforced fail-closed meanwhile)`);
    const tmp = `${this.file}.${randomBytes(4).toString('hex')}.tmp`;
    writeFileSync(tmp, JSON.stringify(p, null, 2), { mode: 0o600 });
    renameSync(tmp, this.file);
    return p;
  }

  /** Update the switches and/or the approved list (validated as a whole before writing). */
  update(patch: { approved?: unknown; allowUnapproved?: unknown; requireSigned?: unknown }): PluginPolicy {
    const p = this.get();
    if (patch.allowUnapproved !== undefined && typeof patch.allowUnapproved !== 'boolean') throw new PolicyError(400, 'allowUnapproved must be true or false');
    if (patch.requireSigned !== undefined && typeof patch.requireSigned !== 'boolean') throw new PolicyError(400, 'requireSigned must be true or false');
    if (Array.isArray(patch.approved) && patch.approved.length > 500) throw new PolicyError(400, 'approved may list at most 500 plugins');
    const approved = patch.approved !== undefined ? uniqIds(patch.approved, 'approved') : p.approved;
    return this.write({
      ...p, approved,
      ...(typeof patch.allowUnapproved === 'boolean' ? { allowUnapproved: patch.allowUnapproved } : {}),
      ...(typeof patch.requireSigned === 'boolean' ? { requireSigned: patch.requireSigned } : {}),
    });
  }

  addKey(name: unknown, publicKey: unknown): TrustedKey {
    if (typeof name !== 'string' || !name.trim() || name.length > 80) throw new PolicyError(400, 'name is required (at most 80 characters)');
    if (typeof publicKey !== 'string' || publicKey.length > 4000) throw new PolicyError(400, 'publicKey (PEM) is required');
    const key = parsePublicKey(publicKey);
    const p = this.get();
    const id = keyIdOf(key);
    if (p.trustedKeys.some((k) => k.id === id)) throw new PolicyError(409, `This key is already trusted (${id})`);
    const entry: TrustedKey = { id, name: name.trim(), publicKey: key.export({ type: 'spki', format: 'pem' }).toString(), addedAt: new Date().toISOString() };
    this.write({ ...p, trustedKeys: [...p.trustedKeys, entry] });
    return entry;
  }

  removeKey(id: unknown): void {
    const p = this.get();
    if (typeof id !== 'string' || !p.trustedKeys.some((k) => k.id === id)) throw new PolicyError(404, 'No trusted key with that id');
    this.write({ ...p, trustedKeys: p.trustedKeys.filter((k) => k.id !== id) });
  }

  /** Allow (or stop allowing) one exact plugin build to run without a trusted signature. */
  setOverride(id: string, sha256: string | undefined, allow: boolean, by?: string): PluginPolicy {
    const p = this.get();
    const rest = p.overrides.filter((o) => o.id !== id);
    if (allow && !sha256) throw new PolicyError(409, 'The plugin folder could not be hashed');
    return this.write({ ...p, overrides: allow ? [...rest, { id, sha256: sha256!, at: new Date().toISOString(), ...(by ? { by } : {}) }] : rest });
  }

  isApproved(p: PluginPolicy, id: string): boolean { return p.approved.includes(id); }

  /** Why a plugin build may not run under this policy, or undefined when it may. */
  blockReason(p: PluginPolicy, id: string, sha256: string | undefined, sig: SignatureCheck): string | undefined {
    if (!p.requireSigned || sig.status === 'valid') return undefined;
    if (sha256 && p.overrides.some((o) => o.id === id && o.sha256 === sha256)) return undefined;
    const why = sig.status === 'unsigned' ? 'it is not signed' : sig.detail ?? `its signature is ${sig.status}`;
    return `Blocked: this server runs signed plugins only, and ${why}. An administrator can trust the signing key or allow this exact version.`;
  }
}
