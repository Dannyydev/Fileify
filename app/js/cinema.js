// Home Cinema : test individuel des enceintes.
//
// La pièce est dessinée en CSS ; chaque enceinte est un bouton focusable,
// donc la navigation spatiale de la télécommande fonctionne sans code dédié.
// Le son vient du plugin natif :
//  - 2.1 : phrase musicale générée en stéréo (AudioTrack) ;
//  - 5.1 : fichier Dolby 5.1 joué en passthrough ;
//  - 7.1 : fichier E-AC3 7.1 (cœur 5.1 + sous-flux dépendant 4 canaux),
//    proposé uniquement si la sortie le porte (eARC/HDMI direct). En ARC,
//    la TV annonce 8 canaux mais ne transmet que le cœur 5.1 : le plugin
//    ramène alors la configuration à 5.1.
//
// Mapping des canaux (ordre Android) :
//  5.1 : FL, FR, C, LFE, BL, BR
//  7.1 : FL, FR, C, LFE, BL, BR, SL, SR

const LABELS = {
  fl: "Avant gauche",
  c: "Centrale",
  fr: "Avant droite",
  sw: "Caisson de basses",
  sl: "Latérale gauche",
  sr: "Latérale droite",
  bl: "Arrière gauche",
  br: "Arrière droite",
};

const CHANNELS = {
  2: { fl: 0, fr: 1, sw: 3 },
  6: { fl: 0, fr: 1, c: 2, sw: 3, bl: 4, br: 5 },
  8: { fl: 0, fr: 1, c: 2, sw: 3, bl: 4, br: 5, sl: 6, sr: 7 },
};
const LAYOUT_LABEL = { 2: "2.1", 6: "5.1", 8: "7.1" };

let room = null;
let statusEl = null;
let playTimer = 0;
let playToken = 0;
let outputInfo = null;

const DIRS = { ArrowLeft: "left", ArrowRight: "right", ArrowUp: "up", ArrowDown: "down" };

function setStatus(text) {
  if (statusEl) statusEl.textContent = text;
}

function clearPlaying() {
  if (playTimer) clearTimeout(playTimer);
  playTimer = 0;
  room?.querySelectorAll(".cinema-spk.is-playing").forEach((el) => el.classList.remove("is-playing"));
  room?.classList.remove("is-sounding");
}

/** Arrête le son en cours (changement d'onglet, sortie de l'écran…). */
export function stopCinemaCue() {
  playToken++;
  clearPlaying();
  try { window.FileifyNative?.speakerStop?.(); } catch {}
}

/** Statut attendu, affiché tout de suite : le son arrive juste après. */
function expectedStatus(key, channel, channels) {
  if (channels === 2) {
    const where = key === "sw" ? "grave sur les deux canaux"
      : key === "fl" ? "canal gauche"
      : key === "fr" ? "canal droit"
      : "sur les deux canaux";
    return `${LABELS[key]} — ${where}`;
  }
  if (key === "sw" && channels < 8) {
    return `${LABELS[key]} · Dolby 5.1 · LFE + graves avant`;
  }
  return `${LABELS[key]} · Dolby ${channels >= 8 ? "7.1" : "5.1"} · canal ${channel + 1}/${channels}`;
}

async function playSpeaker(btn) {
  if (!room) return;
  const key = btn.dataset.speaker;
  const channels = Number(room.dataset.layout) || 6;
  const channel = CHANNELS[channels]?.[key];
  if (channel === undefined) {
    setStatus(`Cette enceinte n'existe pas en ${LAYOUT_LABEL[channels]}.`);
    return;
  }
  // Un nouveau clic interrompt le précédent : le jeton empêche la réponse
  // tardive de l'ancien repère d'écraser l'affichage du nouveau.
  stopCinemaCue();
  const token = ++playToken;
  btn.classList.add("is-playing");
  room.classList.add("is-sounding");
  setStatus(expectedStatus(key, channel, channels));
  if (playTimer) clearTimeout(playTimer);
  playTimer = setTimeout(() => {
    if (token !== playToken) return;
    btn.classList.remove("is-playing");
    room.classList.remove("is-sounding");
  }, 1500);
  let res = null;
  try {
    res = await window.FileifyNative?.speakerTest?.({
      speaker: key,
      channel,
      channels,
      volume: 0.85,
    });
  } catch {}
  if (token !== playToken) return;
  if (!res) {
    setStatus("Test audio indisponible sur cet appareil.");
    return;
  }
  if (res.fallback) {
    setStatus(channels >= 6
      ? "La TV ne transmet pas le Dolby : ce repère reste stéréo, il n'est pas adressé à une seule enceinte."
      : "Sortie audio disponible sur cet appareil.");
    return;
  }
  if (!res.passthrough && channels >= 6) {
    setStatus(`Le téléviseur mélange le PCM en stéréo (${outputInfo?.output || "sortie"}). Ce repère n'est pas envoyé à une seule enceinte.`);
  }
}

function setLayout(n, announce = true) {
  if (!room) return;
  const count = [2, 6, 8].includes(Number(n)) ? Number(n) : 6;
  room.dataset.layout = String(count);
  // Une enceinte qui disparaît avec la nouvelle configuration ne doit pas
  // garder le focus : on revient sur l'avant gauche, toujours présente.
  const focused = document.activeElement;
  if (focused?.classList?.contains("cinema-spk") && focused.offsetParent === null) {
    room.querySelector('.cinema-spk[data-speaker="fl"]')?.focus({ preventScroll: true });
  }
  stopCinemaCue();
  if (!announce) return;
  setStatus(count === 2
    ? "2.1 — avant gauche, avant droite et le caisson."
    : count === 8
      ? "7.1 — trois devant, le caisson, et deux paires surround distinctes."
      : "5.1 — trois devant, deux derrière, le caisson.");
}

/* Les enceintes ne sont pas alignées sur une grille : la navigation
   spatiale générale refuse les sauts en diagonale (centrale → avant droite,
   par exemple). On choisit ici le voisin le plus proche dans la direction
   demandée, sans exiger de recouvrement. */
function moveInRoom(dir) {
  const cur = document.activeElement;
  if (!room || !cur?.classList?.contains("cinema-spk")) return false;
  const pool = [...room.querySelectorAll(".cinema-spk")].filter((el) => el.offsetParent !== null);
  const base = cur.getBoundingClientRect();
  const cx = base.left + base.width / 2;
  const cy = base.top + base.height / 2;
  let best = null;
  let bestScore = Infinity;
  for (const el of pool) {
    if (el === cur) continue;
    const b = el.getBoundingClientRect();
    const dx = b.left + b.width / 2 - cx;
    const dy = b.top + b.height / 2 - cy;
    const forward = dir === "right" ? dx > 8 : dir === "left" ? dx < -8 : dir === "down" ? dy > 8 : dy < -8;
    if (!forward) continue;
    // Horizontal : on privilégie fortement la même bande (centrale → avant
    // droite ne doit pas sauter sur l'arrière droite). Vertical : on accepte
    // le décalage, une colonne d'enceintes n'est jamais parfaitement alignée.
    const horizontal = dir === "left" || dir === "right";
    const score = (horizontal ? Math.abs(dx) : Math.abs(dy))
      + (horizontal ? Math.abs(dy) : Math.abs(dx)) * (horizontal ? 2.4 : 1.2);
    if (score < bestScore) { bestScore = score; best = el; }
  }
  if (!best) return false;
  best.focus({ preventScroll: true });
  return true;
}

export function initCinema() {
  room = document.getElementById("cinema-room");
  statusEl = document.getElementById("cinema-status");
  if (!room || room.dataset.ready === "1") return;
  room.dataset.ready = "1";

  room.querySelectorAll(".cinema-spk").forEach((btn) => {
    btn.addEventListener("click", () => playSpeaker(btn));
    // Sans étiquette dans la pièce, c'est le statut qui nomme l'enceinte
    // survolée au focus : la disposition seule ne suffit pas à lever un doute.
    btn.addEventListener("focus", () => {
      setStatus(`${LABELS[btn.dataset.speaker]} — OK pour écouter.`);
    });
    // Quitter une enceinte coupe le son : pas de repère qui continue ailleurs.
    btn.addEventListener("blur", () => stopCinemaCue());
  });

  room.addEventListener("keydown", (e) => {
    const dir = DIRS[e.key];
    if (!dir) return;
    if (moveInRoom(dir)) { e.preventDefault(); e.stopPropagation(); return; }
    // Flèche gauche sans voisin : on laisse la navigation générale revenir à
    // la catégorie ouverte. Les autres restent dans la pièce (un appui sur
    // bas en fin de colonne ne doit pas sortir de la scène).
    if (dir === "left") return;
    e.preventDefault();
    e.stopPropagation();
  });
  // Changer de catégorie de réglages ou masquer l'application coupe le son.
  document.getElementById("settings-nav")?.addEventListener("click", stopCinemaCue);
  document.getElementById("settings-nav")?.addEventListener("focusin", stopCinemaCue);
  window.addEventListener("blur", stopCinemaCue);

  // Configuration trouvée automatiquement d'après les canaux que la sortie
  // transmet réellement : 2 = 2.1, 6 = 5.1, 8 = 7.1 (eARC/HDMI direct).
  // Aucun réglage manuel : la pièce suit la sortie réelle de l'appareil.
  window.FileifyNative?.getAudioCapabilities?.().then((caps) => {
    const channels = Number(caps?.channels) || 2;
    outputInfo = {
      channels,
      hdmi: caps?.hdmi === true,
      output: String(caps?.output || "inconnue"),
      label: String(caps?.label || "Stéréo"),
    };
    // Au-delà de deux canaux, les repères partent en Dolby 5.1 passthrough :
    // c'est le maximum que le téléviseur transmet réellement (le PCM 7.1 y
    // est mixé en stéréo). On affiche donc la pièce en 5.1, pas en 7.1.
    const detected = channels >= 8 ? 8 : channels >= 6 ? 6 : 2;
    setLayout(detected, false);
    const route = `${String(outputInfo.label || "stéréo").toLowerCase()} · ${outputInfo.output}`;
    setStatus(detected === 2
      ? `Configuration détectée : 2.1 (${route}). Avant gauche, avant droite et caisson.`
      : detected === 8
        ? `Configuration détectée : 7.1 Dolby (${route}). Les paires latérale et arrière sont adressées séparément.`
        : `Configuration détectée : 5.1 Dolby (${route}).`);
  }).catch(() => {
    setStatus("Configuration audio inconnue.");
  });
}
