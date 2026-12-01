// Conversion audio à la volée (navigateur uniquement).
//
// PROBLÈME : Chrome/WebView n'ont pas de décodeur Dolby/DTS sous licence
// (AC3, E-AC3, DTS, DTS-HD, TrueHD, Atmos) -> la vidéo se lance en muet.
//
// SOLUTION : FFmpeg compilé en WebAssembly (ffmpeg.wasm) ré-encode UNIQUEMENT
// la piste audio (Dolby 5.1 -> AAC stéréo) et copie la vidéo telle quelle
// (aucune perte, aucun ré-encodage vidéo, donc rapide). Le fichier obtenu est
// lu par notre lecteur.
//
// Limites honnêtes :
//  - le fichier entier est chargé en mémoire (wasm 32 bits) : ~2 Go max.
//    Au-delà, c'est le transcodage natif de l'APK (plugin FileifyFfmpeg,
//    FFmpeg embarqué en AAR) ou un transcodage serveur (Jellyfin/FFmpeg NAS).
//  - le binaire est EMBARQUÉ dans le projet (app/vendor/ffmpeg/, récupéré au
//    build par builds/scripts/vendor-ffmpeg.sh) : aucun CDN, aucun réseau.

// URL absolue du dossier vendor/ (le worker est chargé depuis un blob,
// donc les imports relatifs de worker.js sont réécrits vers cette base).
const VENDOR = new URL("../vendor/ffmpeg/", import.meta.url).href;
const CORE = VENDOR + "ffmpeg-core.js";
const WASM = VENDOR + "ffmpeg-core.wasm";

/** ~2 Go : limite pratique du système de fichiers mémoire de wasm32. */
export const MAX_RESCUE_BYTES = 2 * 1024 * 1024 * 1024;

/**
 * Changement de piste audio : on REMUXE (aucun ré-encodage) la piste
 * demandée dans un nouveau fichier. En dessous de cette taille, le fichier
 * tient en mémoire wasm avec sa sortie ; au-delà, l'APK (ExoPlayer) prend le
 * relais, où le changement de piste est natif et instantané.
 */
export const MAX_REMUX_BYTES = 1.2 * 1024 * 1024 * 1024;

let ffmpegPromise = null;

async function getFFmpeg() {
  if (ffmpegPromise) return ffmpegPromise;
  const pending = (async () => {
    const mod = await import(VENDOR + "index.js");
    // Le worker est chargé depuis un blob pour contourner la restriction
    // d'origine (un Worker ne peut pas importer un module relatif depuis
    // un blob) : ses imports sont réécrits vers le dossier vendor local.
    const src = await (await fetch(VENDOR + "worker.js")).text();
    const patched = src.replace(/from "\.\//g, `from "${VENDOR}`);
    const classWorkerURL = URL.createObjectURL(new Blob([patched], { type: "text/javascript" }));
    const ff = new mod.FFmpeg();
    await ff.load({ classWorkerURL, coreURL: CORE, wasmURL: WASM });
    return ff;
  })();
  ffmpegPromise = pending;
  try {
    return await pending;
  } catch (e) {
    // Un échec réseau/chargement ne doit pas condamner toutes les tentatives
    // suivantes de la session (ancien cache promesse rejetée).
    if (ffmpegPromise === pending) ffmpegPromise = null;
    throw e;
  }
}

export function canRescue(file) {
  return !!file && file.size <= MAX_RESCUE_BYTES;
}

/**
 * Ré-encode la piste audio en AAC stéréo (vidéo copiée à l'identique).
 * @param {File} file
 * @param {{onProgress?:(r:number)=>void}} opts
 * @returns {Promise<string>} blob URL du fichier lisible
 */
export async function rescueAudioToStereo(file, { onProgress } = {}) {
  const ff = await getFFmpeg();
  const ext = (file.name.match(/\.[a-z0-9]+$/i) || [".mkv"])[0].toLowerCase();
  const input = `input${ext}`;
  const output = "output.mp4";

  await ff.writeFile(input, new Uint8Array(await file.arrayBuffer()));

  const onProg = ({ progress }) => {
    if (onProgress) onProgress(Math.max(0, Math.min(1, progress || 0)));
  };
  ff.on("progress", onProg);
  let code;
  try {
    code = await ff.exec([
      "-i", input,
      "-map", "0:v:0", "-map", "0:a:0",
      "-c:v", "copy",          // vidéo intacte : rapide et sans perte
      "-c:a", "aac", "-ac", "2", "-b:a", "192k", // Dolby/DTS -> stéréo AAC
      "-movflags", "+faststart",
      output,
    ]);
  } finally {
    ff.off?.("progress", onProg);
  }

  if (code !== 0) {
    await ff.deleteFile(input).catch(() => {});
    throw new Error("La conversion audio a échoué.");
  }
  const data = await ff.readFile(output);
  await ff.deleteFile(input).catch(() => {});
  await ff.deleteFile(output).catch(() => {});
  return URL.createObjectURL(new Blob([data], { type: "video/mp4" }));
}

/**
 * Extrait UNIQUEMENT la piste audio en AAC stéréo (aucune vidéo en sortie).
 * Le blob est petit et se lit dans une balise <audio> synchronisée avec la
 * vidéo : on évite de recopier tout le fichier comme dans l'ancien remux.
 * @param {File} file
 * @param {number} audioIndex rang de la piste dans le fichier
 * @param {{onProgress?:(r:number)=>void}} opts
 * @returns {Promise<string>} blob URL audio/mp4
 */
export async function extractAudioToStereo(file, audioIndex = 0, { onProgress } = {}) {
  if (!file) throw new Error("Aucun fichier à convertir.");
  if (!canRescue(file)) {
    throw new Error("Fichier trop volumineux pour extraire l'audio ici — utilisez l'APK sur la TV.");
  }
  const ff = await getFFmpeg();
  const ext = (file.name.match(/\.[a-z0-9]+$/i) || [".mkv"])[0].toLowerCase();
  const input = `audio-in${ext}`;
  const output = "audio-out.m4a";

  await ff.writeFile(input, new Uint8Array(await file.arrayBuffer()));
  const onProg = ({ progress }) => {
    if (onProgress) onProgress(Math.max(0, Math.min(1, progress || 0)));
  };
  ff.on("progress", onProg);
  let code;
  try {
    code = await ff.exec([
      "-i", input,
      "-map", `0:a:${audioIndex}`,
      "-vn",
      "-c:a", "aac", "-ac", "2", "-b:a", "192k",
      "-movflags", "+faststart",
      "-f", "mp4",
      output,
    ]);
  } finally {
    ff.off?.("progress", onProg);
  }
  if (code !== 0) {
    await ff.deleteFile(input).catch(() => {});
    throw new Error("L'extraction audio a échoué.");
  }
  const data = await ff.readFile(output);
  await ff.deleteFile(input).catch(() => {});
  await ff.deleteFile(output).catch(() => {});
  return URL.createObjectURL(new Blob([data], { type: "audio/mp4" }));
}

/**
 * Change la piste audio : remux SANS ré-encodage (`-c copy`) de la piste
 * demandée. Le navigateur ne sait pas changer de piste dans un <video>, c'est
 * la seule façon d'utiliser réellement les pistes du fichier.
 * @param {File} file
 * @param {number} audioIndex rang de la piste dans le fichier (0 = première)
 * @param {{onProgress?:(r:number)=>void}} opts
 * @returns {Promise<string>} blob URL du fichier avec la piste choisie
 */
export async function remuxAudioTrack(file, audioIndex, { onProgress } = {}) {
  if (!file) throw new Error("Aucun fichier à convertir.");
  if (file.size > MAX_REMUX_BYTES) {
    throw new Error("Fichier trop volumineux pour changer de piste ici — sur la TV, le changement est instantané.");
  }
  const ff = await getFFmpeg();
  const ext = (file.name.match(/\.[a-z0-9]+$/i) || [".mkv"])[0].toLowerCase();
  const input = `track-in${ext}`;
  const output = "track-out.mkv";

  await ff.writeFile(input, new Uint8Array(await file.arrayBuffer()));
  const onProg = ({ progress }) => {
    if (onProgress) onProgress(Math.max(0, Math.min(1, progress || 0)));
  };
  ff.on("progress", onProg);
  let code;
  try {
    code = await ff.exec([
      "-i", input,
      "-map", "0:v:0", "-map", `0:a:${audioIndex}`,
      "-c", "copy",            // aucun ré-encodage : rapide et sans perte
      "-f", "matroska",
      output,
    ]);
  } finally {
    ff.off?.("progress", onProg);
  }
  if (code !== 0) {
    await ff.deleteFile(input).catch(() => {});
    throw new Error("Changement de piste impossible.");
  }
  const data = await ff.readFile(output);
  await ff.deleteFile(input).catch(() => {});
  await ff.deleteFile(output).catch(() => {});
  return URL.createObjectURL(new Blob([data], { type: "video/x-matroska" }));
}

/**
 * Extrait une piste de sous-titres INTÉGRÉE au fichier et la convertit en VTT.
 * (PGS/VobSub sont des images : elles ne sont pas listées, voir metadata.js.)
 * @param {File} file
 * @param {number} subIndex rang de la piste texte dans le fichier
 * @returns {Promise<string>} contenu WebVTT
 */
export async function extractSubtitleTrack(file, subIndex) {
  if (!file) throw new Error("Aucun fichier.");
  const ff = await getFFmpeg();
  const ext = (file.name.match(/\.[a-z0-9]+$/i) || [".mkv"])[0].toLowerCase();
  const input = `subs-in${ext}`;
  const output = "subs-out.vtt";

  await ff.writeFile(input, new Uint8Array(await file.arrayBuffer()));
  const code = await ff.exec(["-i", input, "-map", `0:s:${subIndex}`, "-f", "webvtt", output]);
  if (code !== 0) {
    await ff.deleteFile(input).catch(() => {});
    throw new Error("Sous-titres illisibles dans ce fichier.");
  }
  const data = await ff.readFile(output);
  await ff.deleteFile(input).catch(() => {});
  await ff.deleteFile(output).catch(() => {});
  return typeof data === "string" ? data : new TextDecoder("utf-8").decode(data);
}
