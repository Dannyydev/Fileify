// Moteur de lecture natif (APK) : un seul ExoPlayer Media3 décode l'image ET
// le son du même fichier.
//
// Il remplace, quand PLAYBACK_ENGINE vaut "native", la chaîne historique :
// image par la WebView, son par un second lecteur, recollage en JS toutes les
// 250 ms. Ici il n'y a plus deux horloges : le renderer audio de Media3 est
// l'horloge, l'image est calée dessus.
//
// Ce module ne dessine rien : Media3 affiche sa surface et ses contrôles
// télécommande au-dessus de la WebView. Il pilote le lecteur et relit son
// état (position, résolution réellement décodée, pistes).
//
// Repli : si le décodeur refuse le fichier (ouverture impossible, erreur en
// cours de lecture), on mémorise l'échec pour cette version de l'application
// et `storage.js` relance le film avec l'ancien moteur. L'utilisateur garde
// une image et du son au lieu d'un écran noir.

import { APP_VERSION, PLAYBACK_ENGINE } from "./config.js";
import { adaptationBusy, cancelNativeJob } from "./transcode.js";

/** Clé écrite après un échec : « ce moteur ne marche pas sur cet appareil ». */
const NATIVE_FAILED_KEY = "fileify.playback.nativeFailed";

let pollTimer = null;
let lastSignal = "";
let onFatal = null;
let fatalHandled = false;
// Échec constaté pendant cette session : on ne retente pas le natif avant le
// prochain démarrage de l'application.
let sessionFailed = false;

export function nativePlaybackAvailable() {
  return !sessionFailed
    && PLAYBACK_ENGINE === "native"
    && typeof window !== "undefined"
    && typeof window.FileifyNative?.playerOpen === "function";
}

/**
 * Retient qu'un fichier a fait échouer le moteur natif sur cet appareil.
 * L'échec est lié à la version : après une mise à jour, le natif est retenté.
 * @param {string} reason code d'erreur Media3 (ERROR_CODE_DECODER_INIT_FAILED…)
 */
export function markNativeEngineFailed(reason) {
  sessionFailed = true;
  try {
    localStorage.setItem(NATIVE_FAILED_KEY, JSON.stringify({
      version: APP_VERSION,
      reason: String(reason || "").slice(0, 200),
      at: Date.now(),
    }));
  } catch {}
}

/** Une lecture native réussie efface la trace d'un échec précédent. */
function clearNativeFailure() {
  try { localStorage.removeItem(NATIVE_FAILED_KEY); } catch {}
}

/**
 * Ouvre un film dans le lecteur natif. Aucune préparation, aucune extraction
 * audio, aucun cache : le fichier est lu à la source.
 * @param {object} item élément de bibliothèque (titre affiché)
 * @param {string} path chemin natif (SMB, content://, fichier, URL DLNA)
 * @param {object} [options]
 * @param {number} [options.startMs] position de départ
 * @param {number} [options.audioIndex] piste audio voulue
 * @param {(info: {error: string, positionMs: number}) => void} [options.onFatal]
 *        appelé UNE fois si la lecture native casse ; le lecteur est déjà fermé
 */
export async function openNativePlayer(item, path, { startMs = 0, audioIndex = 0, onFatal: fatal } = {}) {
  const bridge = window.FileifyNative;
  if (typeof bridge?.playerOpen !== "function") {
    throw new Error("Lecteur natif indisponible sur cet appareil.");
  }
  closeNativePlayer();
  // Regarder un film passe avant la préparation de bibliothèque : une
  // conversion 4K→1080p en cours occupe ~1 Go sur les 1,8 Go de la TV et fait
  // attendre le décodeur (première image en 9–11 s). On l'annule AVANT
  // d'ouvrir, sans attendre : la session meurt en moins d'une seconde (le flux
  // SMB de FFmpeg est fermé par le plugin) et la première image arrive en
  // 2,4 s mesurées, même si la mémoire n'est pas encore rendue à l'instant T.
  // Le marqueur `player-open` est posé avant, pour que la file ne relance pas
  // la tâche ; elle reprend le film interrompu à la fermeture de la séance.
  const yielding = adaptationBusy();
  if (yielding) {
    document.body.classList.add("player-open");
    cancelNativeJob();
  }
  fatalHandled = false;
  onFatal = typeof fatal === "function" ? fatal : null;
  const result = await bridge.playerOpen({
    path,
    startPositionMs: Math.max(0, Math.round(Number(startMs) || 0)),
    audioIndex: Math.max(0, Math.round(Number(audioIndex) || 0)),
    volume: 1,
    // Titre de la barre haute du lecteur (habillage de l'ancien lecteur).
    title: item?.title || "",
  });
  if (result?.error) {
    if (yielding) document.body.classList.remove("player-open");
    throw new Error(result.error);
  }
  clearNativeFailure();
  // Même repère que l'ancien lecteur : pendant un film, la pastille de
  // préparation et les toasts se cachent (CSS `body.player-open`).
  document.body.classList.add("player-open");
  // La touche Retour de la télécommande est traitée par app.js : il appelle
  // cette fonction avant tout autre traitement.
  window.fileifyClosePlayer = closeNativePlayer;
  pollTimer = setInterval(pollState, 1000);
  return true;
}

/** Suit l'état pour les journaux et détecte une erreur ou une fermeture. */
async function pollState() {
  try {
    const st = await window.FileifyNative?.playerGetState?.();
    if (!st) return;
    if (st.error) {
      await fail(st.error, st.positionMs);
      return;
    }
    const signal = [
      st.open ? "open" : "closed",
      st.playing ? "play" : "pause",
      `${st.decodedWidth || 0}x${st.decodedHeight || 0}`,
    ].join("|");
    if (signal !== lastSignal) {
      lastSignal = signal;
      const size = st.decodedWidth ? `${st.decodedWidth}×${st.decodedHeight}` : "—";
      console.info(`[Fileify] Lecteur natif : ${st.playing ? "lecture" : "pause"} · décodé ${size}`
        + (st.audioTracks ? ` · ${st.audioTracks} piste(s) audio` : ""));
    }
    if (!st.open) closeNativePlayer();
  } catch {
    // Pont natif momentanément absent : la prochaine sonde réessaiera.
  }
}

/** Erreur fatale : on ferme et on prévient le propriétaire du lecteur. */
async function fail(error, positionMs) {
  if (fatalHandled) return;
  fatalHandled = true;
  const cb = onFatal;
  console.warn(`[Fileify] Lecteur natif en échec (${error}) — repli sur l'ancien moteur.`);
  closeNativePlayer();
  if (!cb) return;
  try {
    await cb({ error: String(error), positionMs: Math.max(0, Math.round(Number(positionMs) || 0)) });
  } catch {}
}

export function closeNativePlayer() {
  document.body.classList.remove("player-open");
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = null;
  lastSignal = "";
  onFatal = null;
  if (window.fileifyClosePlayer === closeNativePlayer) delete window.fileifyClosePlayer;
  try { window.FileifyNative?.playerClose?.(); } catch {}
}
