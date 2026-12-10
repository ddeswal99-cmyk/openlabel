# Logging

Logging is on by default at the `debug` level, both on the server and in the browser.
Secrets are never written: passwords, print passwords, session/CSRF/bearer tokens,
cookies, private keys, `scrypt$` hashes and `Bearer …` values are replaced with
`[redacted]` before anything reaches a file, the console or the viewer.

## Server

Each entry is one JSON object: `{seq, t, level, scope, msg, …data}`. Entries go to:

- **a file**: `<data-dir>/logs/openlabel.log` (mode 0600). It rotates at 10 MB into `.1`…`.5`.
  The `logs` directory cannot be read through a file data source.
- **the console** (`openlabel serve`), as readable lines (`pretty`) or JSON. The console shows
  `info` and above by default, so every API request does not scroll past. `--log-level` or
  `OPENLABEL_LOG_CONSOLE_LEVEL` changes that.
- **memory**: the last 5000 entries, shown in the Logs viewer.

Levels: `error`, `warn`, `info`, `debug`, `trace`.

| Level | What it records |
|---|---|
| `info` | sign-ins, saves, prints, plugin changes, monitors |
| `debug` | every API request (method, path, status, ms, user, request id), data-source loads, automations, each print attempt per target |
| `trace` | static files, `/health`, log-viewer polling, monitor polls |

Callers that are not signed in (failed sign-ins, probes) can write at most 120 lines a minute
per address. The rest are counted in a single "suppressed" line, so a flood cannot rotate the
log away.

URL credentials (`user:pass@`, `api_key=`, `token=`…) are redacted too.

Every response carries an `x-request-id` header. A 500 response also returns `requestId`,
which you can search for in the viewer.

Scopes:

- `server`, `http`, `auth`, `users`
- `print` (`print:job`), `render`, `data`, `automation`
- `documents`, `triggers`, `plugins`, `plugin:<id>`
- `web` (reports from browsers), `process` (crashes, unhandled rejections)

### Settings

| Setting | Default | |
|---|---|---|
| `OPENLABEL_LOG_LEVEL` / `--log-level` | `debug` | threshold for file, viewer and console |
| `OPENLABEL_LOG_CONSOLE` / `--log-console` | `pretty` (serve) | `pretty`, `json` or `off` |
| `OPENLABEL_LOG_CONSOLE_LEVEL` | `info`, or `--log-level` | a separate console threshold |
| `OPENLABEL_LOG_DIR` | `<data-dir>/logs` | |
| `OPENLABEL_LOG_FILE=off` | | no file (memory and console only) |
| `OPENLABEL_LOG_MAX_MB` | `10` | rotate size |
| `OPENLABEL_LOG_FILES` | `5` | rotated files kept |

An embedded `buildServer()` writes the file only, without console output. Pass `log: new Logger({...})`
to control it.

### Viewer and API (admins)

**File → Logs… → Server** lets you:

- filter by level, scope or text;
- auto-refresh the view;
- change the level until the next restart (the change is audited);
- download the current log file.

The API behind it:

- `GET /api/logs?level=&scope=&q=&limit=&before=`: newest entries first; `before` is a `seq`.
- `GET /api/logs/download`
- `POST /api/logs/level {level}`

## Browser

The designer logs to the browser console (`[openlabel:scope] …`) and keeps the last 1000
entries for **File → Logs… → This browser**. It records:

- API calls: method, path, status, ms and request id;
- prints, exports, imports and library saves;
- uncaught errors.

Warnings and errors are also sent to the server log (scope `web`, with the user).
The server accepts at most 30 reports (64 KB) per user per minute, with up to 20 entries
per report and 4 KB of data per entry.

Set the level in the dialog. It is saved in `localStorage['openlabel:log-level']`:
`off`, `error`, `warn`, `info`, `debug` or `trace`. Adding `?debug=trace` to the address
sets it for one page load.
