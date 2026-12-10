# Plugins

Status: **Phase 2 — core plugins.** A plugin can add label stock presets, templates, UI
translations and themes (data only), plus **symbols**, **GS1 application identifiers** and
**custom object types** drawn by its own code (`main.core`). Server plugins, UI panels, data
sources and printer languages are designed (ADR-010/011) and arrive in later phases; `main.web`
and `main.server` entries are not run yet.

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
change is written to the audit log. Plugins live in `<data-dir>/plugins/<plugin id>/`
(default `~/.openlabel/plugins`), with enabled/disabled state in `plugins/state.json`.

**Safe mode:** `openlabel serve --safe-mode` (or `OPENLABEL_PLUGINS=off`) starts without
loading any plugin; the Plugins dialog still lists and manages them. In the designer, `?safe=1`
in the address skips all plugin code in that browser.

**Plugin code has full access.** A `main.core` entry runs inside the server process and in
every designer page that needs it, with the same rights as OpenLabel itself; the Plugins dialog
marks such plugins **Full access**. Install only plugins you trust. (Isolation arrives in a
later phase; until then declared `permissions` are informational.)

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

The server runs `activate` when it starts (5 s limit); a plugin that throws is shown as an error
and rolled back while the rest keep working. The designer downloads the entry from
`/plugin-assets/<id>/<file>` only when it is needed — a label that uses the plugin, or its tool.
Only `.js`, `.mjs`, `.css`, `.svg`, `.png` and `.woff2` files are served from a plugin folder
(templates and other data are not).

See `fixtures/plugins/openlabel.inspection-seal/` for a complete example (a seal object, two
symbols and AI 7003).

## HTTP API

| Method | Path | Role | |
|---|---|---|---|
| GET | `/api/plugins` | any | Installed plugins, pending changes, `restartRequired`, `safeMode`, `canRestart` |
| GET | `/api/plugins/contributions` | any | Everything loaded at the last start: stock, templates, phrases, themes, symbols, GS1 AIs, object types, `coreModules` (code URLs) |
| GET | `/plugin-assets/<id>/<file>` | public | A loaded plugin's code/assets for the designer |
| POST | `/api/plugins/install` | admin | `{ name, content: base64, replace? }` — 409 `PLUGIN_EXISTS` unless `replace` |
| POST | `/api/plugins/enable` | admin | `{ id, enabled }` |
| POST | `/api/plugins/uninstall` | admin | `{ id }` |
| POST | `/api/server/restart` | admin | In-process restart; `/health` returns a new `boot` id once it is back |
