#!/usr/bin/env bash
# Embarque ffmpeg.wasm (conversion audio dans le navigateur) DANS le projet.
#
# Pourquoi : l'APK / la TV peut être hors-ligne, et un CDN tiers ne doit pas
# être une dépendance runtime. Les fichiers sont téléchargés une fois, au
# build, dans app/vendor/ffmpeg/ (non versionnés : ~30 Mo, voir .gitignore).
# audio-rescue.js les charge ensuite en local, sans réseau.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
DEST="$ROOT/app/vendor/ffmpeg"
FF="https://unpkg.com/@ffmpeg/ffmpeg@0.12.10/dist/esm"
CORE="https://unpkg.com/@ffmpeg/core@0.12.6/dist/esm"

mkdir -p "$DEST"
for f in index.js classes.js const.js errors.js utils.js worker.js; do
  curl -fsSL --retry 3 -o "$DEST/$f" "$FF/$f"
  echo "  $f"
done
for f in ffmpeg-core.js ffmpeg-core.wasm; do
  curl -fsSL --retry 3 -o "$DEST/$f" "$CORE/$f"
  echo "  $f"
done

if [ ! -s "$DEST/ffmpeg-core.wasm" ]; then
  echo "ERREUR : ffmpeg-core.wasm vide — build interrompu." >&2
  exit 1
fi
echo "FFmpeg embarqué : $DEST"
