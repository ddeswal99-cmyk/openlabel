# QZ Tray printing plugin

Prints from the browser through the local [QZ Tray](https://qz.io/download) app —
USB/system printers attached to the user's computer become available in the Print
dialog, and serial scales can be read through QZ in browsers without Web Serial.

## Install

```bash
openlabel plugin install openlabel.qz-tray.olplugin   # zip the folder contents
openlabel plugin enable openlabel.qz-tray
openlabel serve
```

(or install the zip from the designer's Plugins dialog.)

## Signing (optional but recommended)

Silent, prompt-free printing needs QZ Tray to trust your site's certificate:

1. Generate a certificate pair (https://qz.io/docs/generate-certificate) — or use the
   QZ demo certificate from the Print dialog's QZ panel for a first test.
2. In the designer's **Plugins → QZ Tray printing → Settings**, paste the public
   certificate PEM into `certificate` and the private key PEM into `privateKey`
   (write-only secret, stored 0600, never displayed again).
3. In the Print dialog's QZ panel choose signing mode **Signing server** — it uses this
   plugin's `/api/plugins/openlabel.qz-tray/sign` (and `/cert` when the certificate
   source is set to Fetch URL there). Install the certificate into QZ Tray
   (Site Manager / `override.crt`) and allow the site once.

Without signing configured, QZ Tray prompts on every print/connect — that works too.

Upgrading from the built-in integration? If the server was started with
`OPENLABEL_QZ_CERTIFICATE_PATH` / `OPENLABEL_QZ_PRIVATE_KEY_PATH`, the plugin falls back to
those files when its settings are empty, so existing setups keep signing until you move the
PEM contents into the plugin settings.

## Notes

- `web.mjs` registers the `qz` print transport (browser only; inert on server/CLI).
  `server.mjs` serves `/cert` and `/sign` for operator-role callers.
- Per-browser QZ settings (host, certificate mode, backup printer, spool/force-raw)
  live in the Print dialog's QZ panel and in localStorage (`openlabel:qz`), exactly as
  with the former built-in integration; pre-plugin `/api/qz/*` URLs migrate automatically.
- `qz-tray.js` is the QZ Industries connector library v2.3.0 (LGPL-2.1-only), bundled
  so the plugin works offline. QZ printing happens in the browser: server print
  automations and document print passwords do not run on that path (by design — the
  transport refuses password-protected labels).
