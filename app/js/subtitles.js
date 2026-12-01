// Sous-titres : détection automatique à côté du film + chargement manuel.
// Formats acceptés : .srt (converti en WebVTT), .vtt (tel quel).
// (.ass/.ssa ne sont pas lisibles nativement par un <video> — ignorés.)

const SUB_RE = /\.(srt|vtt)$/i;

export const isSubtitleFile = (name) => SUB_RE.test(name || "");

const baseName = (name) => String(name || "")
  .split(/[\\/]/).pop()
  .replace(/\.[^.]+$/, "")
  .toLowerCase()
  .trim();

/**
 * Sous-titres posés à côté du film : "Film.mkv" + "Film.srt" / "Film.fr.srt" / "Film.forced.srt".
 * @param {string[]} allNames tous les fichiers du dossier
 * @param {string} videoName fichier du film
 */
export function matchSidecars(allNames, videoName) {
  const base = baseName(videoName);
  if (!base) return [];
  return (allNames || [])
    .filter((n) => isSubtitleFile(n) && baseName(n).startsWith(base))
    .sort((a, b) => a.localeCompare(b));
}

/** SRT -> WebVTT (horodatage avec point + en-tête). */
export function srtToVtt(srt) {
  const body = (srt || "")
    .replace(/^\uFEFF/, "")
    .replace(/\r+/g, "")
    .replace(/^\s*\d+\s*$/gm, "")                       // numéros de séquence
    .replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, "$1.$2")   // 00:00:01,000 -> 00:00:01.000
    .trim();
  return `WEBVTT\n\n${body}\n`;
}

/** Lit un fichier de sous-titres et renvoie du WebVTT prêt à l'emploi. */
export async function toVtt(file) {
  const text = await file.text();
  return /\.vtt$/i.test(file.name) ? (text.startsWith("WEBVTT") ? text : `WEBVTT\n\n${text}`) : srtToVtt(text);
}

/** Ajoute un <track> au lecteur et l'active. */
export function attachTrack(video, vttText, label = "Sous-titres", lang = "fr") {
  video.querySelectorAll("track").forEach((t) => {
    if (t.src?.startsWith("blob:")) URL.revokeObjectURL(t.src);
    t.remove();
  });
  const url = URL.createObjectURL(new Blob([vttText], { type: "text/vtt" }));
  const track = document.createElement("track");
  track.kind = "subtitles";
  track.label = label;
  track.srclang = lang;
  track.src = url;
  track.default = true;
  video.appendChild(track);
  track.addEventListener("load", () => { track.track.mode = "showing"; });
  // Certains navigateurs ne déclenchent pas "load" sur un blob : forcer après coup.
  setTimeout(() => { try { track.track.mode = "showing"; } catch {} }, 300);
  return track;
}
