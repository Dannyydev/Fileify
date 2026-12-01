// Lecture du TITRE interne du fichier (propriétés → Détails → Titre).
//
// Pourquoi : quand un film est renommé sur le NAS, le nom de fichier perd son
// nom d'origine, mais le titre inscrit DANS le fichier (taggé par la release)
// reste : « Le Nouveau Stagiaire (2015) [1080p] MULTI … (The Intern) ».
// On s'en sert pour le matching TMDB quand le nom de fichier échoue.
//
// Formats lus ici (sans dépendance) :
//  - Matroska/WebM (MKV) : EBML → Segment → Info → Title (0x7BA9)
//  - MP4/MOV (ISO BMFF)  : moov → udta → meta → ilst → ©nam
// Sur l'APK, le pont natif (MediaMetadataRetriever) fournit la même info.

// Tracks (pistes audio/sous-titres) : le bloc peut être loin dans le fichier.
const HEAD_BYTES = 4 * 1024 * 1024;
// Titre + durée : le bloc Info est en tête de fichier, dans les premiers Ko.
// 512 Ko laissent une marge énorme et coûtent 8× moins de lecture — c'est
// cette lecture qui rendait le chargement de la médiathèque interminable.
const INFO_BYTES = 512 * 1024;

/* ---------------- EBML (MKV) ---------------- */
function readId(buf, pos) {
  const first = buf[pos];
  if (first === undefined) return null;
  const len = first >= 0x80 ? 1 : first >= 0x40 ? 2 : first >= 0x20 ? 3 : first >= 0x10 ? 4 : 0;
  if (!len || pos + len > buf.length) return null;
  let id = 0;
  for (let i = 0; i < len; i++) id = id * 256 + buf[pos + i];
  return { id, len };
}

function readSize(buf, pos) {
  const first = buf[pos];
  if (first === undefined) return null;
  let len = 1, mask = 0x80;
  while (len <= 8 && !(first & mask)) { mask >>= 1; len++; }
  if (len > 8 || pos + len > buf.length) return null;
  let value = first & (mask - 1);
  let allOnes = value === mask - 1;
  for (let i = 1; i < len; i++) {
    value = value * 256 + buf[pos + i];
    if (buf[pos + i] !== 0xff) allOnes = false;
  }
  return { size: value, len, unknown: allOnes };
}

const utf8 = (buf, start, end) => {
  try { return new TextDecoder("utf-8").decode(buf.subarray(start, end)); } catch { return ""; }
};

function scanInfo(buf, start, end) {
  let title = null, duration = null, scale = 1000000; // TimestampScale par défaut (ns)
  let pos = start;
  while (pos < end) {
    const id = readId(buf, pos);
    if (!id) break;
    const sz = readSize(buf, pos + id.len);
    if (!sz) break;
    const dataStart = pos + id.len + sz.len;
    const dataEnd = Math.min(end, sz.unknown ? end : dataStart + sz.size);
    if (id.id === 0x7ba9) title = utf8(buf, dataStart, dataEnd).trim(); // Title
    else if (id.id === 0x4489) { // Duration (flottant 4 ou 8 octets, en unités de scale)
      const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
      duration = dataEnd - dataStart === 4
        ? view.getFloat32(dataStart, false)
        : view.getFloat64(dataStart, false);
    } else if (id.id === 0x2ad7b1) { // TimestampScale (entier)
      let v = 0;
      for (let i = dataStart; i < dataEnd; i++) v = v * 256 + buf[i];
      if (v) scale = v;
    }
    pos = dataEnd;
  }
  const durationSec = duration != null && isFinite(duration) && duration > 0
    ? (duration * scale) / 1e9
    : null;
  return { title: title || null, durationSec };
}

function parseMkv(buf) {
  let pos = 0;
  while (pos < buf.length) {
    const id = readId(buf, pos);
    if (!id) break;
    const sz = readSize(buf, pos + id.len);
    if (!sz) break;
    const dataStart = pos + id.len + sz.len;
    const dataEnd = Math.min(buf.length, sz.unknown ? buf.length : dataStart + sz.size);
    if (id.id === 0x18538067) { // Segment
      let title = null, durationSec = null, tracks = { audio: [], subtitles: [] };
      let p = dataStart;
      while (p < dataEnd) {
        const cid = readId(buf, p);
        if (!cid) break;
        const csz = readSize(buf, p + cid.len);
        if (!csz) break;
        const s = p + cid.len + csz.len;
        const e = Math.min(dataEnd, csz.unknown ? dataEnd : s + csz.size);
        if (cid.id === 0x1549a966) { // Info
          const info = scanInfo(buf, s, e);
          title = info.title;
          durationSec = info.durationSec;
        } else if (cid.id === 0x1654ae6b) { // Tracks
          const raw = scanTracks(buf, s, e);
          if (raw.length) tracks = buildTracks(raw);
        }
        if (e <= p) break;
        p = e;
      }
      return { title, durationSec, tracks };
    }
    if (sz.unknown || dataEnd <= pos) break;
    pos = dataEnd;
  }
  return { title: null, durationSec: null, tracks: null };
}

/* ---------------- Pistes (audio / sous-titres) ---------------- */
const LANG = {
  fre: "VF", fra: "VF", fr: "VF",
  eng: "VO", en: "VO",
  jpn: "Japonais", ja: "Japonais",
  spa: "Espagnol", es: "Espagnol",
  deu: "Allemand", ger: "Allemand",
  ita: "Italien", por: "Portugais", rus: "Russe", und: "",
};
const ACODEC = {
  A_AC3: "Dolby Digital", A_EAC3: "Dolby Digital+", A_AAC: "AAC",
  A_DTS: "DTS", A_TRUEHD: "TrueHD", A_MLP: "MLP", A_MPEG: "MP3",
  A_MP3: "MP3", A_OPUS: "Opus", A_FLAC: "FLAC", A_VORBIS: "Vorbis",
  A_PCM: "PCM",
};
const SUBCODEC = {
  "S_TEXT/UTF8": "SRT", "S_TEXT/ASS": "ASS", "S_TEXT/SSA": "SSA",
  "S_TEXT/WEBVTT": "WebVTT", "S_TEXT/USF": "USF",
};

const channelsLabel = (n) => (n === 6 ? "5.1" : n === 8 ? "7.1" : n === 2 ? "2.0" : n === 1 ? "mono" : n ? `${n} canaux` : "");

function readUint(buf, start, end) {
  let v = 0;
  for (let i = start; i < end; i++) v = v * 256 + buf[i];
  return v;
}

/** Une entrée de piste Matroska (0xAE). */
function parseTrackEntry(buf, start, end) {
  const t = { number: 0, type: 0, codec: "", lang: "", name: "", channels: 0, isDefault: false };
  let pos = start;
  while (pos < end) {
    const id = readId(buf, pos);
    if (!id) break;
    const sz = readSize(buf, pos + id.len);
    if (!sz) break;
    const s = pos + id.len + sz.len;
    const e = Math.min(end, sz.unknown ? end : s + sz.size);
    switch (id.id) {
      case 0xd7: t.number = readUint(buf, s, e); break;       // TrackNumber
      case 0x83: t.type = readUint(buf, s, e); break;         // TrackType
      case 0x86: t.codec = utf8(buf, s, e); break;            // CodecID
      case 0x22b59c: t.lang = utf8(buf, s, e); break;         // Language
      case 0x536e: t.name = utf8(buf, s, e); break;           // Name
      case 0x88: t.isDefault = (readUint(buf, s, e) & 1) === 1; break; // FlagDefault
      case 0xe1: { // Audio
        let p = s;
        while (p < e) {
          const aid = readId(buf, p);
          if (!aid) break;
          const asz = readSize(buf, p + aid.len);
          if (!asz) break;
          const as = p + aid.len + asz.len;
          const ae = Math.min(e, asz.unknown ? e : as + asz.size);
          if (aid.id === 0x9f) t.channels = readUint(buf, as, ae); // Channels
          p = ae;
        }
        break;
      }
      default: break;
    }
    if (e <= pos) break;
    pos = e;
  }
  return t;
}

/** Toutes les pistes du bloc Tracks (0x1654AE6B). */
function scanTracks(buf, start, end) {
  const out = [];
  let pos = start;
  while (pos < end) {
    const id = readId(buf, pos);
    if (!id) break;
    const sz = readSize(buf, pos + id.len);
    if (!sz) break;
    const s = pos + id.len + sz.len;
    const e = Math.min(end, sz.unknown ? end : s + sz.size);
    if (id.id === 0xae) out.push(parseTrackEntry(buf, s, e));
    if (e <= pos) break;
    pos = e;
  }
  return out;
}

/**
 * Transforme les pistes brutes en listes utilisables par le lecteur.
 * `index` = rang dans son type (ce qu'attend `ffmpeg -map 0:a:N`).
 */
function buildTracks(raw) {
  const audio = [], subtitles = [];
  for (const t of raw) {
    const lang = LANG[(t.lang || "").toLowerCase()] ?? (t.lang || "").toUpperCase();
    if (t.type === 2) {
      const codecName = ACODEC[t.codec] || t.codec.replace(/^A_/, "");
      const atmos = /atmos/i.test(t.name || "") || /atmos/i.test(codecName);
      // Sans langue ni nom dans le fichier, on numérote : sinon deux pistes
      // s'appelleraient exactement pareil et seraient indiscernables.
      const head = lang || (t.name || "").trim() || `Piste ${audio.length + 1}`;
      const parts = [head, `${codecName}${atmos && !/atmos/i.test(codecName) ? " Atmos" : ""}`, channelsLabel(t.channels)];
      audio.push({
        index: audio.length,
        codec: t.codec,
        channels: t.channels,
        isDefault: t.isDefault,
        label: parts.filter(Boolean).join(" · "),
        short: lang || `Piste ${audio.length + 1}`,
      });
    } else if (t.type === 17) {
      const codecName = SUBCODEC[t.codec];
      if (!codecName) continue; // PGS/VobSub : image, non converti en VTT
      subtitles.push({
        index: subtitles.length,
        codec: t.codec,
        isDefault: t.isDefault,
        label: [lang, t.name?.trim() || `Piste ${subtitles.length + 1}`, codecName].filter(Boolean).join(" · "),
      });
    }
  }
  // Aucun drapeau « par défaut » dans le fichier : la première piste l'est.
  if (audio.length && !audio.some((a) => a.isDefault)) audio[0].isDefault = true;
  return { audio, subtitles };
}

/* ---------------- MP4 / MOV ---------------- */
function readAtoms(buf, start, end, depth, want) {
  let pos = start;
  while (pos + 8 <= end) {
    let size = ((buf[pos] << 24) | (buf[pos + 1] << 16) | (buf[pos + 2] << 8) | buf[pos + 3]) >>> 0;
    const type = String.fromCharCode(buf[pos + 4], buf[pos + 5], buf[pos + 6], buf[pos + 7]);
    let header = 8;
    if (size === 1) { // taille 64 bits
      size = 0;
      for (let i = 0; i < 8; i++) size = size * 256 + buf[pos + 8 + i];
      header = 16;
    } else if (size === 0) {
      size = end - pos;
    }
    const dataStart = pos + header;
    const dataEnd = Math.min(end, pos + size);
    if (size < header || dataEnd <= pos) break;

    if (want.includes(type)) return { type, start: dataStart, end: dataEnd };
    if (["moov", "udta", "meta", "ilst", "trak"].includes(type) && depth < 6) {
      // « meta » commence par 4 octets de version/drapeaux
      const childStart = type === "meta" ? dataStart + 4 : dataStart;
      const found = readAtoms(buf, childStart, dataEnd, depth + 1, want);
      if (found) return found;
    }
    pos = dataEnd;
  }
  return null;
}

function parseMp4(buf) {
  let title = null;
  const nam = readAtoms(buf, 0, buf.length, 0, ["©nam"]);
  if (nam) {
    const data = readAtoms(buf, nam.start, nam.end, 0, ["data"]);
    // « data » : 4 octets type + 4 octets locale, puis le texte
    if (data) title = utf8(buf, data.start + 8, data.end).trim() || null;
  }
  // Durée : moov → mvhd (version, timescale, duration)
  let durationSec = null;
  const mvhd = readAtoms(buf, 0, buf.length, 0, ["mvhd"]);
  if (mvhd) {
    const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    const version = buf[mvhd.start];
    let timescale, duration;
    if (version === 1) {
      timescale = view.getUint32(mvhd.start + 20, false);
      const hi = view.getUint32(mvhd.start + 24, false);
      const lo = view.getUint32(mvhd.start + 28, false);
      duration = hi * 4294967296 + lo;
    } else {
      timescale = view.getUint32(mvhd.start + 12, false);
      duration = view.getUint32(mvhd.start + 16, false);
    }
    if (timescale) durationSec = duration / timescale;
  }
  return { title, durationSec };
}

/* ---------------- API ---------------- */
/** Métadonnées internes depuis les premiers octets (testable isolément). */
export function parseEmbeddedInfo(bytes) {
  const buf = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  try {
    const mkv = parseMkv(buf);
    if (mkv && (mkv.title || mkv.durationSec || mkv.tracks?.audio?.length)) return mkv;
  } catch {}
  try {
    const mp4 = parseMp4(buf);
    if (mp4 && (mp4.title || mp4.durationSec)) return { ...mp4, tracks: null };
  } catch {}
  return { title: null, durationSec: null, tracks: null };
}

/**
 * Pistes audio et sous-titres inscrites dans le fichier.
 * C'est la seule source : on ne propose jamais d'ajouter un sous-titre venu
 * d'ailleurs, ni une piste audio qui n'existe pas dans le fichier.
 * @param {File|Blob} file
 * @returns {Promise<{audio:Array, subtitles:Array}>}
 */
export async function readMediaTracks(file) {
  const empty = { audio: [], subtitles: [] };
  if (!file) return empty;
  try {
    const slice = file.slice(0, Math.min(HEAD_BYTES, file.size || HEAD_BYTES));
    const buf = new Uint8Array(await slice.arrayBuffer());
    const info = parseEmbeddedInfo(buf);
    return info.tracks || empty;
  } catch {
    return empty;
  }
}

/** Titre interne depuis les premiers octets du fichier (testable isolément). */
export function parseTitleFromBytes(bytes) {
  return parseEmbeddedInfo(bytes).title;
}

/**
 * Métadonnées internes du fichier : titre + durée (en secondes).
 * @param {File|Blob} file
 * @returns {Promise<{title:string|null, durationSec:number|null}>}
 */
export async function readEmbeddedInfo(file) {
  if (!file) return { title: null, durationSec: null };
  try {
    const slice = file.slice(0, Math.min(INFO_BYTES, file.size || INFO_BYTES));
    const buf = new Uint8Array(await slice.arrayBuffer());
    return parseEmbeddedInfo(buf);
  } catch {
    return { title: null, durationSec: null };
  }
}

/**
 * Titre inscrit dans le fichier.
 * @param {File|Blob} file
 * @returns {Promise<string|null>}
 */
export async function readEmbeddedTitle(file) {
  return (await readEmbeddedInfo(file)).title;
}
