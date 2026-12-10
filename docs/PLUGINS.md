# Plugins

Status: **Phase 1 — declarative plugins.** A plugin can add label stock presets, label
templates, UI translations and themes. Plugins with code (custom objects, data sources,
printer languages, UI panels) are designed (ADR-010/011) and arrive in later phases; a plugin
that ships code today installs, but only its data contributions are used.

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
loading any plugin; the Plugins dialog still lists and manages them.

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

Symbols and GS1 application identifiers will be added together with the Phase 2 registries:
unlike the contributions above they change how saved labels render and print, so documents
must record the plugins they need.

## HTTP API

| Method | Path | Role | |
|---|---|---|---|
| GET | `/api/plugins` | any | Installed plugins, pending changes, `restartRequired`, `safeMode`, `canRestart` |
| GET | `/api/plugins/contributions` | any | Stock presets, templates, phrases and themes loaded at the last start |
| POST | `/api/plugins/install` | admin | `{ name, content: base64, replace? }` — 409 `PLUGIN_EXISTS` unless `replace` |
| POST | `/api/plugins/enable` | admin | `{ id, enabled }` |
| POST | `/api/plugins/uninstall` | admin | `{ id }` |
| POST | `/api/server/restart` | admin | In-process restart; `/health` returns a new `boot` id once it is back |
