// Lecteur vidéo maison (plein écran, style application TV) + sous-titres.
//
// POURQUOI : Chrome/WebView ne décodent PAS les pistes Dolby/DTS des MKV
// (AC3, E-AC3, DTS, TrueHD, Atmos) -> vidéo muette. Parades :
//  - bascule automatique sur une autre version du film dont l'audio passe ;
//  - sinon conversion de la seule piste audio (ffmpeg.wasm) en AAC stéréo.
// Sur l'APK (ExoPlayer) tout est décodé/passthrough : rien à faire.
//
// Pistes : on n'utilise QUE ce qui est DANS le fichier.
//  - audio : liste lue dans le conteneur (MKV Tracks) ; changer de piste = un
//    remux `-c copy` (le navigateur ne sait pas changer de piste en direct).
//  - sous-titres : pistes texte intégrées (extraites en WebVTT) et fichiers
//    .srt/.vtt posés à côté du film. Aucun chargement manuel.

import {
  canRescue, extractAudioToStereo, extractSubtitleTrack,
} from "./audio-rescue.js";
import { extractAudioOnly } from "./transcode.js";
import { readMediaTracks } from "./metadata.js";
import { attachTrack } from "./subtitles.js";
import { audioKey } from "./formats.js";
import { deviceState } from "./device.js";

const testVideo = document.createElement("video");

function codecMimes(label) {
  const l = (label || "").toLowerCase();
  if (l.includes("atmos")) return ['audio/mp4; codecs="ec-3"', 'video/mp4; codecs="ec-3"', 'audio/mp4; codecs="ac-3"'];
  if (l.includes("truehd")) return ['audio/mp4; codecs="mlpa"'];
  if (l.includes("dts:x") || l.includes("dts-hd")) return ["audio/vnd.dts.hd"];
  if (l.includes("dts")) return ["audio/vnd.dts"];
  if (l.includes("digital plus") || l.includes("eac3") || l.includes("e-ac3")) return ['audio/mp4; codecs="ec-3"'];
  if (l.includes("digital") || l.includes("ac3") || l.includes("ac-3")) return ['audio/mp4; codecs="ac-3"'];
  if (l.includes("aac")) return ['audio/mp4; codecs="mp4a.40.2"'];
  if (l.includes("mp3")) return ["audio/mpeg"];
  if (l.includes("flac")) return ["audio/flac"];
  if (l.includes("opus")) return ['audio/webm; codecs="opus"', 'audio/ogg; codecs="opus"'];
  if (l.includes("vorbis")) return ['audio/webm; codecs="vorbis"'];
  if (l.includes("pcm")) return ["audio/wav"];
  if (l.includes("wma")) return ["audio/x-ms-wma"];
  return [];
}

const ATMOS_RE = /\batmos\b/i;

/** Une piste Atmos, quel que soit le nom exact du codec. */
export function isAtmosAudio(label) {
  return ATMOS_RE.test(label || "");
}

export function isAudioPlayable(label) {
  const mimes = codecMimes(label);
  if (!mimes.length) return true;
  return mimes.some((m) => !!testVideo.canPlayType(m));
}

export function pickPlayableVariant(item, device) {
  const audios = item?.media?.audio || [];
  if (!audios.length || audios.some(isAudioPlayable)) return item;
  const candidates = (item.variants || [])
    .filter((v) => {
      const a = v.media?.audio || [];
      return (!a.length || a.some(isAudioPlayable)) && (!v.media?.height || v.media.height <= device.maxHeight);
    })
    .sort((a, b) => (b.media?.height || 0) - (a.media?.height || 0));
  if (!candidates.length) return item;
  return { ...item, file: candidates[0].file, media: candidates[0].media, audioFallback: true };
}

const fmt = (s) => {
  if (!isFinite(s)) return "0:00";
  const t = Math.floor(s), h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), sec = t % 60;
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}`
           : `${m}:${String(sec).padStart(2, "0")}`;
};

/* Icônes : tracés sur currentColor, donc elles s'inversent au focus. */
const ICON = {
  play: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5.2v13.6L19 12z"/></svg>',
  pause: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="6.5" y="5" width="4" height="14" rx="1.2"/><rect x="13.5" y="5" width="4" height="14" rx="1.2"/></svg>',
  back10: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M11 5 4 12l7 7V5z"/><path d="M19 5l-7 7 7 7V5z"/></svg>',
  fwd10: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M13 5l7 7-7 7V5z"/><path d="M5 5l7 7-7 7V5z"/></svg>',
  audio: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 10v4h3.2l4.3 3.2V6.8L6.2 10z"/><path d="M14 8.6v6.8M17 6.2v11.6M20 9v6" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>',
  cc: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="2.6" y="5" width="18.8" height="14" rx="2.4" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M10.4 10.1a2.2 2.2 0 0 0-3.6 1.7 2.2 2.2 0 0 0 3.6 1.9M17.6 10.1a2.2 2.2 0 0 0-3.6 1.7 2.2 2.2 0 0 0 3.6 1.9" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>',
  ccOn: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="2.6" y="5" width="18.8" height="14" rx="2.4"/><path d="M10.4 10.1a2.2 2.2 0 0 0-3.6 1.7 2.2 2.2 0 0 0 3.6 1.9M17.6 10.1a2.2 2.2 0 0 0-3.6 1.7 2.2 2.2 0 0 0 3.6 1.9" fill="none" stroke="#000" stroke-width="1.7" stroke-linecap="round"/></svg>',
  check: '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.8l4.4 4.4L19 7.6"/></svg>',
};

/**
 * Ouvre le lecteur.
 * @param {object} item film (media, plan, title…)
 * @param {string} url  URL du média (blob)
 * @param {File|null} file fichier réel (pistes audio/sous-titres, conversion)
 * @param {Array<{label:string,vtt:string}>} sidecars .srt/.vtt posés à côté
 * @param {{recover?:Function, autoplay?:boolean}} opts repli « à la VLC » :
 *   `recover({reason, at})` prépare une version lisible et renvoie `{url}`.
 *   Appelé UNIQUEMENT quand la lecture directe a réellement échoué.
 */
export async function openPlayer(item, url, file = null, sidecars = [], opts = {}) {
  // Fermer proprement un lecteur déjà ouvert : sinon son listener keydown
  // (phase capture) restait actif et interceptait les touches du nouveau.
  try { window.fileifyClosePlayer?.(); } catch {}
  document.getElementById("fileify-player")?.remove();
  // Point d'ancrage du focus : en quittant le film, la télécommande doit
  // retrouver le bouton « Lecture » de la fiche, pas un focus perdu sur body.
  const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;

  const root = document.createElement("div");
  root.id = "fileify-player";
  root.className = "player";
  root.innerHTML = `
    <!-- Affiche transparente : évite l'image par défaut de la WebView, dont
         le chargement viole la CSP (image native sans en-tête CORS). -->
    <video class="player-video" playsinline preload="metadata" crossorigin="anonymous" poster="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"></video>

    <div class="player-top">
      <div class="p-titles">
        <div class="p-title"></div>
        <div class="p-meta"></div>
      </div>
    </div>

    <button class="p-bigplay" aria-label="Lecture">${ICON.play}</button>
    <div class="p-spinner"></div>
    <div class="p-msg hidden"><span class="p-msg-text"></span></div>

    <div class="player-bottom">
      <div class="p-bar" role="slider" tabindex="0" aria-label="Progression" aria-valuemin="0" aria-valuenow="0" aria-valuemax="0">
        <div class="p-bar-buf"></div>
        <div class="p-bar-fill"></div>
        <div class="p-bar-dot"></div>
      </div>
      <div class="p-controls">
        <div class="p-group p-transport">
          <button class="p-btn" data-act="back10" aria-label="Reculer de 10 secondes">${ICON.back10}</button>
          <button class="p-btn p-main" data-act="play" aria-label="Lecture/Pause">${ICON.play}</button>
          <button class="p-btn" data-act="fwd10" aria-label="Avancer de 10 secondes">${ICON.fwd10}</button>
        </div>
        <span class="p-time">0:00<span class="p-time-sep">/</span>0:00</span>
        <div class="p-group p-options">
          <button class="p-btn p-wide p-audio" data-act="audio" aria-label="Choisir la piste audio">${ICON.audio}<span class="p-label">Audio</span></button>
          <button class="p-btn p-wide p-cc" data-act="cc" aria-label="Choisir la piste de sous-titres"><span class="p-ico">${ICON.cc}</span><span class="p-label">Sous-titres</span></button>
        </div>
      </div>
    </div>

    <div class="p-sheet hidden" role="menu">
      <div class="p-sheet-title"></div>
      <div class="p-sheet-list"></div>
    </div>`;
  document.body.appendChild(root);

  const q = (s) => root.querySelector(s);
  // Le titre vient d'un nom de fichier TMDB/SMB : textContent, jamais innerHTML.
  q(".p-title").textContent = item.title || "";
  const video = q(".player-video");
  const spinner = q(".p-spinner");
  const bigplay = q(".p-bigplay");
  const msg = q(".p-msg");
  const msgText = q(".p-msg-text");
  const bar = q(".p-bar"), fill = q(".p-bar-fill"), buf = q(".p-bar-buf"), dot = q(".p-bar-dot");
  const timeEl = q(".p-time");
  const playBtn = q(".p-main");
  const ccBtn = q(".p-cc");
  const ccIcon = q(".p-cc .p-ico");
  const audioBtn = q(".p-audio");
  const sheet = q(".p-sheet");
  const sheetTitle = q(".p-sheet-title");
  const sheetList = q(".p-sheet-list");
  const controlBtns = [...q(".p-controls").querySelectorAll("button")];

  /* ---------- Pistes réellement présentes dans le fichier ---------- */
  // Sur la TV, le fichier n'est pas un File JS : le plugin a sondé le média
  // (FFprobe) et fournit déjà ses pistes réelles.
  const native = !!(file && file.native === true && typeof window !== "undefined" && window.FileifyNative);
  const fileTracks = native
    ? (file.tracks && (file.tracks.audio || file.tracks.subtitles) ? file.tracks : { audio: [], subtitles: [] })
    : file ? await readMediaTracks(file).catch(() => ({ audio: [], subtitles: [] })) : { audio: [], subtitles: [] };
  let audioTracks = fileTracks.audio || [];
  const subtitleTracks = fileTracks.subtitles || [];
  let currentAudio = audioTracks.findIndex((t) => t.isDefault);
  if (currentAudio < 0) currentAudio = 0;

  // Sous-titres : pistes intégrées d'abord, puis fichiers voisins.
  const subs = [
    // `subIndex` (rang de la piste dans le fichier) est fourni par le plugin :
    // sans lui, l'extraction prenait toujours la première piste de sous-titres.
    ...subtitleTracks.map((t) => ({ label: t.label, index: t.index, subIndex: t.subIndex, kind: "embedded", vtt: null })),
    ...(sidecars || []).filter((s) => s?.vtt).map((s) => ({ label: s.label || "Sous-titres", kind: "file", vtt: s.vtt })),
  ];
  let activeSub = null;
  let currentUrl = url;
  // Chemin réellement lu : il change si le fichier est adapté en cours de
  // lecture (repli), pour que l'extraction audio/sous-titres suive.
  let mediaPath = file?.path || "";
  // Après une adaptation (réencodage), le fichier préparé ne garde que la
  // première piste audio : les index suivants n'existent plus.
  let mediaAdapted = false;
  const audioIndexOf = (i) => (mediaAdapted ? 0 : i);
  let busy = false;

  // Codecs que la WebView (Chromium) décode VRAIMENT. Seule cette liste compte
  // pour le son sorti de la balise <video> : les décodeurs de la TV peuvent
  // déclarer AC3/E-AC3/DTS (MediaCodecList), Chromium reste muet dessus —
  // c'est exactement ce qui donnait un film sans son sur une piste Dolby.
  // Une piste hors liste part au lecteur système de la TV (aucune conversion) ;
  // s'il la refuse, seule cette piste est extraite en AAC.
  const WEBVIEW_AUDIO = new Set(["aac", "mp3", "opus", "vorbis", "flac", "pcm"]);
  const trackCodec = (track) => audioKey(track?.codec || track?.label || "");
  const webviewDecodes = (track) => {
    const key = trackCodec(track);
    return !key || WEBVIEW_AUDIO.has(key);
  };

  // La progression native peut repasser par 0 au démarrage (probe FFprobe).
  // On ne fait jamais reculer l'affichage et on replie sur la durée connue
  // du lecteur quand le probe natif n'a pas encore répondu.
  let audioProgress = 0;
  // Les tout derniers pourcentages arrivent APRÈS la fin de l'extraction : sans
  // ce verrou, « Préparation… 94 % » réapparaissait collé sur le film.
  let audioJobLive = false;
  const showAudioProgress = (label, p) => {
    if (!audioJobLive) return;
    const v = Math.max(0, Math.min(1, Number(p) || 0));
    if (v < audioProgress) return;
    audioProgress = v;
    msgText.textContent = `${label} ${Math.round(v * 100)} %`;
  };

  /* ---------- Audio détaché (piste AAC seule) ---------- */
  // Quand la WebView ne sait pas décoder une piste (DTS, TrueHD…), on
  // n'extrait QUE l'audio en AAC. La vidéo reste le fichier d'origine, muette,
  // et cette petite piste se synchronise avec elle : plus de copie de 20 Go.
  let externalAudio = null;
  let externalAudioActive = false;
  let externalAudioUrl = null;
  // Début absolu du segment actuellement chargé dans <audio>. Le fichier
  // segmentaire démarre à 0 : la position à lui donner est donc
  // video.currentTime - externalAudioStart.
  let externalAudioStart = 0;
  // Numéro du dernier attachement : une extraction terminée pendant qu'une
  // autre source est déjà en place ne doit pas écraser la piste courante.
  let externalAttachToken = 0;

  const externalEl = () => {
    if (!externalAudio) {
      externalAudio = new Audio();
      externalAudio.preload = "auto";
      externalAudio.hidden = true;
      root.appendChild(externalAudio);
    }
    return externalAudio;
  };

  // Recalage fin : un décalage audible n'est pas acceptable. Une petite dérive
  // est absorbée en modifiant légèrement la vitesse du son (inaudible), une
  // grosse dérive par un saut franc.
  let externalRate = 1;
  let externalSyncTimer = null;
  // Un saut met quelques dizaines de ms à être pris en compte : sans ce
  // verrou, le contrôle suivant voyait encore l'ancienne position et répétait
  // le saut (à-coups).
  let externalLastSeek = 0;
  const setExternalRate = (r) => {
    if (!externalAudio) return;
    const v = Math.round(r * 1000) / 1000;
    if (externalRate === v) return;
    externalRate = v;
    try { externalAudio.playbackRate = v; } catch {}
  };

  const pauseExternal = () => {
    try { externalAudio?.pause(); } catch {}
    setExternalRate(1);
  };

  const playExternal = () => {
    if (!externalAudioActive || !externalAudio || externalAudio.readyState < 1) return;
    externalAudio.play().catch(() => {});
  };

  const syncExternal = (force = false) => {
    if (!externalAudioActive || !externalAudio || externalAudio.readyState < 1) return;
    if (video.seeking || !isFinite(video.currentTime)) return;
    // Conversion par blocs : en dehors de tout bloc prêt (fin de segment en
    // cours d'extraction), on ne cherche pas une position au-delà du fichier.
    if (chunkSegments.length && !chunkAt(video.currentTime)) return;
    const at = video.currentTime - externalAudioStart;
    // Nettement avant le début du bloc, rien à jouer : on attend que l'image
    // y arrive (sinon le son démarre en avance et le recalage le fait sauter).
    // La marge est faible : au maximum 50 ms d'avance, absorbés par la vitesse.
    if (at < -0.1) { pauseExternal(); return; }
    const cur = externalAudio.currentTime || 0;
    const drift = cur - at; // > 0 : le son est en avance
    if (force || Math.abs(drift) > 0.18) {
      try { externalAudio.currentTime = Math.max(0, at); } catch {}
      externalLastSeek = Date.now();
      setExternalRate(1);
    } else if (Date.now() - externalLastSeek < 350) {
      // Le saut précédent se stabilise encore.
    } else if (Math.abs(drift) > 0.02) {
      // ±5 % au maximum : la dérive disparaît en quelques secondes sans
      // coupure audible, au lieu d'un saut toutes les demi-secondes.
      setExternalRate(1 - Math.max(-0.05, Math.min(0.05, drift * 0.5)));
    } else {
      setExternalRate(1);
    }
    if (!video.paused && externalAudio.paused) playExternal();
    else if (video.paused && !externalAudio.paused) pauseExternal();
  };

  const attachExternalAudio = (src, at, shouldPlay = false, segStart = 0) => new Promise((resolve) => {
    stopNativeAudio();
    const a = externalEl();
    const token = ++externalAttachToken;
    externalAudioActive = true;
    externalAudioStart = Math.max(0, Number(segStart) || 0);
    setExternalRate(1);
    // Contrôle continu : timeupdate ne tombe que ~4 fois par seconde sur la
    // WebView, insuffisant pour tenir le son collé à l'image.
    clearInterval(externalSyncTimer);
    externalSyncTimer = setInterval(() => {
      if (!externalAudioActive || closing) return;
      syncExternal();
      if (!video.paused && chunkSegments.length) {
        advanceProgressiveAudio();
        pumpChunks();
      }
    }, 250);
    video.muted = true;
    if (externalAudioUrl?.startsWith("blob:")) URL.revokeObjectURL(externalAudioUrl);
    externalAudioUrl = src;
    a.pause();
    a.src = src;
    let done = false;
    let timer = null;
    const ready = () => {
      if (done || token !== externalAttachToken) return;
      done = true;
      if (timer) clearTimeout(timer);
      // Un positionnement avant les métadonnées laissait l'élément bloqué à
      // readyState 0 (plus aucun son, sans erreur) : on ne cherche qu'une
      // fois la piste réellement chargée.
      if (a.readyState >= 1) {
        const rel = (isFinite(at) ? at : 0) - externalAudioStart;
        try { a.currentTime = Math.max(0, rel); } catch {}
      }
      if (shouldPlay || !video.paused) { syncExternal(true); playExternal(); }
      resolve();
    };
    // Le proxy local répond en général tout de suite : au-delà de 3 s sans
    // métadonnées, on relance une fois le chargement plutôt que de jouer à
    // vide.
    const arm = (ms) => {
      timer = setTimeout(() => {
        if (done || token !== externalAttachToken) return;
        if (a.readyState < 1) a.load();
        if (a.readyState < 1) arm(4000); else ready();
      }, ms);
    };
    arm(3000);
    // Propriétés (et non addEventListener) : un changement de piste remplace
    // les anciens callbacks au lieu de les empiler.
    a.onloadedmetadata = ready;
    a.oncanplay = () => {
      ready();
      if (externalAudioActive && !video.paused) { syncExternal(true); playExternal(); }
    };
    // Fin du bloc : si le suivant n'est pas encore extrait, on met l'image en
    // pause tout de suite, sans attendre le prochain timeupdate.
    a.onended = () => {
      if (!externalAudioActive || closing || video.paused) return;
      if (chunkSegments.length && chunkQueueing && !chunkAt(video.currentTime)) {
        pauseExternal();
        starveAudio();
      }
    };
    a.load();
  });

  const detachExternalAudio = () => {
    externalAttachToken++;
    externalAudioActive = false;
    clearInterval(externalSyncTimer);
    externalSyncTimer = null;
    pauseExternal();
    if (externalAudio) {
      externalAudio.removeAttribute("src");
      externalAudio.load();
    }
    if (externalAudioUrl?.startsWith("blob:")) URL.revokeObjectURL(externalAudioUrl);
    externalAudioUrl = null;
    externalAudioStart = 0;
    video.muted = false;
  };

  /* ---------- Conversion audio progressive ---------- */
  // On ne convertit plus la piste entière : les 2 premières minutes d'abord
  // (le film démarre vite), puis des blocs de 5, 10, 12, 15 min préparés
  // pendant la lecture. Chaque bloc est un petit M4A joué en parallèle de
  // l'image, recalé sur elle.
  let chunkToken = 0;
  let chunkSegments = [];
  let chunkCurrent = null;
  let chunkIndex = 0;
  // Blocs déjà extraits depuis le début de cette piste : sert à faire grandir
  // les blocs (5, 10, 12 puis 15 min). L'ancien compteur restait à 0, tous les
  // blocs faisaient 5 min et la progression prévue ne s'appliquait jamais.
  let chunkExtracted = 0;
  let chunkQueueing = false;
  // Bloc audio épuisé et suivant pas encore extrait : l'image est mise en
  // pause avec le moulin de chargement au lieu de continuer en silence.
  let audioStarved = false;
  let audioStarveResume = false;
  const CHUNK_FIRST = 120;
  const CHUNK_SIZES = [300, 600, 720, 900];
  // Chaque bloc est extrait un peu au-delà de sa durée utile : l'AAC perd sa
  // dernière trame (119,765 s pour 120 s demandées), et sans cette marge il
  // manquait un fragment de son à chaque frontière.
  const CHUNK_OVERLAP = 0.5;
  const chunkSizeFor = (i) => (i <= 0 ? CHUNK_FIRST : CHUNK_SIZES[Math.min(i - 1, CHUNK_SIZES.length - 1)]);
  // On garde au plus trois blocs prêts (le courant + deux) : convertir tout le
  // film d'un coup monopolisait le processeur pendant des heures et se
  // disputait le partage SMB avec la lecture.
  const CHUNK_LOOKAHEAD = 3;
  const blocksAhead = () => chunkSegments.filter((s) => s.end > (video.currentTime || 0) + 1).length;

  const chunkAt = (t) => {
    for (let i = chunkSegments.length - 1; i >= 0; i--) {
      const s = chunkSegments[i];
      // Fin EXACTE : accepter le bloc suivant 0,5 s trop tôt mettait le son en
      // avance à chaque frontière (puis un saut pour le rattraper).
      if (s.ready && t >= s.start - 0.05 && t < s.end) return s;
    }
    return null;
  };

  const stopChunks = () => {
    chunkToken++;
    chunkSegments = [];
    chunkCurrent = null;
    chunkIndex = 0;
    chunkExtracted = 0;
    chunkQueueing = false;
    // Plus rien à attendre : on ne laisse ni l'image figée ni le moulin.
    audioStarved = false;
    audioStarveResume = false;
    spinner.classList.remove("on");
  };

  // Vrai si le film doit repartir seul : lecture en cours, ou lecture
  // interrompue uniquement par l'attente du bloc audio suivant.
  const wantsPlaying = () => !video.paused || audioStarveResume;

  const starveAudio = () => {
    // Rien à attendre si aucun bloc n'est en préparation : on garde l'image
    // en mouvement plutôt que de la figer pour toujours.
    if (audioStarved || closing || video.paused) return;
    audioStarved = true;
    audioStarveResume = true;
    video.pause();
    spinner.classList.add("on");
  };

  const unstarveAudio = () => {
    if (!audioStarved) return false;
    audioStarved = false;
    spinner.classList.remove("on");
    const resume = audioStarveResume;
    audioStarveResume = false;
    return resume;
  };

  const extractChunk = async (start, duration, token) => {
    const path = mediaPath;
    if (!path || typeof FileifyNative?.extractAudioSegment !== "function") return null;
    const idx = audioIndexOf(audioTracks[currentAudio]?.audioIndex ?? currentAudio ?? 0);
    const res = await FileifyNative.extractAudioSegment(
      path, idx, Math.max(0, start) * 1000,
      Math.max(30, duration + CHUNK_OVERLAP) * 1000, 2
    ).catch(() => null);
    if (!res?.url || token !== chunkToken) return null;
    const seg = { start: Math.max(0, start), end: Math.max(0, start) + duration, url: res.url, ready: true };
    chunkSegments.push(seg);
    chunkSegments.sort((a, b) => a.start - b.start);
    // Le bloc attendu vient d'arriver : on recolle le son et on relance
    // l'image tout de suite.
    await resumeStarvedAudio();
    return seg;
  };

  // Une seule extraction FFmpeg à la fois : le plugin ne suit qu'une session,
  // et deux extractions simultanées (saut pendant la préparation) se volaient
  // la session et le processeur de la TV.
  let chunkChain = Promise.resolve();
  const extractChunkSerial = (start, duration, token) => {
    const run = chunkChain.then(() => (token === chunkToken
      ? extractChunk(start, duration, token) : null));
    chunkChain = run.catch(() => {});
    return run;
  };

  const playChunk = async (seg, at, shouldPlay) => {
    chunkCurrent = seg;
    await attachExternalAudio(seg.url, at, shouldPlay, seg.start);
  };

  const resumeStarvedAudio = async () => {
    if (!audioStarved) return;
    const seg = chunkAt(video.currentTime);
    if (!seg) return;
    const resume = unstarveAudio();
    await playChunk(seg, video.currentTime, true);
    if (resume && video.paused) video.play().catch(() => {});
  };

  const queueChunks = (start, token) => {
    if (chunkQueueing) return;
    chunkQueueing = true;
    (async () => {
      let next = start;
      while (token === chunkToken && next < (video.duration || Infinity) - 1
             && blocksAhead() < CHUNK_LOOKAHEAD) {
        const seg = await extractChunkSerial(next, chunkSizeFor(++chunkExtracted), token);
        if (!seg) break;
        next = seg.end;
      }
      if (token === chunkToken) {
        chunkQueueing = false;
        // Extraction interrompue (erreur, source disparue…) : on ne laisse pas
        // l'image figée sur le moulin, elle repart même sans le bloc attendu.
        if (audioStarved && unstarveAudio()) video.play().catch(() => {});
      }
    })();
  };

  // Relance la préparation quand la réserve est entamée par la lecture.
  const pumpChunks = () => {
    if (!chunkSegments.length || chunkQueueing || closing) return;
    if (blocksAhead() >= CHUNK_LOOKAHEAD) return;
    const last = chunkSegments[chunkSegments.length - 1];
    if (last) queueChunks(last.end, chunkToken);
  };

  // L'extraction d'un bloc 4K peut durer plus longtemps que le bloc lui-même :
  // la vidéo a alors avancé au-delà. On réextrait au fil de l'eau jusqu'à
  // couvrir la position courante, au lieu d'attacher un bloc déjà dépassé
  // (c'était un silence définitif).
  const extractCoveringAudio = async (at, token) => {
    let seg = await extractChunkSerial(Math.max(0, at - 0.75), CHUNK_FIRST, token);
    let guard = 0;
    while (seg && token === chunkToken && video.currentTime >= seg.end - 0.5 && guard++ < 6) {
      seg = await extractChunkSerial(Math.max(0, video.currentTime - 0.75), CHUNK_FIRST, token);
    }
    return seg;
  };

  const startProgressiveAudio = async (at) => {
    if (!native) return false;
    const token = ++chunkToken;
    chunkSegments = [];
    chunkCurrent = null;
    chunkIndex = 0;
    chunkExtracted = 0;
    chunkQueueing = false;
    const wasPlaying = wantsPlaying();
    // Une attente de bloc n'a plus d'objet : on repart d'un état propre.
    audioStarved = false;
    audioStarveResume = false;
    spinner.classList.remove("on");
    const start = Math.max(0, (isFinite(at) ? at : video.currentTime || 0) - 0.75);
    showMsg("Préparation du son (2 min)…");
    // Moulin : le premier bloc AC3/DTS peut prendre plusieurs secondes sur une
    // TV ; sans repère, l'image figée passait pour un plantage.
    spinner.classList.add("on");
    let timer = null;
    const first = await Promise.race([
      extractCoveringAudio(start, token),
      // Plafond : sur un appareil trop lent, mieux vaut rendre l'image (muette)
      // que laisser le film figé indéfiniment sur « Préparation du son ».
      new Promise((r) => { timer = setTimeout(() => r(null), 45000); }),
    ]);
    clearTimeout(timer);
    spinner.classList.remove("on");
    if (!first || token !== chunkToken) {
      // Plus rien à attendre : on libère la session FFmpeg au lieu de laisser
      // tourner une extraction dont le résultat ne sera plus utilisé.
      try { FileifyNative.cancel?.(); } catch { /* rien en cours */ }
      return false;
    }
    await playChunk(first, video.currentTime, wasPlaying);
    hideMsg();
    if (wasPlaying) video.play().catch(() => {});
    queueChunks(first.end, token);
    return true;
  };

  const resyncProgressiveAudio = async () => {
    if (!chunkSegments.length) return false;
    const token = ++chunkToken;
    // Un bloc en cours d'extraction à l'ancienne position retarderait le saut :
    // on l'abandonne (une seule session FFmpeg à la fois).
    if (chunkQueueing) { try { FileifyNative.cancel?.(); } catch {} }
    chunkQueueing = false;
    let seg = chunkAt(video.currentTime);
    if (!seg) {
      showMsg("Préparation du son à cette position…");
      seg = await extractCoveringAudio(video.currentTime, token);
      if (!seg || token !== chunkToken) {
        // Échec : on ne laisse pas l'image bloquée sur le moulin.
        if (unstarveAudio()) video.play().catch(() => {});
        return false;
      }
    }
    // Un saut pendant l'attente d'un bloc : on rend la main à l'image.
    const resume = audioStarved ? unstarveAudio() : false;
    await playChunk(seg, video.currentTime, resume || !video.paused);
    hideMsg();
    if (resume) video.play().catch(() => {});
    queueChunks(seg.end, token);
    return true;
  };

  const advanceProgressiveAudio = () => {
    if (!externalAudioActive || !chunkSegments.length || video.seeking) return;
    const seg = chunkAt(video.currentTime);
    if (seg && seg !== chunkCurrent) playChunk(seg, video.currentTime, !video.paused);
    else if (!seg) {
      // Bloc terminé et suivant pas encore prêt : on coupe le son, puis on met
      // l'image en pause avec le moulin de chargement. La lecture repart dès
      // que le bloc arrive (resumeStarvedAudio), sans trou de silence.
      pauseExternal();
      if (chunkQueueing) starveAudio();
    }
  };

  /* ---------- Son natif (ExoPlayer) ---------- */
  // La WebView ne décode pas le Dolby/DTS, et extraire l'AAC d'un film entier
  // sur SMB prend des heures. ExoPlayer démuxe lui-même AC3/EAC3/DTS dans le
  // MKV et le fait décoder par la TV : on l'essaie en priorité, l'extraction
  // AAC ne restant qu'un repli si la piste n'est vraiment pas lisible.
  let nativeAudioActive = false;
  let nativeAudioToken = 0;
  let nativeSyncTimer = null;

  const mediaUrl = () => video.currentSrc || video.src || "";

  const nativeVolume = () => (typeof video.volume === "number" ? video.volume : 1);

  // ExoPlayer a sa propre horloge : après une pause, une mise en tampon ou un
  // saut, il reprend à SA position et le son dérive de plusieurs secondes.
  // On recolle donc explicitement le son sur l'image à chaque reprise.
  let nativeNeedsSync = false;

  let nativeLastSeek = 0;
  // Détection d'une piste qui "joue" mais dont l'horloge n'avance plus.
  let nativeStall = 0;
  let nativeStallPos = -1;

  const syncNative = async (force = false) => {
    if (!nativeAudioActive) return;
    try {
      const p = await FileifyNative.getNativeAudioPosition();
      // Session perdue (piste audio refusée par l'appareil) : on rouvre à la
      // position ; si le repli a déjà échoué, on passe une fois à l'extraction.
      if (p.failed || p.error) {
        nativeSuspended = false;
        stopNativeAudio();
        if (!nativeFallbackTried) { nativeFallbackTried = true; autoConvertAudio(); }
        return;
      }
      // Image en pause : le son est muet, inutile de le recaler.
      if (nativeSilent) return;
      if (!Number.isFinite(video.currentTime)) return;
      // Un saut pendant que le son recharge relance un buffering : on laisse
      // la session se stabiliser avant de corriger à nouveau.
      if (p.state === 2 && !force) {
        if (!video.paused && !p.playing) await FileifyNative.playNativeAudio();
        return;
      }
      const now = Date.now();
      if (!video.paused && p.state === 3) {
        if ((p.positionMs || 0) <= nativeStallPos + 20) nativeStall++;
        else nativeStall = 0;
        nativeStallPos = p.positionMs || 0;
        if (nativeStall >= 5) {
          nativeStall = 0;
          nativeStallPos = -1;
          stopNativeAudio();
          if (!nativeFallbackTried) { nativeFallbackTried = true; autoConvertAudio(); }
          return;
        }
      } else {
        nativeStall = 0;
        nativeStallPos = -1;
      }
      const drift = video.currentTime - (p.positionMs || 0) / 1000;
      // NE PAS recaler en continu : sur une piste AC3 en passthrough, chaque
      // seek vide l'AudioTrack (start: status -1) et coupe le son ~0,5 s.
      // Le recalage forcé au démarrage, après une pause ou un saut suffit ;
      // on ne corrige ici qu'une dérive vraiment audible (> 2,5 s).
      // Au démarrage, l'écart est de quelques dixièmes : un seek ici vide
      // l'AudioTrack AC3 pour rien et le son ne redémarre plus. On ne recale
      // que si le décalage est réellement visible.
      const wanted = force || nativeNeedsSync;
      if (wanted && Math.abs(drift) > 0.4) {
        nativeNeedsSync = false;
        nativeLastSeek = now;
        nativeStall = 0;
        nativeStallPos = -1;
        await FileifyNative.seekNativeAudio(video.currentTime * 1000);
      } else if (wanted) {
        nativeNeedsSync = false;
      } else if (Math.abs(drift) > 2.5 && now - nativeLastSeek > 6000) {
        nativeLastSeek = now;
        await FileifyNative.seekNativeAudio(video.currentTime * 1000);
      }
      if (!video.paused && !p.playing) await FileifyNative.playNativeAudio();
      else if (video.paused && p.playing) await FileifyNative.pauseNativeAudio();
    } catch {}
  };

  const startNativeAudio = async (index, at) => {
    if (!native) return false;
    const url = mediaUrl();
    if (!url) return false;
    const token = ++nativeAudioToken;
    const track = audioTracks[index] || {};
    const nativeIndex = audioIndexOf(track.audioIndex ?? index);
    const position = Math.max(0, Number.isFinite(at) ? at : video.currentTime || 0);
    let nativeOk = true;
    if (nativeOk) {
      try {
        await FileifyNative.openNativeAudio({
          url,
          audioIndex: nativeIndex,
          audioTrackCount: audioTracks.length,
          positionMs: Math.round(position * 1000),
          volume: nativeVolume(),
        });
      } catch {
        nativeOk = false;
      }
    }
    // Une autre piste a été demandée entre-temps : on ne garde pas celle-ci.
    if (token !== nativeAudioToken || closing) {
      FileifyNative.releaseNativeAudio().catch(() => {});
      return false;
    }
    // ExoPlayer peut annoncer READY puis échouer à créer le décodeur (piste
    // AC3 non supportée par l'appareil) : on vérifie avant de muter l'image,
    // sinon la lecture restait silencieuse sans repli vers l'extraction.
    if (nativeOk) {
      await new Promise((r) => setTimeout(r, 900));
      if (token !== nativeAudioToken || closing) {
        FileifyNative.releaseNativeAudio().catch(() => {});
        return false;
      }
      const probe = await FileifyNative.getNativeAudioPosition().catch(() => null);
      nativeOk = !(probe?.error || probe?.failed);
      // ExoPlayer peut ouvrir la piste puis rester muet : sur cette TV l'AC3
      // n'a pas de décodeur, seul un passthrough que l'AudioTrack refuse
      // (start: status -1). On vérifie que l'horloge audio avance vraiment.
      if (nativeOk && !video.paused) {
        const before = probe?.positionMs || 0;
        await new Promise((r) => setTimeout(r, 1200));
        if (token !== nativeAudioToken || closing) {
          FileifyNative.releaseNativeAudio().catch(() => {});
          return false;
        }
        const after = await FileifyNative.getNativeAudioPosition().catch(() => null);
        if (after?.error || after?.failed || (after?.positionMs || 0) - before < 200) nativeOk = false;
      }
    }
    // Pas de second moteur audio : quand ExoPlayer refuse la piste,
    // l'appelant passe à la conversion progressive par blocs.
    if (!nativeOk) {
      FileifyNative.releaseNativeAudio().catch(() => {});
      return false;
    }
    nativeAudioActive = true;
    nativeNeedsSync = true;
    video.muted = true;
    if (video.paused) FileifyNative.pauseNativeAudio().catch(() => {});
    else video.play().catch(() => {});
    clearInterval(nativeSyncTimer);
    nativeSyncTimer = setInterval(() => { if (nativeAudioActive) syncNative(); }, 600);
    hideMsg();
    return true;
  };

  const stopNativeAudio = () => {
    nativeAudioToken++;
    clearInterval(nativeSyncTimer);
    nativeSyncTimer = null;
    clearTimeout(nativeResumeTimer);
    nativeResumeTimer = null;
    nativeSilent = false;
    if (!nativeAudioActive) return;
    nativeAudioActive = false;
    FileifyNative.releaseNativeAudio().catch(() => {});
    video.muted = false;
  };

  // Beaucoup de TV refusent de réinitialiser la piste AC3 d'ExoPlayer après
  // une pause (ERROR_CODE_AUDIO_TRACK_INIT_FAILED) : le son restait alors
  // coupé et l'app basculait sur l'extraction. On libère donc la session à la
  // pause et on en rouvre une neuve à la reprise, calée sur l'image.
  let nativeSuspended = false;
  let nativeResumeTimer = null;
  let nativeSilent = false;
  let nativeFallbackTried = false;

  // La TV refuse de réinitialiser la piste AC3 après une pause
  // (ERROR_CODE_AUDIO_TRACK_INIT_FAILED), et la puce reste bloquée ~2,5 s.
  // On ne met donc JAMAIS ExoPlayer en pause : on coupe son volume, et à la
  // reprise on le recale sur l'image puis on rétablit le volume. La piste
  // n'est jamais recréée, donc plus de panne au retour de pause.
  const silenceNative = () => {
    if (!nativeAudioActive) return;
    nativeSilent = true;
    FileifyNative.setNativeAudioVolume(0).catch(() => {});
  };

  const unsilenceNative = async () => {
    if (!nativeAudioActive || !nativeSilent) return;
    try {
      await FileifyNative.seekNativeAudio(video.currentTime * 1000);
      nativeLastSeek = Date.now();
      await FileifyNative.setNativeAudioVolume(nativeVolume());
    } catch {}
    nativeSilent = false;
  };

  const suspendNative = () => {
    if (!nativeAudioActive) return;
    nativeSuspended = true;
    stopNativeAudio();
  };

  const resumeNative = (attempt = 0) => {
    if (!nativeSuspended || !native || closing) return;
    clearTimeout(nativeResumeTimer);
    nativeResumeTimer = setTimeout(async () => {
      if (!nativeSuspended || closing) return;
      const ok = await startNativeAudio(currentAudio, video.currentTime);
      if (ok) {
        nativeSuspended = false;
        syncNative(true);
        return;
      }
      // La puce audio a besoin de ~2,5 s pour libérer la piste AC3 : rouvrir
      // plus tôt la bloque pour toute la session (AUDIO_TRACK_INIT_FAILED).
      if (attempt < 2) resumeNative(attempt + 1);
      else {
        nativeSuspended = false;
        showMsg("Son indisponible après la pause.");
      }
    }, attempt === 0 ? 2600 : 3000);
  };

  // Sous-titre éditorial : « Saison 4, épisode 2 ». Aucune info technique.
  const metaEl = q(".p-meta");
  if (item.subtitle) metaEl.textContent = item.subtitle;
  else metaEl.classList.add("hidden");

  let hideTimer = null, closing = false, hoverBar = false, videoWatchdog = null, stallTimer = null;
  let msgHideTimer = null;

  const showUI = () => {
    root.classList.remove("hide-ui");
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
      if (!video.paused && !hoverBar && sheet.classList.contains("hidden")) {
        root.classList.add("hide-ui");
        // Sinon l'anneau de focus resterait affiché sur une interface éteinte.
        if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
      }
    }, 3200);
  };
  const showMsg = (text) => { msgText.textContent = text; msg.classList.remove("hidden"); };
  const hideMsg = () => { msg.classList.add("hidden"); };

  /* ---------- Repli « à la VLC » : essayer, puis adapter ---------- */
  // Le lecteur tente TOUJOURS le fichier tel quel. Si le décodeur vidéo
  // refuse vraiment la piste (aucune image, erreur de décodage), on prépare
  // une version H.264 et on reprend à la même position, sans fermer le
  // lecteur. Aucune conversion n'est donc lancée « au cas où ».
  let recovering = false;

  /** Charge une source et attend ses métadonnées (5 s max). */
  const loadSource = (src) => new Promise((resolve, reject) => {
    let done = false, timer = null;
    const finish = (err) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      video.removeEventListener("loadedmetadata", ok);
      video.removeEventListener("error", fail);
      if (err) reject(err); else resolve();
    };
    const ok = () => finish(null);
    const fail = () => finish(new Error("source refusée"));
    video.addEventListener("loadedmetadata", ok);
    video.addEventListener("error", fail);
    timer = setTimeout(ok, 5000);
    video.src = src;
    video.load();
  });

  const recoverFromFailure = async () => {
    if (recovering || closing || typeof opts.recover !== "function") return false;
    // Un 4K n'est jamais réencodé à la volée : x264 logiciel sur une TV
    // mettrait des heures, et c'est exactement ce qui donnait l'impression
    // que « la vidéo bugue ». L'adaptation reste une action volontaire
    // (Configuration → Adapter les vidéos à la TV).
    if (opts.heavy && !mediaAdapted) {
      showMsg("4K non lisible par ce lecteur — Configuration → « Adapter les vidéos à la TV ».");
      return false;
    }
    recovering = true;
    const at = isFinite(video.currentTime) ? video.currentTime : 0;
    // Un échec au démarrage laisse l'élément en pause : on doit quand même
    // relancer la lecture une fois le fichier adapté, sinon la TV reste sur
    // une image figée. Une pause volontaire, plus tard, est respectée.
    const wasPlaying = !video.paused || at === 0;
    let progressLive = true;
    spinner.classList.remove("on");
    showMsg("Décodage direct impossible — adaptation du fichier…");
    try {
      // La piste audio extraite vient du fichier d'origine : elle reste
      // valable après l'adaptation de la vidéo. La détacher ici créait une
      // course avec l'extraction en cours et laissait le film muet.
      const next = await opts.recover({
        reason: "video",
        at,
        // Un réencodage peut durer : sans pourcentage, l'écran semble figé.
        onProgress: (p) => {
          if (progressLive) showMsg(`Adaptation du fichier… ${Math.round(p * 100)} %`);
        },
      });
      if (!next?.url) { hideMsg(); return false; }
      const oldUrl = currentUrl;
      currentUrl = next.url;
      if (next.path) { mediaPath = next.path; mediaAdapted = true; }
      // Le fichier adapté ne contient plus qu'une piste audio : la feuille
      // Audio doit décrire ce qui est réellement lisible, pas l'original.
      if (next.tracks?.audio?.length) {
        audioTracks = next.tracks.audio;
        currentAudio = 0;
        audioBtn.title = audioTracks[0]?.label || "";
      }
      await loadSource(next.url);
      if (oldUrl?.startsWith("blob:")) URL.revokeObjectURL(oldUrl);
      const duration = Number(video.duration);
      try {
        video.currentTime = isFinite(duration) && duration > 0
          ? Math.min(at, Math.max(0, duration - 0.5))
          : at;
      } catch {}
      hideMsg();
      if (activeSub !== null) await applySubtitle();
      if (wasPlaying) await video.play().catch(() => bigplay.classList.add("visible"));
      return true;
    } catch (e) {
      showMsg(`Adaptation impossible : ${e.message}`);
      return false;
    } finally {
      // Les derniers pourcentages arrivent après la fin du travail : sans ce
      // verrou, « Adaptation… 98 % » réapparaissait par-dessus le film.
      progressLive = false;
      recovering = false;
      showUI();
    }
  };

  const close = () => {
    if (closing) return;
    closing = true;
    clearTimeout(videoWatchdog);
    clearInterval(stallTimer);
    try { video.pause(); } catch {}
    detachExternalAudio();
    stopChunks();
    stopNativeAudio();
    video.querySelectorAll("track").forEach((t) => {
      if (t.src?.startsWith("blob:")) URL.revokeObjectURL(t.src);
      t.remove();
    });
    video.removeAttribute("src"); video.load();
    if (currentUrl?.startsWith("blob:")) URL.revokeObjectURL(currentUrl);
    root.remove();
    document.removeEventListener("keydown", onKey, true);
    document.body.classList.remove("player-open");
    if (window.fileifyClosePlayer === close) delete window.fileifyClosePlayer;
    delete window.fileifyPlayerBack;
    delete window.fileifyPlayerDebug;
    if (opener && document.contains(opener) && opener !== document.body) {
      opener.focus({ preventScroll: true });
    }
  };
  window.fileifyClosePlayer = close;
  // Diagnostic en LECTURE SEULE pour les tests automatisés sur l'émulateur :
  // positions réelles de l'image et du son, dérive, attente et blocs prêts.
  window.fileifyPlayerDebug = () => ({
    video: video.currentTime,
    audio: externalAudio ? externalAudio.currentTime : null,
    audioStart: externalAudioStart,
    rate: externalRate,
    paused: video.paused,
    starved: audioStarved,
    blocks: chunkSegments.map((s) => [s.start, s.end]),
  });
  const togglePlay = () => {
    // Pendant l'attente d'un bloc audio, la lecture repart seule : inutile de
    // relancer l'image pour la remettre en pause aussitôt.
    if (audioStarved) return;
    if (video.paused) video.play().catch(() => {}); else video.pause();
  };
  const seek = (d) => { if (isFinite(video.duration)) video.currentTime = Math.max(0, Math.min(video.duration, video.currentTime + d)); };

  /* ---------- Feuille (audio / sous-titres) ---------- */
  // On retient le bouton d'origine pour lui rendre le focus en fermant :
  // sans ça, la télécommande n'avait plus aucun point d'ancrage.
  let sheetOpener = null;
  const hideSheet = () => {
    sheet.classList.add("hidden");
    if (sheetOpener && document.contains(sheetOpener)) sheetOpener.focus({ preventScroll: true });
    sheetOpener = null;
    showUI();
  };
  // Le bouton Retour d'Android arrive par MainActivity (événement
  // fileify:back) : il ne traverse pas onKey. Sans ce crochet, appuyer sur
  // Retour avec la feuille audio/sous-titres ouverte quittait le film.
  // true = la feuille a été fermée, le film reste ouvert.
  window.fileifyPlayerBack = () => {
    if (sheet.classList.contains("hidden")) return false;
    hideSheet();
    return true;
  };

  const openSheet = (title, items, opener) => {
    sheetTitle.textContent = title;
    sheetList.innerHTML = "";
    sheetOpener = opener || null;
    if (!items.length) {
      const empty = document.createElement("div");
      empty.className = "p-sheet-empty";
      empty.textContent = "Aucune piste dans ce fichier.";
      sheetList.appendChild(empty);
    }
    for (const it of items) {
      const b = document.createElement("button");
      b.className = `p-sheet-item${it.active ? " on" : ""}`;
      b.setAttribute("role", "menuitemradio");
      b.setAttribute("aria-checked", it.active ? "true" : "false");
      const labelEl = document.createElement("span");
      labelEl.className = "p-sheet-label";
      labelEl.textContent = it.label;
      const checkEl = document.createElement("span");
      checkEl.className = "p-sheet-check";
      if (it.active) checkEl.innerHTML = ICON.check;
      b.append(labelEl, checkEl);
      if (it.disabled) b.disabled = true;
      b.addEventListener("click", () => it.onSelect?.());
      sheetList.appendChild(b);
    }
    sheet.classList.remove("hidden");
    showUI();
    sheetList.querySelector(".p-sheet-item:not([disabled])")?.focus({ preventScroll: true });
  };

  const audioItems = () => audioTracks.map((t, i) => ({
    label: t.label,
    active: i === currentAudio,
    onSelect: () => switchAudio(i),
  }));

  const subtitleItems = () => [
    ...(subs.length ? [{ label: "Désactiver", active: activeSub === null, onSelect: () => { activeSub = null; applySubtitle(); hideSheet(); } }] : []),
    ...subs.map((s, i) => ({ label: s.label, active: activeSub === i, onSelect: () => { activeSub = i; applySubtitle(); hideSheet(); } })),
  ];

  const toggleSheet = (kind) => {
    if (!sheet.classList.contains("hidden")) { hideSheet(); return; }
    if (kind === "audio") {
      const tracks = audioTracks.length < 2
        ? audioTracks.map((t, i) => ({
            label: t.label, active: i === currentAudio, onSelect: () => hideSheet(),
          }))
        : audioItems();
      openSheet("Piste audio", tracks, audioBtn);
    } else {
      openSheet("Sous-titres", subtitleItems(), ccBtn);
    }
  };

  /* ---------- Sous-titres (uniquement ceux du fichier) ---------- */
  async function applySubtitle() {
    video.querySelectorAll("track").forEach((t) => {
      if (t.src?.startsWith("blob:")) URL.revokeObjectURL(t.src);
      t.remove();
    });
    ccIcon.innerHTML = activeSub === null ? ICON.cc : ICON.ccOn;
    ccBtn.classList.toggle("on", activeSub !== null);
    if (activeSub === null) return;
    const s = subs[activeSub];
    if (!s) return;
    if (!s.vtt) {
      showMsg("Extraction des sous-titres…");
      try {
        s.vtt = native
          ? (await window.FileifyNative.extractSubtitle(mediaPath, s.subIndex ?? 0))?.vtt
          : await extractSubtitleTrack(file, s.index);
        if (!s.vtt) throw new Error("Piste de sous-titres vide.");
      } catch (e) {
        showMsg(e.message);
        activeSub = null;
        ccIcon.innerHTML = ICON.cc;
        ccBtn.classList.remove("on");
        return;
      }
      hideMsg();
    }
    attachTrack(video, s.vtt, s.label);
  }

  /* ---------- Changement de piste audio ---------- */
  // La balise <video> ne sait PAS choisir une piste dans un conteneur : la
  // piste choisie est donc extraite SEULE en AAC et jouée en parallèle de
  // l'image, recalée sur elle. Plus de remux de tout le film : c'est lui qui
  // laissait « Changement de piste audio… » affiché sans jamais aboutir.
  async function switchAudio(index) {
    if (index === currentAudio) { hideSheet(); return; }
    if (busy) {
      hideSheet();
      showMsg("Préparation audio en cours, patientez…");
      setTimeout(() => { if (!busy) hideMsg(); }, 4000);
      return;
    }
    if (!file) return;
    busy = true;
    audioProgress = 0;
    audioJobLive = true;
    hideSheet();
    const wasPlaying = wantsPlaying();
    // L'attente d'un bloc de l'ancienne piste n'a plus d'objet.
    audioStarved = false;
    audioStarveResume = false;
    spinner.classList.remove("on");
    const track = audioTracks[index] || {};
    const label = track.label || `Piste ${index + 1}`;
    audioBtn.classList.add("busy");
    showMsg(`Changement de piste : ${label}…`);
    try {
      // Piste d'origine (Dolby/DTS) : ExoPlayer la joue tout de suite, sans
      // extraction ni coupure du film.
      if (native) {
        if (externalAudioActive) detachExternalAudio();
        if (await startNativeAudio(index, video.currentTime)) {
          stopChunks();
          currentAudio = index;
          audioBtn.title = label;
          hideMsg();
          if (activeSub !== null) await applySubtitle();
          if (wasPlaying) await video.play().catch(() => {});
          return;
        }
      }
      // Nouvelle piste : on repart sur la conversion progressive (2 min
      // d'abord), sans attendre la piste entière.
      if (native) {
        stopChunks();
        if (!(await startProgressiveAudio(video.currentTime))) {
          throw new Error("Piste audio indisponible.");
        }
      } else {
        showMsg(`Extraction de la piste ${label}…`);
        const nextUrl = await extractAudioToStereo(file, track.audioIndex ?? index, {
          onProgress: (p) => { msgText.textContent = `Extraction de la piste ${label}… ${Math.round(p * 100)} %`; },
        });
        if (!nextUrl) throw new Error("Piste audio indisponible.");
        await attachExternalAudio(nextUrl, video.currentTime, false);
      }
      currentAudio = index;
      audioBtn.title = label;
      hideMsg();
      if (activeSub !== null) await applySubtitle();
      if (!wasPlaying) video.pause();
      else await video.play().catch(() => {});
    } catch (e) {
      showMsg(`Piste ${label} : ${e.message}`);
      setTimeout(() => { if (!busy) hideMsg(); }, 6000);
    } finally {
      audioJobLive = false;
      audioBtn.classList.remove("busy");
      busy = false;
      showUI();
    }
  }

  /* ---------- Télécommande (D-pad uniquement) ---------- */
  // Le focus est géré à la main : les flèches Android TV ne déplacent pas le
  // focus DOM de façon fiable dans une WebView, et l'interface doit pouvoir
  // s'effacer pendant la lecture.
  let lastControl = null;
  q(".p-controls").addEventListener("focusin", (e) => {
    if (e.target instanceof HTMLElement && e.target.matches("button")) lastControl = e.target;
  });

  const inBar = () => document.activeElement === bar;
  const sheetItemsEls = () => [...sheetList.querySelectorAll(".p-sheet-item:not([disabled])")];

  const focusControl = (dir) => {
    let i = controlBtns.indexOf(document.activeElement);
    i = i < 0 ? (dir > 0 ? 0 : controlBtns.length - 1)
              : (i + dir + controlBtns.length) % controlBtns.length;
    controlBtns[i].focus({ preventScroll: true });
    showUI();
  };

  const moveSheetFocus = (dir) => {
    const items = sheetItemsEls();
    if (!items.length) return;
    let i = items.indexOf(document.activeElement);
    i = i < 0 ? 0 : (i + dir + items.length) % items.length;
    items[i].focus({ preventScroll: true });
    items[i].scrollIntoView({ block: "nearest" });
  };

  // Avancer / reculer : 10 s, puis 20, 30, 60… tant que la flèche est tenue.
  let lastSeekDir = 0, lastSeekAt = 0, seekBoost = 1;
  const seekStep = (dir) => {
    const now = Date.now();
    seekBoost = dir === lastSeekDir && now - lastSeekAt < 800 ? Math.min(seekBoost + 1, 7) : 1;
    lastSeekDir = dir; lastSeekAt = now;
    const steps = [10, 10, 20, 30, 60, 90, 120];
    seek(dir * steps[seekBoost - 1]);
    showUI();
  };

  // Touches D-pad Android TV (keyCode, car `key` varie selon la WebView),
  // touches média de la télécommande, clavier.
  const navKey = (e) => {
    const k = e.key || "";
    const c = e.keyCode;
    if (k === "ArrowUp" || c === 19 || c === 38) return "up";
    if (k === "ArrowDown" || c === 20 || c === 40) return "down";
    if (k === "ArrowLeft" || c === 21 || c === 37) return "left";
    if (k === "ArrowRight" || c === 22 || c === 39) return "right";
    if (k === "Enter" || k === " " || c === 13 || c === 23 || c === 32) return "ok";
    if (k === "Backspace" || k === "Escape" || k === "BrowserBack" || c === 4 || c === 27) return "back";
    if (k === "MediaPlayPause" || c === 85 || c === 179) return "playpause";
    return null;
  };

  function onKey(e) {
    const k = navKey(e);
    if (!k) return;
    const inSheet = !sheet.classList.contains("hidden");

    if (k === "back") {
      e.preventDefault(); e.stopPropagation();
      if (inSheet) { hideSheet(); return; }
      window.dispatchEvent(new Event("fileify:back"));
      return;
    }
    if (k === "playpause") {
      e.preventDefault(); e.stopPropagation();
      togglePlay(); showUI(); return;
    }
    if (inSheet) {
      e.preventDefault(); e.stopPropagation();
      if (k === "up" || k === "left") moveSheetFocus(-1);
      else if (k === "down" || k === "right") moveSheetFocus(1);
      else if (k === "ok") {
        const el = document.activeElement;
        if (el && el.classList.contains("p-sheet-item")) el.click();
      }
      return;
    }

    // Interface masquée : les flèches continuent de piloter la lecture (comme
    // avant), le reste fait revenir les contrôles.
    if (root.classList.contains("hide-ui")) {
      e.preventDefault(); e.stopPropagation();
      if (k === "left" || k === "right") seekStep(k === "left" ? -1 : 1);
      else if (k === "ok") { togglePlay(); showUI(); }
      else if (k === "up") { showUI(); bar.focus({ preventScroll: true }); }
      else if (k === "down") { showUI(); playBtn.focus({ preventScroll: true }); }
      else showUI();
      return;
    }

    const focused = document.activeElement;
    const inRoot = focused instanceof HTMLElement && root.contains(focused);

    if (k === "left" || k === "right") {
      e.preventDefault(); e.stopPropagation();
      // Barre focusée (ou aucun bouton) : on déplace la lecture.
      // Sur un bouton : on passe au bouton voisin.
      if (inBar() || !inRoot) seekStep(k === "left" ? -1 : 1);
      else focusControl(k === "left" ? -1 : 1);
      showUI();
      return;
    }
    if (k === "up" || k === "down") {
      e.preventDefault(); e.stopPropagation();
      if (k === "up") {
        if (inBar()) (lastControl || playBtn).focus({ preventScroll: true });
        else bar.focus({ preventScroll: true });
      } else if (inBar()) {
        (lastControl || playBtn).focus({ preventScroll: true });
      } else if (!inRoot) {
        playBtn.focus({ preventScroll: true });
      }
      showUI();
      return;
    }
    if (k === "ok") {
      e.preventDefault(); e.stopPropagation();
      if (inBar() || !inRoot || focused === document.body) togglePlay();
      else focused.click();
      showUI();
    }
  }

  /* ---------- Audio non décodable par le navigateur ---------- */
  // Aucun choix à demander : on bascule d'abord sur une piste que la TV
  // décode, sinon on convertit seulement la piste réellement illisible en
  // AAC stéréo. Le test canPlayType() de Chrome ne doit pas décider à la
  // place du décodeur de la TV.
  // Sortie surround : on garde le 5.1/7.1 de la piste extraite (AAC multicanal)
  // au lieu de tout ramener en stéréo. Une TV en stéréo garde le downmix.
  const extractedChannels = () => (Number(deviceState?.audioChannels) >= 6 ? 0 : 2);

  const currentTrack = audioTracks[currentAudio] || {};
  const trackLabel = currentTrack.label || "";
  const fileAudio = (item.media?.audio || []).filter(Boolean);
  const audioLabel = trackLabel || fileAudio.join(", ");

  async function autoConvertAudio() {
    if (busy) return;
    busy = true;
    audioBtn.classList.add("busy");
    const wasPlaying = wantsPlaying();
    try {
      // 1) Son natif : ExoPlayer démuxe la piste d'origine (AC3/EAC3/DTS) et
      //    la TV la décode — instantané, sans lire tout le fichier.
      if (native && await startNativeAudio(currentAudio, video.currentTime)) {
        hideMsg();
        if (wasPlaying) await video.play().catch(() => {});
        return;
      }
      // 2) Conversion PROGRESSIVE : 2 minutes d'abord, puis des blocs de
      //    5/10/12/15 min préparés pendant la lecture. Le film démarre donc
      //    sans attendre la conversion de la piste entière.
      if (native) {
        // Mais pas MUET : sur un fichier AC3/DTS, le premier bloc peut mettre
        // plusieurs secondes (bien plus sur un appareil lent). L'image restait
        // à défiler sans son ; on la fige jusqu'à ce que le son soit prêt et
        // les deux repartent ensemble.
        const resumeAfter = wantsPlaying();
        if (resumeAfter) video.pause();
        const ok = await startProgressiveAudio(video.currentTime);
        if (!ok) throw new Error("extraction du son trop lente — lecture sans son");
        hideMsg();
        if (resumeAfter && video.paused) await video.play().catch(() => {});
        return;
      }
      if (!file || !canRescue(file)) throw new Error("fichier trop volumineux pour extraire l'audio ici");
      const fixed = await extractAudioToStereo(file, currentAudio, {
        onProgress: (r) => { msgText.textContent = `Extraction audio en stéréo… ${Math.round(r * 100)} %`; },
      });
      if (!fixed) throw new Error("piste audio indisponible");
      await attachExternalAudio(fixed, video.currentTime, false);
      hideMsg();
      if (wasPlaying) await video.play().catch(() => { bigplay.classList.add("visible"); });
    } catch (e) {
      if (wasPlaying) {
        video.muted = false;
        video.play().catch(() => {});
      }
      msgText.textContent = `Piste audio impossible : ${e.message}`;
    } finally {
      audioJobLive = false;
      audioBtn.classList.remove("busy");
      busy = false;
      showUI();
    }
  }

  /* ---------- Événements ---------- */
  playBtn.addEventListener("click", togglePlay);
  bigplay.addEventListener("click", () => { bigplay.classList.remove("visible"); video.play().catch(() => {}); });
  video.addEventListener("click", togglePlay);
  q('[data-act="back10"]').addEventListener("click", () => { seek(-10); showUI(); });
  q('[data-act="fwd10"]').addEventListener("click", () => { seek(10); showUI(); });
  ccBtn.addEventListener("click", () => toggleSheet("subs"));
  audioBtn.addEventListener("click", () => toggleSheet("audio"));

  const seekFromEvent = (e) => {
    const r = bar.getBoundingClientRect();
    const x = (e.touches ? e.touches[0].clientX : e.clientX) - r.left;
    if (isFinite(video.duration)) video.currentTime = Math.max(0, Math.min(1, x / r.width)) * video.duration;
  };
  bar.addEventListener("click", seekFromEvent);
  bar.addEventListener("mouseenter", () => { hoverBar = true; root.classList.remove("hide-ui"); });
  bar.addEventListener("mouseleave", () => { hoverBar = false; showUI(); });

  // Zone grise « chargé » : le minimum de ce que l'image ET le son ont prêt.
  // Avec la conversion par blocs, le son s'arrête au dernier bloc extrait :
  // la barre ne doit donc pas annoncer plus loin que lui.
  const audioLoadedEnd = () => {
    if (!externalAudioActive || !externalAudio) return Infinity;
    if (!chunkSegments.length) {
      const b = externalAudio.buffered;
      return b?.length ? b.end(b.length - 1) + externalAudioStart : 0;
    }
    // Chaîne continue de blocs autour de la position courante.
    let end = video.currentTime || 0;
    let grown = true;
    while (grown) {
      grown = false;
      for (const s of chunkSegments) {
        if (!s.ready || s.start > end + 0.5) continue;
        if (s.end > end) { end = s.end; grown = true; }
      }
    }
    return end;
  };

  const update = () => {
    const d = video.duration || 0;
    const pct = d ? (video.currentTime / d) * 100 : 0;
    fill.style.width = `${pct}%`;
    dot.style.left = `${pct}%`;
    let loaded = video.buffered.length ? video.buffered.end(video.buffered.length - 1) : 0;
    const audioEnd = audioLoadedEnd();
    if (audioEnd !== Infinity) loaded = loaded > 0 ? Math.min(loaded, audioEnd) : audioEnd;
    if (d) buf.style.width = `${(Math.min(loaded, d) / d) * 100}%`;
    timeEl.innerHTML = `${fmt(video.currentTime)}<span class="p-time-sep">/</span>${fmt(d)}`;
    playBtn.innerHTML = video.paused ? ICON.play : ICON.pause;
    bar.setAttribute("aria-valuemax", String(Math.round(d || 0)));
    bar.setAttribute("aria-valuenow", String(Math.round(video.currentTime || 0)));
    bar.setAttribute("aria-valuetext", `${fmt(video.currentTime)} sur ${fmt(d)}`);
  };
  video.addEventListener("timeupdate", () => {
    update();
    if (externalAudioActive) { syncExternal(); advanceProgressiveAudio(); }
  });
  video.addEventListener("progress", update);
  video.addEventListener("play", () => {
    // Attente du bloc audio suivant : l'image reste sur le moulin et repartira
    // seule quand le son sera prêt.
    if (audioStarved) { try { video.pause(); } catch {} return; }
    root.classList.add("playing");
    bigplay.classList.remove("visible");
    if (externalAudioActive) { syncExternal(true); playExternal(); }
    // Reprise : on recale la piste restée active (volume coupé), ou on
    // rouvre une session si elle a dû être libérée.
    if (nativeSilent) unsilenceNative();
    else if (nativeSuspended) resumeNative();
    else if (nativeAudioActive) syncNative(true);
    update(); showUI();
  });
  video.addEventListener("pause", () => {
    root.classList.remove("playing");
    // Le moulin remplace le bouton lecture pendant l'attente d'un bloc audio.
    if (!audioStarved) bigplay.classList.add("visible");
    if (externalAudioActive) pauseExternal();
    if (nativeAudioActive) silenceNative();
    update(); showUI();
  });
  // Le spinner ne tourne que pendant une lecture réelle : en pause ou après
  // un saut, il doit disparaitre, sinon il reste au milieu de l'image.
  video.addEventListener("waiting", () => {
    if (!video.paused) spinner.classList.add("on");
    if (externalAudioActive) pauseExternal();
    // Pendant une mise en tampon, le son natif continue : l'arrêter ici
    // provoquerait une réouverture à chaque à-coup du réseau. Le recalage au
    // retour de l'image suffit (et une session perdue est détectée plus bas).
  });
  video.addEventListener("playing", () => {
    spinner.classList.remove("on");
    if (externalAudioActive) { syncExternal(true); playExternal(); }
    if (nativeSilent) unsilenceNative();
    else if (nativeSuspended) resumeNative();
    else if (nativeAudioActive) syncNative(true);
  });
  video.addEventListener("canplay", () => spinner.classList.remove("on"));
  video.addEventListener("canplaythrough", () => spinner.classList.remove("on"));
  video.addEventListener("seeked", () => {
    spinner.classList.remove("on");
    if (externalAudioActive) {
      if (chunkSegments.length) resyncProgressiveAudio();
      else { syncExternal(true); playExternal(); }
    }
    if (nativeSilent) return; // l'image est en pause : le son reste coupé
    if (nativeSuspended) resumeNative();
    else if (nativeAudioActive) syncNative(true);
  });
  video.addEventListener("seeking", () => {
    if (externalAudioActive) pauseExternal();
    // ExoPlayer n'est pas mis en pause (voir silenceNative) : il est recalé
    // sur la nouvelle position via l'événement « seeked ».
  });
  video.addEventListener("pause", () => { if (!audioStarved) spinner.classList.remove("on"); });
  video.addEventListener("ended", () => {
    root.classList.remove("hide-ui");
    bigplay.classList.add("visible");
    if (externalAudioActive) pauseExternal();
    if (nativeAudioActive) stopNativeAudio();
    showUI();
  });
  video.addEventListener("error", () => {
    spinner.classList.remove("on");
    if (closing) return;
    // Chromium émet parfois un `error` SANS MediaError : le décodeur
    // plateforme rate sa sonde d'en-tête puis repart, et la lecture
    // continue normalement. Sans ce garde-fou, un film qui se lit très bien
    // affichait « Impossible de lire ce fichier » par-dessus l'image.
    if (!video.error) return;
    const code = video.error.code;
    const message = code === 4
      ? "Format non lisible par cet appareil (codec ou conteneur non supporté)."
      : "Impossible de lire ce fichier.";
    // Un échec annoncé ne doit pas rester collé à l'écran : il s'efface
    // seul, sinon il masque le film en cours.
    const flash = (text) => {
      showMsg(text);
      clearTimeout(msgHideTimer);
      msgHideTimer = setTimeout(() => { if (!busy) hideMsg(); }, 6000);
    };
    // 3 = DECODE, 4 = SRC_NOT_SUPPORTED : le direct a réellement échoué,
    // seule situation où l'on adapte le fichier (jamais par précaution).
    if (code === 3 || code === 4) {
      recoverFromFailure().then((ok) => { if (!ok) flash(message); });
      return;
    }
    flash(message);
  });
  root.addEventListener("mousemove", showUI);
  document.addEventListener("keydown", onKey, true);
  document.body.classList.add("player-open");

  // Une seule piste audio : le bouton reste utile (il montre ce qui est lu).
  audioBtn.title = audioTracks[currentAudio]?.label || "";
  ccIcon.innerHTML = ICON.cc;

  video.src = url;
  spinner.classList.add("on");
  update();
  try { await video.play(); } catch { bigplay.classList.add("visible"); }
  showUI();

  // Aucune image après 8 s alors que le conteneur est ouvert : `videoWidth`
  // reste à 0 quand aucun décodeur vidéo ne prend la piste (le son, lui, peut
  // sortir). On adapte alors le fichier au lieu de laisser un écran noir.
  videoWatchdog = setTimeout(() => {
    if (closing || recovering) return;
    if (video.error || video.videoWidth > 0 || video.readyState < 1) return;
    // Un 4K sans image : on le dit, sans lancer un réencodage de plusieurs
    // heures qui monopolisait la TV et cassait la lecture en cours.
    if (opts.heavy) { showMsg("Aucune image décodable — fichier 4K trop lourd pour ce lecteur."); return; }
    recoverFromFailure().then((ok) => {
      if (!ok) showMsg("Aucune image décodable pour ce fichier sur cet appareil.");
    });
  }, 8000);

  // Image figée : sur un HDR/HEVC, certains décodeurs démarrent puis se
  // bloquent (l'horloge n'avance plus alors que l'élément reste « en
  // lecture »). Aucun événement `error` n'arrive : sans ce chien de garde,
  // l'écran restait figé indéfiniment. On adapte le fichier comme pour une
  // erreur franche — une seule fois (recoverFromFailure s'en charge).
  let lastTick = -1, stallTicks = 0;
  stallTimer = setInterval(() => {
    if (closing || recovering || video.paused || video.seeking || video.ended) {
      lastTick = -1; stallTicks = 0; return;
    }
    if (video.readyState < 3) { lastTick = -1; stallTicks = 0; return; }
    // Des données sont déjà en mémoire devant la position de lecture : si
    // l'image ne bouge pas malgré ça, c'est le décodeur qui est bloqué, pas
    // le réseau. Sans cette condition, une simple coupure SMB lancerait un
    // réencodage de plusieurs heures.
    const buffered = video.buffered;
    const ahead = buffered.length ? buffered.end(buffered.length - 1) - video.currentTime : 0;
    if (ahead < 1) { lastTick = -1; stallTicks = 0; return; }
    const t = video.currentTime;
    if (lastTick >= 0 && Math.abs(t - lastTick) < 0.15) stallTicks++;
    else stallTicks = 0;
    lastTick = t;
    if (stallTicks >= 6) {
      stallTicks = 0;
      if (opts.heavy) {
        // 4K : une image figée est le plus souvent un à-coup de décodage ou
        // de réseau, pas un codec illisible. On relance la lecture au lieu
        // de lancer un réencodage complet.
        showMsg("Mise en mémoire tampon…");
        video.play().catch(() => {});
        return;
      }
      showMsg("Image figée — adaptation du fichier…");
      recoverFromFailure().then((ok) => {
        if (!ok) showMsg("Lecture bloquée sur ce fichier.");
      });
    }
  }, 1000);

  // Décision audio : la WebView ne décode QUE sa propre liste de codecs. Une
  // piste Dolby/DTS serait muette dans la balise <video>, même si la TV la
  // déclare : seule cette piste est alors extraite en AAC (5.1 conservé si la
  // sortie le permet). Aucune conversion n'est lancée pour une piste lisible.
  if (!webviewDecodes(currentTrack)) {
    if (native || (file && canRescue(file))) {
      autoConvertAudio();
    } else {
      showMsg(`Piste ${audioLabel} non décodable ici (Dolby/DTS non licenciés).`);
    }
  }
}
