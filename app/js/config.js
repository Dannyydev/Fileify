
export const APP_VERSION = "1.1.10";

export const TMDB_TOKEN = "75ccb729ba683172a1ff6822ee810a3f";

export const GITHUB_REPO = "https://github.com/Dannyydev/Fileify";

// Moteur de lecture (APK) :
//   "native" — un seul lecteur Media3 (image + son, une seule horloge)
//   "legacy" — image par la WebView + second lecteur audio recollés en JS
// Le natif est le moteur par défaut : c'est lui qu'utilise une installation
// neuve, sans réglage. L'ancien moteur reste accessible sans reconstruire
// l'APK, depuis la console de la TV :
//   localStorage.setItem("fileify.playback.engine", "legacy")  → ancien moteur
//   localStorage.removeItem("fileify.playback.engine")         → retour au défaut
const ENGINE_KEY = "fileify.playback.engine";
const NATIVE_FAILED_KEY = "fileify.playback.nativeFailed";

function readPlaybackEngine() {
  try {
    const v = localStorage.getItem(ENGINE_KEY);
    if (v === "native" || v === "legacy") return v;
    // Repli automatique enregistré après un échec du décodeur natif : il ne
    // vaut que pour la version qui l'a subi — une mise à jour retente le
    // natif, au cas où le correctif soit arrivé entre-temps.
    const failed = JSON.parse(localStorage.getItem(NATIVE_FAILED_KEY) || "null");
    if (failed?.version === APP_VERSION) return "legacy";
  } catch {}
  return "native";
}
export const PLAYBACK_ENGINE = readPlaybackEngine();

// ------------------------------------------------------------
// Ci-dessous : réglages PAR APPAREIL (dossier choisi, sortie audio).
// Stockés en localStorage, jamais dans le code.
const KEY = "fileify.config.v2";

export function loadConfig() {
  try { return JSON.parse(localStorage.getItem(KEY)) || null; }
  catch { return null; }
}
export function saveConfig(cfg) {
  localStorage.setItem(KEY, JSON.stringify(cfg));
}
export function clearConfig() { localStorage.removeItem(KEY); }
