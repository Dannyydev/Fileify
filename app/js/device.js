import { audioKey, hdrKey } from "./formats.js";

// Détection de l'appareil : résolution d'écran + sortie audio.
// En web, on lit window.screen. En natif (Capacitor), le plugin pourra
// fournir la vraie résolution TV / le décodeur max via
// window.FileifyNative.getDisplayInfo() — même interface, rien à changer ici.

export function resolutionLabel(height) {
  if (height >= 4320) return "8K";
  if (height >= 3240) return "6K";
  if (height >= 2160) return "4K";
  if (height >= 1440) return "1440p";
  if (height >= 1080) return "1080p";
  if (height >= 720) return "720p";
  if (height >= 480) return "480p";
  return "SD";
}

/** Hauteurs de panneaux courantes, de la plus petite à la plus grande. */
const PANEL_HEIGHTS = [480, 576, 720, 1080, 1440, 2160, 3240, 4320];

/**
 * Taille physique du panneau (fonction pure, testable).
 *
 * `screen.height` est en pixels CSS. Avec un DPR de 2 (WebView Android TV,
 * écrans HiDPI), une TV 4K annonce 1080 : la lire telle quelle ferait croire
 * à un écran 1080p et on transcoderait la 4K en 1080p. On multiplie donc par
 * le DPR, et on garde la plus grande mesure entre écran et fenêtre pour ne
 * jamais sous-estimer.
 *
 * La hauteur retenue est arrondie **au-dessus** au format standard le plus
 * proche (un écran mesuré à 1050 reste un 1080p) : on préfère laisser passer
 * une source un peu plus grande que la brider inutilement.
 *
 * @returns {{width,height,maxHeight,label,dpr,isTV,native:boolean,supports4K:boolean}}
 */
export function computeDisplay({ native = null, screenW, screenH, innerW, innerH, dpr = 1, isTV = false }) {
  if (native?.height) {
    const w = Math.round(native.width || 0);
    const h = Math.round(native.height);
    // Petit côté : 3840×2160 -> 2160 (4K), 1080×2400 -> 1080 (1080p).
    const short = w > 0 ? Math.min(w, h) : h;
    const long = w > 0 ? Math.max(w, h) : h;
    return { width: long, height: short, maxHeight: short,
      label: resolutionLabel(short), dpr: native.dpr || dpr, isTV: true, native: true, supports4K: short >= 2160 };
  }
  const ratio = dpr > 0 ? dpr : 1;
  const measuredW = Math.max((screenW || 0) * ratio, screenW || 0, innerW || 0);
  const measuredH = Math.max((screenH || 0) * ratio, screenH || 0, innerH || 0);
  const short = measuredW > 0 && measuredH > 0 ? Math.min(measuredW, measuredH) : Math.max(measuredW, measuredH);
  const long = Math.max(measuredW, measuredH);
  const height = short > 0 ? Math.round(short) : 1080;
  // Arrondi vers le haut : 2160 -> 2160, 1050 -> 1080, 1440 -> 1440.
  const maxHeight = PANEL_HEIGHTS.find((p) => p >= height) || height;
  return { width: Math.round(long), height, maxHeight,
    label: resolutionLabel(height), dpr: ratio, isTV: !!isTV, native: false, supports4K: height >= 2160 };
}

/** Mesure CSS (web / repli avant l'arrivée du natif). */
export function detectDisplay() {
  const ua = (typeof navigator !== "undefined" && navigator.userAgent) || "";
  const s = (typeof window !== "undefined" && window.screen) || {};
  return computeDisplay({
    native: null,
    screenW: s.width, screenH: s.height,
    innerW: window?.innerWidth, innerH: window?.innerHeight,
    dpr: (typeof window !== "undefined" && window.devicePixelRatio) || 1,
    isTV: /TV|Android TV|SmartTV/i.test(ua),
  });
}

/**
 * État partagé de l'appareil, MUTÉ en place par refreshDisplayNative() :
 * tous les modules qui ont importé cette référence voient la vraie
 * résolution dès qu'elle arrive. (Avant : `const device = detectDisplay()`
 * au chargement du module, figé sur la mesure CSS 1080p — le pont Capacitor
 * s'installe jusqu'à ~10 s après, et tout restait en 1080p.)
 */
export const deviceState = detectDisplay();

/**
 * Remplace la mesure CSS par la résolution réelle du panneau (natif).
 * Le pont peut arriver jusqu'à ~10 s après le chargement du module :
 * on attend qu'il soit prêt, puis on lit getDisplayInfo().
 */
export async function refreshDisplayNative() {
  if (typeof window === "undefined") return deviceState;
  for (let i = 0; i < 30 && !window.FileifyNative?.getDisplayInfo; i++) {
    await new Promise((r) => setTimeout(r, 500));
  }
  try {
    const native = await window.FileifyNative?.getDisplayInfo?.();
    if (native?.height) {
      Object.assign(deviceState, computeDisplay({ native }));
    }
  } catch {
    // Pont absent ou erreur : on garde la mesure CSS.
  }
  return deviceState;
}

/**
 * Audio : AUCUN réglage utilisateur. On utilise ce que la TV propose.
 *
 * Principe : on lit de l'appareil ce qu'il sait décoder / recevoir
 * (natif : AudioManager + MediaCodecList + Dolby passthrough). La meilleure
 * piste du fichier est transmise telle quelle (passthrough) :
 *  - TV configurée en Dolby Atmos  → la piste Atmos sort en Atmos.
 *  - TV en Dolby Audio              → la piste Dolby sort en Dolby.
 *  - TV en stéréo                   → la TV fait le downmix en stéréo.
 * On ne bloque jamais une piste « trop riche » : c'est la TV qui décode.
 *
 * En web (démo), impossible de détecter la sortie audio de la TV :
 * on reste en mode auto/passthrough, l'utilisateur n'a rien à régler.
 * @returns {{mode:"auto", passthrough:true, preferred:string[], label:string}}
 */
export function detectAudioCapabilities() {
  // Cette fonction reste synchrone (appelée par media.js au chargement) :
  // getAudioCapabilities() est asynchrone et est lu séparément par
  // refreshAudioCapabilities(). On ne prétend donc pas connaître la sortie ici.
  const preferred = ["Dolby Atmos", "Dolby TrueHD", "DTS:X", "DTS-HD MA", "Dolby Digital Plus", "DTS", "Dolby Digital", "AAC", "FLAC"];
  return {
    mode: "auto",
    passthrough: true,
    preferred,
    label: "auto",
    supportsAtmos: false,
    supportsDolby: true,
  };
}
// Compat : ancien nom utilisé par media.js
export function audioCapabilities() { return detectAudioCapabilities(); }

/**
 * Capacités HDR + audio RÉELLES de la TV — pour ne badger que ce qu'on sait lire.
 * Natif : window.FileifyNative.getCapabilities() -> {hdr:["Dolby Vision","HDR10"], audio:["Dolby Atmos"]}
 * Web : impossible de détecter HDR/Atmos de façon fiable -> on ne filtre pas
 * (null = tout afficher), sauf la résolution déjà gérée par detectDisplay().
 * @returns {{hdr:string[]|null, audio:string[]|null, native:boolean}}
 */
export function detectCapabilities() {
  // Valeurs sûres avant la réponse native : on n'annonce jamais un format
  // comme supporté, et on ne filtre rien (null = badge affiché).
  return { hdr: null, audio: null, native: false, audioChannels: 2, stereo: true };
}

/**
 * HDR réellement supporté par la dalle (natif). Audio : null = pas de
 * filtrage (la TV fait le décodage/downmix), pour ne jamais masquer une piste
 * qui serait finalement lisible.
 * @returns {Promise<{hdr:string[]|null, audio:null, native:true}|null>}
 */
export async function refreshNativeCapabilities() {
  if (typeof window === "undefined") return null;
  try {
    const native = await window.FileifyNative?.getCapabilities?.();
    if (!native) return null;
    return {
      hdr: Array.isArray(native.hdr) ? native.hdr : null,
      audio: null,
      native: true,
    };
  } catch {
    return null;
  }
}

/**
 * Canaux de sortie détectés par le plugin natif (HDMI/ARC, optique, TV).
 * Le pont Capacitor arrive après le premier rendu : on rafraîchit donc les
 * badges dès que la réponse est disponible.
 * @returns {Promise<{channels:number, stereo:boolean, label:string, codecs:string[]|null, output:string, hdmi:boolean}|null>}
 */
export async function refreshAudioCapabilities() {
  try {
    const native = await window.FileifyNative?.getAudioCapabilities?.();
    if (!native) return null;
    const channels = Math.max(2, Number(native.channels) || 2);
    // Le lecteur s'en sert pour garder le 5.1 quand la sortie le permet.
    deviceState.audioChannels = channels;
    // Codecs réellement décodables + sortie physique : l'adaptation en
    // arrière-plan ne convertit une piste que si elle n'est ni décodable ni
    // transmissible en passthrough. null = inconnu, donc on ne convertit pas.
    deviceState.audioCodecs = Array.isArray(native.codecs) && native.codecs.length
      ? native.codecs.map(String)
      : null;
    deviceState.audioOutput = String(native.output || "unknown");
    deviceState.hdmi = native.hdmi === true;
    return {
      channels,
      stereo: native.stereo ?? channels <= 2,
      label: native.label || (channels <= 2 ? "Stéréo" : "Surround"),
      codecs: Array.isArray(native.codecs) ? native.codecs.map(String) : null,
      // Sortie réelle (hdmi/arc/earc/usb/bluetooth/speaker) : une TV reliée à
      // un ampli peut transmettre DTS/TrueHD en passthrough sans décodeur.
      output: String(native.output || "unknown"),
      hdmi: native.hdmi === true,
    };
  } catch {
    return null;
  }
}

/**
 * Décodeurs vidéo réellement présents (h264, hevc, vp9, av1, mpeg2…).
 *  null = inconnu (ne jamais réencoder au hasard).
 * @returns {Promise<string[]|null>}
 */
export async function refreshVideoCapabilities() {
  try {
    const native = await window.FileifyNative?.getVideoCapabilities?.();
    if (!native) return null;
    deviceState.videoCodecs = Array.isArray(native.codecs) && native.codecs.length
      ? native.codecs.map(String)
      : null;
    return deviceState.videoCodecs;
  } catch {
    return null;
  }
}

const decodeKeyOf = (m) =>
  `${String(m?.videoCodec || "").toLowerCase()}|${Number(m?.width) || 0}x${Number(m?.height) || 0}`;

/**
 * Le décodeur vidéo lit-il ce codec à CETTE définition ?
 *
 * MediaCodecInfo.VideoCapabilities répond précisément (largeur, hauteur,
 * cadence) — c'est la seule source fiable : un codec « présent » ne dit pas
 * qu'il accepte du 4K. Sert à ne plus réencoder un 4K que la TV décode.
 * @returns {Promise<boolean|null>} null = inconnu (ne rien décider)
 */
const WEBVIEW_CODEC_TYPES = {
  h264: 'video/mp4; codecs="avc1.640028"',
  hevc: 'video/mp4; codecs="hvc1.1.6.L93.B0"',
  av1: 'video/mp4; codecs="av01.0.08M.08"',
  vp9: 'video/webm; codecs="vp9"',
  vp8: 'video/webm; codecs="vp8"',
};

/**
 * Ce codec est-il réellement lisible par la WebView ?
 *
 * MediaCodecList ne répond que pour le système : un décodeur HEVC logiciel
 * (c2.android.hevc.decoder des émulateurs) la fait répondre « supporté »,
 * puis Chromium échoue une minute plus tard avec
 * DEMUXER_ERROR_NO_SUPPORTED_STREAMS. `canPlayType` interroge le vrai
 * pipeline média de la WebView, seule réponse qui compte ici.
 * @returns {boolean|null} null = type inconnu, ne rien décider
 */
function webviewCanPlay(codec) {
  const type = WEBVIEW_CODEC_TYPES[codec];
  if (!type) return null;
  try {
    const probe = document.createElement("video");
    return probe.canPlayType(type) !== "";
  } catch {
    return null;
  }
}

export async function canDecodeMedia(media) {
  const codec = String(media?.videoCodec || "").toLowerCase();
  const width = Number(media?.width) || 0;
  const height = Number(media?.height) || 0;
  if (!codec || !height) return null;
  const cache = deviceState.decodeCache || (deviceState.decodeCache = {});
  const key = decodeKeyOf(media);
  if (key in cache) return cache[key];
  try {
    const native = await window.FileifyNative?.canDecodeVideo?.({ codec, width, height });
    if (!native || native.known !== true || typeof native.supported !== "boolean") {
      cache[key] = null;
      return null;
    }
    // isHardwareAccelerated() est la seule réponse fiable pour savoir si la
    // TV décode. canPlayType ne sert QUE de garde-fou quand le système n'a
    // qu'un décodeur logiciel (émulateur) : sur une TV qui expose un vrai
    // décodeur, un canPlayType muet ne doit jamais déclencher un réencodage
    // complet d'un film pourtant lisible.
    const webview = native.hardware === true ? null : webviewCanPlay(codec);
    const supported = native.supported && webview !== false;
    cache[key] = supported;
    return supported;
  } catch {
    return null;
  }
}

/**
 * Remplit le cache pour la bibliothèque affichée (quelques questions, une
 * seule fois par définition) : le plan d'adaptation et la lecture n'ont plus
 * à attendre le natif.
 */
export async function primeDecodeCache(items) {
  if (!window.FileifyNative?.canDecodeVideo) return;
  const seen = new Set();
  const jobs = [];
  for (const it of items || []) {
    const m = it?.media;
    if (!m?.fromFile || !m?.videoCodec || !Number(m.height)) continue;
    const key = decodeKeyOf(m);
    if (seen.has(key)) continue;
    seen.add(key);
    jobs.push(m);
    if (jobs.length >= 24) break;
  }
  // 4 à la fois, et jamais pendant une séance : ces questions passent par le
  // pont natif, la même file que l'ouverture du lecteur. Partir 24 requêtes
  // d'un coup juste avant un appui sur Lecture retardait playerOpen.
  let next = 0;
  const playerBusy = () => typeof document !== "undefined"
    && document.body.classList.contains("player-open");
  const worker = async () => {
    while (next < jobs.length) {
      if (playerBusy()) return;
      await canDecodeMedia(jobs[next++]);
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
}

/** Vrai si le tag HDR est supporté (ou si on ne sait pas -> on l'affiche). */
export function supportsHdr(tag, caps) {
  if (!caps?.hdr) return true;
  const k = hdrKey(tag);
  return caps.hdr.some((c) => hdrKey(c) === k);
}
/** Vrai si la piste audio est supportée (ou inconnue -> affichée). */
export function supportsAudio(tag, caps) {
  if (!caps?.audio) return true;
  const k = audioKey(tag);
  return caps.audio.some((c) => audioKey(c) === k);
}
