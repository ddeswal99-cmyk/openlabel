# Changelog

All notable changes to OpenLabel. Versions follow the package versions; the
[GitHub Releases page](https://github.com/ddeswal99-cmyk/openlabel/releases) carries
the downloadable Linux and Windows bundles.

## [0.3.0] — 2026-12-11

First release with prebuilt binaries for **Linux x86_64** and **Windows x86_64**
(single self-contained binary + `web/` UI folder, no runtime to install), and the
new OpenLabel emblem as the app logo / favicon everywhere.

### Highlights

- **Designer** — SVG web UI (light/dark, 10 languages): rulers, snapping, layers,
  multi-select, undo/autosave, new-label wizard (21 stock presets × 21 templates),
  font manager with printer-resident fonts, table cell styling, live data preview.
- **Barcodes & symbols** — 55 symbologies plus any BWIPP encoder, GS1-128/DataMatrix
  with human-readable text, 16 shapes, 26 handling/safety symbols.
- **Data** — `{field}` bindings, serials, dates, conditions, rules and automations over
  CSV, JSON, XML, Excel, SQLite, PostgreSQL, MySQL and REST; row monitors, File Drop
  and TCP-socket triggers; operator forms with scanner/scale/camera input.
- **Output & printing** — SVG/PNG/JPEG/BMP/TIFF/PBM/PDF and native ZPL, EPL2, TSPL, TSPL2;
  raw TCP 9100, CUPS, Windows spooler and file transports; batches, failover, exact reprints.
- **Import** — BarTender `.btw` and BTXML, with TMX phrase-library translation.
- **Server** — REST API, revisioned document library, approval workflow with electronic
  signatures, tamper-evident audit log, AES-256-GCM label encryption and print passwords,
  server-to-server sync (including deletions), email alerts.
- **Accounts** — sign-up/sign-in with server-side sessions, roles and per-user feature
  switches (legacy bearer tokens still accepted). See `docs/USERS.md`.
- **Plugins** — installable packages adding stock, templates, translations, themes,
  symbols, GS1 identifiers, custom objects and server routes, under an admin
  approved-list and signed-plugin policy. See `docs/PLUGINS.md`.
- **Logging** — structured logging on by default (file, console and in-app viewer),
  with secrets redacted. See `docs/LOGGING.md`.

Full feature-by-feature comparison with BarTender: `docs/FEATURES.md`.
