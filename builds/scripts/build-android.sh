#!/usr/bin/env bash
# Génère (si besoin) le projet Android dans builds/android puis construit l'APK.
# Prérequis : Node 20, JDK 17, Android SDK. Secrets de signature via env (CI).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT/app"

npm install --no-audit --no-fund

# FFmpeg embarqué (wasm) : copié dans app/vendor/ffmpeg/ pour le code web.
bash "$ROOT/builds/scripts/vendor-ffmpeg.sh"

# Plugin natif FFmpeg (AAR embarqué dans l'APK) : installé depuis le dépôt.
# Chemin relatif à app/ : sous Git Bash, un `file:/g/...` absolu est relu par
# npm comme `G:\g\...`, qui n'existe pas.
npm install --no-audit --no-fund "file:../builds/native/fileify-ffmpeg"

# Copie web servie par la WebView. Capacitor exige un dossier web réel :
# webDir = "www" (et non ".", qui fait échouer `cap add android`).
WWW="$ROOT/app/www"
rm -rf "$WWW"
mkdir -p "$WWW"
cp "$ROOT/app/index.html" "$WWW/"
cp -r "$ROOT/app/css" "$ROOT/app/js" "$ROOT/app/vendor" "$WWW/"

# Le projet natif vit dans app/android : Capacitor y écrit des chemins
# relatifs (capacitor.settings.gradle) qui ne survivent pas à un déplacement.
if [ ! -d "$ROOT/app/android" ]; then
  cd "$ROOT/app"
  npx cap add android
fi

cd "$ROOT/app"
npx cap sync android

# minSdk 24 : imposé par l'AAR FFmpegKit (transportable sur toutes les TV).
sed -i 's/minSdkVersion = 22/minSdkVersion = 24/' "$ROOT/app/android/variables.gradle"

cd "$ROOT/app/android"
# Git sur Windows ne conserve pas le bit exécutable : sans ça la CI échoue.
chmod +x ./gradlew 2>/dev/null || true
./gradlew assembleRelease

# Cibler la variante release : `outputs/apk/` contient aussi d'anciens APK
# debug/qa, et `head -1` pouvait copier l'un d'eux à la place du build du jour.
APK="$(find app/build/outputs/apk/release -name '*.apk' | head -1)"
OUT="$ROOT/builds/fileify-${GITHUB_REF_NAME:-dev}.apk"
cp "$APK" "$OUT"
echo "APK prêt : $OUT"
# Signature : app/android/app/build.gradle lit
# builds/keystore/keystore.properties (jamais versionné). En CI, la clé vient
# des secrets KEYSTORE_* — sans elle, l'APK reste signé en debug et n'est PAS
# publié (voir .github/workflows/build-apk.yml).
