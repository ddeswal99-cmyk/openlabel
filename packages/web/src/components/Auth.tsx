/**
 * Sign-in gate, account dialog and admin user management.
 *
 * The server is the authority: sessions are HttpOnly-cookie based with a CSRF token for
 * mutations, and every feature/role rule is enforced server-side. This UI mirrors the
 * account's features (hiding what is off) but never relies on hiding for security.
 */
import { useEffect, useState } from 'preact/hooks';
import { api, removeLocal, setCsrfToken, useStore, type AccountUser } from '../store';
import { Field, Modal, Select, Toggle } from '../ui';

/** Feature switches, grouped as the admin sees them. `parent`: only meaningful while that one is on. */
const FEATURES: { key: string; label: string; group: string; parent?: string }[] = [
  { key: 'printing', label: 'Printing', group: 'General' },
  { key: 'export', label: 'Export (PNG/PDF/…)', group: 'General' },
  { key: 'data', label: 'Data sources', group: 'General' },
  { key: 'library', label: 'Library (save documents)', group: 'General' },
  { key: 'printNetwork', label: 'Network printers (TCP/9100)', group: 'Print destinations', parent: 'printing' },
  { key: 'printSystem', label: 'System printers (CUPS/Windows)', group: 'Print destinations', parent: 'printing' },
  { key: 'printDownload', label: 'Download print files', group: 'Print destinations', parent: 'printing' },
  { key: 'printFile', label: 'Save print files on the server', group: 'Print destinations', parent: 'printing' },
  { key: 'plugins', label: 'Plugins (tools, dialog, routes)', group: 'Plugins' },
  { key: 'pluginInstall', label: 'Install approved plugins (designer role or above)', group: 'Plugins', parent: 'plugins' },
  { key: 'pluginInstallUnapproved', label: 'Also install plugins outside the approved list', group: 'Plugins', parent: 'pluginInstall' },
];
const GROUPS = [...new Set(FEATURES.map((f) => f.group))];
const ALL_ON: Record<string, boolean> = Object.fromEntries(FEATURES.map((f) => [f.key, true]));
const SIGNUP_DEFAULTS: Record<string, boolean> = { ...ALL_ON, plugins: false, pluginInstall: false, pluginInstallUnapproved: false };

interface InstalledPlugin { id: string; displayName: string; version: string }

/** Grouped feature toggles; a child switch is greyed out while its parent is off. */
function FeatureToggles({ features, onChange }: { features: Record<string, boolean>; onChange: (f: Record<string, boolean>) => void }) {
  return (
    <div class="feature-groups">
      {GROUPS.map((g) => (
        <fieldset key={g} class="feature-toggles">
          <legend class="menu-label">{g}</legend>
          {FEATURES.filter((f) => f.group === g).map((f) => (
            <div key={f.key} class={f.parent && !features[f.parent] ? 'muted-toggle' : ''}>
              <Toggle label={f.label} checked={!!features[f.key]} onChange={(v) => onChange({ ...features, [f.key]: v })} />
            </div>
          ))}
        </fieldset>
      ))}
    </div>
  );
}

/** "All plugins" or a ticked subset of the installed ones (ids not installed any more are kept and shown). */
function PluginAllowPicker({ value, plugins, disabled, onChange }: { value: string[] | null; plugins: InstalledPlugin[]; disabled?: boolean; onChange: (v: string[] | null) => void }) {
  const ids = [...new Set([...plugins.map((p) => p.id), ...(value ?? [])])];
  return (
    <fieldset class="feature-toggles" disabled={disabled}>
      <legend class="menu-label">Plugins this user may use</legend>
      <Select label="Access" value={value ? 'some' : 'all'} options={[['all', 'All installed plugins'], ['some', 'Only the plugins ticked below']]}
        onChange={(v) => onChange(v === 'all' ? null : (value ?? []))} />
      {value && (ids.length ? ids.map((id) => {
        const p = plugins.find((x) => x.id === id);
        return <Toggle key={id} label={p ? `${p.displayName} (${id})` : `${id} (not installed)`} checked={value.includes(id)}
          onChange={(on) => onChange(on ? [...value, id].sort() : value.filter((x) => x !== id))} />;
      }) : <p class="hint">No plugins are installed yet.</p>)}
    </fieldset>
  );
}

interface AuthConfig { authEnabled: boolean; signupMode: 'open' | 'approval' | 'off' }
interface MeResponse { user: AccountUser; csrfToken: string | null }

const resetPluginsFor = async (id: string | undefined): Promise<void> => {
  try {
    const m = await import('../plugins');
    await m.resetPluginRuntimeForIdentity(id);
  } catch { /* plugin runtime is optional */ }
};

export async function fetchMe(): Promise<AccountUser> {
  const r = await api<MeResponse>('/api/auth/me');
  // A different signed-in user must not inherit the previous user's plugin registry.
  await resetPluginsFor(r.user?.id);
  setCsrfToken(r.csrfToken);
  useStore.getState().set({ account: r.user, authState: 'authed' });
  return r.user;
}

/** Decide once at startup whether the server wants sign-in, and who (if anyone) is signed in. */
export async function initAuth(): Promise<void> {
  const st = useStore.getState();
  try {
    const config = await api<AuthConfig>('/api/auth/config');
    if (!config.authEnabled) { st.set({ authState: 'off' }); return; }
    try { await fetchMe(); }
    catch { setCsrfToken(null); st.set({ account: null, authState: 'anon' }); }
  } catch {
    // Unreachable/older server: keep the designer usable in legacy token/loopback mode.
    st.set({ authState: 'off' });
  }
}

export async function signOut(): Promise<void> {
  try { await api('/api/auth/logout', {}); }
  catch {
    // The logout itself failed (e.g. stale CSRF — api() already retries once after a
    // refresh): re-check who the server thinks we are instead of assuming signed out,
    // because the cookie session may still be alive and a reload would silently sign back in.
    try { await fetchMe(); useStore.getState().toast('Sign-out failed — you are still signed in.', 'error'); return; }
    catch { /* genuinely signed out server-side */ }
  }
  setCsrfToken(null);
  await resetPluginsFor(undefined);
  // A stored legacy bearer token would silently re-authenticate this browser on the
  // next load (the server accepts it alongside sessions) — signing out clears it too.
  removeLocal('openlabel:token');
  useStore.getState().set({ account: null, authState: 'anon', dialog: null });
}

function ChangePasswordForm({ onDone }: { onDone?: () => void }) {
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const submit = async (e: Event) => {
    e.preventDefault();
    if (busy) return;
    if (next !== confirm) { setError('The new passwords do not match.'); return; }
    setBusy(true); setError('');
    try {
      const r = await api<MeResponse>('/api/auth/change-password', { currentPassword: current, newPassword: next });
      setCsrfToken(r.csrfToken);
      useStore.getState().set({ account: r.user });
      useStore.getState().toast('Password changed', 'success');
      onDone?.();
    } catch (err) {
      setError((err as Error).message);
    } finally { setBusy(false); }
  };
  return (
    <form onSubmit={submit}>
      <Field label="Current password"><input type="password" value={current} autocomplete="current-password" required onInput={(e) => setCurrent((e.target as HTMLInputElement).value)} /></Field>
      <Field label="New password (at least 10 characters)"><input type="password" value={next} autocomplete="new-password" required onInput={(e) => setNext((e.target as HTMLInputElement).value)} /></Field>
      <Field label="Confirm new password"><input type="password" value={confirm} autocomplete="new-password" required onInput={(e) => setConfirm((e.target as HTMLInputElement).value)} /></Field>
      {error && <p class="warn" role="alert">{error}</p>}
      <div class="btn-row"><button class="btn primary" type="submit" disabled={busy}>{busy ? 'Changing…' : 'Change password'}</button></div>
    </form>
  );
}

/** Full-page sign-in / sign-up gate shown while nobody is signed in (or a password change is forced). */
export function LoginGate() {
  const account = useStore((s) => s.account);
  const [config, setConfig] = useState<AuthConfig | null>(null);
  const [mode, setMode] = useState<'signin' | 'signup'>('signin');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [email, setEmail] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  useEffect(() => {
    let live = true;
    api<AuthConfig>('/api/auth/config').then((c) => { if (live) setConfig(c); }).catch(() => undefined);
    return () => { live = false; };
  }, []);

  if (account?.mustChangePassword) {
    return (
      <main class="auth-page"><section class="auth-card">
        <h1>Change your password</h1>
        <p class="hint">Signed in as <b>{account.username}</b>. This account was created with a temporary password — choose a new one to continue.</p>
        <ChangePasswordForm />
        <div class="btn-row"><button class="btn ghost" onClick={() => void signOut()}>Sign out</button></div>
      </section></main>
    );
  }

  const submit = async (e: Event) => {
    e.preventDefault();
    if (busy) return;
    // Branch on the EFFECTIVE mode: if the async config answered signupMode:'off' after
    // the visitor clicked Sign up, the rendered form is the sign-in one.
    const eff = config?.signupMode === 'off' ? 'signin' : mode;
    setBusy(true); setError(''); setNotice('');
    try {
      if (eff === 'signin') {
        const r = await api<{ user: AccountUser; csrfToken: string }>('/api/auth/login', { username, password });
        setCsrfToken(r.csrfToken);
        useStore.getState().set({ account: r.user, authState: 'authed' });
      } else {
        const r = await api<{ user: AccountUser; csrfToken?: string; pending?: boolean }>('/api/auth/signup',
          { username, password, ...(displayName.trim() ? { displayName: displayName.trim() } : {}), ...(email.trim() ? { email: email.trim() } : {}) });
        if (r.pending) {
          setNotice('Account created and waiting for an administrator to approve it. You will be able to sign in once it is activated.');
          setPassword('');
          return;
        }
        setCsrfToken(r.csrfToken ?? null);
        useStore.getState().set({ account: r.user, authState: 'authed' });
        useStore.getState().toast(`Welcome, ${r.user.username}`, 'success');
      }
    } catch (err) {
      setError((err as Error).message);
    } finally { setBusy(false); }
  };

  const signupOff = config?.signupMode === 'off';
  const effectiveMode = signupOff ? 'signin' : mode;
  return (
    <main class="auth-page"><section class="auth-card">
      <img class="auth-logo" src="/logo.png" alt="OpenLabel" width={56} height={56} />
      <h1>{effectiveMode === 'signin' ? 'Sign in to OpenLabel' : 'Create your account'}</h1>
      {!signupOff && (
        <div class="seg wide" role="group" aria-label="Sign in or create account">
          <button class={effectiveMode === 'signin' ? 'active' : ''} aria-pressed={effectiveMode === 'signin'} onClick={() => { setMode('signin'); setError(''); }}>Sign in</button>
          <button class={effectiveMode === 'signup' ? 'active' : ''} aria-pressed={effectiveMode === 'signup'} onClick={() => { setMode('signup'); setError(''); }}>Sign up</button>
        </div>
      )}
      {config?.signupMode === 'approval' && effectiveMode === 'signup' && (
        <p class="hint">New accounts are activated by an administrator before their first sign-in.</p>
      )}
      <form onSubmit={submit}>
        <Field label="Username"><input value={username} autocomplete="username" required autocapitalize="off" spellcheck={false} onInput={(e) => setUsername((e.target as HTMLInputElement).value)} /></Field>
        <Field label="Password"><input type="password" value={password} autocomplete={effectiveMode === 'signin' ? 'current-password' : 'new-password'} required onInput={(e) => setPassword((e.target as HTMLInputElement).value)} /></Field>
        {effectiveMode === 'signup' && (<>
          <Field label="Display name (optional)"><input value={displayName} autocomplete="name" onInput={(e) => setDisplayName((e.target as HTMLInputElement).value)} /></Field>
          <Field label="Email (optional)"><input type="email" value={email} autocomplete="email" onInput={(e) => setEmail((e.target as HTMLInputElement).value)} /></Field>
        </>)}
        {error && <p class="warn" role="alert">{error}</p>}
        {notice && <p class="callout">{notice}</p>}
        <div class="btn-row">
          <button class="btn primary" type="submit" disabled={busy}>{busy ? 'Please wait…' : effectiveMode === 'signin' ? 'Sign in' : 'Create account'}</button>
        </div>
      </form>
      <p class="hint">Accounts start as viewers; an administrator can raise roles and turn features (printing, plugins, exports…) on or off per user.</p>
    </section></main>
  );
}

export function AccountDialog() {
  const account = useStore((s) => s.account);
  const close = () => useStore.getState().set({ dialog: null });
  return (
    <Modal title="Your account" onClose={close}>
      {account ? (<>
        <p><b>{account.displayName || account.username}</b> · @{account.username} · role: <b>{account.role}</b>{account.legacy ? ' (server token)' : ''}</p>
        <h3>Features</h3>
        <ul class="feature-list">
          {FEATURES.map((f) => (
            <li key={f.key}><span>{f.label}</span><span class={account.features[f.key] ? 'on' : 'off'}>{account.features[f.key] ? 'on' : 'off'}</span></li>
          ))}
          {account.pluginAllow && <li><span>Plugins available to you</span><span>{account.pluginAllow.length ? account.pluginAllow.join(', ') : 'none'}</span></li>}
        </ul>
        <p class="hint">Features are set by an administrator{account.role === 'admin' ? ' — administrators always have full access' : ''}.</p>
        {!account.legacy && <><h3>Change password</h3><ChangePasswordForm /></>}
        {!account.legacy && <div class="btn-row"><button class="btn" onClick={() => void signOut()}>Sign out</button></div>}
        {account.legacy && <p class="hint">Signed in with a server token — there is no session to end. Clearing the token under Library → Server access token switches to account sign-in.</p>}
      </>) : (
        <p class="hint">This server runs without user accounts (legacy token / local mode), so there is no account to show.</p>
      )}
    </Modal>
  );
}

interface AdminUser extends AccountUser { email?: string; createdAt?: string }

function UserRow({ user, isSelf, plugins, onChanged }: { user: AdminUser; isSelf: boolean; plugins: InstalledPlugin[]; onChanged: (u?: AdminUser) => void }) {
  const [role, setRole] = useState(user.role);
  const [status, setStatus] = useState(user.status ?? 'active');
  const [features, setFeatures] = useState<Record<string, boolean>>({ ...SIGNUP_DEFAULTS, ...user.features });
  const [pluginAllow, setPluginAllow] = useState<string[] | null>(user.pluginAllow ?? null);
  const [open, setOpen] = useState(false);
  // The row is a draft: when the server copy changes underneath (a refused save, a
  // reload), resync instead of showing edits the server never accepted.
  useEffect(() => {
    setRole(user.role); setStatus(user.status ?? 'active'); setFeatures({ ...SIGNUP_DEFAULTS, ...user.features }); setPluginAllow(user.pluginAllow ?? null);
  }, [user.role, user.status, user.features, user.pluginAllow]);
  const [resetPw, setResetPw] = useState('');
  const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true);
    try {
      const r = await api<{ user: AdminUser }>(`/api/users/${user.id}`, { role, status, features, pluginAllow }, false, 'PATCH');
      useStore.getState().toast(`Saved ${user.username}`, 'success');
      onChanged(r.user);
      if (isSelf) await fetchMe().catch(() => undefined);
    } catch (e) {
      useStore.getState().toast((e as Error).message, 'error');
      onChanged(); // reload so the row shows the server's values again, not the refused edit
    } finally { setBusy(false); }
  };
  const reset = async () => {
    if (!resetPw) return;
    setBusy(true);
    try {
      await api(`/api/users/${user.id}/reset-password`, { password: resetPw });
      setResetPw('');
      useStore.getState().toast(`Temporary password set for ${user.username} — they must change it at next sign-in`, 'success');
      onChanged();
    } catch (e) {
      useStore.getState().toast((e as Error).message, 'error');
    } finally { setBusy(false); }
  };
  const remove = async () => {
    if (!confirm(`Delete user ${user.username}? Their sessions end immediately.`)) return;
    setBusy(true);
    try {
      await api(`/api/users/${user.id}`, {}, false, 'DELETE');
      useStore.getState().toast(`Deleted ${user.username}`, 'success');
      onChanged();
    } catch (e) {
      useStore.getState().toast((e as Error).message, 'error');
    } finally { setBusy(false); }
  };
  return (
    <div class="user-row">
      <div class="user-head">
        <b>{user.username}</b>{user.displayName && <span class="muted"> ({user.displayName})</span>}
        {isSelf && <span class="muted"> · you</span>}
        {user.mustChangePassword && <span class="warn-inline">must change password</span>}
      </div>
      <div class="grid2 stack-narrow">
        <Select label="Role" value={role} options={['viewer', 'operator', 'designer', 'admin']} onChange={(v) => setRole(v)} />
        <Select label="Status" value={status} options={[['active', 'Active'], ['pending', 'Pending approval'], ['disabled', 'Disabled']]} onChange={(v) => setStatus(v)} />
      </div>
      {role === 'admin'
        ? <p class="hint">Administrators always have every feature and every plugin.</p>
        : <>
          <button class="btn small ghost" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? '▾' : '▸'} Permissions</button>
          {open && <>
            <FeatureToggles features={features} onChange={setFeatures} />
            <PluginAllowPicker value={pluginAllow} plugins={plugins} disabled={!features.plugins} onChange={setPluginAllow} />
          </>}
        </>}
      <div class="btn-row">
        <button class="btn small primary" disabled={busy} onClick={() => void save()}>Save</button>
        {!isSelf && (<>
          <input type="password" placeholder="Temporary password" value={resetPw} style={{ flex: '1 1 180px', height: '26px' }} aria-label={`Temporary password for ${user.username}`} onInput={(e) => setResetPw((e.target as HTMLInputElement).value)} />
          <button class="btn small" disabled={busy || !resetPw} onClick={() => void reset()}>Reset password</button>
        </>)}
        {isSelf && <span class="hint">Use “Your account” to change your own password (a reset here would end this session).</span>}
        <button class="btn small danger" disabled={busy || isSelf} title={isSelf ? 'You cannot delete your own account' : undefined} onClick={() => void remove()}>Delete</button>
      </div>
    </div>
  );
}

export function UsersDialog() {
  const account = useStore((s) => s.account);
  const close = () => useStore.getState().set({ dialog: null });
  const [users, setUsers] = useState<AdminUser[] | null>(null);
  const [signupMode, setSignupMode] = useState<'open' | 'approval' | 'off'>('open');
  const [error, setError] = useState('');
  const [newName, setNewName] = useState('');
  const [newPw, setNewPw] = useState('');
  const [newRole, setNewRole] = useState('viewer');
  const [newFeatures, setNewFeatures] = useState<Record<string, boolean>>({ ...SIGNUP_DEFAULTS });
  const [newPluginAllow, setNewPluginAllow] = useState<string[] | null>(null);
  const [plugins, setPlugins] = useState<InstalledPlugin[]>([]);
  const [busy, setBusy] = useState(false);

  const load = async () => {
    try {
      const r = await api<{ users: AdminUser[]; settings: { signupMode: 'open' | 'approval' | 'off' }; plugins?: InstalledPlugin[] }>('/api/users');
      setUsers(r.users);
      setPlugins(r.plugins ?? []);
      setSignupMode(r.settings.signupMode);
      setError('');
    } catch (e) { setError((e as Error).message); }
  };
  useEffect(() => { void load(); }, []);

  const create = async (e: Event) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    try {
      await api('/api/users', { username: newName, password: newPw, role: newRole, features: newFeatures, ...(newPluginAllow ? { pluginAllow: newPluginAllow } : {}), mustChangePassword: true });
      setNewName(''); setNewPw('');
      useStore.getState().toast(`Created ${newName.trim().toLowerCase()} — they must change the password at first sign-in`, 'success');
      await load();
    } catch (err) {
      setError((err as Error).message);
      // The inline error sits at the top of a long dialog and is off-screen when the
      // form is at the bottom: also toast it so the failure is visible where the user is.
      useStore.getState().toast((err as Error).message, 'error');
    } finally { setBusy(false); }
  };
  const saveSignupMode = async () => {
    try {
      await api('/api/users/settings', { signupMode });
      useStore.getState().toast('Sign-up settings saved', 'success');
    } catch (err) { setError((err as Error).message); }
  };

  return (
    <Modal title="User management" onClose={close} wide>
      {error && <p class="warn" role="alert">{error}</p>}
      <h3>Registration</h3>
      <div class="btn-row end">
        <Select label="Who can sign up" value={signupMode} options={[['open', 'Anyone (viewer account)'], ['approval', 'New accounts need approval'], ['off', 'Sign-up disabled']]} onChange={(v) => setSignupMode(v as typeof signupMode)} />
        <button class="btn small" onClick={() => void saveSignupMode()}>Save</button>
      </div>
      <h3>Users</h3>
      {users === null && !error && <p class="hint">Loading…</p>}
      {users?.map((u) => (
        <UserRow key={u.id} user={u} isSelf={account?.id === u.id} plugins={plugins} onChanged={async (updated) => {
          if (updated) setUsers((list) => list?.map((x) => (x.id === updated.id ? updated : x)) ?? null);
          else await load();
        }} />
      ))}
      <h3>Create user</h3>
      <form onSubmit={create}>
        <div class="grid2 stack-narrow">
          <Field label="Username"><input value={newName} required autocapitalize="off" spellcheck={false} onInput={(e) => setNewName((e.target as HTMLInputElement).value)} /></Field>
          <Field label="Password (at least 10 characters)"><input type="password" value={newPw} required autocomplete="new-password" onInput={(e) => setNewPw((e.target as HTMLInputElement).value)} /></Field>
        </div>
        <Select label="Role" value={newRole} options={['viewer', 'operator', 'designer', 'admin']} onChange={(v) => setNewRole(v)} />
        {newRole !== 'admin' && <>
          <FeatureToggles features={newFeatures} onChange={setNewFeatures} />
          <PluginAllowPicker value={newPluginAllow} plugins={plugins} disabled={!newFeatures.plugins} onChange={setNewPluginAllow} />
        </>}
        <div class="btn-row"><button class="btn primary" type="submit" disabled={busy}>{busy ? 'Creating…' : 'Create user'}</button></div>
      </form>
      <p class="hint">Changes apply to the user's next request. Turning plugins off (or narrowing the plugin list) also empties the designer's plugin content for them — they see it after reloading the page. Approved plugins, signed-only mode and trusted keys are under File → Plugins… → Policy.</p>
    </Modal>
  );
}
