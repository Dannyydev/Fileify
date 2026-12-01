// Accès aux fichiers — UNIQUEMENT des vrais fichiers, jamais de simulation.
//
// Sources réelles, par ordre :
//  1. Dossier local choisi via File System Access API (navigateur) — voir localfs.js
//  2. Plugin natif Android TV (Capacitor) : SAF / SMB sur serveur local — window.FileifyNative
//     Cette 2e source est la SEULE façon d'accéder au serveur local : un navigateur ne peut
//     ni scanner le réseau local, ni lire smb://. Sur la TV (APK), le pont natif
//     fournira les vrais dossiers réseau.
// En web sans dossier choisi : liste vide (pas de films inventés).

import { isVideoFile, getExtension, CONTAINERS } from "./formats.js";
import { loadFolderHandle, listVideoFilesFromHandle, fileToBlobUrl, findFile, listAllFileNames } from "./localfs.js";
import { scanLibrary } from "./library.js";
import { readEmbeddedTitle, readEmbeddedInfo } from "./metadata.js";
import { matchSidecars, toVtt } from "./subtitles.js";
import { openPlayer, pickPlayableVariant, isAudioPlayable } from "./player.js";
import { openNativePlayer, nativePlaybackAvailable, markNativeEngineFailed } from "./native-player.js";
import { parseMedia } from "./media.js";
import { pickScreenVariant, needsDownscale } from "./screen-fit.js";
import { hasNativeTranscode, prepareVideo, cancelNativeJob } from "./transcode.js";
import { deviceState, refreshDisplayNative, canDecodeMedia } from "./device.js";
import { getCachedFileInfo, setCachedFileInfo } from "./cache.js";

export { isVideoFile };

// Référence partagée et mutée par refreshDisplayNative() : si la TV est 4K,
// maxHeight passe à 2160 dès que le natif répond — plus de downscale 1080p.
const device = deviceState;
refreshDisplayNative();
let fallbackFiles = null; // fichiers venus de <input webkitdirectory> (pas de handle)
const fallbackHandles = new Map(); // File object -> nom, pour lecture sans handle

export function setFallbackFiles(names) { fallbackFiles = names?.filter(isVideoFile) || null; }

/**
 * Scanne la médiathèque et la classe : Films / Séries / Catégories.
 * @returns {Promise<{movies:Array, categories:Array, series:Array}>}
 */
export async function scanMediaLibrary(folderPath) {
  if (typeof window !== "undefined" && window.FileifyNative?.scanLibrary) {
    return window.FileifyNative.scanLibrary(folderPath);
  }
  const handle = await loadFolderHandle();
  if (handle) return scanLibrary(handle);
  if (fallbackFiles) {
    return { movies: fallbackFiles.map((name) => ({ name, path: name })), categories: [], series: [] };
  }
  return { movies: [], categories: [], series: [] };
}

/**
 * Titre inscrit DANS le fichier (propriétés → Détails → Titre).
 * Sert de secours au matching TMDB quand le nom de fichier a été renommé.
 * @param {string} path nom ou chemin relatif
 * @returns {Promise<string|null>}
 */
export async function readFileTitle(path) {
  return (await readFileInfo(path)).title;
}

/**
 * Métadonnées internes du fichier : titre, durée et infos techniques.
 * La durée sert au matching TMDB ; width/height/audioCodec alimentent les
 * badges de qualité même quand le nom du fichier ne contient aucun tag.
 * @param {string} path nom ou chemin relatif
 * @returns {Promise<{title:string|null, durationSec:number|null, width:number|null, height:number|null, audioCodec:string|null, videoCodec:string|null}>}
 */
export async function readFileInfo(path) {
  try {
    if (typeof window !== "undefined" && window.FileifyNative?.readMetadata) {
      // Clé = chemin + taille + date. Un fichier inchangé ne repasse jamais
      // par ffprobe : une synchro complète ne coûte plus qu'un stat par film
      // au lieu d'une lecture d'en-tête sur SMB.
      let key = "";
      try {
        const st = await window.FileifyNative.stat?.({ path });
        if (st?.size) key = `${path}|${st.size}|${st.lastModified || 0}`;
      } catch {}
      const cached = key ? await getCachedFileInfo(key) : null;
      // Une fiche vide (aucune dimension, aucun codec) ne doit pas bloquer
      // un nouveau sondage : elle venait d'un ffprobe en échec, et la garder
      // laissait croire que le fichier n'a ni définition ni codec.
      const cachedUsable = !!cached && !!(cached.width || cached.height || cached.audioCodec || cached.videoCodec);
      if (cachedUsable) {
        return {
          title: cached.title ?? null,
          durationSec: cached.durationSec ?? null,
          width: cached.width ?? null,
          height: cached.height ?? null,
          audioCodec: cached.audioCodec ?? null,
          videoCodec: cached.videoCodec ?? null,
        };
      }
      const meta = await window.FileifyNative.readMetadata(path);
      const info = {
        title: meta?.title || null,
        durationSec: meta?.durationSec ?? meta?.duration ?? null,
        width: meta?.width ?? null,
        height: meta?.height ?? null,
        audioCodec: meta?.audioCodec || null,
        videoCodec: meta?.videoCodec || null,
      };
      if (key && (info.width || info.height || info.audioCodec || info.videoCodec)) {
        await setCachedFileInfo(key, info);
      }
      return info;
    }
    const handle = await loadFolderHandle();
    if (!handle) return { title: null, durationSec: null, width: null, height: null, audioCodec: null, videoCodec: null };
    const file = await findFile(handle, path);
    if (!file) return { title: null, durationSec: null, width: null, height: null, audioCodec: null, videoCodec: null };
    // Cache persistant : au lancement suivant, aucun octet n'est relu (la
    // taille et la date servent de clé, donc un fichier remplacé est relu).
    const key = `${path}|${file.size || 0}|${file.lastModified || 0}`;
    const cached = await getCachedFileInfo(key);
    if (cached) {
      return {
        title: cached.title ?? null,
        durationSec: cached.durationSec ?? null,
        width: cached.width ?? null,
        height: cached.height ?? null,
        audioCodec: cached.audioCodec ?? null,
        videoCodec: cached.videoCodec ?? null,
      };
    }
    const { title, durationSec } = await readEmbeddedInfo(file);
    const info = { title, durationSec, width: null, height: null, audioCodec: null, videoCodec: null };
    await setCachedFileInfo(key, info);
    return info;
  } catch {
    return { title: null, durationSec: null, width: null, height: null, audioCodec: null, videoCodec: null };
  }
}

/** @returns {Promise<string[]>} noms des VRAIS fichiers vidéo trouvés */
export async function listMovieFiles(folderPath) {
  // Natif (APK TV) : le plugin liste le vrai dossier réseau/local.
  if (typeof window !== "undefined" && window.FileifyNative?.listMovieFiles) {
    const files = await window.FileifyNative.listMovieFiles(folderPath);
    return (files || []).filter(isVideoFile);
  }
  // Web : dossier réel choisi par l'utilisateur.
  const handle = await loadFolderHandle();
  if (handle) return listVideoFilesFromHandle(handle);
  if (fallbackFiles) return fallbackFiles;
  return []; // aucun dossier choisi -> aucun film (pas de simulation)
}

/**
 * Lecture d'un film.
 * Natif (TV) : on essaie TOUJOURS le fichier tel quel d'abord (comme VLC).
 *   Seul un conteneur que la WebView ne demuxe pas (AVI, TS, MPG…) passe par
 *   un remux `-c copy` avant l'ouverture. Si le décodeur vidéo refuse
 *   réellement la piste, `recover()` réencode en H.264 depuis l'original et
 *   la lecture reprend à la même position. Aucune conversion préventive :
 *   ni pour un codec supposé. Seule exception : une source PLUS HAUTE que la
 *   dalle (4K sur un écran 1080p) n'est jamais lue telle quelle — on prend la
 *   variante 1080p du même film si elle existe, sinon on prépare un downscale.
 * Web : notre lecteur maison, avec bascule auto sur une piste audio décodable.
 */
export async function playMovie(item, { onProgress } = {}) {
  if (typeof window !== "undefined" && window.FileifyNative?.openMedia) {
    // Nouveau moteur (drapeau PLAYBACK_ENGINE = "native") : on ne prépare
    // RIEN. Pas de variante à choisir, pas de remux, pas d'extraction audio :
    // un seul lecteur ouvre le fichier tel quel et décode image + son. Le
    // downscale et les codecs non décodables seront traités par le moteur
    // (étape 3), pas par une conversion préalable.
    if (nativePlaybackAvailable()) {
      try {
        await openNativePlayer(item, item.file, {
          startMs: 0,
          // Le fichier s'est ouvert mais la lecture casse en route (codec
          // refusé, piste audio illisible) : plutôt qu'un écran noir, on
          // relance le film avec l'ancien moteur. Ce second essai ne repasse
          // pas par le natif — l'échec vient d'être mémorisé.
          onFatal: async ({ error }) => {
            markNativeEngineFailed(error);
            console.warn("[Fileify] Repli sur l'ancien moteur :", error);
            try { await playMovie(item, { onProgress }); } catch {}
          },
        });
        return;
      } catch (e) {
        // Ouverture refusée par le natif : même repli, immédiat. L'échec est
        // retenu pour cette version de l'application, donc l'écran suivant
        // repart directement sur l'ancien moteur, sans réessayer.
        markNativeEngineFailed(e?.message || String(e));
        console.warn("[Fileify] Moteur natif indisponible, repli sur l'ancien moteur :", e);
      }
    }
    // TV : c'est NOTRE lecteur (celui de l'app) qui lit. Le plugin sert le
    // fichier sur 127.0.0.1 (content:// et smb:// ne sont pas lisibles par
    // une WebView) et renvoie les pistes audio/sous-titres du fichier.
    //
    // 4K sur une dalle 1080p : inutile et coûteux. On lit d'abord la version
    // 1080p du même film si la bibliothèque en contient une (aucune
    // conversion) ; sinon la préparation réduit la source à la dalle.
    // Propriétés RÉELLES du fichier : le nom peut mentir (une release
    // « 1080p » contenant du 4K). Sans métadonnées, on ne décide rien — ni
    // variante, ni downscale, ni conversion.
    let fileMedia = item.media?.fromFile ? item.media : null;
    if (!fileMedia) {
      try {
        const info = await readFileInfo(item.file);
        if (info && (info.width || info.height || info.audioCodec || info.videoCodec)) {
          fileMedia = parseMedia(item.file, info);
        }
      } catch {}
    }
    const variant = pickScreenVariant({ ...item, media: fileMedia || {} }, device);
    const chosen = variant ? { ...item, file: variant.file, media: variant.media || {} } : item;
    const source = chosen.file;
    let path = source;
    // Réduire une source plus haute que la dalle n'a de sens que si le
    // décodeur ne sait pas la lire. Un 4K HEVC que la TV décode est lu tel
    // quel (le scaler réduit) : plus de réencodage de deux heures pour un
    // film qui passait très bien. Sans réponse du décodeur : ancienne règle.
    const chosenMedia = variant?.media || fileMedia || {};
    const decodable = await canDecodeMedia(chosenMedia);
    const srcH = Number(chosenMedia.height) || 0;
    const srcW = Number(chosenMedia.width) || 0;
    // Source 4K au sens large (2.39:1 → 3840×1600) : la hauteur seule ne
    // suffit pas à la reconnaître.
    const sourceHeavy = srcH >= 1400 || srcW >= 2500;
    // Codec que la TV ne décode pas : réencoder en pleine définition 4K est
    // absurde (décodage ET encodage logiciels, des heures, SIGSEGV observé
    // dans libavcodec sur le build x86). On sort au plus en 1080p — fluide,
    // et de toute façon plus fin qu'un appareil qui ne lit pas la source.
    const prepareHeight = decodable === false && sourceHeavy
      ? Math.min(1080, device.maxHeight)
      : device.maxHeight;
    const downscale = needsDownscale(srcH, device.maxHeight, decodable)
      || (decodable === false && sourceHeavy && srcH > prepareHeight);
    try {
      const ext = getExtension(source);
      // « À la VLC » : on ne prépare d'avance QUE ce que la WebView ne sait
      // pas demuxer (AVI, TS, MPG… : remux `-c copy` de quelques secondes) et
      // le downscale d'une source plus haute que la dalle. Un codec exotique
      // ou une piste DTS ne déclenchent plus de conversion avant la lecture :
      // le lecteur essaie, et n'adapte qu'en cas d'échec réel (`recover`).
      if (hasNativeTranscode() && (downscale || !CONTAINERS.direct.includes(ext))) {
        // Garde-fou : une préparation qui n'avance plus (FFmpeg bloqué sur le
        // proxy local, codec exotique) ne doit pas laisser un « Préparation…
        // 0 % » éternel. Passé 20 s sans le moindre progrès, on l'abandonne et
        // on tente la lecture directe : le lecteur n'adapte qu'en cas d'échec
        // réel (`recover`).
        let lastTick = Date.now();
        let stalled = false;
        const watch = setInterval(() => {
          if (Date.now() - lastTick < 20000) return;
          stalled = true;
          try { cancelNativeJob(); } catch { /* déjà terminée */ }
        }, 2000);
        try {
          const r = await prepareVideo(path, {
            targetHeight: prepareHeight,
            downscale,
            onProgress: (p) => { lastTick = Date.now(); onProgress?.(p); },
          });
          if (r?.path && r.mode !== "direct") path = r.path;
        } catch (e) {
          if (!stalled) throw e;
          console.warn("[Fileify] Préparation bloquée, lecture directe :", e?.message || e);
        } finally {
          clearInterval(watch);
        }
      }
    } catch (e) {
      // Annulée par l'utilisateur (Retour) : surtout pas de repli sur une
      // lecture directe du 4K, qui ouvrait le lecteur après l'annulation.
      if (/annul/i.test(e?.message || "")) throw e;
      console.warn("[Fileify] Préparation native impossible, lecture directe :", e);
    }
    const media = await window.FileifyNative.openMedia(path);
    // Repli automatique (une seule fois) : la lecture directe a échoué —
    // aucune image, codec refusé. On réencode alors DEPUIS L'ORIGINAL et le
    // lecteur reprend à la position courante. C'est la seule conversion
    // lancée pendant la lecture, et elle n'a lieu que si elle est nécessaire.
    // 4K au sens large (2.39:1 → 3840×1600, hauteur < 2000) : on regarde
    // aussi la hauteur ≥ 1440p et la largeur ≥ 2500 px.
    const hMax = Math.max(srcH, Number(fileMedia?.height) || 0, Number(media.height) || 0);
    const wMax = Math.max(srcW, Number(fileMedia?.width) || 0, Number(media.width) || 0);
    const heavy = sourceHeavy || hMax >= 1400 || wMax >= 2500;
    const recover = async ({ onProgress } = {}) => {
      if (!hasNativeTranscode()) return null;
      // Repli : le décodeur a refusé la source. Un 4K réencodé en 4K coûte
      // un décodage ET un encodage logiciels (des heures, et un SIGSEGV
      // observé dans libavcodec sur build x86) : on sort au plus en 1080p,
      // ce qui reste fluide et suffisant pour un appareil qui ne décode pas
      // la source. Une TV qui décode le 4K n'appelle jamais recover().
      const target = heavy ? Math.min(1080, device.maxHeight) : device.maxHeight;
      const r = await prepareVideo(source, {
        targetHeight: target,
        downscale: heavy,
        force: true,
        onProgress: (p) => {
          console.info(`[Fileify] Adaptation ${Math.round(p * 100)} %`);
          onProgress?.(p);
        },
      });
      if (!r?.path) return null;
      const next = await window.FileifyNative.openMedia(r.path);
      return { url: next.url, path: r.path, tracks: next.tracks || {} };
    };
    // Un 4K est signalé au lecteur : en cas d'échec, il ne doit PAS lancer
    // un réencodage complet (des heures) qui monopolisait la TV.
    await openPlayer(chosen, media.url, { native: true, path, tracks: media.tracks || {} }, [], { recover, heavy });
    return;
  }
  // Navigation web : on vérifie que l'audio du fichier est décodable ici,
  // sinon on prend une autre version du même film (ex. 1080p AAC).
  const chosen = pickPlayableVariant(item, device);
  const handle = await loadFolderHandle();
  const url = handle ? await fileToBlobUrl(handle, chosen.file) : null;
  if (!url) {
    alert("Aucun fichier réel à lire — choisissez d'abord un dossier sur cet appareil, ou lancez l'APK sur la TV pour le serveur local.");
    return;
  }
  const file = handle ? await findFile(handle, chosen.file) : null;
  // Sous-titres posés à côté du film (.srt/.vtt portant le même nom) — contenu lu ici.
  const sidecars = [];
  try {
    const names = matchSidecars(await listAllFileNames(handle), chosen.file);
    for (const n of names.slice(0, 6)) {
      const f = await findFile(handle, n);
      if (f) sidecars.push({ label: n.replace(/\.[^.]+$/, ""), vtt: await toVtt(f) });
    }
  } catch {}
  await openPlayer(chosen, url, file, sidecars);
}
