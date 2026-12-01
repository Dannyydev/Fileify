// Analyse des formats vidéo/audio + sélection de la meilleure version
// pour l'appareil détecté (évite de lancer un 4K sur un écran 1080p).

import { audioCapabilities } from "./device.js";
import { assessFormat, detectVideoCodec, AUDIO_CODECS, CONTAINERS } from "./formats.js";

/** Résolutions connues, de la plus grande à la plus petite (hauteur en px). */
export const RESOLUTIONS = [
  { height: 4320, width: 7680, label: "8K",  aliases: ["4320p", "8k"] },
  { height: 3240, width: 5760, label: "6K",  aliases: ["3240p", "6k"] },
  { height: 2160, width: 3840, label: "4K",  aliases: ["2160p", "4k", "uhd"] },
  { height: 1080, width: 1920, label: "1080p", aliases: ["1080p", "fullhd", "fhd"] },
  { height: 720,  width: 1280, label: "720p",  aliases: ["720p", "hd"] },
  { height: 480,  width: 854,  label: "480p",  aliases: ["480p", "sd"] },
];

/**
 * Étiquette de qualité au vocabulaire d'une TV : « 4K », « 1080p », « 720p »,
 * « 480p ». On ne montre jamais la hauteur brute (1648p, 1036p…) : un 4K
 * anamorphique (3840×1648) reste un 4K, pas une définition inconnue.
 *
 * @param {{width?:number,height?:number}} m dimensions réelles du fichier
 * @returns {string} étiquette, ou "" si la définition n'est pas exploitable
 */
export function qualityLabel({ width = 0, height = 0 } = {}) {
  const w = Number(width) || 0;
  const h = Number(height) || 0;
  if (!w && !h) return "";
  if (w >= 3000 || h >= 2000) return "4K";
  if (w >= 1600 || h >= 1000) return "1080p";
  if (w >= 1100 || h >= 640) return "720p";
  if (w >= 700 || h >= 400) return "480p";
  return "";
}

// Labels audio : source unique = formats.js (cohérence avec les capacités TV).
const AUDIO_TAGS = AUDIO_CODECS;

/**
 * Analyse un fichier à partir de ses PROPRIÉTÉS RÉELLES (ffprobe / plugin
 * natif), jamais de son nom.
 *
 * Un nom de fichier n'est pas une source fiable : une release « 1080p » peut
 * contenir du 4K, une « x264 » du HEVC, une « DTS » de l'AAC. On n'affiche
 * donc que ce que le fichier déclare lui-même. Sans métadonnées, la qualité
 * reste inconnue (« ? ») : c'est `ensureMovieMedia()` qui relance la lecture
 * du fichier à l'ouverture de la fiche, jamais une devinette sur le titre.
 *
 * Le nom ne sert qu'à une chose : l'extension, c'est-à-dire le conteneur.
 *
 * @param {string} fileName extension seulement (le reste est ignoré)
 * @param {{width?:number,height?:number,audioCodec?:string,videoCodec?:string,hdr?:string[]}|null} meta
 * @returns {{height,width,label,hdr:string[],audio:string[],atmos:boolean,videoCodec:string,container:string,format:object,fromFile:boolean}}
 */
export function parseMedia(fileName, meta = null) {
  const height = Number(meta?.height) || 0;
  const width = Number(meta?.width) || 0;
  const audio = [];
  if (meta?.audioCodec) {
    const m = String(meta.audioCodec).toLowerCase();
    const known = AUDIO_TAGS.find((t) => t.re.test(m));
    audio.push(known?.label || String(meta.audioCodec).toUpperCase());
  }
  const metaVc = meta?.videoCodec ? detectVideoCodec(meta.videoCodec) : null;
  const videoCodec = metaVc?.label || meta?.videoCodec || "";
  const fmt = assessFormat(fileName, meta);
  return {
    height, width,
    label: qualityLabel({ width, height }) || "?",
    // HDR lu dans le fichier (transfert + primaires + Dolby Vision/HDR10+),
    // jamais déduit du nom : un fichier sans métadonnées reste sans badge.
    hdr: Array.isArray(meta?.hdr) ? meta.hdr : [],
    audio,
    atmos: audio.some((a) => a.includes("Atmos")),
    videoCodec,
    container: fmt.ext,
    format: fmt, // {ext, tier, label, needsRepair, needsTranscode, message}
    // Toute décision (badge, variante, downscale, plan d'adaptation) exige
    // cette preuve : les propriétés du fichier ont bien été lues.
    fromFile: !!(height || width || meta?.videoCodec || meta?.audioCodec),
  };
}

/** Score d'une piste audio : on privilégie toujours la meilleure qualité (passthrough, la TV décode/downmixe). */
export function audioScore(media) {
  const pref = audioCapabilities().preferred;
  for (const a of media.audio) {
    const i = pref.findIndex((p) => a.toLowerCase().includes(p.toLowerCase().split(" ")[0].toLowerCase()) || p.toLowerCase() === a.toLowerCase());
    if (i >= 0) return pref.length - i;
  }
  return 0;
}

/**
 * Groupe les fichiers par film (même titre+année) et construit la fiche.
 *
 * Aucune donnée technique n'est déduite du nom : `parseMedia(file)` renvoie
 * une qualité inconnue tant que le fichier n'a pas été lu. Le choix réel
 * (4K → 1080p, codec, audio) se fait après lecture des propriétés du fichier,
 * dans `screen-fit.js` et `storage.js:playMovie()`.
 * @returns Array<{key, file, title, year, media, recommended:boolean, variants:[]}>
 */
export function groupAndPick(files, cleanFn, device) {
  const groups = new Map();
  for (const file of files) {
    const { query, year } = cleanFn(file);
    const key = `${query.toLowerCase()}|${year || ""}`;
    const media = parseMedia(file);
    if (!groups.has(key)) groups.set(key, { key, query, year, variants: [] });
    groups.get(key).variants.push({ file, media });
  }
  const result = [];
  for (const g of groups.values()) {
    const compatible = g.variants.filter((v) => !v.media.height || v.media.height <= device.maxHeight);
    const pool = compatible.length ? compatible : g.variants; // sinon : uniquement du trop gros
    const sorted = [...pool].sort((a, b) =>
      (b.media.height - a.media.height) ||
      (audioScore(b.media) - audioScore(a.media)) ||
      (b.media.hdr.length - a.media.hdr.length));
    const best = sorted[0];
    result.push({
      key: g.key, query: g.query, year: g.year,
      file: best.file, media: best.media,
      recommended: true,
      variants: [...g.variants].sort((a, b) => (b.media.height || 0) - (a.media.height || 0)),
    });
  }
  return result;
}

/**
 * Plan de lecture pour la version choisie.
 * - direct      : le décodeur de l'appareil gère la source, affichage à l'échelle (ExoPlayer scale).
 * - downscale   : source > écran mais décodeur OK → le lecteur affiche en maxHeight (1080p sur TV 1080p).
 * - transcode   : conteneur/codec non lisible ou source > écran → le FFmpeg
 *                 embarqué prépare le fichier (remux sans perte ou H.264)
 *                 avant l'ouverture du lecteur.
 */
export function playbackPlan(item, device) {
  const h = item.media.height;
  const fmt = item.media.format;
  const ext = fmt?.ext || "";
  // « À la VLC » : un codec réputé difficile n'est plus une raison de
  // préparer le fichier d'avance. Seul un conteneur que la WebView ne demuxe
  // pas (AVI, TS, MPG…) demande une préparation — remux `-c copy` quand les
  // codecs passent, H.264 sinon, décidé par le plugin après ffprobe.
  if (ext && !CONTAINERS.direct.includes(ext)) {
    return { mode: "transcode", targetHeight: device.maxHeight, message: fmt.message };
  }
  if (!h || h <= device.maxHeight) return { mode: "direct", targetHeight: h || device.maxHeight,     message: "" };
  return {
    mode: "downscale",
    targetHeight: device.maxHeight,
    message: `⚠ ${item.media.label} → ${device.label}`,
  };
}
