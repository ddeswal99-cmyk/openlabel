/**
 * User accounts: signup/signin, server-side sessions, roles and per-user feature flags.
 *
 * Passwords are scrypt hashes (core `hashPassword`); session tokens are stored only as
 * hashes, so a leaked users.json cannot be replayed as a live session. The CSRF token itself
 * is stored (0600 file) so every tab of a session can be handed the same one by /api/auth/me
 * — it is useless without the session cookie, whose token is hashed. The file is written
 * atomically with mode 0600. On first run an `admin` account is seeded with a
 * generated temporary password that the caller prints once (and that must be changed at
 * first signin) — or with OPENLABEL_ADMIN_PASSWORD when the operator provides one.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { join } from 'node:path';
import { hashPassword, sha256, verifyPassword, type Role } from '@openlabel/core/node';
import { emptyContributions, isPluginId, type DeclarativeContributions } from '@openlabel/plugin-api';

export type { Role };
export type { DeclarativeContributions };

/** Feature switches an admin can turn on/off per user. Enforced server-side (see index.ts). */
export const FEATURE_KEYS = [
  'plugins', 'printing', 'export', 'data', 'library',
  // Print destinations (each also needs `printing`).
  'printNetwork', 'printSystem', 'printFile', 'printDownload',
  // Installing plugins (non-admins; see plugins/policy.ts).
  'pluginInstall', 'pluginInstallUnapproved',
] as const;
export type FeatureKey = (typeof FEATURE_KEYS)[number];
export type UserFeatures = Record<FeatureKey, boolean>;

export const FEATURE_LABELS: Record<FeatureKey, string> = {
  plugins: 'Plugins (plugin tools, dialog and routes)',
  printing: 'Printing (print, reprints, printer test)',
  export: 'Export (PNG/PDF/etc. renders)',
  data: 'Data sources (database/REST queries)',
  library: 'Library (save documents and templates)',
  printNetwork: 'Print to network printers (TCP/9100)',
  printSystem: 'Print to system printers (CUPS/Windows)',
  printFile: 'Save print files on the server',
  printDownload: 'Download print files to the browser',
  pluginInstall: 'Install plugins from the approved list',
  pluginInstallUnapproved: 'Also install plugins outside the approved list',
};

/** Everyone gets everything except plugins, which run code in the browser: opt-in by an admin. */
export const DEFAULT_FEATURES: UserFeatures = {
  plugins: false, printing: true, export: true, data: true, library: true,
  printNetwork: true, printSystem: true, printFile: true, printDownload: true,
  pluginInstall: false, pluginInstallUnapproved: false,
};
export const ALL_FEATURES: UserFeatures = Object.fromEntries(FEATURE_KEYS.map((k) => [k, true])) as UserFeatures;

export type UserStatus = 'active' | 'disabled' | 'pending';
export type SignupMode = 'open' | 'approval' | 'off';

export interface UserRecord {
  id: string;
  username: string;
  displayName?: string;
  email?: string;
  passwordHash: string;
  role: Role;
  status: UserStatus;
  features: UserFeatures;
  /** Plugins this account may use (ids); absent = every installed plugin. Needs `features.plugins`. */
  pluginAllow?: string[];
  mustChangePassword: boolean;
  failedAttempts: number;
  lockedUntil?: string;
  lastLoginAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface PublicUser {
  id: string;
  username: string;
  displayName?: string;
  email?: string;
  role: Role;
  status: UserStatus;
  features: UserFeatures;
  pluginAllow?: string[];
  mustChangePassword: boolean;
  createdAt: string;
  lastLoginAt?: string;
}

export interface SessionRecord {
  /** SHA-256 of the session token (the token itself is never stored). */
  id: string;
  userId: string;
  createdAt: string;
  expiresAt: string;
  /** SHA-256 of the current CSRF token for this session. */
  csrfHash: string;
  /**
   * The session's CSRF token itself, kept server-side so GET /api/auth/me can hand the
   * SAME token to every tab of this session (rotating on read invalidated other tabs).
   * It is only ever sent to a client that already holds the session cookie.
   */
  csrfToken?: string;
}

export class UserError extends Error {
  constructor(public statusCode: number, message: string, public code?: string) { super(message); }
}

/** Returned to the web UI when the plugins feature is off for an account. */
export const noPluginContributions = (): DeclarativeContributions => emptyContributions();

export const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_FAILED_ATTEMPTS = 5;
const LOCK_MS = 15 * 60 * 1000;
const RESERVED_USERNAMES = /^(local|plugin|cli|socket|token|system|unknown|anonymous|monitor.*|file-drop.*|(viewer|operator|designer|admin)-.*)$/;
const USERNAME_RE = /^[a-z0-9][a-z0-9._-]{2,31}$/;
const ROLES: Role[] = ['viewer', 'operator', 'designer', 'admin'];
const STATUSES: UserStatus[] = ['active', 'disabled', 'pending'];

export function validateUsername(raw: unknown): string {
  if (typeof raw !== 'string') throw new UserError(400, 'username is required');
  const username = raw.trim().toLowerCase();
  if (!USERNAME_RE.test(username)) throw new UserError(400, 'Username must be 3–32 characters: lowercase letters, digits, dot, underscore or hyphen, starting with a letter or digit');
  // Names the server itself writes into the audit log and signatures must not be impersonated.
  if (RESERVED_USERNAMES.test(username)) throw new UserError(400, `The username '${username}' is reserved`);
  return username;
}

export function validatePassword(raw: unknown, username?: string): string {
  if (typeof raw !== 'string' || !raw) throw new UserError(400, 'password is required');
  if (raw.length < 10) throw new UserError(400, 'Password must be at least 10 characters long');
  if (raw.length > 256) throw new UserError(400, 'Password is too long (maximum 256 characters)');
  if (username && raw.toLowerCase() === username.toLowerCase()) throw new UserError(400, 'Password must not be the same as the username');
  return raw;
}

function validateEmail(raw: unknown): string | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw !== 'string' || raw.length > 254 || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(raw)) throw new UserError(400, 'email must be a valid email address');
  return raw.trim().toLowerCase();
}

function validateFeatures(raw: unknown, base: UserFeatures = DEFAULT_FEATURES): UserFeatures {
  if (raw === undefined || raw === null) return { ...base };
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new UserError(400, 'features must be an object');
  const out: Record<string, boolean> = { ...base };
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!(FEATURE_KEYS as readonly string[]).includes(k)) throw new UserError(400, `Unknown feature '${k}' (use ${FEATURE_KEYS.join(', ')})`);
    if (typeof v !== 'boolean') throw new UserError(400, `Feature '${k}' must be true or false`);
    out[k] = v;
  }
  return out as UserFeatures;
}

/** `null` = every plugin; a list = only those ids. */
function validatePluginAllow(raw: unknown): string[] | undefined {
  if (raw === null) return undefined;
  if (!Array.isArray(raw) || raw.length > 500) throw new UserError(400, 'pluginAllow must be null (all plugins) or a list of plugin ids');
  const out = new Set<string>();
  for (const v of raw) {
    if (typeof v !== 'string' || !isPluginId(v)) throw new UserError(400, `pluginAllow: '${String(v)}' is not a plugin id`);
    out.add(v);
  }
  return [...out].sort();
}

function validateRole(raw: unknown): Role {
  if (raw === undefined) return 'viewer';
  if (typeof raw !== 'string' || !ROLES.includes(raw as Role)) throw new UserError(400, `role must be one of ${ROLES.join(', ')}`);
  return raw as Role;
}

function validateStatus(raw: unknown): UserStatus {
  if (raw === undefined) return 'active';
  if (typeof raw !== 'string' || !STATUSES.includes(raw as UserStatus)) throw new UserError(400, `status must be one of ${STATUSES.join(', ')}`);
  return raw as UserStatus;
}

/** Unambiguous 20-character temporary password (~116 bits), safe to read aloud / type. */
export function generateTemporaryPassword(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
  let out = '';
  // Rejection sampling keeps every character equally likely.
  while (out.length < 20) {
    for (const b of randomBytes(32)) {
      if (b < 256 - (256 % alphabet.length) && out.length < 20) out += alphabet[b % alphabet.length];
    }
  }
  return out;
}

interface UsersFile {
  version: 1;
  settings: { signupMode: SignupMode };
  users: UserRecord[];
  sessions: SessionRecord[];
}

export interface UserStoreOptions {
  /** First-run admin password (OPENLABEL_ADMIN_PASSWORD); otherwise one is generated. */
  adminPassword?: string;
  signupMode?: SignupMode;
  /** Called once when the first-run admin is seeded, with the temporary password to print. */
  onAdminCreated?: (username: string, temporaryPassword: string) => void;
  /** Set false for read-only inspections (e.g. CLI `user list`) so they never seed an admin. */
  seed?: boolean;
}

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

export function toPublicUser(u: UserRecord): PublicUser {
  return {
    id: u.id, username: u.username, ...(u.displayName ? { displayName: u.displayName } : {}),
    ...(u.email ? { email: u.email } : {}), role: u.role, status: u.status,
    features: { ...u.features }, ...(u.pluginAllow ? { pluginAllow: [...u.pluginAllow] } : {}), mustChangePassword: u.mustChangePassword,
    createdAt: u.createdAt, ...(u.lastLoginAt ? { lastLoginAt: u.lastLoginAt } : {}),
  };
}

export class UserStore {
  private file: string;
  private users: UserRecord[] = [];
  private sessions: SessionRecord[] = [];
  signupMode: SignupMode;
  /** Hash of a random throwaway password, verified for unknown usernames so a failed
   *  signin costs the same scrypt work whether or not the account exists. */
  private dummyHash: string | undefined;

  constructor(private dataDir: string, options: UserStoreOptions = {}) {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    this.file = join(dataDir, 'users.json');
    this.signupMode = options.signupMode ?? 'open';
    this.load();
    if (!this.users.length && options.seed !== false) this.seedAdmin(options);
  }

  private load(): void {
    if (!existsSync(this.file)) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(this.file, 'utf8'));
    } catch (e) {
      // Fail closed and loud: silently reseeding would lock every account out without a trace.
      throw new Error(`OpenLabel: users file ${this.file} is unreadable (${e instanceof Error ? e.message : String(e)}). Fix or remove it to reseed the admin account.`);
    }
    if (!isRecord(parsed) || !Array.isArray(parsed.users)) throw new Error(`OpenLabel: users file ${this.file} has an unexpected shape. Fix or remove it to reseed the admin account.`);
    const settings = isRecord(parsed.settings) ? parsed.settings : {};
    if (settings.signupMode === 'open' || settings.signupMode === 'approval' || settings.signupMode === 'off') this.signupMode = settings.signupMode;
    // Tolerate hand-edited/older records by filling defaults, but never heal a broken password hash.
    this.users = (parsed.users as unknown[]).filter((u): u is UserRecord => isRecord(u) && typeof u.id === 'string' && typeof u.username === 'string' && typeof u.passwordHash === 'string')
      .map((u) => ({
        ...u,
        role: ROLES.includes(u.role) ? u.role : 'viewer',
        status: STATUSES.includes(u.status) ? u.status : 'active',
        // Migration: QZ Tray moved from a built-in (own `qz` switch) to a plugin, whose
        // routes/UI fall under `plugins`. Accounts that had QZ on keep access to it.
        features: (() => {
          const raw = isRecord(u.features) ? (u.features as Record<string, unknown>) : {};
          const features = { ...DEFAULT_FEATURES, ...Object.fromEntries(FEATURE_KEYS.filter((k) => typeof raw[k] === 'boolean').map((k) => [k, raw[k]])) };
          if (raw.qz === true) features.plugins = true;
          return features;
        })(),
        pluginAllow: Array.isArray(u.pluginAllow) ? (u.pluginAllow as unknown[]).filter((x): x is string => typeof x === 'string' && isPluginId(x)) : undefined,
        mustChangePassword: u.mustChangePassword === true,
        failedAttempts: Number.isFinite(u.failedAttempts) ? Math.max(0, Math.floor(u.failedAttempts)) : 0,
        createdAt: typeof u.createdAt === 'string' ? u.createdAt : new Date().toISOString(),
        updatedAt: typeof u.updatedAt === 'string' ? u.updatedAt : new Date().toISOString(),
      }));
    this.sessions = (Array.isArray(parsed.sessions) ? parsed.sessions : []).filter((s): s is SessionRecord =>
      isRecord(s) && typeof s.id === 'string' && typeof s.userId === 'string' && typeof s.expiresAt === 'string' && typeof s.csrfHash === 'string');
    this.purgeExpiredSessions();
  }

  private save(): void {
    this.purgeExpiredSessions();
    const body: UsersFile = { version: 1, settings: { signupMode: this.signupMode }, users: this.users, sessions: this.sessions };
    const tmp = `${this.file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    writeFileSync(tmp, JSON.stringify(body, null, 2), { mode: 0o600 });
    renameSync(tmp, this.file);
    try { chmodSync(this.file, 0o600); } catch { /* not supported (Windows) */ }
  }

  private seedAdmin(options: UserStoreOptions): void {
    const now = new Date().toISOString();
    let password: string;
    let mustChange = true;
    if (options.adminPassword) {
      // An operator-provided password is deliberate configuration, not a temporary one.
      password = validatePassword(options.adminPassword, 'admin');
      mustChange = false;
    } else {
      password = generateTemporaryPassword();
    }
    this.users.push({
      id: randomUUID(), username: 'admin', passwordHash: hashPassword(password), role: 'admin',
      status: 'active', features: { ...ALL_FEATURES }, mustChangePassword: mustChange,
      failedAttempts: 0, createdAt: now, updatedAt: now,
    });
    this.save();
    options.onAdminCreated?.('admin', password);
  }

  private purgeExpiredSessions(): void {
    const now = Date.now();
    this.sessions = this.sessions.filter((s) => Date.parse(s.expiresAt) > now);
  }

  private byUsername(username: string): UserRecord | undefined {
    return this.users.find((u) => u.username === username);
  }

  byId(id: string): UserRecord | undefined { return this.users.find((u) => u.id === id); }

  list(): PublicUser[] { return this.users.map(toPublicUser); }

  setSignupMode(mode: SignupMode): void {
    if (mode !== 'open' && mode !== 'approval' && mode !== 'off') throw new UserError(400, 'signupMode must be open, approval or off');
    this.signupMode = mode;
    this.save();
  }

  createUser(input: { username?: unknown; password?: unknown; role?: unknown; status?: unknown; features?: unknown; pluginAllow?: unknown; displayName?: unknown; email?: unknown; mustChangePassword?: unknown }): PublicUser {
    const username = validateUsername(input.username);
    if (this.byUsername(username)) throw new UserError(409, `Username '${username}' is already taken`, 'USERNAME_TAKEN');
    const password = validatePassword(input.password, username);
    // Validate everything BEFORE the scrypt hash: signup is unauthenticated, and hashing
    // first would let invalid-input floods burn CPU without ever being throttled.
    const role = validateRole(input.role);
    const status = validateStatus(input.status);
    const features = validateFeatures(input.features);
    const pluginAllow = input.pluginAllow !== undefined ? validatePluginAllow(input.pluginAllow) : undefined;
    const email = validateEmail(input.email);
    const now = new Date().toISOString();
    const user: UserRecord = {
      id: randomUUID(), username, passwordHash: hashPassword(password),
      role, status, features,
      ...(input.pluginAllow !== undefined && pluginAllow ? { pluginAllow } : {}),
      ...(typeof input.displayName === 'string' && input.displayName.trim() ? { displayName: input.displayName.trim().slice(0, 120) } : {}),
      ...(email ? { email } : {}),
      // Admin-provisioned accounts can require a change at first sign-in (the password
      // was chosen by someone else); self-service signup always keeps the chosen one.
      mustChangePassword: input.mustChangePassword === true, failedAttempts: 0, createdAt: now, updatedAt: now,
    };
    this.users.push(user);
    this.save();
    return toPublicUser(user);
  }

  /** Self-service signup. New accounts are viewers; in approval mode they stay pending until an admin activates them. */
  signup(input: { username?: unknown; password?: unknown; displayName?: unknown; email?: unknown }): { user: PublicUser; pending: boolean } {
    if (this.signupMode === 'off') throw new UserError(403, 'Sign-up is disabled on this server. Ask an administrator for an account.', 'SIGNUP_DISABLED');
    const user = this.createUser({
      username: input.username, password: input.password, displayName: input.displayName, email: input.email,
      role: 'viewer', status: this.signupMode === 'approval' ? 'pending' : 'active',
      features: { ...DEFAULT_FEATURES },
    });
    return { user, pending: user.status === 'pending' };
  }

  /** Verify credentials and open a session. Throws UserError 401/403/429 (generic where it matters). */
  authenticate(usernameRaw: unknown, passwordRaw: unknown): { user: PublicUser; sessionToken: string; csrfToken: string; expiresAt: string } {
    const username = typeof usernameRaw === 'string' ? usernameRaw.trim().toLowerCase() : '';
    const password = typeof passwordRaw === 'string' ? passwordRaw : '';
    if (!username || !password || password.length > 256) throw new UserError(401, 'Invalid username or password');
    const user = this.byUsername(username);
    const now = Date.now();
    const locked = !!user?.lockedUntil && Date.parse(user.lockedUntil) > now;
    // Unknown users verify against the dummy hash so timing does not reveal which usernames exist.
    // The lock is only revealed AFTER a correct password: wrong guesses always read as a
    // generic 401, so the lockout cannot be used as an account-existence oracle (and
    // attempts made while locked neither extend the lock nor feed the counter).
    const ok = verifyPassword(password, user?.passwordHash ?? (this.dummyHash ??= hashPassword(randomBytes(32).toString('hex'))));
    if (!user || !ok) {
      if (user && !locked) {
        user.failedAttempts += 1;
        user.updatedAt = new Date().toISOString();
        if (user.failedAttempts >= MAX_FAILED_ATTEMPTS) {
          user.lockedUntil = new Date(now + LOCK_MS).toISOString();
          user.failedAttempts = 0;
        }
        this.save();
      }
      throw new UserError(401, 'Invalid username or password');
    }
    if (locked) throw new UserError(429, 'Too many failed sign-in attempts. Try again later.', 'LOCKED');
    if (user.status === 'disabled') throw new UserError(403, 'This account is disabled. Ask an administrator.', 'ACCOUNT_DISABLED');
    if (user.status === 'pending') throw new UserError(403, 'This account is waiting for administrator approval.', 'ACCOUNT_PENDING');
    user.failedAttempts = 0;
    delete user.lockedUntil;
    user.lastLoginAt = new Date().toISOString();
    user.updatedAt = user.lastLoginAt;
    const { sessionToken, csrfToken, expiresAt } = this.openSession(user.id);
    this.save();
    return { user: toPublicUser(user), sessionToken, csrfToken, expiresAt };
  }

  private openSession(userId: string): { sessionToken: string; csrfToken: string; expiresAt: string } {
    const sessionToken = randomBytes(32).toString('base64url');
    const csrfToken = randomBytes(32).toString('base64url');
    const expiresAt = new Date(Date.now() + SESSION_TTL_MS).toISOString();
    this.sessions.push({ id: sha256(sessionToken), userId, createdAt: new Date().toISOString(), expiresAt, csrfHash: sha256(csrfToken), csrfToken });
    return { sessionToken, csrfToken, expiresAt };
  }

  /** Create a session for an already-authenticated user (signup). */
  startSession(userId: string): { sessionToken: string; csrfToken: string; expiresAt: string } {
    const s = this.openSession(userId);
    this.save();
    return s;
  }

  verifySession(token: string): { user: UserRecord; session: SessionRecord } | undefined {
    if (!token) return undefined;
    const session = this.sessions.find((s) => safeHashEqual(s.id, sha256(token)));
    if (!session) return undefined;
    if (Date.parse(session.expiresAt) <= Date.now()) {
      this.sessions = this.sessions.filter((s) => s !== session);
      this.save();
      return undefined;
    }
    const user = this.byId(session.userId);
    if (!user) return undefined;
    return { user, session };
  }

  checkCsrf(token: string, csrf: string | undefined): boolean {
    if (!csrf) return false;
    const found = this.verifySession(token);
    if (!found) return false;
    const expected = found.session.csrfToken ? sha256(found.session.csrfToken) : found.session.csrfHash;
    return safeHashEqual(expected, sha256(csrf));
  }

  /** Issue a fresh CSRF token for a session (the previous one stops working). */
  rotateCsrf(token: string): string | undefined {
    const found = this.verifySession(token);
    if (!found) return undefined;
    const csrfToken = randomBytes(32).toString('base64url');
    found.session.csrfHash = sha256(csrfToken);
    found.session.csrfToken = csrfToken;
    this.save();
    return csrfToken;
  }

  /** The session's current CSRF token without rotating it (older sessions migrate by rotating once). */
  currentCsrf(token: string): string | undefined {
    const found = this.verifySession(token);
    if (!found) return undefined;
    return found.session.csrfToken ?? this.rotateCsrf(token);
  }

  logout(token: string): void {
    const before = this.sessions.length;
    this.sessions = this.sessions.filter((s) => !safeHashEqual(s.id, sha256(token)));
    if (this.sessions.length !== before) this.save();
  }

  revokeUserSessions(userId: string, keepToken?: string): void {
    const keepHash = keepToken ? sha256(keepToken) : undefined;
    this.sessions = this.sessions.filter((s) => s.userId !== userId || (keepHash !== undefined && s.id === keepHash));
    this.save();
  }

  changePassword(userId: string, currentRaw: unknown, nextRaw: unknown, keepSessionToken?: string): void {
    const user = this.byId(userId);
    if (!user) throw new UserError(404, 'User not found');
    const current = typeof currentRaw === 'string' ? currentRaw : '';
    if (!current || current.length > 256 || !verifyPassword(current, user.passwordHash)) throw new UserError(401, 'Current password is incorrect');
    const next = validatePassword(nextRaw, user.username);
    // "Changing" a temporary password to itself must not clear the must-change flag.
    if (verifyPassword(next, user.passwordHash)) throw new UserError(400, 'The new password must be different from the current one');
    user.passwordHash = hashPassword(next);
    user.mustChangePassword = false;
    user.failedAttempts = 0;
    delete user.lockedUntil;
    user.updatedAt = new Date().toISOString();
    this.save();
    this.revokeUserSessions(userId, keepSessionToken);
  }

  /** Admin-set temporary password: the user must change it at next signin; all sessions die. */
  resetPassword(userId: string, passwordRaw: unknown): void {
    const user = this.byId(userId);
    if (!user) throw new UserError(404, 'User not found');
    user.passwordHash = hashPassword(validatePassword(passwordRaw, user.username));
    user.mustChangePassword = true;
    user.failedAttempts = 0;
    delete user.lockedUntil;
    user.updatedAt = new Date().toISOString();
    this.save();
    this.revokeUserSessions(userId);
  }

  private activeAdminCount(exceptId?: string): number {
    return this.users.filter((u) => u.role === 'admin' && u.status === 'active' && u.id !== exceptId).length;
  }

  updateUser(id: string, patch: { role?: unknown; status?: unknown; features?: unknown; pluginAllow?: unknown; displayName?: unknown; email?: unknown }): PublicUser {
    const user = this.byId(id);
    if (!user) throw new UserError(404, 'User not found');
    // Validate the WHOLE patch before touching the record: a refused patch must leave
    // the account exactly as it was (previously a bad `email` after a valid `status`
    // still disabled the user, sessions and all).
    const role = patch.role !== undefined ? validateRole(patch.role) : user.role;
    const status = patch.status !== undefined ? validateStatus(patch.status) : user.status;
    // Partial feature patches merge onto the user's current switches, never the defaults:
    // turning one feature off must not silently turn others back on.
    const features = patch.features !== undefined ? validateFeatures(patch.features, user.features) : user.features;
    const pluginAllow = patch.pluginAllow !== undefined ? validatePluginAllow(patch.pluginAllow) : user.pluginAllow;
    let displayName: string | undefined;
    if (patch.displayName !== undefined) {
      if (patch.displayName !== null && typeof patch.displayName !== 'string') throw new UserError(400, 'displayName must be a string');
      displayName = typeof patch.displayName === 'string' ? patch.displayName.trim().slice(0, 120) : '';
    }
    const email = patch.email !== undefined ? validateEmail(patch.email) : user.email;
    const demotesLastAdmin = user.status === 'active' && this.activeAdminCount(id) === 0
      && ((user.role === 'admin' && role !== 'admin') || (status !== 'active' && (role === 'admin' || user.role === 'admin')));
    if (demotesLastAdmin && user.role === 'admin' && user.status === 'active') {
      throw new UserError(400, role !== 'admin' ? 'Cannot demote the last active administrator' : 'Cannot disable the last active administrator');
    }
    user.role = role;
    user.status = status;
    user.features = features;
    if (pluginAllow) user.pluginAllow = pluginAllow; else delete user.pluginAllow;
    if (patch.displayName !== undefined) { if (displayName) user.displayName = displayName; else delete user.displayName; }
    if (patch.email !== undefined) { if (email) user.email = email; else delete user.email; }
    user.updatedAt = new Date().toISOString();
    this.save();
    if (status !== 'active') this.revokeUserSessions(id);
    return toPublicUser(user);
  }

  deleteUser(id: string): void {
    const user = this.byId(id);
    if (!user) throw new UserError(404, 'User not found');
    if (user.role === 'admin' && user.status === 'active' && this.activeAdminCount(id) === 0) {
      throw new UserError(400, 'Cannot delete the last active administrator');
    }
    this.users = this.users.filter((u) => u.id !== id);
    this.sessions = this.sessions.filter((s) => s.userId !== id);
    this.save();
  }
}

function safeHashEqual(a: string, b: string): boolean {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
