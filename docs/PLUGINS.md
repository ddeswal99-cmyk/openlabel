# Plugins

Status: **Phase 3 — server plugins.** A plugin can add label stock presets, templates, UI
translations and themes (data only); **symbols**, **GS1 application identifiers** and **custom
object types** drawn by its own code (`main.core`); and **server code** (`main.server`): HTTP
routes, reactions to print and document events, settings and secrets. UI panels, data sources
and printer languages are designed (ADR-010/011) and arrive in later phases; `main.web` entries
are not run yet.

## Installing, removing, restarting

In the designer: **File → Plugins…**

- **Install plugin…** accepts a `.zip`/`.olplugin` archive (the files may sit in one top-level
  folder) or a bare `plugin.json`. Installing an existing plugin asks before replacing it.
- **Enable / Disable / Uninstall** per plugin.
- Changes are saved immediately and take effect when the server **restarts**. The dialog
  shows what is pending and offers **Restart now**: the server restarts in-process on the same
  address (no process manager needed) and the designer reloads by itself once it is back.
  Your open label is autosaved first.

Managing plugins and restarting require the **admin** role (with `OPENLABEL_TOKENS`); every
change is written to the audit log. An admin can also let individual designers **install**
plugins (`pluginInstall` / `pluginInstallUnapproved` in [USERS.md](USERS.md)); enabling,
disabling, removing, settings and restarts stay admin-only. Plugins live in `<data-dir>/plugins/<plugin id>/`
(default `~/.openlabel/plugins`), with enabled/disabled state in `plugins/state.json`.

**Safe mode:** `openlabel serve --safe-mode` (or `OPENLABEL_PLUGINS=off`) starts without
loading any plugin; the Plugins dialog still lists and manages them. In the designer, `?safe=1`
in the address skips all plugin code in that browser.

**Plugin code has full access.** `main.core` runs inside the server process and in every
designer page that needs it, `main.server` inside the server process — with the same rights as
OpenLabel itself. The Plugins dialog marks such plugins **Full access**. Install only plugins
you trust. (Isolation arrives in a later phase; until then declared `permissions` are
disclosure, except `server.routes`, which a plugin must declare to register routes.)

**Policy** (admin, **File → Plugins… → Policy**, or `openlabel plugin policy`), kept in
`plugins/policy.json`:

- **Approved plugins**: a list of plugin ids. With **Allow installing plugins outside the
  approved list** off, any install or update of an unlisted plugin is refused, for admins too.
  Non-admin installers are limited to the list unless their account also has
  `pluginInstallUnapproved` and the switch is on.
- **Run signed plugins only**: a plugin loads only when its folder carries a valid Ed25519
  signature (`openlabel-signature.json`) from a **trusted key**. Others show as **Blocked**.
  An admin can **Allow this version** of one plugin. That override is pinned to the plugin's
  exact files (content sha256), so any change (an update, an edited file) blocks it again until
  it is re-signed or allowed again. With signed-only on, non-admin installers can only install
  validly signed plugins.
- Non-admin installers can never install a plugin with **code** (`main.core`/`server`/`web`)
  unless it is signed by a trusted key, whatever the switches say: an approved *id* says
  nothing about the files, and plugin code runs with the server's full rights. They also
  cannot downgrade an installed plugin. Refused installs are audited (`plugin-install-refused`).
- Like other plugin changes, the policy decides what *runs* at the next restart; install
  checks apply immediately.

Signing, done by the plugin author or your release process:

```
openlabel plugin keygen --out acme-release      # acme-release.key (secret) + acme-release.pub
openlabel plugin sign ./my-plugin --key acme-release.key   # after the last change; then zip the folder
openlabel plugin policy --trust acme-release.pub --name "Acme release"   # or paste the .pub in the Policy panel
openlabel plugin policy --require-signed on --approve acme.labels
```

The signature covers `openlabel-plugin-signature/v2`, the plugin id, version and a hash of every
other file in the folder (length-prefixed path, size and sha256 per file; macOS `.DS_Store` /
`__MACOSX` are skipped and symlinks make a folder unsignable). Adding the signature file does
not change the plugin's fingerprint recorded with approvals and print jobs.

**Settings, log:** a plugin with `configuration` gets a **Settings** form in the Plugins dialog
(admin); changes apply immediately, without a restart. Secrets (`"secret": true`, always
`type: "string"` — the UI collects them as text) are
write-only: once saved they are never shown or sent to a browser again, only whether one is
set. Settings live in `plugins/config.json` (owner-only), a plugin's own files in
`plugin-data/<id>/` — both are kept when a plugin is updated or removed. **Log** shows what the
plugin logged since the server started, including activation errors and failing routes.

**Command line** (works on the data folder directly; changes apply at the next restart):

```
openlabel plugin list [--json]
openlabel plugin install acme.olplugin [--replace]
openlabel plugin enable|disable|uninstall acme.labels
openlabel plugin doctor [folder | plugin id] [--no-run]
openlabel plugin keygen [--out name]
openlabel plugin sign <folder> --key name.key
openlabel plugin policy [--require-signed on|off] [--allow-unapproved on|off] [--approve id…] [--unapprove id…]
                        [--trust key.pub --name "…"] [--untrust keyId] [--allow id] [--disallow id]
```

`doctor` checks a plugin before you ship or install it: manifest, contributions, templates,
entry files, imports the runtime cannot resolve (packages must be bundled), a bundled copy of
Preact, and — unless `--no-run` — activates its code, renders each object type with its
defaults and starts its server entry against stub services.

**Plugin changes and approvals:** when a label is approved, the approval records the exact
plugins it uses (`{id, version, sha256}`); every print job records them too. If an approved
label — or a reprint — is printed after one of those plugins changed, printing still goes
ahead, but the response carries `pluginDrift`, the designer shows a warning, and the audit log
gets a `print:plugin-drift` entry. The print history (Reprint list) is kept in
`print-history.jsonl` and survives restarts.

Errors never stop the server: an invalid, incompatible or broken plugin, or one whose
dependency is missing, is listed with the reason and skipped while the others load.

## Writing a plugin

A folder with a `plugin.json`, zipped. See `fixtures/plugins/openlabel.sample-pack/` for a
complete example (two roll sizes, a template, a theme and Hindi UI strings).

```jsonc
{
  "$schema": "https://openlabel.dev/schemas/plugin.schema.json", // or a path to packages/plugin-api/plugin.schema.json
  "id": "acme.labels",                       // publisher.name — also the folder name
  "version": "1.0.0",
  "displayName": "Acme labels",
  "description": "Acme roll sizes and templates",
  "engines": { "openlabel": ">=0.3.0 <1.0.0" },
  "apiVersion": 1,
  "dependencies": { "acme.base": "^1.0.0" }, // optional; "acme.extra?" marks an optional one
  "contributes": {
    "stockPresets": [
      { "id": "roll-58x40", "group": "Thermal roll", "label": "Acme 58 × 40 mm", "width": 58, "height": 40,
        "margin": { "top": 0, "right": 1.3, "bottom": 0, "left": 1.3 } }
    ],
    "templates": [
      { "id": "carton", "name": "Carton label", "description": "SKU + Code 128", "file": "templates/carton.json" }
    ],
    "phrases": [
      { "id": "hi", "lang": "hi", "label": "हिन्दी", "strings": { "Print": "प्रिंट", "File": "फ़ाइल" } }
    ],
    "themes": [
      { "id": "forest", "label": "Forest", "base": "light", "colors": { "--accent": "#17803d" } }
    ]
  }
}
```

| Contribution | Fields | Notes |
|---|---|---|
| `stockPresets` | `group` (`Thermal roll`/`Sheet`/`Tag`), `label`, `width`, `height` (mm), optional `columns`, `rows`, `gap`, `margin` | Appear in the New label wizard. Single-label margins are inside the page size and must leave a design area. |
| `templates` | `name`, `description`, and either `file` (a `.json` label document in the plugin) or inline `document` | Appear under "Start with" in the wizard; validated as `openlabel/1` documents at install. |
| `phrases` | `lang` (e.g. `de`, `pt-BR`), `strings` (English text → translation), optional `label` | Override built-in UI strings; a new `lang` with a `label` adds a language to the picker. |
| `themes` | `label`, `base` (`light`/`dark`), `colors` (design tokens → colours) | Chosen in the Plugins dialog. Only known tokens (`--accent`, `--bg`, `--surface`, …) and plain colours (`#hex`, `rgb()`, `hsl()`) are accepted — no `url()` or other CSS. |

Rules enforced at install (by `@openlabel/plugin-api`'s `validateManifest` and
`declarativeErrors`): ids are `publisher.name`; every path stays inside the plugin folder (no
`..`, absolute paths or symlinks); `engines.openlabel` must be a real range (not `*`) that
includes this OpenLabel; archives are limited to 20 MB upload, 50 MB unpacked and 1000 files.
Contribution ids are local — OpenLabel qualifies them as `<plugin id>:<id>`.

### Symbols, GS1 AIs and custom objects

These change how saved labels render and print, so a label that uses them records the plugin
in `requires` (e.g. `"requires": { "acme.seal": "^1.2.0" }`), kept up to date automatically.
On an install without the plugin the label still opens: plugin objects show as a dashed
placeholder (*Needs plugin acme.seal*), and printing or exporting is **refused** with the plugin
and version named — nothing is silently left off a label.

| Contribution | Fields | Notes |
|---|---|---|
| `symbols` | `label`, `d` (SVG path data on a 24×24 grid), optional `solid` | Added to the Symbol picker as `<plugin id>:<id>`. Path data only (no markup). |
| `gs1Ais` | `ai` (2–4 digits), `name`, `length` (fixed) or `max` (variable), optional `numeric` | For AIs the built-in table lacks; used when encoding/parsing GS1 data (FNC1 placement). A built-in AI or one another plugin defines is refused. |
| `objectTypes` | `label`, `width`/`height` (default size, mm), optional `icon` (24×24 path), `properties`, `print` | Needs `main.core`. Appears in the tool rail; the inspector is generated from `properties`. |
| `printTransports` | `label` | Needs `main.core`. Adds a transport tab to the Print dialog; the browser entry registers the handler (see below). |

`properties` maps a name to `{ type: "string" | "number" | "integer" | "boolean", label?,
default?, enum?, minimum?, maximum?, maxLength?, format?: "color" | "multiline" }` — used for the
inspector and to validate saved labels. Built-in names (`x`, `width`, `rotation`, …) are reserved.

`print` says how the object prints per printer language: `bitmap` (rasterised from your
drawing) or `refuse` — the default for any language not listed. PDF, PNG and the other image
formats always work. (`native` printer commands for plugin objects are not supported yet.)

### The core entry

`main.core` is one plain ES module (`.mjs` recommended) with no imports — it reaches OpenLabel
only through `ctx`, and must be synchronous, deterministic and browser-safe: the same file
renders in the server, the CLI path and the designer.

```js
export function activate(ctx) {
  ctx.objectTypes.register('seal', {
    // SVG markup for the object, drawn in env.box (output pixels); the host applies rotation.
    render(o, env) {
      const { x, y, w, h } = env.box;
      return `<circle cx="${env.num(x + w / 2)}" cy="${env.num(y + h / 2)}" r="${env.num(Math.min(w, h) / 2)}" fill="${env.ink(o.color)}"/>`
        + `<text x="${env.num(x + w / 2)}" y="${env.num(y + h / 2)}" text-anchor="middle">${env.esc(env.text(o.caption))}</text>`;
    },
    validate: (o) => (o.caption ? [] : ['Caption is required']),
  });
}
export function deactivate() {}
```

`env`: `box {x, y, w, h}`, `dpi`, `mm(v)`/`pt(v)` (→ pixels), `text(v)` (resolves `{field}`
placeholders for the current record), `ink(color)` (applies white-on-black invert), `esc(v)`,
`num(n)`. `ctx` also has `pluginId`, `version`, `host`, `logger` and `subscriptions`; everything
registered through `ctx` is removed when the plugin is disabled or the server restarts.

**Print transports (browser only).** In the designer, `ctx.transports.register(localId, def)`
registers a print transport declared in `contributes.printTransports` — the tab appears in the
Print dialog (and saved print configs can name it as `<pluginId>:<localId>`). Guard with
`if (ctx.host.runtime !== 'browser') return;` — the same file is activated by the server/CLI
core hosts. `def.print(job)` receives `{ doc, format, printer, copies, dpi, records, render }`
(records already merged with document defaults) and returns `{ labels, printer }`;
`job.render.printerBytes(doc, format, record, records, dpi, copies)` / `pdfBytes` / `pngBytes`
are the designer's own exporters. `def.mountSettings(el, host)` may build settings UI into a
dialog-provided element (`host.printer` reads live, `host.setPrinter(name)`, `host.toast(...)`;
return a cleanup). An optional `def.readScale(baudRate, collectMs)` lets form scale fields use
the transport as a serial bridge where Web Serial is unavailable. See
`fixtures/plugins/openlabel.qz-tray/` for a complete transport + signing-server plugin.

The server runs `activate` when it starts (5 s limit); a plugin that throws is shown as an error
and rolled back while the rest keep working. The designer downloads the entry from
`/plugin-assets/<id>/<file>` only when it is needed — a label that uses the plugin, or its tool.
Only `.js`, `.mjs`, `.css`, `.svg`, `.png` and `.woff2` files are served from a plugin folder
(templates and other data are not, and neither is the `main.server` entry: server code is
never sent to a browser).

See `fixtures/plugins/openlabel.inspection-seal/` for a complete example (a seal object, two
symbols and AI 7003).

### The server entry

`main.server` is an ES module (`.mjs`) that may use `node:` built-ins but no packages (bundle
them — the OpenLabel binary has no `node_modules`), and reaches OpenLabel through `ctx`:

```js
export function activate(ctx) {
  ctx.routes.register([                                     // needs "permissions": ["server.routes"]
    { method: 'GET', path: '/summary', handler: () => ({ total: 42 }) },              // viewer+
    { method: 'POST', path: '/reset', role: 'admin', handler: (req) => { ctx.audit.record('reset', req.user); return { ok: true }; } },
  ]);
  ctx.events.on('print:after', (e) => ctx.logger.info(`${e.labels} label(s) of ${e.documentId}`));
  const key = ctx.config.get('apiKey');                    // settings and secrets from `configuration`
  ctx.config.onChange((k) => ctx.logger.info(`${k} changed`));
}
```

| `ctx.` | |
|---|---|
| `routes.register([{ method, path, role?, handler(req, reply) }])` | Served at `/api/plugins/<id><path>` behind OpenLabel's login. May be called several times; batches accumulate (disposing one batch's Disposable removes just its routes). `role` (`viewer`/`operator`/`designer`/`admin`) defaults to `viewer` for GET, `operator` otherwise. `req` has `params`, `query`, `body`, `role`, `user` and headers without credentials. Return a value (JSON, or a string with `reply.type(...)`); nothing → 204. Throw `ctx.error(status, message)` for an HTTP error; any other exception answers 500 and is logged. |
| `events.on(name, fn)` | `print:before`, `print:after` (with `jobId`, `labels`, `reprint`), `print:failed`, `document:changed`. A listener that throws is logged and never affects printing. |
| `config.get(key)`, `config.all()`, `config.onChange(fn)` | Settings from `configuration`, secrets included (server only). |
| `dataDir` | The plugin's own folder, kept across updates. |
| `documents.get(id)`, `documents.list()` | Read-only stored labels. |
| `audit.record(action, detail?, documentId?)` | Audit log entry `plugin:<id>:<action>`. |
| `services.register(name, api)`, `services.get(name)` | Share an API with other plugins (one owner per name). |
| `logger`, `subscriptions`, `pluginId`, `version`, `host` | Everything registered through `ctx` is removed when the plugin is disabled or the server restarts. |

Activation has 5 seconds. A plugin whose server (or core) code fails to load is rolled back as a
whole and shown as an error with the reason; the server and the other plugins keep running.
See `fixtures/plugins/openlabel.print-stats/` (counts printed labels; routes, events, settings
with a secret, data folder, audit).

## HTTP API

| Method | Path | Role | |
|---|---|---|---|
| GET | `/api/plugins` | any | Installed plugins, pending changes, `restartRequired`, `safeMode`, `canRestart` |
| GET | `/api/plugins/contributions` | any | Everything loaded at the last start: stock, templates, phrases, themes, symbols, GS1 AIs, object types, `coreModules` (code URLs) |
| GET | `/plugin-assets/<id>/<file>` | public | A loaded plugin's code/assets for the designer |
| POST | `/api/plugins/install` | admin | `{ name, content: base64, replace? }` — 409 `PLUGIN_EXISTS` unless `replace` |
| POST | `/api/plugins/enable` | admin | `{ id, enabled }` |
| POST | `/api/plugins/uninstall` | admin | `{ id }` |
| GET | `/api/plugins/config?id=` | admin | Settings schema, values (secrets omitted) and `secretsSet` |
| POST | `/api/plugins/config` | admin | `{ id, values }` — a value sets, `null` resets/clears; applied live, audited (`plugin-config`, keys only) |
| GET | `/api/plugins/logs?id=` | admin | The plugin's log lines since the server started |
| any | `/api/plugins/<id>/<path>` | per route | Routes registered by a plugin's server code |
| POST | `/api/server/restart` | admin | In-process restart; `/health` returns a new `boot` id once it is back |
