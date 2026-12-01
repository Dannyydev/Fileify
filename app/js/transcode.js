// Transcodage : NATIF d'abord (FFmpeg embarqué dans l'APK), wasm en repli.
//
// Sur la TV (APK), le plugin FileifyFfmpeg (builds/native/fileify-ffmpeg)
// embarque FFmpeg en AAR : conversion audio (Dolby/DTS -> AAC stéréo) et
// downscale vidéo 4K -> 1080p, sans aucun téléchargement.
// Dans le navigateur, seul le rescue audio wasm est possible (embarqué dans
// app/vendor/ffmpeg/) ; le downscale vidéo y est volontairement absent
// (ré-encodage trop lent en mémoire wasm) — le navigateur affiche en échelle.

import { rescueAudioToStereo, canRescue } from "./audio-rescue.js";

/** Plugin natif Capacitor (présent dans l'APK, absent du navigateur). */
export function nativeFfmpeg() {
  if (typeof window !== "undefined" && window.Capacitor?.Plugins?.FileifyFfmpeg) {
    return window.Capacitor.Plugins.FileifyFfmpeg;
  }
  if (typeof window !== "undefined" && window.FileifyNative?.transcodeFile) {
    return window.FileifyNative;
  }
  return null;
}

export const hasNativeTranscode = () => !!nativeFfmpeg();

/**
 * Interroge la progression d'une transcodage native (0..1).
 * Sur le navigateur (wasm), la progression passe par le callback onProgress.
 */
async function pollProgress(plugin, onProgress) {
  if (!onProgress || typeof plugin.getProgress !== "function") return;
  const timer = setInterval(async () => {
    try {
      const info = await plugin.getProgress();
      // info.phase = "upload" pendant la copie vers le .temp du serveur.
      if (typeof info?.progress === "number") onProgress(info.progress, info);
    } catch {}
  }, 500);
  return () => clearInterval(timer);
}

/**
 * Conversion audio (Dolby/DTS -> AAC stéréo, vidéo copiée).
 * Natif : inputPath (fichier sur l'appareil). Web : File (retourne une blob URL).
 * @returns {Promise<{url?: string, path?: string, uri?: string, native: boolean}>}
 */
export async function transcodeAudio(input, { onProgress } = {}) {
  const plugin = nativeFfmpeg();
  if (plugin && typeof input === "string") {
    const stop = await pollProgress(plugin, onProgress);
    try {
      const r = await plugin.transcodeAudio({ inputPath: input });
      return { path: r.path, uri: r.uri, native: true };
    } finally {
      stop?.();
    }
  }
  if (input && typeof input !== "string") {
    if (!canRescue(input)) throw new Error("Fichier trop volumineux pour la conversion dans le navigateur — utilisez l'APK sur la TV.");
    const url = await rescueAudioToStereo(input, { onProgress });
    return { url, native: false };
  }
  throw new Error("Conversion audio impossible : aucun transcodeur disponible.");
}

/**
 * Extrait une piste audio seule en AAC/M4A (natif) — beaucoup plus rapide
 * et léger qu'un remux qui recopie toute la vidéo.
 * @returns {Promise<{url: string, native: true}>}
 */
export async function extractAudioOnly(input, audioIndex = 0, { onProgress, durationSec = 0, channels = 2, background = false } = {}) {
  const plugin = nativeFfmpeg();
  if (!plugin || typeof input !== "string") {
    throw new Error("Extraction audio native indisponible.");
  }
  const stop = await pollProgress(plugin, onProgress);
  try {
    // La durée connue du lecteur sert de repli si FFprobe n'arrive pas à lire
    // celle du conteneur (SMB/DLNA) : la barre ne reste plus bloquée à 0 %.
    const durationMs = Math.max(0, Math.round((Number(durationSec) || 0) * 1000));
    // channels = 0 : on garde le 5.1/7.1 d'origine (sortie surround) ; 2 :
    // downmix stéréo, seul format garanti sur une TV à haut-parleurs.
    // background = conversion lancée par l'adaptation : le plugin peut la
    // ranger dans le dossier .temp du serveur SMB au lieu de la TV.
    const r = await plugin.extractAudio({ path: input, audioIndex, durationMs, channels, background });
    if (!r?.url) throw new Error("Piste audio indisponible.");
    return { url: r.url, native: true };
  } finally {
    stop?.();
  }
}

/**
 * Prépare un fichier pour la WebView de la TV — NATIF uniquement.
 *
 * Le plugin sonde le fichier et choisit le minimum nécessaire :
 *  - mode "direct"  : rien à faire, le fichier est déjà lisible ;
 *  - mode "remux"   : conteneur inconnu (AVI, MPG, VOB…) → MKV en `-c copy`,
 *                     aucune perte, quelques secondes ;
 *  - mode "encode"  : codec vidéo que la TV ne décode pas (MPEG-2, VC-1,
 *                     DivX…) ou source plus grande que l'écran → H.264.
 * L'audio est toujours copié : c'est le lecteur qui décide de l'extraire en
 * AAC si la TV ne le décode pas.
 * Le résultat est mis en cache (7 jours / 6 Go), donc une deuxième lecture
 * ne réencode rien.
 * @param {boolean} downscale true = réduire une source plus haute que
 *   `targetHeight` (4K sur une dalle 1080p). Faux = la résolution n'est jamais
 *   un motif d'encodage.
 * @returns {Promise<{path:string, uri:string, url:string, mode:string, cached:boolean, native:true}|null>}
 */
export async function prepareVideo(inputPath, { targetHeight = 1080, force = false, downscale = false, background = false, onProgress } = {}) {
  const plugin = nativeFfmpeg();
  if (!plugin || typeof inputPath !== "string") return null;
  const stop = await pollProgress(plugin, onProgress);
  try {
    // background = adaptation de bibliothèque : le résultat peut être publié
    // dans `.temp` sur le serveur SMB. La lecture à la demande reste locale
    // (aucune attente d'upload avant de démarrer le film).
    const r = await plugin.transcodeVideo({ inputPath, targetHeight, force, downscale, background });
    if (!r?.path) return null;
    return {
      path: r.path,
      uri: r.uri,
      url: r.url,
      mode: r.mode || (r.path === inputPath ? "direct" : "encode"),
      cached: !!r.cached,
      native: true,
    };
  } finally {
    stop?.();
  }
}

/** Ancien nom conservé : préparation + downscale (remux ou réencodage). */
export const transcodeVideoDownscale = (inputPath, targetHeight = 1080, opts = {}) =>
  prepareVideo(inputPath, { ...opts, targetHeight });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Nombre de files d'adaptation en cours (0 ou 1 : le plugin n'a qu'une
 * session FFmpeg). Sert au lecteur pour annuler une conversion avant même
 * d'ouvrir sa surface. */
let activeQueues = 0;
export const adaptationBusy = () => activeQueues > 0;

/**
 * Exécute les tâches d'adaptation UNE PAR UNE (le plugin natif n'a qu'une
 * session FFmpeg suivie à la fois) et sans jamais bloquer l'interface.
 *
 * La file CÈDE à la lecture, y compris au milieu d'une tâche : décoder du 4K
 * 10 bits et l'encoder en 1080p dans le processus de l'application occupe
 * ~1 Go sur les 1,8 Go de la TV. Ce n'est pas le débit du partage SMB qui
 * retardait la première image (10 s), c'est cette pression mémoire : le
 * décodeur du lecteur n'avait plus de place pour s'initialiser. Dès qu'un
 * film s'ouvre, la conversion en cours est donc annulée et la tâche est
 * reprise après la séance (FFmpeg ne sait pas reprendre, elle repart du début).
 *
 * @param {Array} jobs tâches de optimize.js
 * @param {{onStart?:Function,onProgress?:Function,onDone?:Function,onYield?:Function,
 *          cancelled?:()=>boolean,shouldPause?:()=>boolean,shouldYield?:()=>boolean}} hooks
 * @returns {Promise<{done:number, failed:number}>}
 */
export async function runAdaptationJobs(jobs, {
  onStart, onProgress, onDone, onYield, cancelled, shouldPause, shouldYield,
} = {}) {
  const result = { done: 0, failed: 0 };
  const list = Array.isArray(jobs) ? jobs : [];
  /** Attend la fermeture du lecteur ; faux si l'utilisateur annule la file. */
  const waitForPlayback = async () => {
    while (shouldPause?.()) {
      if (cancelled?.()) return false;
      await sleep(1000);
    }
    return !cancelled?.();
  };
  activeQueues += 1;
  try {
    for (let i = 0; i < list.length; i++) {
      if (!(await waitForPlayback())) break;
      const job = list[i];
      onStart?.(job, i, list.length);
      // Un film peut s'ouvrir au milieu d'une tâche de plusieurs heures : on
      // surveille PENDANT le travail, pas seulement entre deux tâches.
      let yielded = false;
      const watch = typeof shouldYield === "function"
        ? setInterval(() => {
          if (yielded || !shouldYield()) return;
          yielded = true;
          cancelNativeJob();
        }, 1000)
        : null;
      let prepared = null; // chemin de la copie préparée (audit + suppression)
      try {
        if (job.kind === "audio") {
          await extractAudioOnly(job.path, 0, {
            channels: job.channels,
            background: true,
            onProgress,
          });
        } else {
          // Une tâche vidéo peut aussi porter l'extraction audio : la piste est
          // alors lue depuis le fichier PRÉPARÉ, celui que le lecteur ouvrira
          // (le cache audio est indexé par chemin). La barre avance donc en
          // deux temps : préparation 0→50 %, piste audio 50→100 %.
          const twoSteps = !!job.audio;
          const r = await prepareVideo(job.path, {
            targetHeight: job.targetHeight,
            force: job.force,
            downscale: job.downscale,
            background: true,
            onProgress: (p) => onProgress?.(twoSteps ? Math.min(1, p) * 0.5 : p),
          });
          if (!r) throw new Error("Préparation vidéo indisponible.");
          prepared = r;
          if (twoSteps) {
            await extractAudioOnly(r.path || job.path, 0, {
              channels: job.audio.channels,
              background: true,
              onProgress: (p) => onProgress?.(0.5 + Math.min(1, p) * 0.5),
            });
          }
        }
        result.done += 1;
        onDone?.(job, null, i, list.length, prepared);
      } catch (e) {
        // Cédée à la lecture : ni un échec, ni une tâche perdue — elle repasse
        // à la même place une fois le film terminé. `shouldYield()` est relu
        // ici : le lecteur annule parfois la tâche AVANT d'avoir posé son
        // marqueur `player-open`, et la tâche était alors comptée comme un échec.
        if ((yielded || shouldYield?.()) && !cancelled?.()) {
          onYield?.(job, i, list.length);
          i -= 1;
          continue;
        }
        // Une annulation coupe la session FFmpeg : ce n'est pas un échec.
        if (cancelled?.()) break;
        result.failed += 1;
        onDone?.(job, e, i, list.length);
      } finally {
        if (watch) clearInterval(watch);
      }
    }
  } finally {
    activeQueues = Math.max(0, activeQueues - 1);
  }
  return result;
}

/** Annule la conversion native en cours (bouton « Annuler »). */
export function cancelNativeJob() {
  try { nativeFfmpeg()?.cancel?.(); } catch { /* déjà terminée */ }
}


