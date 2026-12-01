// Adaptation de la bibliothèque aux capacités réelles de la TV.
//
// Appelé après une synchronisation : on compare chaque film aux décodeurs
// déclarés (vidéo + audio), à la taille de la dalle et au mode passthrough
// HDMI, puis on construit la liste MINIMALE des conversions utiles :
//  - remux  : conteneur que la WebView ne demuxe pas (AVI, TS, MPG…) mais
//             codec lisible → MKV `-c copy`, sans perte, quelques secondes ;
//  - encode : codec vidéo dont on a la PREUVE qu'aucun décodeur n'existe
//             → H.264 (audio copié) ;
//  - downscale : source plus haute que la dalle (4K sur un écran 1080p) et
//             aucune version adaptée dans la bibliothèque → H.264 à la
//             hauteur de l'écran. Sans écart de définition, la taille ne
//             déclenche rien ;
//  - audio  : piste que la TV ne décode pas ET qui ne peut pas partir en
//             passthrough HDMI/ARC → piste AAC seule (la vidéo reste intacte).
//
// Rien n'est converti « au cas où » : si la liste des décodeurs est inconnue,
// si l'utilisateur a choisi la lecture directe, ou si la sortie est HDMI et
// que le codec est transmissible, aucune tâche audio n'est créée.
//
// Module volontairement sans DOM ni import du lecteur : il est testable seul.

import {
  getExtension, videoKey, audioKey,
  audioKeyAccepts, PASSTHROUGH_AUDIO, CONTAINERS,
} from "./formats.js";
import { pickScreenVariant, supportsSize } from "./screen-fit.js";

const isKnownList = (list) => Array.isArray(list) && list.length > 0;
const isHdmiOutput = (device) =>
  device?.hdmi === true || ["hdmi", "arc", "earc"].includes(String(device?.audioOutput || ""));

/**
 * Tâches nécessaires pour UN film.
 * @param {object} item film de la bibliothèque (file/path, media, title…)
 * @param {{maxHeight:number, videoCodecs:string[]|null, audioCodecs:string[]|null,
 *          audioChannels:number, audioOutput?:string, hdmi?:boolean,
 *          directAudio?:boolean}} device
 * @returns {Array<{kind:"video"|"audio", path:string, title:string,
 *                  force?:boolean, targetHeight?:number, channels?:number, reason:string}>}
 */
export function analyzeItem(item, device = {}) {
  const path = item?.file || item?.path;
  if (!path) return [];
  const title = item.title || item.name || String(path).split("/").pop() || path;
  const media = item.media || {};
  const ext = getExtension(path);

  const jobs = [];

  /* ---------- Vidéo ---------- */
  const decoders = isKnownList(device.videoCodecs) ? device.videoCodecs : null;
  // Codec : uniquement celui lu dans le fichier (ffprobe). Déduire le codec
  // du nom (« x264 », « HEVC ») créait des tâches inutiles ou manquées.
  const vkey = videoKey(media.videoCodec || "");
  const height = Number(media.height) || 0;
  const maxHeight = Number(device.maxHeight) || 0;
  const containerOk = CONTAINERS.direct.includes(ext);
  // On ne réencode que sur une PREUVE : codec identifié (ffprobe ou nom) ET
  // absent de la liste des décodeurs. Une liste inconnue, un nom de fichier
  // muet ou un codec « réputé difficile » ne suffisent pas : le lecteur essaie
  // d'abord et s'adapte en cas d'échec (repli à la VLC, cf. player.js).
  const codecMissing = !!(decoders && vkey && !decoders.includes(vkey));
  // Définition : un 4K n'est jamais lu sur une dalle 1080p. Si le même film
  // existe déjà dans une version qui tient dans l'écran, le 4K ne sera jamais
  // ouvert (playMovie choisit l'autre) : aucune tâche inutile.
  const hasFitVariant = !!pickScreenVariant({ ...item, media: { ...media, height } }, device);
  // Le décodeur sait-il lire CETTE définition ? Si oui, il n'y a rien à
  // encoder : la TV décode en 4K et son scaler réduit pour la dalle. On ne
  // réduit que si le décodeur refuse la combinaison, ou si on l'ignore.
  const decodable = supportsSize(device, { ...media, height });
  const downscale = !hasFitVariant && height > 0 && maxHeight > 0 && height > maxHeight
    && decodable !== true;
  const needsVideo = !containerOk || codecMissing || downscale;

  let videoJob = null;
  if (needsVideo) {
    // force = réencodage ; sinon le plugin fait un simple remux -c copy.
    const force = codecMissing;
    const reason = codecMissing
      ? `codec vidéo ${vkey} absent des décodeurs de la TV → H.264`
        + (downscale ? ` ${maxHeight}p` : "")
      : downscale
        ? `source ${height}p plus haute que la dalle (${maxHeight}p) → ${maxHeight}p`
        : `conteneur .${ext} non demuxé par la TV → MKV sans perte`;
    videoJob = {
      kind: "video",
      path,
      title,
      force,
      downscale,
      targetHeight: maxHeight || 1080,
      durationSec: Number(media.durationSec) || 0,
      reason,
    };
    jobs.push(videoJob);
  }

  /* ---------- Audio ---------- */
  // Piste par défaut : ffprobe/label du fichier. On ne se base pas sur un mot
  // du nom (« Atmos ») qui peut mentir sur le codec réel.
  const label = media.audioCodec || (media.audio || []).find(Boolean) || "";
  const key = audioKey(label);
  // Liste inconnue : ne jamais convertir d'office.
  if (key && isKnownList(device.audioCodecs)) {
    const decodable = audioKeyAccepts(key).some((k) => device.audioCodecs.includes(k));
    const passthroughOk = PASSTHROUGH_AUDIO.includes(key) && isHdmiOutput(device);
    if (!decodable && !passthroughOk) {
      const audio = {
        kind: "audio",
        path,
        title,
        durationSec: Number(media.durationSec) || 0,
        // 0 = garder le 5.1/7.1 source quand la sortie le permet, sinon stéréo.
        channels: Number(device.audioChannels) >= 6 ? 0 : 2,
        reason: `piste ${label} non décodable → AAC ${Number(device.audioChannels) >= 6 ? "5.1" : "stéréo"}`,
      };
      if (videoJob) {
        // La piste doit être extraite de la version PRÉPARÉE (le cache audio
        // est indexé par chemin) : les deux conversions forment une tâche.
        videoJob.audio = { channels: audio.channels };
        videoJob.reason += ` + ${audio.reason}`;
      } else {
        jobs.push(audio);
      }
    }
  }

  return jobs;
}

/**
 * Plan complet, dédoublonné par fichier et par type de tâche.
 * @returns {Array} tâches ordonnées : vidéos d'abord (leur cache est le plus
 *          lourd), puis pistes audio.
 */
export function analyzeLibrary(items, device = {}) {
  const seen = new Set();
  const video = [], audio = [];
  for (const item of items || []) {
    for (const job of analyzeItem(item, device)) {
      const id = `${job.kind}|${job.path}`;
      if (seen.has(id)) continue;
      seen.add(id);
      (job.kind === "video" ? video : audio).push(job);
    }
  }
  return [...video, ...audio];
}

/* ------------------------------------------------------------------
   Emplacement des conversions : TV ou dossier .temp du partage SMB
   ------------------------------------------------------------------ */

const STORAGE_KEY = "fileify.optimize.storage"; // "auto" | "local" | "smb"

/**
 * Dossier `.fileify` à la racine du partage qui contient la bibliothèque.
 * « 192.168.1.20/Multimedia/Films » → « 192.168.1.20/Multimedia/.fileify ».
 * Un chemin local (SAF, MediaStore, disque) ne donne aucun dossier SMB.
 * @returns {string} "" si la bibliothèque n'est pas sur un partage SMB
 */
export function smbTempFolderFor(folder) {
  const raw = String(folder || "").trim();
  if (!raw) return "";
  if (/^(content|mediastore|file):/i.test(raw)) return "";
  if (raw.startsWith("/") || /^[a-z]:[\\/]/i.test(raw)) return "";
  const clean = raw.replace(/^smb:\/\//i, "").replace(/\\/g, "/").replace(/\/+$/, "");
  const parts = clean.split("/").filter(Boolean);
  // Il faut au minimum « hôte/partage » : sans partage, on ne sait pas où
  // écrire, et un simple nom de dossier local ne doit pas être pris pour SMB.
  if (parts.length < 2) return "";
  return `${parts[0]}/${parts[1]}/.fileify`;
}

export function readStorageChoice() {
  try { return localStorage.getItem(STORAGE_KEY) || "auto"; } catch { return "auto"; }
}

/** Mémorise le support choisi par l'utilisateur ("smb" = serveur, "local" = TV). */
export function writeStorageChoice(choice) {
  const v = choice === "local" ? "local" : "smb";
  try { localStorage.setItem(STORAGE_KEY, v); } catch { /* stockage plein */ }
  return v;
}

/**
 * Applique le choix au plugin natif : c'est lui qui cherchera les conversions
 * dans `.temp` avant de relire la TV. Sans dossier SMB, stockage local.
 * @returns {Promise<string>} dossier SMB actif, "" si stockage sur la TV
 */
export async function applyStorageChoice(folder) {
  const smbFolder = smbTempFolderFor(folder);
  const useSmb = !!smbFolder && readStorageChoice() !== "local";
  try {
    await window.FileifyNative?.setConversionStorage?.({
      smb: useSmb,
      folder: useSmb ? smbFolder : "",
    });
  } catch {
    // SMB injoignable : les conversions restent sur la TV (jamais bloquant).
    return "";
  }
  return useSmb ? smbFolder : "";
}

/* ------------------------------------------------------------------
   Versions réduites pour TOUTES les TV (dossier .fileify)
   ------------------------------------------------------------------
   Règle : tout fichier de plus de 1080p reçoit une copie H.264 1080p. La TV
   qui décode le 4K lit l'original, celle qui ne le décode pas lit la copie.
   L'index des copies terminées est local : il évite de recalculer, sert au
   grisage des vignettes en attendant, et ne bloque aucune lecture.
   ------------------------------------------------------------------ */

export const DOWNSCALE_TARGET = 1080;
const DONE_KEY = "fileify.downscale.done";
const MAX_DONE = 4000;

export function readDownscaleDone() {
  try {
    const map = JSON.parse(localStorage.getItem(DONE_KEY) || "{}") || {};
    return new Set(Object.keys(map));
  } catch { return new Set(); }
}

/** Ajoute (ou retire) un fichier de l'index des copies prêtes. */
export function markDownscaleDone(path, done = true) {
  if (!path) return;
  let map = {};
  try { map = JSON.parse(localStorage.getItem(DONE_KEY) || "{}") || {}; } catch { map = {}; }
  if (done) map[path] = Date.now(); else delete map[path];
  const keys = Object.keys(map);
  if (keys.length > MAX_DONE) {
    keys.sort((a, b) => map[a] - map[b]).slice(0, keys.length - MAX_DONE).forEach((k) => delete map[k]);
  }
  try { localStorage.setItem(DONE_KEY, JSON.stringify(map)); } catch { /* plein */ }
}

const COPIES_KEY = "fileify.downscale.copies";

/** Copie préparée connue pour chaque source : chemin source → chemin de la copie. */
export function readCopies() {
  try { return JSON.parse(localStorage.getItem(COPIES_KEY) || "{}") || {}; } catch { return {}; }
}

/**
 * Retient où la copie a été rangée. C'est ce qui permet de la supprimer plus
 * tard, quand — et seulement quand — le film quitte la bibliothèque : le nom
 * de la copie est un hash de la source (taille + date), donc impossible à
 * recalculer une fois le fichier parti.
 */
export function rememberCopy(sourcePath, copyPath) {
  if (!sourcePath || !copyPath || sourcePath === copyPath) return;
  const map = readCopies();
  map[sourcePath] = copyPath;
  const keys = Object.keys(map);
  if (keys.length > MAX_DONE) {
    keys.slice(0, keys.length - MAX_DONE).forEach((k) => delete map[k]);
  }
  try { localStorage.setItem(COPIES_KEY, JSON.stringify(map)); } catch { /* plein */ }
}

export function forgetCopy(sourcePath) {
  const map = readCopies();
  if (!(sourcePath in map)) return;
  delete map[sourcePath];
  try { localStorage.setItem(COPIES_KEY, JSON.stringify(map)); } catch { /* plein */ }
}

/** La source dépasse-t-elle la hauteur cible (4K au sens large) ? */
export function needsDownscaleFor(item, target = DOWNSCALE_TARGET) {
  const media = item?.media || {};
  const h = Number(media.height) || 0;
  const w = Number(media.width) || 0;
  if (!h) return false;
  return h > target || w >= Math.max(2500, Math.round(target * 1.9));
}

/** Une tâche de réduction par fichier de plus de 1080p, sans doublon. */
export function planDownscales(items, target = DOWNSCALE_TARGET) {
  const done = readDownscaleDone();
  const seen = new Set();
  const jobs = [];
  for (const item of items || []) {
    const path = item?.file || item?.path;
    if (!path || seen.has(path)) continue;
    if (!needsDownscaleFor(item, target)) continue;
    if (done.has(path)) continue;
    seen.add(path);
    const h = Number(item.media?.height) || 0;
    jobs.push({
      kind: "video",
      path,
      title: item.title || item.name || String(path).split("/").pop() || path,
      force: true,          // on veut une vraie copie, pas un simple remux
      downscale: true,
      targetHeight: target,
      durationSec: Number(item.media?.durationSec) || 0,
      reason: `source ${h}p > ${target}p → copie ${target}p`,
    });
  }
  return jobs;
}

/**
 * Plan complet : réductions utiles à toutes les TV, puis adaptations propres
 * à celle-ci (remux, codec absent, piste audio) une fois les doublons retirés.
 */
export function planForLibrary(items, device = {}, target = DOWNSCALE_TARGET) {
  const down = planDownscales(items, target);
  const covered = new Set(down.map((j) => j.path));
  const rest = analyzeLibrary(items, device).filter((j) => !covered.has(j.path));
  return [...down, ...rest];
}
