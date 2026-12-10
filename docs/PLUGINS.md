# Plugins (in development)

OpenLabel is gaining a plugin system; see ADR-010/ADR-011 in `ADR.md` for the design and the
phased plan in the project knowledge. Status: **Phase 0** — manifest format and validator, plus
the server route dispatcher. Plugins cannot be installed yet.

## Manifest (`plugin.json`)

Validated by `@openlabel/plugin-api` (`validateManifest`). Editors can autocomplete it with
`"$schema": "./node_modules/@openlabel/plugin-api/plugin.schema.json"`.

```jsonc
{
  "id": "acme.seal",                       // publisher.name
  "version": "1.0.0",
  "displayName": "Acme Seal",
  "engines": { "openlabel": ">=0.3.0 <1.0.0" },
  "apiVersion": 1,
  "main": { "core": "dist/core.js", "web": "dist/web.js" },
  "activationEvents": ["onObjectType:seal"],
  "permissions": ["document.read"],
  "dependencies": { "acme.gs1-pack": "^2.0.0", "acme.extra?": ">=1" },
  "configuration": { "properties": { "color": { "type": "string", "default": "#000" } } },
  "contributes": {
    "objectTypes": [{ "id": "seal", "print": { "zpl": "native", "tspl": "bitmap" } }],
    "tools": [{ "id": "seal", "title": "Seal", "key": "s" }]
  }
}
```

Rules enforced today: ids are `publisher.name`; every path stays inside the plugin folder;
`engines.openlabel` must be a real range (not `*`); code contributions need the matching
`main` entry; contribution ids are local (the host qualifies them as `<pluginId>:<id>`);
secrets are server-side only; object types state per printer language whether they print
`native`, as a `bitmap`, or `refuse` — a language that isn't listed refuses, so nothing is
ever silently left off a label.
