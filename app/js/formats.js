// Compatibilité large des conteneurs / codecs vidéo & audio.
//
// Objectif : lire tout ce qu'on peut (MKV, AVI, MP4, MOV, WebM, TS…), et
// signaler ce que la TV ne lit pas en direct pour que le FFmpeg embarqué
// prépare le fichier (remux sans perte ou réencodage H.264).
//
// Niveaux :
//  "direct"    — la WebView de la TV demuxe et décode, aucune conversion.
//  "direct+"   — dépend du SoC (HEVC, AV1, VP9, Atmos) : vérifié à la lecture.
//  "remux"     — conteneur inconnu de Chromium, codecs copiables (AVI, MPG…).
//  "transcode" — codec vidéo non décodable : réencodage H.264 par FFmpeg natif.

/**
 * Conteneurs, par mode de lecture dans la WebView du téléviseur.
 *  direct    : demuxeur natif Chromium, rien à faire.
 *  remux     : conteneur inconnu de Chromium, mais les codecs peuvent être
 *              copiés tels quels dans un MKV (aucune perte, très rapide).
 *  transcode : conteneur + codecs à réencoder (H.264/AAC) pour être lus.
 */
export const CONTAINERS = {
  direct: ["mp4", "m4v", "mov", "mkv", "webm", "3gp", "3g2"],
  // TS/M2TS : Chromium ne les demuxe pas en lecture progressive ; le remux
  // MKV `-c copy` est immédiat et conserve H.264/AC3 tels quels.
  remux: ["ts", "m2ts", "mts", "avi", "divx", "mpg", "mpeg", "mpe", "vob", "asf", "ogm"],
  transcode: ["wmv", "flv", "rm", "rmvb", "swf", "ogv", "f4v"], // ogv = Theora
};

/** Codecs vidéo connus. La détection se fait sur les propriétés du fichier
 *  (ffprobe) ; le nom de fichier n'est jamais une source technique. */
export const VIDEO_CODECS = [
  { label: "AV1", tier: "direct+", re: /\bav1\b/i },
  // HEVC/VP9/AV1 dépendent du SoC : la liste de décodeurs de la TV tranche
  // au lancement (getVideoCapabilities), sinon on réencode.
  { label: "HEVC/H.265", tier: "direct+", re: /\bh\.?265\b|\bhevc\b|\bx265\b/i },
  { label: "H.264/AVC", tier: "direct", re: /\bh\.?264\b|\bx264\b|\bavc\b/i },
  { label: "VP9", tier: "direct+", re: /\bvp9\b/i },
  { label: "VP8", tier: "direct", re: /\bvp8\b/i },
  { label: "MPEG-2", tier: "transcode", re: /\bmpeg[-\s]?2(?:video)?\b/i },
  { label: "MPEG-4", tier: "transcode", re: /\bmpeg[-\s]?4\b|\bdivx\b|\bxvid\b/i },
  { label: "VC-1", tier: "transcode", re: /\bvc[-\s]?1\b|\bwmv[123]\b/i },
  { label: "Theora", tier: "transcode", re: /\btheora\b/i },
  { label: "H.263", tier: "transcode", re: /\bh\.?263\b/i },
];

/** Codecs audio connus (libellés et seuils de compatibilité). */
export const AUDIO_CODECS = [
  { label: "Dolby Atmos", tier: "direct+", re: /atmos/i },
  { label: "Dolby TrueHD", tier: "direct+", re: /true[\s._-]*hd/i },
  { label: "DTS:X", tier: "direct+", re: /dts[\s._-]*x/i },
  { label: "DTS-HD MA", tier: "direct+", re: /dts[\s._-]*hd/i },
  { label: "Dolby Digital Plus (E-AC3)", tier: "direct", re: /dd\+|e-?ac-?3/i },
  { label: "DTS", tier: "direct", re: /\bdts\b/i },
  { label: "Dolby Digital (AC3)", tier: "direct", re: /\bac-?3\b|\bdd\b/i },
  { label: "AAC", tier: "direct", re: /\baac\b/i },
  { label: "MP3", tier: "direct", re: /\bmp3\b/i },
  { label: "FLAC", tier: "direct", re: /\bflac\b/i },
  { label: "Opus", tier: "direct", re: /\bopus\b/i },
  { label: "PCM", tier: "direct", re: /\bpcm/i },
  { label: "Vorbis", tier: "direct+", re: /\bvorbis\b/i },
  { label: "WMA", tier: "transcode", re: /\bwma/i },
];

/** Clé canonique d'un libellé audio : évite les faux négatifs entre
 *  « Dolby Digital », « AC3 », « Dolby Digital (AC3) »… */
export function audioKey(label) {
  // Normalise les séparateurs : « DTS-HD MA », « E-AC3 » et « DTS:X » doivent
  // être reconnus comme « dts hd ma », « e ac3 » et « dts x ».
  const l = (label || "").toLowerCase()
    .replace(/[():._\-/]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (l.includes("atmos")) {
    // Garder le codec porteur : un Atmos en E-AC3 ne se lit pas avec un
    // décodeur TrueHD seul (et inversement).
    if (l.includes("truehd") || l.includes("true hd")) return "truehd";
    if (l.includes("digital plus") || l.includes("eac3") || l.includes("e ac3") || l.includes("dd+")) return "eac3";
    return "atmos";
  }
  if (l.includes("truehd") || l.includes("true hd")) return "truehd";
  if (l.includes("dts x") || l.includes("dtsx")) return "dtsx";
  if (l.includes("dts hd") || l.includes("dtshd")) return "dtshd";
  if (l.includes("digital plus") || l.includes("eac3") || l.includes("e ac3")) return "eac3";
  if (l.includes("dolby digital") || l.includes("ac3") || l.includes("ac 3")) return "ac3";
  if (l.includes("dts")) return "dts";
  if (l.includes("aac")) return "aac";
  if (l.includes("flac")) return "flac";
  if (l.includes("opus")) return "opus";
  if (l.includes("vorbis")) return "vorbis";
  if (l.includes("pcm")) return "pcm";
  if (l.includes("wma")) return "wma";
  if (l.includes("mp3")) return "mp3";
  return l;
}

/**
 * Clés de codecs que la TV peut utiliser pour une piste donnée : un décodeur
 * AC3 décode aussi l'E-AC3, un décodeur DTS lit le DTS-HD, etc. Source unique
 * pour le lecteur (bascule/conversion) et pour l'adaptation en arrière-plan.
 * @param {string} key clé renvoyée par audioKey()
 * @returns {string[]}
 */
export function audioKeyAccepts(key) {
  if (key === "atmos") return ["eac3", "truehd"];
  if (key === "dtsx" || key === "dtshd") return ["dtshd", "dts"];
  if (key === "dts") return ["dts", "dtshd"];
  if (key === "ac3") return ["ac3", "eac3"];
  if (key === "mlp") return ["truehd"];
  return [key];
}

/** Codecs qu'une TV transmet couramment en passthrough HDMI/ARC vers un ampli
 *  (même sans décodeur local déclaré). */
export const PASSTHROUGH_AUDIO = [
  "ac3", "eac3", "atmos", "dts", "dtshd", "dtsx", "truehd", "mlp",
];

/**
 * Clé vidéo canonique (même vocabulaire que `getVideoCapabilities` natif) :
 * « HEVC/H.265 », « hevc », « h265 » → "hevc"; "mpeg2video" → "mpeg2"…
 * Sert à comparer le codec du fichier aux décodeurs réellement présents.
 */
export function videoKey(label) {
  const l = (label || "").toLowerCase();
  if (!l) return "";
  if (/h\.?265|hevc|x265/.test(l)) return "hevc";
  if (/\bav1\b/.test(l)) return "av1";
  if (/vp9/.test(l)) return "vp9";
  if (/vp8/.test(l)) return "vp8";
  if (/mpeg[-\s]?2/.test(l)) return "mpeg2";
  if (/mpeg[-\s]?4|divx|xvid|msmpeg/.test(l)) return "mpeg4";
  if (/vc[-\s]?1|wmv/.test(l)) return "vc1";
  if (/theora/.test(l)) return "theora";
  if (/h\.?263/.test(l)) return "h263";
  if (/h\.?264|\bavc|\bx264/.test(l)) return "h264";
  return "";
}

/** Clé canonique HDR. */
export function hdrKey(label) {
  const l = (label || "").toLowerCase().replace(/\s+/g, "");
  if (l.includes("vision") || l === "dv") return "dolbyvision";
  if (l.includes("hdr10+")) return "hdr10plus";
  if (l.includes("hdr10")) return "hdr10";
  if (l.includes("hlg")) return "hlg";
  if (l.includes("hdr")) return "hdr10";
  return l;
}

const ALL_EXTS = [...CONTAINERS.direct, ...CONTAINERS.remux, ...CONTAINERS.transcode];

/** Extension du fichier, sans le point, en minuscules ("" si aucune). */
export function getExtension(fileName) {
  const m = /\.([a-z0-9]+)$/i.exec(fileName || "");
  return m ? m[1].toLowerCase() : "";
}

/** Vrai si l'extension est un format vidéo connu (pour filtrer les dossiers). */
export function isVideoFile(fileName) {
  return ALL_EXTS.includes(getExtension(fileName));
}

export function containerTier(ext) {
  if (CONTAINERS.direct.includes(ext)) return "direct";
  if (CONTAINERS.remux.includes(ext)) return "remux";
  if (CONTAINERS.transcode.includes(ext)) return "transcode";
  return "unknown";
}

export function detectVideoCodec(fileName) {
  return VIDEO_CODECS.find((v) => v.re.test(fileName)) || null;
}
export function detectAudioCodec(fileName) {
  return AUDIO_CODECS.find((a) => a.re.test(fileName)) || null;
}

const TIER_RANK = { direct: 0, "direct+": 1, remux: 1, transcode: 2, unknown: 2 };

/**
 * Évalue un fichier complet (conteneur + codecs détectés).
 *
 * L'audio n'entre PAS dans le niveau : une piste WMA/DTS/TrueHD n'oblige
 * jamais à réencoder la vidéo, le lecteur l'extrait en AAC si besoin.
 * @returns {{ext, tier, label, needsTranscode, needsRemux, needsRepair, message}}
 * label: "MKV · HEVC/H.265 · TrueHD" ; tier = le plus restrictif des éléments.
 */
export function assessFormat(fileName, meta = null) {
  const ext = getExtension(fileName);
  // Codecs : UNIQUEMENT les propriétés du fichier (ffprobe). Le nom peut
  // mentir (« x264 » sur un flux HEVC, « 1080p » sur du 4K) : on ne s'en sert
  // plus que pour l'extension, c'est-à-dire le conteneur.
  const v = detectVideoCodec(meta?.videoCodec || "");
  const a = detectAudioCodec(meta?.audioCodec || "");
  const tiers = [containerTier(ext), v?.tier].filter(Boolean);
  const worst = tiers.sort((x, y) => TIER_RANK[y] - TIER_RANK[x])[0] || "unknown";
  const needsTranscode = worst === "transcode";
  const needsRemux = worst === "remux";
  const label = [ext.toUpperCase(), v?.label, a?.label].filter(Boolean).join(" · ");
  // Un codec « réputé difficile » n'est plus un ordre de réencodage : le
  // lecteur essaie d'abord et n'adapte qu'en cas d'échec réel (cf. player.js).
  const message = needsTranscode
    ? `${label} : lecture directe si la TV a le décodeur, sinon préparation automatique (jamais « au cas où »).`
    : needsRemux
    ? `${label} : conteneur non lu par la TV — remux sans perte au lancement.`
    : worst === "direct+"
    ? `${label} : lecture directe si la TV décode ce codec (vérifié au lancement).`
    : `${label} : lecture directe.`;
  return { ext, tier: worst, label, needsTranscode, needsRemux, needsRepair: needsTranscode || needsRemux, message };
}

/** Liste lisible de tous les formats supportés (pour l'UI / la doc). */
export function supportedFormatsText() {
  return `Conteneurs : ${CONTAINERS.direct.join(", ").toUpperCase()} (direct), ` +
    `${CONTAINERS.remux.join(", ").toUpperCase()} (remux sans perte), ` +
    `${CONTAINERS.transcode.join(", ").toUpperCase()} (réencodage). ` +
    `Vidéo : ${VIDEO_CODECS.map((v) => v.label).join(", ")}. ` +
    `Audio : ${AUDIO_CODECS.map((a) => a.label).join(", ")}.`;
}
