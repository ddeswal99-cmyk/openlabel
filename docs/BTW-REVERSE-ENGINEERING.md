# Reverse engineering the BarTender `.btw` format

Goal: let people move existing BarTender label designs into an open tool without
BarTender. All findings here come from public sources plus direct inspection of
publicly distributed sample `.btw` files:

- [barmaid](https://github.com/EliasOenal/barmaid) — public-domain C tool (primary reference)
- [BtwExtractor](https://github.com/narfa0215/BtwExtractor) — MIT Java port
- Sample documents from the Seagull `bartender-cloud-api` repo and the
  `jeffreybulanadi/BarTender-SDK-Samples` repo (kept in `fixtures/btw/`)

## Container layout

A modern `.btw` file (BarTender 8, 9 and 2022 were tested) is **not** an OLE/CFB file.
It is a plain concatenation:

```
[ ASCII header                        ]  begins "\r\nBar Tender Format File\r\n"
[ uint32 LE length ][ preview PNG     ]  4" rendered preview of the label
[ uint32 LE length ][ mask PNG        ]  silhouette of the used area
[ optional marker  ][ container       ]  serialized label objects
```

The **header** is Latin-1 text followed by a small binary block and UTF-16 strings.
It carries `Edition`, `Version`, `Build Number`, `Format Version` and, in newer
releases, an XML `<Metadata>` block (`TemplateSize`, `Printer`, `Title`, …).

The **container** is either stored raw or zlib-compressed:

| Marker | Meaning |
|---|---|
| *(none)* | raw container, starts with `FF FE FF 09 "BarTender"` |
| `00 01` | zlib stream follows (older heuristic used by barmaid) |
| `01` + `78 9c/da/01` | zlib stream follows (BarTender 2022) |

The stream is zlib-wrapped (2-byte header, Adler-32 trailer); the reader also accepts raw
deflate. A damaged tail keeps whatever inflated before it. Inflation stops with an error
past 64 MB (`MAX_CONTAINER_BYTES`), so a crafted file cannot exhaust memory.

After inflation the container is a BER/ASN.1-like serialized object tree. Strings
inside use a self-describing length prefix:

```
FF FE FF <len:uint8>            UTF-16LE string, up to 255 chars
FF FE FF FF <len:uint16 LE>     UTF-16LE string, up to 65535 chars
```

## Improvement over barmaid: PNG-anchor parsing

barmaid finds the end of the header by scanning for the first `FF FE FF 00`
(empty string) marker after the magic. That fails on several real files: in
BarTender 8/9 SDK samples the header itself contains UTF-16 strings, so the first
`FF FE FF 00` occurs *inside the header*, and barmaid then mis-reads the PNG
lengths (producing a bogus `0xFFFFFFFF`).

OpenLabel instead anchors on the PNG signature `89 50 4E 47 0D 0A 1A 0A`:

1. the first PNG signature is the preview; its length is the 4 LE bytes before it;
2. the next PNG signature after the preview's `IEND` is the mask;
3. the container starts after the mask, once zero padding is skipped.

This parses **every** fixture in `fixtures/btw/` (v8, v9 and v2022) and is covered
by `packages/btw/test/btw.test.ts`.

The **physical label size** is recovered from the mask's black bounding box and an
assumed preview DPI (default 150), or exactly from the header's `TemplateSize`
(e.g. `4" x 4"`). The PNG `pHYs` chunk is not reliable — BarTender writes a fixed
96 dpi value regardless of the actual render scale.

## What we can and cannot recover

| Data | Recoverable? |
|---|---|
| Preview image (full visual fidelity) | ✅ exact |
| Label size | ✅ good (metadata or bbox) |
| Object names & counts (`Bar Code 1`, `Text 1`, `Box 1`, …) | ✅ |
| Text / barcode data strings | ✅ |
| Barcode symbology per object | ⚠️ heuristic |
| Exact object geometry | ❌ not decoded |
| Data source bindings | ⚠️ partial |

The importer therefore keeps the original preview as a **locked background** and
adds recovered objects in a hidden **`recovered` layer** that the user can enable
and reposition. Fidelity is marked `approximate` in the document metadata.

## BTXML

BarTender's `.btxml` files are **print scripts** (XMLScript 2.0), not documents.
OpenLabel parses them for `Format`, `NamedSubString` values, `<RecordSet>` rows and
`<PrintSetup>` so an existing automation can be re-pointed at OpenLabel.

## Legal

This is a clean-room, interoperability effort. It does not include any BarTender
binaries, code, fonts or UI assets. Names are used only to describe the format.
