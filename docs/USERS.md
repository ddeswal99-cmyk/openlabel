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
| `printNetwork` | Printing to network printers (TCP/9100), printer status probe and test label |
| `printSystem` | Printing to system printers (CUPS/Windows spooler); the printer list is empty without it |
| `printFile` | **Save to server**: writing print files into the server's output folder |
| `printDownload` | **Download**: getting the print file (ZPL/EPL/TSPL/PDF/PNG) in the browser |
| `pluginInstall` | Installing plugins from the approved list (designer role or above). Plugins with code must be signed by a trusted key; no downgrades |
| `pluginInstallUnapproved` | Also installing plugins outside the approved list (only while the server allows that) |

The print-destination switches apply on top of `printing`, to every target of a job
(backup printers included) and to reprints. Plugin print transports (e.g. QZ Tray) follow
the account's plugin access instead.

**Plugin allow-list:** with `plugins` on, an account can be limited to some installed
plugins (**Users → Permissions → Plugins this user may use**, or `pluginAllow` in
`PATCH /api/users/:id`; `null` = all). Plugins outside the list contribute nothing to that
user's designer (tools, templates, stock, themes, transports), and their browser code and
server routes are refused. The server also refuses to render or print a label that uses a
plugin outside the account's access (`PLUGIN_NOT_ALLOWED`), the same for accounts without
`plugins`. Browser code under `/plugin-assets/` requires a signed-in session in accounts
mode (and then the account's allow-list); in legacy token/loopback mode, which has no
session cookie to send, it stays public like the web UI itself.

**Downloads** (`printDownload`) return the job in the response (up to 64 MB) and count as a
print: serials advance, the job enters the print history and `afterPrint` automations run (the
printer name in their record is `download: <file>`). `/api/render` to a printer language
(ZPL/EPL/TSPL) needs the operator role plus `printing` + `printDownload` (other non-SVG
formats need `export`), and any non-SVG render of a label with a print password needs that
password, like printing it. SVG remains the viewer's preview format.

**Other server-side limits:**
- Below the designer role, an inline label brings no automations of its own. The stored copy's
  automations run, and SQL automations need `data`.
- File data sources can read the data directory except the server's own state: `users.json`,
  logs, counters, `plugins/`, `plugin-data/`, `documents/`, `fonts/` and `templates/`.
- Renders are capped at 1000 records and 10 000 labels.
- Print jobs are capped at 10 000 records; set `OPENLABEL_MAX_PRINT_RECORDS` to change it.
- Form patterns that can backtrack exponentially are refused.
- Print-password hashes are shown only to admins.
- Usernames the server writes itself (`local`, `plugin`, …) are reserved.
- Behind a TLS proxy, set `OPENLABEL_SECURE_COOKIES=1` so the session cookie is `Secure`.

**Print history** is per user: non-admins see and reprint only their own jobs, and reprinting
a job whose records came from the data source needs `data`.

New sign-ups default to everything **except** `plugins`, `pluginInstall` and
`pluginInstallUnapproved` (plugin code runs in the browser and the server, so it is opt-in). Administrators always have full access and cannot be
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
