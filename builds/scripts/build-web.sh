#!/usr/bin/env bash
# Copie statique de app/ vers builds/web (hébergement web / test TV navigateur).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"

# FFmpeg embarqué (wasm) : indispensable hors-ligne, aucun CDN au runtime.
bash "$ROOT/builds/scripts/vendor-ffmpeg.sh"

rm -rf "$ROOT/builds/web"
mkdir -p "$ROOT/builds/web"
cp -r "$ROOT/app/index.html" "$ROOT/app/css" "$ROOT/app/js" "$ROOT/builds/web/"
cp -r "$ROOT/app/vendor" "$ROOT/builds/web/vendor"
echo "Web prêt : builds/web"
