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
