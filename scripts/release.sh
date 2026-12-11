#!/usr/bin/env bash
# Build the distributable release bundles:
#   release/openlabel-v<VERSION>-linux-x64.tar.gz
#   release/openlabel-v<VERSION>-windows-x64.zip
#   release/SHA256SUMS.txt
# Each bundle is a folder with the single-file binary, the web UI (`web/`),
# LICENSE and RUN.txt. Requires Bun (for --compile) plus tar and zip.
set -euo pipefail
cd "$(dirname "$0")/.."

VERSION="$(node -p "require('./package.json').version")"
TAG="v${VERSION}"
command -v bun >/dev/null || { echo "bun not found: install Bun to build the single-file binaries" >&2; exit 1; }
command -v zip >/dev/null || { echo "zip not found" >&2; exit 1; }

echo "== building packages and web UI =="
npm run build
npm run build:web

# Bun cross-compilation embeds the platform resvg addon for the *target*, so the
# Windows addon must be present in node_modules when compiling for Windows.
# npm refuses to install wrong-platform packages (EBADPLATFORM), so fetch the
# tarball directly and unpack it into node_modules (gitignored).
RESVG_VERSION="$(node -p "require('./node_modules/@resvg/resvg-js/package.json').version")"
WIN_ADDON="node_modules/@resvg/resvg-js-win32-x64-msvc"
# Check for the addon file itself, not just the directory: a previously failed
# fetch can leave an empty directory behind, which would compile a Windows
# binary whose PNG/PDF rendering fails at runtime.
if [ ! -f "$WIN_ADDON/resvgjs.win32-x64-msvc.node" ]; then
  echo "== fetching @resvg/resvg-js-win32-x64-msvc@${RESVG_VERSION} for the Windows build =="
  PACK_DIR="$(mktemp -d)"
  (cd "$PACK_DIR" && npm pack "@resvg/resvg-js-win32-x64-msvc@${RESVG_VERSION}" >/dev/null)
  mkdir -p "$WIN_ADDON"
  tar -xzf "$PACK_DIR"/*.tgz -C "$WIN_ADDON" --strip-components=1
  rm -rf "$PACK_DIR"
fi
[ -f "$WIN_ADDON/resvgjs.win32-x64-msvc.node" ] || { echo "Windows resvg addon missing after fetch" >&2; exit 1; }

STAGE="release/stage"
LINUX_DIR="openlabel-${TAG}-linux-x64"
WIN_DIR="openlabel-${TAG}-windows-x64"
rm -rf "$STAGE"
mkdir -p "$STAGE/$LINUX_DIR" "$STAGE/$WIN_DIR"

echo "== compiling Linux x64 binary =="
bun build packages/cli/dist/index.js --compile --minify \
  --target=bun-linux-x64 --outfile "$STAGE/$LINUX_DIR/openlabel"

echo "== compiling Windows x64 binary =="
bun build packages/cli/dist/index.js --compile --minify \
  --target=bun-windows-x64 --outfile "$STAGE/$WIN_DIR/openlabel.exe"

for dir in "$STAGE/$LINUX_DIR" "$STAGE/$WIN_DIR"; do
  cp -r packages/web/dist "$dir/web"
  cp LICENSE "$dir/LICENSE"
done

cat > "$STAGE/$LINUX_DIR/RUN.txt" <<EOF
OpenLabel ${TAG} — Linux x86_64

  ./openlabel serve      # designer + REST API at http://127.0.0.1:3000
  ./openlabel desktop    # designer in an app window (uses installed Chrome/Edge/Chromium)
  ./openlabel --help     # all commands

Keep the web/ folder next to the binary. The first \`serve\` prints a temporary
admin password; see README.md in the repository (docs/USERS.md) for accounts.
EOF

cat > "$STAGE/$WIN_DIR/RUN.txt" <<EOF
OpenLabel ${TAG} — Windows x86_64

  openlabel.exe serve      # designer + REST API at http://127.0.0.1:3000
  openlabel.exe desktop    # designer in an app window (uses installed Chrome/Edge/Chromium)
  openlabel.exe --help     # all commands

Keep the web/ folder next to the exe. The binaries are not code-signed, so
Windows SmartScreen may warn on first run (More info -> Run anyway).
The first \`serve\` prints a temporary admin password; see README.md in the
repository (docs/USERS.md) for accounts.
EOF

echo "== packing archives =="
rm -f "release/${LINUX_DIR}.tar.gz" "release/${WIN_DIR}.zip"
tar -czf "release/${LINUX_DIR}.tar.gz" -C "$STAGE" "$LINUX_DIR"
(cd "$STAGE" && zip -qr "../${WIN_DIR}.zip" "$WIN_DIR")
rm -rf "$STAGE"

(cd release && sha256sum "${LINUX_DIR}.tar.gz" "${WIN_DIR}.zip" > SHA256SUMS.txt)

echo "== done =="
ls -lh "release/${LINUX_DIR}.tar.gz" "release/${WIN_DIR}.zip" release/SHA256SUMS.txt
cat release/SHA256SUMS.txt
