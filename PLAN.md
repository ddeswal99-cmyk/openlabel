# Open-Source BarTender Alternative — Build Plan

## Status
- [x] Research commercial feature set (Starter/Professional/Automation/Enterprise)
- [x] Research BTW format (barmaid public-domain reverse-engineering notes)
- [x] Download the BarTender 12.2.1 installer (1.9 GB) and inspect it — prerequisites only, no sample docs
- [x] Obtain real sample `.btw` / `.btxml` documents for fixture-based RE (8 files in `fixtures/btw/`)

## Decisions (rationale in ADR.md)
| Area | Choice | Why |
|---|---|---|
| Core language | TypeScript on Node 24 | One codebase for CLI, headless server, web UI and desktop shell |
| Barcode engine | `bwip-js` (MIT, BWIPP port) | 100+ symbologies incl. GS1-128, QR, DataMatrix, PDF417 |
| Canonical render | SVG | Resolution independent, browser-native, easy vector→PDF |
| Raster | `@resvg/resvg-js` | Prebuilt binaries on Linux/macOS/Windows, no system deps |
| PDF | `pdf-lib` + SVG path drawing | Vector barcodes/text, no external tools |
| Printer languages | ZPL / EPL / TSPL generators | Label printers speak these directly |
| Desktop shell | Electron (optional thin shell) | Reuses web UI verbatim, no Rust toolchain needed |
| Headless | Fastify REST API + CLI | Same core, no GUI |
| Native doc format | JSON `.label.json` (versioned) | Human-readable, diffable, open |

## Phases

### Phase 0 — Research & artifacts
- Document BTW layout from barmaid: header (plain-text metadata), 2 PNG previews, zlib-compressed BER-like container, UTF-16LE strings `FF FE FF [len]`.
- Collect sample `.btw` / `.btxml` files; build a fixture corpus.
- Reverse the BTXML interchange schema as the high-fidelity import path.

### Phase 1 — Core library (`packages/core`) ✅
- [x] Versioned document schema: page, objects (text, barcode, shape, image, table), bindings, layers.
- [x] Data-source layer: inline records, CSV, JSON (+ stubs for XLSX/SQLite/REST).
- [x] Expression evaluator: `{field}`, modifiers, serial numbers, dates, padding.
- [x] Barcode encoder wrapper around bwip-js with a normalized symbology registry (30+).
- [x] Renderers: SVG (source of truth), PNG (resvg), PDF (pdf-lib), ZPL/EPL/TSPL.
- [x] Unit tests (8) with the sample label.

### Phase 2 — BTW reverse-engineering tools (`packages/btw`) ✅
- [x] Port barmaid extraction to TypeScript and improve it (PNG-anchor parsing).
- [x] Container scanner: UTF-16 strings, embedded PNG/JPEG/BMP blobs, object-name hints.
- [x] `import` → OpenLabel document, preview kept as locked background, `fidelity: approximate`.
- [x] BTXML print-script parser.
- [x] 11 tests over all 8 real fixture files.

### Phase 3 — CLI & headless server (`packages/cli`, `packages/server`) ✅
- [x] `bt new|symbologies|info|extract|import|render|print`.
- [x] Fastify server: health, symbologies, templates, render, validate, import, btw/inspect, print.
- [x] Print transports: raw TCP 9100, CUPS `lp`, file.

### Phase 4 — Web designer (`packages/web`) ✅
- [x] React + Vite SVG canvas: drag to move, property inspector, layers panel, zoom.
- [x] Live preview with variable records, export SVG/PNG/PDF/ZPL/EPL/TSPL.
- [x] Import `.btw`/BTXML/JSON in the browser.
- [x] Served by the headless server and the desktop shell.

### Phase 5 — Desktop, packaging, docs ✅ (first pass)
- [x] Electron shell (`desktop/`) reusing the web build.
- [x] GitHub Actions matrix (Linux/macOS/Windows) + Docker build.
- [x] Docs: format spec, BTW reverse-engineering notes, ADR, README, Dockerfile.

### Phase 6 — Feature parity (this pass)
- [x] Feature inventory of BarTender (all editions) → `docs/FEATURES.md`
- [x] Rich text: wrap, shrink-to-fit, case transforms, hide-if-empty, invert
- [x] Shapes: polygon, dash/dot line styles, line caps, opacity
- [x] Image filters (brightness/contrast/saturation/hue/grayscale/blur)
- [x] Two-sided templates + multi-up sheets (columns × rows with gaps)
- [x] Intelligent Templates (conditional objects + template selector) + built-in library
- [x] Data-entry forms with validation (`form` section + web runner)
- [x] Persistent serialization (decimal/hex/base36 + custom patterns, CounterStore)
- [x] GS1 module (AI encode/parse, GTIN/SSCC check digits)
- [x] Multi-lingual phrase library + TMX import/export
- [x] Data sources: XML, XLSX (exceljs), SQLite (node:sqlite), REST
- [x] RFID object type + ZPL `^RF` output
- [x] Printer failover + reprint history
- [x] Server: document store, revisions, audit log, role auth, encryption, file-drop, TCP socket
- [x] Web: template library, tiling/gaps, two-sided, invert, data & form panel, print

### Phase 7 — Audit, UI rewrite, efficiency (this pass)
- [x] Full bug audit (22 correctness/security bugs, 5 performance issues, misleading feature claims)
- [x] Safe condition language → `filter`, template `when`, `visible` now actually work
- [x] QR / Micro QR / Codabar never rendered (wrong encoder ids) → 55 verified symbologies
- [x] PNG/PDF were rasterised at 3× the requested dpi (9× pixels) → fixed
- [x] ZPL/EPL/TSPL rewritten against the command references (QR, DataMatrix, GS1 FNC1, RFID, copies, escaping)
- [x] Printing: single send with embedded copies, CUPS args/raw/cleanup, batch printing, real reprint
- [x] Server: loopback-only by default, token roles, path sandbox, REST allow-list, disk-backed library, File Drop/socket really print
- [x] Designer rewritten in Preact: rulers, grid/snap, resize handles, marquee, align, z-order, print dialog, library, dark mode, autosave
- [x] Performance: barcode LRU cache, `<use>` tiling, per-object memoised canvas, one undo step per gesture, lazy native modules, font index
- [x] Single Bun binary + `desktop` mode replaces Electron; Docker image on the binary
- [x] Tests: 30 → 108 (regressions, every symbology, printer languages, server security)

### Phase 8 — Completing the partial features
- [x] Model: symbols, 10 more shape presets, per-object rules, repeating tables, sheet margins, automations, print password
- [x] Output: JPEG/BMP/TIFF/PBM; ZPL `^GFA` bitmaps for images, symbols, preset shapes
- [x] Data: PostgreSQL and MySQL named connections (verified on real servers), SQL write-back, DB monitors
- [x] Server: approval workflow + signatures, hash-chained audit, conflict detection + SSE, fonts, user templates, sync, SMTP, printer status/test, Windows spooler transport
- [x] Designer: new-label wizard, symbol gallery, font manager, rules editor, automations editor, camera/scale form fields, standalone form page, approval UI, 10 languages
- [x] Verified: 179 unit/integration tests, 35 real-browser checks, 14 checks inside the compiled binary, Docker image smoke test
- [ ] Not built, by decision: 1.22 face detection, 2.14 database builder, 2.16 VB scripting, 3.1 vendor driver library
- [ ] Not verified: Windows spooler on a real Windows PC; a real serial scale; MySQL over TLS

## Remaining / next
- [ ] Decode exact object geometry from the BTW container (numeric field mapping) to make import fully faithful.
- [ ] Vector PDF output (draw SVG paths directly instead of embedding a 300 dpi raster).
- [ ] Workflow Designer (visual process automation).
- [ ] Run and confirm the Windows spooler transport on a Windows machine.
- [ ] Publish npm packages + signed desktop installers.

## Legal note
Clean-room implementation: no BarTender code, binaries, trademarks, or UI assets are redistributed. The installer is downloaded only to inspect shipped sample documents and behaviour. Reverse engineering is done from public documentation and public-domain notes (barmaid).
