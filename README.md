<p align="center"><img src="packages/web/public/logo.png" width="120" alt="OpenLabel logo" /></p>

# OpenLabel

An open-source, cross-platform alternative to BarTender for designing and printing
barcode labels and tags. One small binary runs on **Linux, Windows and macOS**
as a CLI, a headless REST server, and a browser-based designer.

MIT licensed · no per-printer fees · open JSON label format (`openlabel/1`) · imports BarTender `.btw`.

## Downloads

Prebuilt release bundles (binary + web UI) for the latest version are on the
[GitHub Releases page](https://github.com/ddeswal99-cmyk/openlabel/releases):

| Platform | File | Run |
|---|---|---|
| Linux x86_64 | `openlabel-v0.3.0-linux-x64.tar.gz` | `tar xzf openlabel-v0.3.0-linux-x64.tar.gz && cd openlabel-v0.3.0-linux-x64 && chmod +x openlabel && ./openlabel serve` |
| Windows x86_64 | `openlabel-v0.3.0-windows-x64.zip` | Extract the zip, then run `openlabel.exe serve` from the extracted folder |

Keep the `web/` folder next to the binary — the designer UI is served from it.
`SHA256SUMS.txt` in the release lists the SHA-256 of every asset. The binaries
are not code-signed, so Windows SmartScreen may warn on first run
(**More info → Run anyway**).

No runtime to install: the bundles are self-contained. From source you need
Node ≥ 20 (and Bun only to rebuild the single-file binaries).

## Screenshots

![OpenLabel designer: a coffee label with the EAN-13 barcode selected and its properties in the inspector](docs/images/designer.png)

| Print dialog | New-label wizard |
|---|---|
| ![Print dialog: network printer, ZPL, copies, failover](docs/images/print-dialog.png) | ![New-label wizard: label stock presets and a starting template](docs/images/new-label-wizard.png) |

| Dark theme | Operator print form |
|---|---|
| ![Designer in dark theme](docs/images/designer-dark.png) | ![Operator print form with a live preview](docs/images/operator-form.png) |

## Quick start

```bash
# Release binary
./openlabel desktop      # designer in an app window (uses installed Chrome/Edge/Chromium)
./openlabel serve        # REST API + designer at http://127.0.0.1:3000

# From source (Node >= 20)
npm install
npm run build && npm run build:web
npm run desktop          # or: npm start
npm run build:binary     # needs Bun -> release/openlabel + release/web
```

## Command line

```bash
openlabel new -o label.json
openlabel templates -i sscc-pallet -o pallet.json
openlabel render label.json -o label.pdf -r product=Coffee sku=COF-1
openlabel print label.json -t tcp -H 192.168.1.50 -f zpl -n 3
openlabel import legacy.btw -o legacy.json
openlabel gs1 encode -a 01=09501101530003 10=LOT1
openlabel symbologies                                  # 55 symbologies
openlabel stock                                        # label stock presets
openlabel printer-status 192.168.1.50                  # reachability + Zebra status
```

## What it does

- **Design** - text, 55 barcode symbologies (plus any BWIPP encoder), GS1-128/DataMatrix
  with human-readable text, 16 shapes, 26 symbols (hazard, handling, recycling, WEEE…),
  images and tables; layers, rotation, align/distribute, white-on-black, two-sided and
  multi-up sheets, variable stock sizes.
- **Designer** - SVG web UI with rulers, snapping, multi-select, undo/autosave, light/dark
  themes and 10 languages; new-label wizard with 21 stock presets and 21 templates,
  font manager (upload TTF/OTF/TTC, printer-resident fonts), table cell styling.
- **Data** - `{field}` bindings, serials, dates, conditions, rules and automations;
  CSV, JSON, XML, Excel, SQLite, PostgreSQL, MySQL and REST sources, plus monitors that
  print each new row once and File Drop / TCP-socket triggers.
- **Operator forms** - data-entry forms with validation, record picker, scanner and
  weighing-scale (Web Serial) input, camera image capture, and a standalone print page.
- **Output** - SVG, PNG, JPEG, BMP, TIFF, PBM, PDF, and native **ZPL, EPL2, TSPL, TSPL2**
  (TrueType text prints as an exact graphic, or as native printer fonts on request).
- **Printing** - raw TCP 9100, CUPS, Windows spooler and file; batches, printer failover,
  exact reprints from job history, Zebra printer status and test labels.
- **BarTender import** - `.btw` (preview + recovered objects) and BTXML, with TMX
  phrase-library translation.
- **Server** - REST API, revisioned document library, approval workflow with electronic
  signatures, tamper-evident audit log, AES-256-GCM label encryption, per-label print
  passwords, server-to-server sync (deletions included), email alerts, structured
  logging on by default (file + console + in-app Logs viewer, secrets redacted).
- **Accounts & roles** - optional sign-up or admin-created accounts with server-side
  sessions and CSRF protection, roles (viewer/operator/designer/admin) plus per-user
  feature switches; legacy bearer tokens keep working. See [Users](docs/USERS.md).
- **Plugins** - install `.zip`/`.olplugin` packages that add stock, templates,
  translations, themes, symbols, GS1 identifiers, custom objects and server routes —
  governed by an admin approved-list and signed-plugin policy. See [Plugins](docs/PLUGINS.md).
- **CLI** - `new`, `templates`, `stock`, `render`, `print`, `import`, `info`, `extract`,
  `gs1 encode`, `symbologies`, `printer-status`, `user`, `plugin`, `sync`, `serve`, `desktop`.

## Security

The server binds to `127.0.0.1` by default and uses account sign-in (the first run
prints a temporary admin password). With accounts on, `HOST=0.0.0.0` serves remote
sign-in directly:

```bash
HOST=0.0.0.0 openlabel serve
```

Legacy bearer tokens still work (`OPENLABEL_TOKENS="s3cret:admin,floor:operator"`).
With `OPENLABEL_AUTH=off` and no tokens, the API answers **only loopback clients**.

Roles are `viewer` < `operator` < `designer` < `admin`. File output, data files and File Drop
folders are confined to the data directory (`~/.openlabel` or `OPENLABEL_DATA_DIR`); REST data
sources and webhooks must be allow-listed with `OPENLABEL_REST_HOSTS`.

Served deployments also get **user accounts** by default: sign-up/sign-in with server-side
sessions, a seeded `admin` whose temporary password is printed on first run, and per-user
roles plus feature switches (plugins, printing, exports, data sources, library) managed
by admins in the UI or via `openlabel user …`. Legacy `OPENLABEL_TOKENS` bearer tokens keep
working alongside. See [Users](docs/USERS.md).

## Repository layout

```
packages/core    Document model, expressions, barcodes, renderers (SVG/PNG/PDF/ZPL/EPL/TSPL/TSPL2), printing
packages/btw     BarTender .btw + BTXML importer
packages/server  Fastify REST API, document store, integrations, static UI host
packages/cli     openlabel command (serve, desktop) - the binary entry point
packages/web     Preact designer
fixtures         BarTender sample documents used as test fixtures
docs             Format spec, features, performance, reverse-engineering notes
```

Full detail: [Features](docs/FEATURES.md) · [Format spec](docs/FORMAT.md) ·
[Users](docs/USERS.md) · [Plugins](docs/PLUGINS.md) · [Logging](docs/LOGGING.md) ·
[Performance](docs/PERFORMANCE.md) · [BTW notes](docs/BTW-REVERSE-ENGINEERING.md) ·
[Changelog](CHANGELOG.md).

## License

MIT. See [LICENSE](LICENSE).
