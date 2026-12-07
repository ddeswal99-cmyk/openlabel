# Performance and resource use

OpenLabel is built to be the lightest cross-platform labelling option: one ~116 MB
self-contained binary (Bun runtime + engine + server), plus a 1.6 MB web UI folder. No
.NET, no SQL Server, no license server, no bundled Chromium.

## Measured (Linux x64, `scripts/bench.mjs`)

Workload: 300 SVG renders + 300 ZPL renders of a 2×3-up GS1 SSCC pallet sheet over HTTP,
then (optionally) 60 PNG renders of the same sheet at 300 dpi (≈12 megapixels each).

| Runtime | Idle RAM | Peak RAM (SVG+ZPL) | CPU for 600 renders | Peak RAM (with 12 MP PNGs) | RAM after load |
|---|---|---|---|---|---|
| **Bun single binary** (`openlabel serve`) | **69 MB** | **108 MB** | **0.50 s** | 300 MB* | 202 MB* |
| Node 24 (`node packages/cli/dist/index.js serve`) | 90 MB | 114 MB | 0.38 s | 374 MB* | 374 MB* |

\* PNG columns are from the earlier run (unchanged code path). Idle RAM rose by about 3 MB when PostgreSQL, MySQL and
SMTP support was added: those drivers load only when a connection or email action is first used.

Per-request latency: SVG ≈ 1.3 ms, ZPL ≈ 0.6 ms, PNG of one 100×50 mm label at 300 dpi
≈ 30 ms. A 12-megapixel sheet takes ≈ 350 ms and is dominated by pixel count.

For comparison, BarTender's published minimum is **8 GB RAM and 20 GB disk** on Windows
with SQL Server; an Electron desktop app typically idles at 250–350 MB on its own.

## What makes it light

| Area | Technique |
|---|---|
| Barcodes | LRU cache (512 entries) of encoded symbols: re-rendering a label with unchanged data never re-encodes |
| Multi-up sheets | Each label is rendered once and stamped into every cell with SVG `<use>` (24-up = 1× work) |
| Raster | Layout at 96 dpi, rasterised once at the target dpi (fixed a 3× over-scale bug = 9× pixels) |
| Fonts | A small set of label fonts is indexed once instead of scanning every system font per render |
| Lazy loading | resvg (native), pdf-lib, exceljs, the BTW importer and the HTTP server load only when used |
| Server storage | Documents live on disk; only an index is in memory, so RAM is flat regardless of library size |
| Printing | Copies are embedded in the job (`^PQ`, `P`, `PRINT`) and sent in one connection |
| Web UI | Preact (4 KB) instead of React (45 KB); app code 117 KB; barcode engine in a separately cached chunk; pdf-lib and the BTW importer load on demand |
| Canvas | Each object is rendered and memoised separately: dragging one object re-renders only that object; a drag is one undo step |
| Desktop | `openlabel desktop` opens an app window in the installed Chromium-family browser (Edge on Windows) instead of bundling one |

## Tuning

- Node deployments can lower RSS with `MALLOC_ARENA_MAX=2` and `--max-old-space-size=96`.
- `OPENLABEL_FONTS=/path/to/fonts` adds font directories (e.g. custom OCR-B fonts).
- Prefer ZPL/EPL/TSPL for thermal printers: printer-native output is ~1 ms per label and
  sends kilobytes instead of a raster image.

## Benchmark method

The benchmark starts the server, waits 1.5 s, records `VmRSS` from `/proc/<pid>/status`,
then issues sequential `POST /api/render` requests and records CPU time from
`/proc/<pid>/stat` (utime + stime). RAM "after load" is sampled 3 s after the last request.
