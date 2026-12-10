# The `openlabel/1` document format

A label is one JSON file — human readable, diffable, and easy to generate.

```jsonc
{
  "schema": "openlabel/1",
  "id": "3f1c…",
  "name": "Shipping label",
  "page": {
    "width": 100, "height": 50, "unit": "mm",
    "margin": { "top": 0, "right": 0, "bottom": 0, "left": 0 },
    "gap": { "horizontal": 0, "vertical": 0 },
    "columns": 1, "rows": 1,
    "background": "#ffffff"
  },
  "objects": [ /* see below, painted front to back */ ],
  "defaults": { "sku": "SKU-1" },
  "data": { "kind": "inline", "records": [ { "sku": "A1" } ] },
  "metadata": { "fidelity": "native" }
}
```

## Units

Lengths are given in the object's `unit`: `mm`, `in`, `pt` or `px`. Pixel output uses
96 dpi for the web and any dpi (`--dpi`) for raster/print.

## Objects

Every object has `id`, `type`, `x`, `y`, `width`, `height`, `unit`, and optional
`rotation`, `layer`, `name`, `locked`, `visible`. `visible` may be a string such as
`"{show_special}"`.

### text

```jsonc
{ "type": "text", "text": "{product}", "fontFamily": "Arial", "fontSize": 12,
  "bold": true, "italic": false, "underline": false, "color": "#000000",
  "align": "left|center|right|justify", "verticalAlign": "top|middle|bottom",
  "lineHeight": 1.2, "charSpacing": 0,
  "transform": "none|upper|lower|title|sentence",
  "wrap": true, "shrinkToFit": true, "minFontSize": 4 }
```

### barcode

```jsonc
{ "type": "barcode", "symbology": "code128", "data": "{sku}",
  "humanReadable": true, "fontSize": 8, "color": "#000000",
  "backgroundColor": "transparent", "errorCorrection": "M" }
```

### shape

```jsonc
{ "type": "shape", "shape": "rect|ellipse|triangle|polygon|line|diamond|pentagon|hexagon|octagon|star|arrow|chevron|cross|parallelogram|trapezoid|heart",
  "fill": "#ffffff|none", "stroke": "#000000", "strokeWidth": 0.3,   // mm
  "radius": 0, "x2": 20, "y2": 10,
  "lineStyle": "solid|dash|dot|dashdot", "lineCap": "butt|round|square",
  "opacity": 1, "points": [[0,0],[1,0],[0.5,1]] }
```

### image

```jsonc
{ "type": "image", "src": "data:image/png;base64,… | https://…",
  "fit": "contain|cover|fill", "opacity": 1,
  "filters": { "brightness": 0.1, "contrast": 1.2, "saturation": 1,
               "hue": 30, "grayscale": false, "blur": 1 } }
```

### table

```jsonc
{ "type": "table", "columns": 3, "rows": 2,
  "cells": [["A","B","C"],["{x}","",""]], "fontSize": 8, "border": "#000000",
  "header": true, "headerFill": "#eeeeee", "padding": 2,
  "repeat": "records", "maxRows": 200 }   // repeat: the LAST row is drawn once per record
```

### symbol

```jsonc
{ "type": "symbol", "symbol": "fragile", "color": "#000000", "strokeWidth": 0.4, "fill": false }
```

26 built-in vector symbols: `warning exclamation prohibited no-smoking fire electric corrosive flask temperature
snowflake fragile this-way-up keep-dry recycle weee box eye-protection check cross-x arrow-up arrow-down
arrow-left arrow-right phone mail globe`.

### Common object fields

`id`, `name`, `x`, `y`, `width`, `height`, `unit`, `rotation`, `layer`,
`visible` (bool or expression), `locked`, `side` (`front`/`back` for two-sided
templates), `hideIfEmpty`, `invert` (white-on-black for this object).

## Data binding

Any string value may contain `{…}` tokens:

| Token | Result |
|---|---|
| `{field}` | value of `field` in the current record |
| `{field\|upper\|lower\|trim\|reverse}` | string modifiers |
| `{field\|pad:6,0}` | pad left to 6 with `0` |
| `{field\|pad:6,0,right}` | pad right |
| `{field\|slice:0,3}` | substring |
| `{field\|default:NA}` | fallback when empty |
| `{field\|replace:a,b}` | replace all `a` with `b` |
| `{$serial[start=1;step=1;pad=5;prefix=SN-]}` | serial number per record |
| `{$date[format=YYYY-MM-DD;offset=7]}` | date with offset |
| `{$date[format=Date: DD MMM YYYY]}` | words survive: a run of letters is only read as tokens when it fully decomposes into them |
| `{$t:key}` | phrase in the document locale (falls back `de-AT` → `de` → `en`) |
| `{$index}` / `{$record}` | zero/one-based record number |

## Rules (conditional properties)

Any object may carry `rules`. Matching rules are applied in order, later ones winning:

```jsonc
"rules": [
  { "when": "{qty} > 100",   "set": { "color": "#d00000", "bold": true } },
  { "when": "{country} == DE", "set": { "text": "{$t:vat_de}" } }
]
```

## Automations

```jsonc
"automations": [
  { "on": "beforePrint", "actions": [
      { "type": "set",     "field": "lot", "value": "{sku|upper}-{$date[format=YYMMDD]}" },
      { "type": "require", "condition": "{qty} > 0", "message": "Quantity must be positive" } ] },
  { "on": "afterPrint", "actions": [
      { "type": "sql",     "connection": "erp", "statement": "UPDATE orders SET printed = 1 WHERE id = ?", "params": ["{id}"] },
      { "type": "webhook", "url": "https://hooks.example.com/printed", "body": "{\"order\":\"{id}\"}" },
      { "type": "email",   "to": "ops@example.com", "subject": "Printed {id}", "body": "{labels} label(s) on {printer} by {user}" } ] },
  { "on": "onError", "actions": [ { "type": "log", "message": "print failed for {id}" } ] }
]
```

`beforePrint` runs per record and can compute fields or refuse the print (HTTP 422). `afterPrint` and
`onError` run on the server; failures are reported in `automationErrors` and the audit log but never
undo a print. Extra tokens available after printing: `{job_id} {labels} {printer} {user}`. Webhook hosts
must be listed in `OPENLABEL_REST_HOSTS`.

Each action runs only in its own phases; `POST /api/validate` reports an action placed elsewhere as an
error (it would otherwise never run):

| Action | Phases |
|---|---|
| `set`, `require` | `beforePrint` |
| `log` | `beforePrint`, `afterPrint`, `onError` |
| `webhook`, `email` | `afterPrint`, `onError` |
| `sql` | `afterPrint` |

## Print protection

`"security": { "printPassword": "scrypt$…" }` (create it with *Print protection* in the designer, or
`openlabel protect label.json --print-password …`). The server checks the **stored** copy of the label,
so sending a copy without the security block does not bypass it.

## Data sources

```jsonc
{ "kind": "inline", "records": [ {…} ] }
{ "kind": "csv",    "path": "data.csv", "delimiter": "," }
{ "kind": "json",   "path": "data.json" }
{ "kind": "xml",    "path": "data.xml" }
{ "kind": "xlsx",   "path": "data.xlsx", "sheet": "Sheet1" }
{ "kind": "sqlite", "path": "data.db", "query": "SELECT * FROM items" }
{ "kind": "sql",    "connection": "erp", "query": "SELECT * FROM orders WHERE printed = 0" }
{ "kind": "rest",   "url": "https://api/items", "method": "GET", "headers": {…} }
```

`sql` uses a **named connection** defined on the server (`OPENLABEL_DB_ERP=postgres://…`, `mysql://…` or
`sqlite:file.db`); labels never contain credentials. Only a single `SELECT` (or `WITH … SELECT`) is
allowed for loading, and it runs read-only: in a `READ ONLY` transaction on PostgreSQL and MySQL and
on a read-only handle for SQLite, so a data-modifying CTE cannot change anything. Loading records
(`allRecords`) needs the **operator** role, also through `/api/render`. Write-back statements use `?`
placeholders; a `?` inside a quoted string, quoted identifier or comment is text.
For MySQL 8 over a trusted network without TLS add `?allowPublicKeyRetrieval=true` to the URL.

- **CSV** follows RFC 4180: quoted fields may contain the delimiter, `""` and line breaks.
- **XML**: every element whose children are all plain fields is one record
  (`<rows><row><sku>1</sku></row>…</rows>` → one record per `<row>`); its attributes are fields too.
  Entities and CDATA are decoded.

`filter` is a condition evaluated per record, e.g. `"{qty} > 0 && {country|upper} == US"`.

A document **without** a data source prints one label from its `defaults`. A configured source that
returns no rows, or a filter that matches none, gives **no** records: printing it is refused with
HTTP 422 (`code: "NO_RECORDS"`), and the CLI exits with an error, instead of printing a label of
defaults.

## Conditions

`visible`, template `when` and data `filter` use one safe expression language:

| Syntax | Meaning |
|---|---|
| `{field}`, `"text"`, `'text'`, `42`, bare words | values (`{…}` is resolved first and never re-parsed) |
| `==` `!=` `>` `<` `>=` `<=` | compare (numeric when both sides are numbers) |
| `contains` `startsWith` `endsWith` | string tests |
| `&&` / `and`, `\|\|` / `or`, `!` / `not`, `( )` | boolean logic |

A value on its own is true unless it is empty, `0`, `false` or `no`.

A malformed condition inside one object (`visible`, a rule, a template's `when`) hides that object
instead of failing the label; `POST /api/validate` reports it as a warning. A malformed data `filter`
fails the request (400) because it affects the whole job.

## Intelligent templates, forms, phrases, sides

```jsonc
"templates": [
  { "id": "us", "name": "US label", "when": "{country|upper} == US", "objects": [ … ] }
],
"form": { "title": "Print form", "fields": [
  { "name": "serial", "label": "Serial", "type": "number", "required": true, "min": 1, "max": 9999 },
  { "name": "batch",  "type": "text", "pattern": "^[A-Z0-9-]+$" }
]},
"phrases": { "wash_care": { "en": "Wash at 40°", "de": "Wäsche bei 40°" } },
"locale": "en",
"page": { "…": "…", "columns": 3, "rows": 8, "margin": { "top": 15, "right": 7, "bottom": 15, "left": 7 }, "sides": 2, "invert": false }
```

## GS1

AI values can be encoded into a GS1-128 / GS1 Data Matrix payload with
`encodeGS1({ "01": gtin, "10": batch, "17": expiry })`, which inserts FNC1 (0x1D)
separators between variable-length AIs. `parseGS1`, `makeGtin`, `validateGtin`
and `makeSscc` are also exported.

## Printer output

ZPL, EPL2, TSPL and TSPL2 lay out multi-up sheets and page margins exactly like the SVG/PDF renderer: the
media is the whole sheet and one label cell is stamped once per column/row. White-on-black
(`page.invert`) is emitted as `^LRY` (ZPL), `REVERSE` (TSPL) and the text reverse flag (EPL, which has
no area reverse command). Control characters in data are stripped or hex-escaped so they can never be
read as printer commands: ZPL text and barcode fields are sent with `^FH` hex escapes (so data such as
`^FS^XZ` stays data), and EPL/TSPL strings drop line breaks. Tables are drawn natively in every
printer language (cell boxes plus text, including per-record repeat rows); rotated tables are rasterised.
Text uses each language's block machinery where it exists — ZPL `^FB` (with line spacing from
`lineHeight`; a single unwrapped left-aligned line is sent plain so it overflows instead of wrapping)
and TSPL `BLOCK` for wrapping/shrink-to-fit plus `TEXT` alignment anchoring — while EPL has no
alignment or wrap machinery, so centre/right-aligned or wrapped text is refused for EPL rather
than printed in the wrong place. Rectangles/ellipses rotated by 90°/270° swap width and height about
their centre, and diagonal lines use `^GD` (ZPL), `LS` (EPL) and `DIAGONAL` (TSPL). Aztec and
MaxiCode are native in ZPL, EPL and TSPL/TSPL2; TSPL additionally covers Code 11, Telepen, POSTNET,
Plessey, Industrial 2-of-5, Code 49 and EAN-14 via `BARCODE`, and GS1 DataMatrix via `DMATRIX`
with `~1` FNC1 separators. TSPL2 uses the same core syntax with the differences the TSPL/TSPL2
manual documents for TSPL2 firmware: Code 39 is `"39S"` (standard) while `"39"` is full ASCII
(so Code 39 Extended maps to `"39"`), and Codablock F has a native `CODABLOCK` command instead
of being refused as in TSPL. GS1 DataBar stays refused in both TSPL variants: the manual's `RSS`
command takes a composite payload whose plain-GTIN form is not documented well enough to emit
unverified. GS1-128 and SSCC-18 are rasterised in both TSPL variants: `BARCODE "EAN128"` would
encode the `(01)…` AI brackets literally and omit the FNC1 separators, and the documented native
`128M` path uses `!` control codes that collide with a literal `!` in the data. EPL keeps its native
`1E` (UCC/EAN-128) command: the AI brackets are dropped and, per the manual's
"Use ASCII 06 to delimit variable length fields", an ASCII 06 (0x06) byte follows each variable-length
AI that is followed by another. ZPL keeps its native `^BC` mode D with `>8` separators. Symbologies
with no native command in a language (for example the postal 4-state codes or Micro QR in ZPL) are
refused at print time (`printerLanguageGaps`) rather than silently encoded as another symbology.
Images, symbols, the shapes a language cannot draw (EPL ellipses and rounded rectangles, filled
ellipses in TSPL, polygons and other presets) and the TSPL/TSPL2 GS1-128/SSCC-18 barcodes above are
rasterised to 1-bit bitmaps (`^GFA` for ZPL, `GW` for EPL, `BITMAP` for TSPL/TSPL2) by the Node layer,
or on canvas for browser exports, so EPL/TSPL/TSPL2 jobs are binary streams
(`toEPL`/`toTSPL`/`toTSPL2` return byte-strings; the
async renderers and print paths return the exact bytes). Arbitrary-angle
rotation is likewise refused for printer output rather than approximated.

Copies: printer languages embed them (`^PQ`, `P`, `PRINT`) and a PDF has one page per record and copy,
so those jobs are sent once. A PNG holds one label, so a PNG batch is one image per record (file
output: `labels-1.png`, `labels-2.png`, …) and copies are requested from the spooler per image.
Native linear barcodes are sized like the designer draws them: the barcode is fitted inside its
object box with its aspect kept, so the module width (whole dots, never wider than the box) follows
the box width and the bar height follows the fitted drawing, centred in the box.
Media sensing follows `page.media` (like BarTender's driver Stock → Media type): `gap` (default;
gap height = `media.gap`, else the vertical sheet gap, else 3 mm) → TSPL `GAP`, EPL `Q h,gap`, ZPL
`^MNY`; `mark` → `BLINE` / `Q h,B…` / `^MNM`; `continuous` → `GAP 0,0` / `Q h,0` / `^MNN`; `printer`
sends nothing and keeps the printer's stored setting. Sending continuous for die-cut stock makes the
printer ignore the gaps, so each label drifts by the gap height into the next one.
Optional printer setup (`page.printer`, Design → Printing) is sent only when set (unset keeps the
printer's own setting, like BarTender's driver settings): TSPL `SET TEAR/PEEL/CUTTER/PARTIAL_CUTTER/
REPRINT ON|OFF`, `SPEED` (in/s) and `DENSITY` (darkness, clamped to 0–15); ZPL `~SD` darkness (00–30),
`^PR` speed (whole ips) and `^MM` media mode (T tear-off, P peel-off, C cutter/partial). EPL ignores it.
TSPL/TSPL2 jobs are CRLF-framed with a terminated final `PRINT` line (like TSC's own drivers emit):
line-oriented TSC firmware can silently ignore LF-only jobs — the spooler accepts them but nothing prints.

### QZ Tray (browser printing, via plugin)

QZ Tray printing is **not built into the core app**: it ships as the `openlabel.qz-tray`
plugin (see `fixtures/plugins/openlabel.qz-tray/`). Install it from the Plugins dialog (or
`openlabel plugin install`) and it adds a **QZ Tray** transport to the Print dialog
([qz.io](https://qz.io)): the label is rendered in the browser and sent to the local QZ Tray
app over `ws://localhost:8182` (or your configured host), which prints to printers attached to
the user's computer. Printer languages go out as raw `command/base64`; PDF/PNG go out as pixel
jobs scaled to the label size. The dialog can connect, list printers (with the system default),
print a test label, read live printer status, retry on a backup printer, spool each label
separately (ZPL/TSPL) and force raw output; form scale fields can also read a serial scale
through QZ. Because rendering happens in the browser, server `beforePrint`/`afterPrint`
automations and the document print password do not run on this path (the transport refuses
password-protected labels).

Silent printing needs signing (QZ prompts per call otherwise). In Print → QZ Tray →
*certificate & signing* you can paste a certificate PEM, fetch one from a URL, pick the
Flask-app/QZ **demo certificate + key** preset (the published demo pair — dev only), or download
the configured certificate as `digital-certificate.txt`. Signatures are SHA-512 with RSA by
default (SHA-256/SHA-1 selectable): either sign in the browser with a pasted private key (dev
only — stored in that browser) or have this plugin's server entry sign — set its `certificate`
and `privateKey` settings under Plugins → QZ Tray printing → Settings, then use sign mode
*Signing server* (defaults to `/api/plugins/openlabel.qz-tray/sign`, certificate at
`/api/plugins/openlabel.qz-tray/cert`). Both routes require the operator role, like the rest of
the plugin API; users without the `plugins` feature cannot use them. The private key is
write-only in the plugin settings store (0600) and never leaves the server. QZ Tray must trust
the certificate (its Site Manager / `override.crt`) for prompt-free printing. Per-browser QZ
settings from the former built-in integration carry over (`openlabel:qz` in localStorage; old
`/api/qz/*` URLs migrate to the plugin routes).

Reprints (`POST /api/reprints/:id`) are exact: they reuse the job's records (including fields computed
by `beforePrint`, which does not run again), its serial numbers and the time it was first printed for
`{$date}`/`{$now}`.

## Date formats

Tokens: `YYYY yyyy YY yy MMMM MMM MM M DD dd D d dddd ddd HH hh mm ss SSS A`. A run of letters is read
as tokens only when it decomposes entirely into them, so `Date: DD MMM YYYY` keeps the word "Date"
while `YYYYMMDD` is all tokens. `[text]` marks anything literal.

## Limits

A page dimension, an object dimension, and the whole sheet (all columns, rows, gaps and margins) may not
exceed **2000 mm**; `page.columns`/`page.rows` and a table's `columns`/`rows` are whole numbers from 1 to
200. A raster output is capped at **50 megapixels** (lower the dpi for very large media), and copies are
limited to **9999**. Larger requests are rejected so a label cannot rasterise to gigabytes. `margin` and
`gap` are optional (default 0). `id` must be a non-empty string and `name` a string. Malformed structure (non-array
`rules`/`templates`/`automations`/`form.fields`, a barcode without string `data`, an image without string
`src`, a template with a non-string `when`, a phrase whose text is not a string, …) is a validation error
(HTTP 400 / `valid: false`), never a server error. Form fields may carry a `default`; it satisfies
`required` and prefills the operator form. A required checkbox must be ticked.
