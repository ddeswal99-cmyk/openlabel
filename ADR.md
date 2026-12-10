# Architecture decisions

## ADR-001 — One TypeScript core, many shells
**Decision.** Implement the document model, barcode engine and renderers once in
TypeScript, then expose them through a CLI, a REST server, a browser UI and an
optional Electron shell.

**Why.** BarTender is Windows-only because it is a single Win32 app. We want the
same code on Linux/macOS/Windows *and* the browser. TypeScript + Vite gives one
codebase for all of them; `bwip-js`, `pdf-lib` and `bwip` are pure JS so the exact
same renderer runs in a browser tab, a Node CLI and a Docker container.

**Consequence.** Features that need OS access (rasterization, CUPS, TCP printing)
live behind a `/node` subpath export so the browser bundle never pulls `node:*` or
native modules.

## ADR-002 — SVG is the canonical render
**Decision.** Render everything to SVG first; PNG is resvg, PDF is pdf-lib, printer
languages are separate generators.

**Why.** SVG is resolution independent, native to the browser (live editing) and the
only lossless target that spans screen, print and PDF. Barcodes come from `bwip-js`
as **vector paths**, so they stay crisp at any size.

## ADR-003 — bwip-js for symbologies
**Decision.** Depend on `bwip-js` (MIT, port of BWIPP) rather than reimplementing
encoders.

**Why.** 100+ symbologies, GS1-aware, maintained, pure JS, emits SVG. Reimplementing
Code 128 is a week; reimplementing Data Matrix and PDF417 is a quarter.

## ADR-004 — Own open format, not a BTW clone
**Decision.** Store labels as `openlabel/1` JSON; import BTW as an approximate,
preview-backed conversion.

**Why.** The BTW container is undocumented and version-volatile; a clean JSON format
is diffable, reviewable and safe to build on. The importer preserves the original
preview so no visual information is lost, and marks fidelity `approximate`.

## ADR-005 — Reverse engineer with an anchor on PNG signatures
**Decision.** Locate the embedded preview/mask PNGs by their file signature instead
of the `FF FE FF 00` header terminator that barmaid uses.

**Why.** The terminator appears inside header strings in real BarTender 8/9 files,
which breaks the original heuristic. See docs/BTW-REVERSE-ENGINEERING.md.

## ADR-006 — Single binary + system browser instead of Electron
**Decision.** Ship one Bun-compiled binary (CLI + server + engine) and a 1.6 MB web UI
folder. `openlabel desktop` starts the server on loopback and opens an app window in the
installed Chromium-family browser (Edge ships with Windows), falling back to the default
browser. The Electron shell was removed.

**Why.** Electron bundles a full Chromium (~150 MB download, 250–350 MB RAM idle). The
system-browser approach adds only the engine process (66 MB idle, measured) and keeps one
codebase. Rust/Tauri would save a little more memory but would require rewriting and
re-validating the engine; TypeScript keeps the engine shared between browser, server and
CLI, which is the better balance of efficiency and maintainability.

## ADR-007 — Preact for the designer
**Decision.** Use Preact (React-compatible API, ~4 KB) instead of React (~45 KB).

**Why.** Same component model and tooling, a tenth of the framework size, and faster
updates. Objects render as individually memoised SVG fragments so edits touch only the
changed object.

## ADR-008 — Safe expression language
**Decision.** Conditions (`visible`, template `when`, data `filter`) use a small parser
with comparison and boolean operators. `{tokens}` are resolved to literal values first and
never re-parsed.

**Why.** No `eval`, and record data cannot inject operators or tokens.

## ADR-009 — Secure-by-default server
**Decision.** Bind to loopback, serve the API only to loopback clients unless bearer
tokens are configured, and confine every file path to the data directory.

**Why.** The API can write files and read data sources; it must not be an open file
reader or writer on a network.

## ADR-010 — Plugin runtime, trust and lifecycle
**Decision.** A plugin is a folder (later a `.olplugin` zip) with a `plugin.json` manifest and up
to three ES-module entries: `core` (browser-safe; object types, symbologies, printer languages —
loaded by every runtime that renders or prints), `web` (designer UI) and `server` (routes, jobs,
server-only data sources and transports). Manifests are validated by `@openlabel/plugin-api`
without executing plugin code, so contributions (tools, commands, settings) are known before
activation. Activation is lazy (`activationEvents`); every registration is a `Disposable`
collected in `ctx.subscriptions`. Plugins reach the host only through `ctx`, never through bare
imports of host packages (the Bun binary has no `node_modules` beside plugins, and versions
must not skew). Dependencies resolve deterministically (`resolveLoadOrder`): missing,
mismatched, incompatible or cyclic plugins are disabled with a reason, transitively, without
stopping the others.

Trust (user decisions, 2026-12-10): admin-installed plugins may run in-page web code by default
(shown with a "full access" badge; `--safe-mode` / `?safe=1` boots without plugins). Server
code runs in-process until the worker-isolated runtime (Phase 7); until then, manifest
permissions are disclosure plus audit and are enforced only on `ctx` services (documents, HTTP
allowlist, filesystem sandbox, database), which keep every existing invariant (approval, print
password, path sandbox, REST allowlist). A change in the plugin set since a document was
approved **warns and is audited** (`pluginDrift`); it does not block printing. Approvals and
print jobs record `{id, version, sha256}` of the plugins the document requires (`doc.requires`).

**Spike evidence.**
- *Server routes:* Fastify throws when a route is added after `listen()` (asserted in
  `packages/server/test/plugin-dispatcher.test.ts`). Plugins therefore never register Fastify
  routes; one catch-all `/api/plugins/:pluginId/*`, registered at boot, forwards to a
  per-plugin find-my-way router (`PluginRouteTable`). Mount, reload and unmount work on a running
  server, after the global auth hook, with a minimum role per route.
- *Synchronous render:* `renderSVG`/`toZPL`/`toTSPL` and the canvas markup are synchronous, so
  plugin code cannot be loaded during a render. Every render entry point already sits behind an
  async choke point — Node: `printLabel`, `renderBatch`, `renderEachPNG` (server, CLI, file drop,
  socket, monitors all funnel there); web: `loadRenderer()` in `io.ts` (export, QZ, PDF) and the
  canvas's dynamic renderer import. `ensurePluginsFor(doc)` runs there; direct library callers of
  the sync functions must await it first, otherwise plugin objects render as placeholders and are
  refused at print (today's `unknownObjectTypes` behaviour).

**Why.** Mirrors the parts of VS Code (manifest, contribution points, activation), Obsidian
(folder plugins, auto-disposed registrations), WordPress (actions/filters), Grafana and Jenkins
(dependency resolution, compatibility, signing later) that fit a LAN label server, without an
extension-host process in v1.

## ADR-011 — Shared web dependencies through an import map; cookie sessions
**Decision.** The designer build marks `preact`, `preact/hooks`, `preact/jsx-runtime` (and later
`@openlabel/plugin-api`) external, and `index.html` carries a standard
`<script type="importmap">` mapping them to vendor modules served next to the app. Plugin web
bundles are built with the same externals (the SDK enforces it), so host and plugins resolve one
instance. The lean `coreBarrel` stays the designer's `@openlabel/core`; plugins obtain the
renderer lazily from `ctx`, keeping the initial load small.

The server token moves out of `localStorage`: `POST /api/session` exchanges it for an HttpOnly,
SameSite=Strict cookie plus a CSRF token required on state-changing requests (`X-OpenLabel-CSRF`).
Bearer headers keep working for CLI, sync and scripts.

**Spike evidence.** A Vite production host and a separately built Vite library plugin, both with
those externals, loaded in headless Chrome through an import map: the plugin component rendered
inside the host tree, read a host context value, its hooks updated, and `import * as preact`
was the identical module namespace in both. Negative control: the same plugin with Preact
bundled crashed the host render (`Cannot read properties of undefined (reading '__H')`) — a
duplicate Preact is fatal, so the SDK must externalise it and `plugin doctor` must detect it.

**Why.** Import maps are a web standard (no Module Federation runtime, no globals contract), work
with the existing Vite build and the Bun binary's static file serving, and keep exactly one copy
of each shared library.
