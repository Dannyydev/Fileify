#!/usr/bin/env bash
# Émulateur Android TV pour les tests Fileify.
#
# La TV physique n'est plus utilisée pour les vérifications : tout passe par
# cet émulateur (et par `npm test` pour les modules purs). Le script ne
# s'adresse QU'À l'émulateur (`emulator-5554`) et n'ouvre jamais de session
# vers une TV du réseau.
#
#   builds/scripts/emulator-tv.sh start      # crée l'AVD si besoin, démarre
#   builds/scripts/emulator-tv.sh stop       # éteint l'émulateur
#   builds/scripts/emulator-tv.sh build      # APK qa avec les ABI x86
#   builds/scripts/emulator-tv.sh install    # installe et lance l'app
#   builds/scripts/emulator-tv.sh cdp        # forward DevTools + PID
#   builds/scripts/emulator-tv.sh shot [f]   # capture d'écran PNG
#   builds/scripts/emulator-tv.sh status
#
# Caractéristiques reproduites de la TV TCL (Android 12, 4K) :
#   - Android TV Google TV, image x86 (API 31 = Android 12 si installée,
#     sinon API 33) ;
#   - dalle 3840×2160 mais interface rendue en 1920×1080 à 320 dpi (dpr 2),
#     exactement comme la TCL : la vidéo profite du 4K, l'UI reste en 1080p ;
#   - 4 cœurs, 2 Go de RAM (profil conservé), réseau NAT (NAS joignable en TCP) ;
#   - télécommande D-pad (keyevent 19/20/21/22/23/4).
#
# Limites assumées : pas de passthrough AC3/DTS (aucun décodeur AC3 dans
# l'image), WebView d'émulateur plus récente que celle de la TV. Une dalle
# virtuelle 4K ne procure pas de décodeur matériel 4K/HEVC : relever fps/drop
# et charge avant de conclure sur la fluidité TCL. Les chemins Dolby/DTS sont
# validés par les journaux `FileifyExo`, pas par l'écoute/passthrough.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
PORT="${FILEIFY_EMU_PORT:-5554}"
DEV="emulator-$PORT"

find_sdk() {
  if [ -n "${ANDROID_SDK_ROOT:-}" ]; then echo "$ANDROID_SDK_ROOT"; return; fi
  if [ -n "${ANDROID_HOME:-}" ]; then echo "$ANDROID_HOME"; return; fi
  local candidates=(
    "/c/Users/${USERNAME:-$USER}/AppData/Local/Android/Sdk"
    "$HOME/AppData/Local/Android/Sdk"
    "$HOME/Android/Sdk"
  )
  local c
  for c in "${candidates[@]}"; do
    if [ -d "$c/emulator" ]; then echo "$c"; return; fi
  done
  echo "SDK Android introuvable (définir ANDROID_SDK_ROOT)" >&2
  exit 1
}

SDK="$(find_sdk)"
ADB="$SDK/platform-tools/adb.exe"
EMU="$SDK/emulator/emulator.exe"
SDKMANAGER="$SDK/cmdline-tools/latest/bin/sdkmanager.bat"
AVDMANAGER="$SDK/cmdline-tools/latest/bin/avdmanager.bat"
LOG="$ROOT/.temp/emulator.log"
APK="$ROOT/app/android/app/build/outputs/apk/qa/app-qa.apk"
APP_ID="com.fileify.tv.test"

# API 31 = Android 12, comme la TV ; on retombe sur 33 si l'image manque.
pick_image() {
  if [ -d "$SDK/system-images/android-31/google-tv/x86" ]; then
    echo "system-images;android-31;google-tv;x86"
  else
    echo "system-images;android-33;google-tv;x86"
  fi
}

default_avd() {
  case "$(pick_image)" in
    *android-31*) echo "fileify_tv_a12" ;;
    *) echo "fileify_tv" ;;
  esac
}

AVD="${FILEIFY_AVD:-$(default_avd)}"

A() { "$ADB" -s "$DEV" "$@"; }

configure_4k_avd() {
  local cfg="$HOME/.android/avd/$AVD.avd/config.ini"
  [ -f "$cfg" ] || { echo "Configuration AVD absente : $cfg" >&2; exit 1; }
  # Remplace les lignes existantes et élimine les doublons pour que la dalle
  # reste 4K après redémarrage de l'émulateur (wm size seul est temporaire).
  awk '!index($0, "hw.lcd.width =") && !index($0, "hw.lcd.height =") && !index($0, "hw.lcd.density =")' "$cfg" > "$cfg.tmp"
  mv "$cfg.tmp" "$cfg"
  printf 'hw.lcd.width = 3840\nhw.lcd.height = 2160\nhw.lcd.density = 320\n' >> "$cfg"
}

ensure_avd() {
  if "$EMU" -list-avds | tr -d '\r' | grep -qx "$AVD"; then return; fi
  local image; image="$(pick_image)"
  if [ ! -d "$SDK/system-images/android-31/google-tv/x86" ] && [ ! -d "$SDK/system-images/android-33/google-tv/x86" ]; then
    echo "Installation de l'image TV : $image"
    printf 'y\ny\ny\ny\n' | "$SDKMANAGER" "$image"
  fi
  echo "Création de l'AVD $AVD ($image)"
  printf 'no\n' | "$AVDMANAGER" create avd -n "$AVD" -k "$image" -d tv_1080p --force
  local cfg="$HOME/.android/avd/$AVD.avd/config.ini"
  {
    echo "hw.lcd.width = 3840"
    echo "hw.lcd.height = 2160"
    echo "hw.lcd.density = 320"
    echo "hw.ramSize = 2048M"
    echo "hw.cpu.ncore = 4"
    echo "hw.gpu.enabled = yes"
    echo "hw.gpu.mode = host"
    echo "hw.keyboard = yes"
  } >> "$cfg"
}

booted() { [ "$(A shell getprop sys.boot_completed 2>/dev/null | tr -d '\r')" = "1" ]; }

start() {
  ensure_avd
  configure_4k_avd
  if "$ADB" devices | tr -d '\r' | grep -q "^$DEV[[:space:]]*device"; then
    # Le changement logiciel immédiat évite de redémarrer l'AVD et conserve
    # données, autorisations et connexion NAS de la session en cours.
    A shell wm size 1920x1080 >/dev/null
    A shell wm density 320 >/dev/null
    echo "$DEV déjà démarré (dalle 4K, interface 1920×1080 à 320 dpi)"
    return
  fi
  mkdir -p "$ROOT/.temp"
  echo "Démarrage de $AVD (log : $LOG)"
  nohup "$EMU" -avd "$AVD" -port "$PORT" -gpu host -no-boot-anim \
    -no-snapshot-save -netdelay none -netspeed full > "$LOG" 2>&1 &
  local i
  for i in $(seq 1 36); do
    if booted; then
      # Dalle 4K, interface 1080p : la TV TCL rend son UI en 1080p puis
      # l'agrandit, seules les vidéos utilisent la définition 4K.
      A shell wm size 1920x1080 >/dev/null
      A shell wm density 320 >/dev/null
      A shell settings put global window_animation_scale 0 >/dev/null 2>&1 || true
      A shell settings put global transition_animation_scale 0 >/dev/null 2>&1 || true
      A shell settings put global animator_duration_scale 0 >/dev/null 2>&1 || true
      A shell svc power stayon true >/dev/null 2>&1 || true
      echo "Émulateur prêt : $DEV (Android $(A shell getprop ro.build.version.release | tr -d '\r'), $(A shell wm size | tr -d '\r'), $(A shell wm density | tr -d '\r'))"
      return
    fi
    sleep 5
  done
  echo "L'émulateur n'a pas fini de démarrer — voir $LOG" >&2
  exit 1
}

stop() {
  A emu kill >/dev/null 2>&1 || true
  echo "Émulateur arrêté"
}

build() {
  local app="$ROOT/app"
  rm -rf "$app/www" && mkdir -p "$app/www"
  cp "$app/index.html" "$app/www/"
  cp -r "$app/css" "$app/js" "$app/vendor" "$app/www/"
  ( cd "$app" && npx cap sync android >/dev/null )
  ( cd "$app/android" && JAVA_HOME="${JAVA_HOME:-C:/Program Files/Java/jdk-17}" ./gradlew assembleQa -PemulatorAbi )
  echo "APK : $APK"
}

install_app() {
  [ -f "$APK" ] || build
  A install -r "$APK"
  # Sur un AVD neuf, la demande de permission stockage bloque le scan de la
  # bibliothèque (aucune boîte de dialogue focus sur TV) : on l'accorde d'office
  # sur la variante de test.
  A shell pm grant "$APP_ID" android.permission.READ_EXTERNAL_STORAGE >/dev/null 2>&1 || true
  A shell pm grant "$APP_ID" android.permission.READ_MEDIA_VIDEO >/dev/null 2>&1 || true
  A shell pm grant "$APP_ID" android.permission.READ_MEDIA_AUDIO >/dev/null 2>&1 || true
  A shell am force-stop "$APP_ID"
  A shell am start -n "$APP_ID/com.fileify.tv.MainActivity" >/dev/null
  echo "Application lancée sur $DEV"
}

cdp() {
  local pid; pid="$(A shell pidof "$APP_ID" | tr -d '\r')"
  [ -n "$pid" ] || { echo "L'application n'est pas lancée" >&2; exit 1; }
  "$ADB" -s "$DEV" forward tcp:9222 "localabstract:webview_devtools_remote_$pid" >/dev/null
  echo "DevTools : http://127.0.0.1:9222 (PID $pid)"
}

shot() {
  local out="${1:-$ROOT/.temp/emulator.png}"
  mkdir -p "$(dirname "$out")"
  A exec-out screencap -p > "$out"
  echo "$out"
}

status() {
  "$ADB" devices | tr -d '\r' | grep "^$DEV" || echo "$DEV non démarré"
  booted && A shell "getprop ro.build.version.release; wm size; wm density" || true
}

case "${1:-}" in
  start) start ;;
  stop) stop ;;
  build) build ;;
  install) install_app ;;
  cdp) cdp ;;
  shot) shift; shot "${1:-}" ;;
  status) status ;;
  *) sed -n '1,30p' "$0"; exit 1 ;;
esac
