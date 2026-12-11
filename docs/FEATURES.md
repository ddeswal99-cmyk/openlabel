# BarTender feature inventory & OpenLabel coverage

> Re-audited 2026-12-11 against the code: every ✅ below is implemented, reachable from the API, CLI or designer, and covered by an automated test (details in each row). 🟡 rows say exactly what is missing; ⬜ rows are deliberately not built. Post-2026-12-07 additions are included: user accounts with sessions and per-user feature switches (§6), the plugin system (§11) and structured logging (§12).

Compiled from Seagull Scientific's public feature-comparison, technical-specifications
and product pages (2026). Editions: **S**=Starter, **P**=Professional, **A**=Automation,
**E**=Enterprise, **C**=Cloud. Coverage: ✅ implemented · 🟡 partial · ⬜ planned.

This pass reconciles the inventory against BarTender's full on-premises **and** cloud
comparison matrices, its Create/Print/Manage capability pages and its standards page, so
every feature BarTender advertises now has a row, including the ones we do not build.

## 1. Label design (Create)

| # | Feature | Editions | OpenLabel |
|---|---|---|---|
| 1.1 | 100% WYSIWYG designer | S–E | ✅ SVG web designer |
| 1.2 | Local & online library of 400+ pre-built templates | S–E | 🟡 21 built-in templates plus unlimited user templates (*Save as template*, `<data>/templates/*.json`); not 400+ |
| 1.3 | Step-by-step document wizards | S–E | ✅ New-label wizard: 21 stock presets (rolls, A4 and Letter sheets with margins/gaps) × 21 templates |
| 1.4 | 100+ linear & 2D barcode symbologies | S–E | ✅ 55 curated (linear, stacked, 2D, postal, GS1) + any BWIPP encoder name; linear barcodes can stretch to the object width (bars and spaces widen in whole printer dots, previewed at the page's printer dpi); 2D/stacked codes can show their data as human-readable text underneath; oversized 2D codes beyond the printer's magnification limit print as whole-dot bitmaps |
| 1.5 | 50+ shapes and 100+ line-style combinations | S–E | 🟡 16 shapes (incl. star, hexagon, arrow, heart), 4 dash styles, 3 line caps, opacity, plus 26 symbols; not 50+ |
| 1.6 | Versatile font support (TrueType, printer fonts, font manager) | S–E | ✅ Font manager: upload .ttf/.otf/.ttc to the server or load a font file locally in the browser, real family names read from the file, used identically by the designer and the server. Text and tables in TrueType fonts print as a graphic of the designer's rendering (exact size and shape, like BarTender), unless the page opts into printer-font substitution. Printer-resident fonts (Zebra ^A 0/A–H, TSC 0–8, EPL 1–5, incl. TSC .FNT/.EFT emulations) are picker choices drawn approximately on canvas and emitted natively by the ZPL/TSPL/EPL generators (whole-step bitmap magnification; TSPL2-only and uppercase-only fonts refused where they cannot print) |
| 1.7 | Text formatting & transformation | S–E | ✅ align, bold/italic/underline, color, transform, wrap, shrink-to-fit |
| 1.8 | Graphic & image support for 70+ formats | S–E | 🟡 PNG, JPEG, GIF, WebP, SVG (what browsers and the renderer decode); not 70+ |
| 1.9 | Symbols & symbol fonts | S–E | 🟡 26 built-in vector symbols (hazard, handling, recycling, WEEE…); symbol fonts work by uploading the font, no glyph picker |
| 1.10 | Tables and grids | S–E | ✅ `table` object (header, borders, bindings); double-click a cell on the canvas to edit it in place, click to select it and style just that cell (align, vertical align, font/size, colour, fill, padding) or apply that style to its row/column; per-column widths and per-row heights by weight, table-wide align/vertical/bold/italic defaults — in SVG/PDF/PNG and natively in ZPL/TSPL/EPL (EPL refuses non-left cell alignment) |
| 1.11 | White-on-black (inverted) printing | S–E | ✅ `invert` on page or object |
| 1.12 | Two-sided template printing | S–E | ✅ `side: front/back` |
| 1.13 | Embedded template revision logging | S–E | ✅ Last 50 saves recorded in `metadata.revisions` of the document, plus the last 25 full revisions on the server |
| 1.14 | Full color support | S–E | ✅ hex/RGB/CMYK |
| 1.15 | UI in 20+ languages | S–E | 🟡 Designer chrome and main panels in 10 languages (en, de, fr, es, it, pt, nl, ru, ja, zh); other text falls back to English; phrase library + TMX for label content |
| 1.16 | Content suppression (hide empty) | S–E | ✅ `visible` conditions / `hideIfEmpty`; a malformed condition hides one object and is reported by `/api/validate` |
| 1.17 | Intelligent Templates | P–E | ✅ conditional objects + data-driven |
| 1.18 | Template consolidation | P–E | ✅ one document, many records |
| 1.19 | 1,000s of variations from one template | P–E | ✅ data binding |
| 1.20 | Template selector | P–E | ✅ `templates[]` with `when` |
| 1.21 | Template layers | P–E | ✅ object `layer` + layers panel |
| 1.22 | Auto face detection & cropping | P–E | ⬜ Not planned (needs a computer-vision model) |
| 1.23 | Scriptable object modifications (VB script) | P–E | ✅ Per-object **rules** (when a condition holds, override properties) plus document **automations**; no Visual Basic |
| 1.24 | Remote label creation collaboration | A/E | ✅ Shared library with revisions, conflict detection (HTTP 409 on stale saves, overwrite or reload), live change notices (SSE); no simultaneous co-editing |
| 1.25 | Marking & coding (CIJ, laser and marking printers), not only labels | S–E | ⬜ Label printers only (ZPL/EPL/TSPL) |
| 1.26 | GS1 Digital Link (web-enabled barcodes with dynamic URLs) | S–E | 🟡 GS1 AIs, GS1-128/DataMatrix and URL QR codes render; no Digital Link builder |
| 1.27 | Amazon Transparency serialized codes | C | ⬜ Not planned (proprietary Amazon service) |

## 2. Dynamic data & databases

| # | Feature | Editions | OpenLabel |
|---|---|---|---|
| 2.1 | Dynamically sourced dates & times | S–E | ✅ `{$date[…]}` |
| 2.2 | Data validation & processing | S–E | ✅ form validators + transforms |
| 2.3 | Multi-source data objects | S–E | ✅ per-object bindings |
| 2.4 | Basic DB connectivity (Excel/CSV) | S–E | ✅ CSV + XLSX |
| 2.5 | Simple serialization | S–E | ✅ `{$serial[…]}` |
| 2.6 | Database connection naming | S–E | ✅ `data.name` |
| 2.7 | Print-time database filters | P–E | ✅ `data.filter` expression |
| 2.8 | Database-sourced tables | P–E | ✅ Tables repeat their last row once per record (`repeat: "records"`), in SVG/PDF/PNG and ZPL |
| 2.9 | Dynamic data preview | P–E | ✅ record preview in designer |
| 2.10 | Dynamic graphics & image sourcing | P–E | ✅ image `src` binding |
| 2.11 | Embedded database tables in templates | P–E | ✅ inline records |
| 2.12 | 20+ pre-configured data sources | A/E | 🟡 8 source types: embedded, CSV, JSON, XML, Excel, SQLite, **PostgreSQL, MySQL** (named server-side connections), REST; no ODBC |
| 2.13 | Advanced serialization (alphanumeric, hex, custom) | A/E | ✅ `sequence.ts` bases & patterns, persistent counters per document |
| 2.14 | Database builder | P–E | ⬜ Not planned (write the SQL query instead) |
| 2.15 | SQL database write-back | P–E | ✅ `sql` automation action: INSERT/UPDATE/DELETE with bound parameters after printing (Postgres, MySQL, SQLite) |
| 2.16 | Visual Basic scripting | P–E | ⬜ Not planned: replaced by safe rules and automations (no script execution) |
| 2.17 | Global / advanced database fields | P–E | ✅ `defaults` + `variables` |
| 2.18 | Phrase Library (multi-lingual) | P–E | ✅ `i18n.ts` |
| 2.19 | Built-in Template Assistant (step-by-step data-connection setup) | C | 🟡 New-label wizard plus manual data-source config; no data-connection assistant |
| 2.20 | Pre-configured ERP/WMS/MES connections (SAP, Oracle, NetSuite, Sage, Infor, Epicor, Acumatica, Excel Online, Google Sheets) | A/E | 🟡 Named server-side connections are generic PostgreSQL/MySQL/SQLite plus REST/CSV/JSON/XML/Excel; bring your own connector for a specific ERP |

## 3. Printing, marking & encoding

| # | Feature | Editions | OpenLabel |
|---|---|---|---|
| 3.1 | 12,000+ printer drivers | S–E | 🟡 Native ZPL/EPL/TSPL/TSPL2 (multi-up sheets, margins, white-on-black, control-character safe), raw TCP 9100, CUPS, **Windows spooler (Windows build shipped; not yet verified on Windows hardware)**; no vendor driver library |
| 3.2 | Optimized printing | S–E | ✅ vector output, 203/300 dpi sizing |
| 3.3 | Printer configuration & diagnostics | S–E | ✅ Reachability check, Zebra status (`~HS`: out of media, head open, ribbon, temperature…), test label, printer lists (CUPS / Windows) |
| 3.4 | On-demand and batch printing | S–E | ✅ copies + records → jobs |
| 3.5 | Print preview | S–E | ✅ live SVG preview |
| 3.6 | Image export in 35+ formats | S–E | 🟡 11 export formats: PDF, PNG, JPEG, SVG, BMP, TIFF, PBM, ZPL, EPL, TSPL, TSPL2; not 35+ |
| 3.7 | Native PDF generation | A/E | ✅ pdf-lib |
| 3.8 | Remote, web-based printing | P–E | ✅ REST `/api/print` |
| 3.9 | Driverless remote printing | C | ✅ raw TCP 9100 |
| 3.10 | Printer code templates | A/E | ✅ ZPL/EPL/TSPL/TSPL2 generators |
| 3.11 | Reprint labels/documents | A/E | ✅ print history stores the job; `POST /api/reprints/:id` prints it again exactly (same records, serial numbers and dates) |
| 3.12 | Printer failover | E | ✅ ordered printer list with retry |
| 3.13 | BarTender Mobile App | C | 🟡 The web designer and form work in a phone browser; no native app |
| 3.14 | Pre-built ERP print connectors (Dynamics 365, NetSuite, SAP) | C | ⬜ Print through the REST API, File Drop or a TCP socket instead |
| 3.15 | Scheduled printing (time-triggered jobs) | A–E | ⬜ Event triggers only (database monitors, File Drop, TCP socket); no time/cron schedule |
| 3.16 | Print-time override from a form | C | 🟡 The print dialog overrides printer, copies, dpi and printer language per job |

## 4. Data-driven printing forms

| # | Feature | Editions | OpenLabel |
|---|---|---|---|
| 4.1 | Data entry forms | P–E | ✅ `form` section + web form |
| 4.2 | Database record selection | P–E | ✅ record picker |
| 4.3 | Powerful form controls | P–E | ✅ text/number/date/select/checkbox |
| 4.4 | Scanner data input | P–E | ✅ barcode field (scanner types into it) |
| 4.5 | Weighing scale data input | P–E | ✅ Serial weighing scales via Web Serial (Chrome/Edge): parses Ohaus/A&D/Mettler-style lines, takes the last *stable* reading. Verified with a simulated serial port, not real scale hardware |
| 4.6 | Image capture | P–E | ✅ Camera capture (or file) into a form field, bound to image objects via `{field}`; verified with Chrome's test camera |
| 4.7 | Form data validation | P–E | ✅ required/regex/range |
| 4.8 | Web-based printing forms + no-code builder | A/E | ✅ Standalone operator page at `#/form/<label id>` (fields, validation, live preview, print) and a form builder in the designer |
| 4.9 | Intelligent Forms: one form linked to many templates | A/E | 🟡 `templates[]` selector plus forms (the document picks the template its data matches); the link lives in the document, not the form builder |

## 5. Integrations & automations

| # | Feature | Editions | OpenLabel |
|---|---|---|---|
| 5.1 | Form-based process automation | A–E | ✅ form → print |
| 5.2 | Document-level automations | A–E | ✅ `automations`: `beforePrint` (compute fields, block with a message), `afterPrint` / `onError` (webhook, email, SQL write-back, log) |
| 5.3 | Integration with any business system | A–E | ✅ REST API + CLI |
| 5.4 | REST API integrations | A–E | ✅ |
| 5.5 | File Drop integrations | A–E | ✅ `control.ts` watcher: dropped CSV/JSON prints a stored document |
| 5.6 | Email-based integrations | A–E | 🟡 Outgoing email (SMTP) from automations and failure alerts; reading incoming email is not supported |
| 5.7 | TCP/IP socket integrations | A–E | ✅ `control.ts` listener: each JSON line prints a stored document |
| 5.8 | Database monitoring | A–E | ✅ Monitors poll any data source and print new rows once (persistent seen keys, optional baseline) |
| 5.9 | Structured data integration | A–E | ✅ JSON/CSV/XML/records |
| 5.10 | 70+ integration actions | A–E | 🟡 6 automation actions + ~45 REST endpoints + CLI + File Drop/socket triggers; not 70+ |
| 5.11 | .NET SDK | A–E | ✅ REST/SDK equivalent (`@openlabel/core`) |
| 5.12 | BarTender / Print Portal REST API | A–E | ✅ Fastify API |

## 6. Centralized management

| # | Feature | Editions | OpenLabel |
|---|---|---|---|
| 6.1 | Role-based permission management | E | ✅ user accounts (default on `serve`) or bearer tokens, mapped to viewer/operator/designer/admin, plus per-user feature switches (plugins, printing, exports, data sources, library) enforced server-side — see USERS.md |
| 6.2 | Centralized document storage | E | ✅ server document library on disk |
| 6.3 | Revision control for documents | E | ✅ last 25 revisions per document, audit log |
| 6.4 | Optimized label-design workflows | E | ✅ Layers, wizard, templates, library, approval workflow, rules |
| 6.5 | Workflow Designer | E | 🟡 Signed approval workflow (draft → review → approved → retired; optional four-eyes); no visual workflow designer |
| 6.6 | System audit trail | E | ✅ audit log |
| 6.7 | On-prem ⇄ cloud content sync | C/E | ✅ `openlabel sync <url>` / `POST /api/sync`: push, pull or both between servers (newest wins), approvals travel along; on demand, not continuous |
| 6.8 | File check-in / check-out locking | E | 🟡 Stale-save conflict detection (HTTP 409) with overwrite or reload; no document check-out lock |
| 6.9 | Cloud Spaces (per-team/site isolation) | C | ⬜ One shared library; run separate servers or scoped tokens per team |
| 6.10 | Single sign-on (OIDC, Microsoft Entra ID, PingID) | C/E | 🟡 Local user accounts with sign-up modes (open/approval/off), server-side sessions, CSRF tokens and lockout; no OIDC/SSO federation — legacy bearer tokens also accepted |

## 7. Security, monitoring & alerts

| # | Feature | Editions | OpenLabel |
|---|---|---|---|
| 7.1 | Status monitoring | A–E | ✅ `/health`, job status |
| 7.2 | Email notifications & alerts | A–E | ✅ Print-failure alerts and automation emails over SMTP (`OPENLABEL_SMTP_URL`) |
| 7.3 | Role-based security | E | ✅ |
| 7.4 | Password protection for documents & printing | E | ✅ Per-label print password (scrypt hash stored in the document, checked on the server's stored copy) and AES-256-GCM document encryption |
| 7.5 | Electronic signatures (21 CFR Part 11) | E | 🟡 Signatures record user, reason, time and a SHA-256 of the exact label content in a hash-chained audit log that detects tampering; not validated for 21 CFR Part 11 |
| 7.6 | Document encryption | E | ✅ |
| 7.7 | Backup & resilient licensing server | E | ✅ stateless (no license server needed) |
| 7.8 | Site branding / white-labelling | C | ⬜ Fixed OpenLabel chrome |
| 7.9 | Regulatory e-signatures (UDI, EU MDR/IVDR, FMD, FSMA) beyond 21 CFR Part 11 | E | 🟡 The same signature and hash-chained audit log cover these flows; no standard-specific validation |

## 8. Licensing (intentionally different)

| Feature | BarTender | OpenLabel |
|---|---|---|
| Users | 1 to unlimited | unlimited |
| Printers | per-printer license | unlimited |
| License server | Seagull License Server required for automation | none — MIT, self-hosted |

## 9. Platform

| Feature | BarTender | OpenLabel |
|---|---|---|
| OS | Windows only | Linux, Windows, macOS, Web (headless) |
| Runtime | .NET Framework 4.8 + SQL Server | one self-contained binary (Bun), or Node ≥ 20 |
| Deployment | installer + license server | single binary (CLI + server + `desktop` mode), Docker |
| Database | SQL Server for history/reprint | JSON files in the data directory; no database server |

## 10. BarTender Cloud & service features (not applicable)

These appear on BarTender's cloud comparison matrix or are commercial services; a
self-hosted open-source tool has no equivalent and needs none.

| BarTender feature | Why there is no row above |
|---|---|
| Zero-footprint cloud, 99.99%+ availability, SOC 2 Type 2 / ISO 27001 | Availability and certification are whatever you deploy; the app itself is stateless |
| Account storage quotas (2 GB / 5 GB) | Storage is your own data directory, unbounded |
| Customer Success, Standard & Premium Maintenance and Support | Community and self-support |
| Private / semi-private cloud and sandbox environments | Deploy another instance |
| Workstation and printer-based licensing options | MIT, unlimited printers and users (section 8) |

## 11. Plugins & extensibility

| # | Feature | OpenLabel |
|---|---|---|
| 11.1 | Plugin packages | ✅ `.zip`/`.olplugin` archives or a bare `plugin.json`, installed from the designer (File → Plugins…) or the CLI; enable/disable/uninstall and in-process restart |
| 11.2 | Data contributions | ✅ label stock presets, templates, UI translations and themes |
| 11.3 | Code contributions | ✅ symbols, GS1 application identifiers and custom object types (`main.core`); server routes, print/document event reactions, settings and secrets (`main.server`) |
| 11.4 | Governance | ✅ admin policy: server-wide approved list, optional signed-plugins-only mode (Ed25519, admin override pinned to the exact file hash), per-user install rights; non-admin installers need trusted signatures for code plugins and cannot downgrade; labels using disallowed plugins are refused by the server |
| 11.5 | Safety | ✅ safe mode (`openlabel serve --safe-mode` / `OPENLABEL_PLUGINS=off`, designer `?safe=1`); plugin asset folders are fingerprint-verified on every serve. Plugin code otherwise runs with the server's full rights — install only trusted plugins |
| 11.6 | Browser UI panels (`main.web`) | 🟡 Designed (ADR-010/011); not run yet |

See [PLUGINS.md](PLUGINS.md) for authoring and policy detail.

## 12. Logging & operations

| # | Feature | OpenLabel |
|---|---|---|
| 12.1 | Structured server log | ✅ JSON lines to `<data-dir>/logs/openlabel.log` (0600, 10 MB × 5 rotation), pretty `info`-and-above on the console, last 5000 entries in memory; **on by default at `debug`** |
| 12.2 | In-app log viewer | ✅ Logs dialog over `/api/logs*`; every response carries `x-request-id` for correlation |
| 12.3 | Browser log | ✅ designer logger at `debug`; warn/error batched to the server |
| 12.4 | Secret hygiene | ✅ passwords, tokens, cookies, keys, hashes and URL credentials redacted before logging; unauthenticated log flooding is rate-limited and counted, not written |

See [LOGGING.md](LOGGING.md).

## What OpenLabel deliberately does not clone
- License enforcement, activation and the Seagull License Server.
- VB Script (replaced by a safe, sandboxed expression language).
- The proprietary `.btw` on-disk format (we import it; see BTW-REVERSE-ENGINEERING.md).
