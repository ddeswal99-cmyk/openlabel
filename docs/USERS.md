# User accounts

`openlabel serve` (and the standalone server) turn on user accounts by default;
`OPENLABEL_AUTH=off` disables them and restores the bearer-token/loopback behaviour.
The desktop shell (`openlabel desktop`) never requires sign-in.

## First run: the seeded administrator

On the first start with an empty `<data-dir>/users.json`, an `admin` account is created
and its one-time temporary password is printed to the **console** (and nowhere else):

```
OpenLabel first run: administrator account "admin" created.
Temporary password: …20 characters…
Sign in with it and change the password immediately.
```

To choose the first admin password instead, set `OPENLABEL_ADMIN_PASSWORD` before the
first start. Sign-in with a temporary password forces a password change before anything
else can be done. Lost it? `openlabel user reset-password admin --generate` mints a new
temporary password (all of that user's sessions end).

## Sign-up and sign-in

- Anyone reaching the server can open the sign-up page; new accounts are **viewers**.
- `OPENLABEL_SIGNUP=open|approval|off` (and the admin's Registration setting in
  *Users*) controls self-service registration:
  - `open` — accounts are active immediately;
  - `approval` — accounts wait as *pending* until an admin activates them;
  - `off` — sign-up is refused; an admin creates accounts.
- Passwords need **10+ characters** and are stored as scrypt hashes. Five failed
  sign-ins lock an account for 15 minutes; sign-in failures are generic (no hint
  whether the username exists) and equally costly either way. Sign-up is limited to
  10 new accounts per 10 minutes per IP address.
- Sessions are server-side: an HttpOnly `SameSite=Lax` cookie holds an opaque token
  (only its SHA-256 hash is stored), expires after 7 days, and mutations require the
  per-session CSRF token the web UI sends as `x-csrf-token`. API clients may instead
  send the session token as a Bearer token. Changing a password, resetting it,
  disabling or deleting an account ends that user's sessions immediately.

## Roles and feature switches

Roles keep their existing meaning: `viewer` < `operator` < `designer` < `admin`.
On top of roles, an admin can switch features **per user** (enforced server-side):

| Feature | Gates |
|---|---|
| `plugins` | Plugins dialog/tools, plugin contributions and plugin routes |
| `printing` | Print, reprints, printer test |
| `export` | File exports (PNG/PDF/JPG/… renders; SVG canvas preview stays on) |
| `data` | Database/REST data-source queries |
| `library` | Saving documents and templates to the library |
| `qz` | QZ Tray signing |

New sign-ups default to everything **except** `plugins` (plugin code runs in the
browser, so it is opt-in). Administrators always have full access and cannot be
feature-gated or locked out by these switches: an admin cannot disable, demote or
delete their own account, and the last active administrator cannot be demoted,
disabled or deleted at all.

Manage users in the designer via the **Users** button in the top bar (admins only), or
from the CLI (works even when everyone is locked out — it edits `users.json` directly):

```bash
openlabel user list
openlabel user create sam --role designer --features plugins,printing
openlabel user features sam plugins=on printing=off
openlabel user reset-password sam --generate
openlabel user disable sam        # enable / delete likewise
```

Passwords for the CLI come from `--password`, `OPENLABEL_USER_PASSWORD`, or
`--generate` (printed once).

## Legacy tokens still work

`OPENLABEL_TOKENS` / `OPENLABEL_TOKEN` bearer tokens authenticate alongside sessions
(service accounts/scripts). They bypass feature switches and appear in the UI as the
token's configured name with full access. Prefer named user accounts for people; keep
tokens for integrations, and note a token is the role itself — there is no expiry.

## Security notes / limits

- Serve over HTTPS for real deployments: the session cookie only gets the `Secure`
  flag from an `https` request, and passwords/tokens are otherwise visible on LANs.
- Accounts in `<data-dir>/users.json` (mode 0600) include password hashes — back it up
  like a credential store.
- One server per data directory is assumed: two processes sharing one `users.json`
  can overwrite each other's changes (file-level, last-write-wins). The audit log's
  cross-process lock does not extend to accounts.
- No email/password-reset flow and no MFA yet; recovery is the CLI above, run by
  whoever controls the machine.
