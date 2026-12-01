import "./native-bridge.js"; // EN PREMIER : installe window.FileifyNative (TV)
import { APP_VERSION, loadConfig, saveConfig, clearConfig, TMDB_TOKEN, GITHUB_REPO } from "./config.js";
import { listChildren, scanNetwork, NETWORK_WEB_MESSAGE, hasNativeNetwork } from "./browser.js";
import { scanMediaLibrary, readFileInfo, playMovie, setFallbackFiles } from "./storage.js";
import { supportsPicker, pickLocalFolder, saveFolderHandle, loadFolderHandle, pickWithInputFallback } from "./localfs.js";
import { searchMovie, searchSeries, searchPerson, getSeasonEpisodes, cleanFileName, getRecommendations, folderContext, posterUrl, backdropUrl, listMovieCandidates, listSeriesCandidates } from "./tmdb.js";
import { countCategory, allMovies } from "./library.js";
import { checkForUpdate } from "./updater.js";
import { deviceState, refreshDisplayNative, refreshAudioCapabilities, refreshVideoCapabilities, refreshNativeCapabilities, resolutionLabel, detectCapabilities, supportsHdr, supportsAudio, primeDecodeCache } from "./device.js";
import { groupAndPick, playbackPlan, parseMedia, qualityLabel } from "./media.js";
import { isAudioPlayable, isAtmosAudio } from "./player.js";
import { runAdaptationJobs, cancelNativeJob } from "./transcode.js";
import {
  analyzeLibrary, smbTempFolderFor,
  readStorageChoice, writeStorageChoice, applyStorageChoice,
  planForLibrary, needsDownscaleFor, readDownscaleDone, markDownscaleDone,
  DOWNSCALE_TARGET, readCopies, rememberCopy, forgetCopy,
} from "./optimize.js";
import { getCatalog, setCatalog, diffCatalog, getCatalogueSnapshot, setCatalogueSnapshot, getImageUrl, getRematchIds, setRematchIds } from "./cache.js";
import { initCinema } from "./cinema.js";

const $ = (id) => document.getElementById(id);
const device = deviceState;

/** Message bref (erreur de lecture, dossier illisible…) sans quitter l'écran. */
let toastTimer;
function showToast(message) {
  let el = $("toast");
  if (!el) {
    el = document.createElement("div");
    el.id = "toast";
    el.className = "toast";
    document.body.appendChild(el);
  }
  el.textContent = message;
  el.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove("show"), 8000);
}

/** Durée restante lisible : « ~40 s », « ~12 min », « ~2 h 10 ». */
function humanEta(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `~${s} s`;
  const m = Math.round(s / 60);
  if (m < 60) return `~${m} min`;
  const h = Math.floor(m / 60), r = m % 60;
  return r ? `~${h} h ${String(r).padStart(2, "0")}` : `~${h} h`;
}

// Préparation en cours (4K réduit à la dalle) : Retour doit l'annuler pour
// de vrai. Sans cela, la conversion continuait des heures en arrière-plan et
// ouvrait le film toute seule une fois terminée.
let prepareJob = null;

/** Lance la lecture et remonte la vraie erreur native (SMB, format…). */
function play(item) {
  // Copie 1080p pas encore prête : la vignette est grisée, la fiche ne doit
  // pas lancer une conversion de plusieurs heures par surprise.
  const pendingPath = item?.file || item?.path;
  if (pendingPath && pendingPaths.has(pendingPath)) {
    showToast("Ce film n'est pas encore prêt : préparation de la version 1080p en cours.");
    return;
  }
  prepareJob?.cancel();
  const job = { canceled: false, startedAt: 0, cancel: null };
  job.cancel = () => {
    if (job.canceled) return;
    job.canceled = true;
    try { window.FileifyNative?.cancel?.(); } catch {}
    hideToast();
  };
  prepareJob = job;
  playMovie(item, {
    // Préparation avant ouverture (remux d'un AVI, 4K réduit à la dalle
    // 1080p) : avancement ET temps restant, car un 4K HEVC peut demander
    // des heures sur un appareil qui ne le décode pas.
    onProgress: (p) => {
      if (job.canceled) return;
      const v = Math.max(0, Math.min(1, Number(p) || 0));
      // Une nouvelle phase (remux puis encodage) repart de 0 : on ne réaffiche
      // jamais un pourcentage inférieur, et le temps restant se recalcule sur
      // la nouvelle phase au lieu d'annoncer « encore 34 min ».
      if (v + 0.02 < (job.lastV || 0)) job.startedAt = Date.now();
      job.lastV = v;
      if (!job.startedAt && v > 0) job.startedAt = Date.now();
      const elapsed = job.startedAt ? Date.now() - job.startedAt : 0;
      job.shown = Math.max(job.shown || 0, v);
      const eta = elapsed > 2500 && v >= 0.02 ? ` · encore ${humanEta((elapsed * (1 - v)) / v)}` : "";
      showToast(`Préparation du film… ${Math.round(job.shown * 100)} %${eta} · Retour pour annuler`);
    },
  })
    .then(() => {
      if (prepareJob === job) prepareJob = null;
      hideToast();
    })
    .catch((e) => {
      if (prepareJob === job) prepareJob = null;
      if (!job.canceled) showToast(e?.message || "Lecture impossible.");
    });
}

/** Retire le bandeau de progression sans attendre la fin du minuteur. */
function hideToast() {
  $("toast")?.classList.remove("show");
}
// La résolution réelle du panneau pilote le choix de variante et le
// transcodage — l'app ne reste pas bloquée sur la mesure CSS de la WebView.
const refreshVisibleBadges = () => {
  if (currentScreen() === "screen-detail" && activeDetail) $("detail-badges").innerHTML = badges(activeDetail);
  else if (currentScreen() === "screen-series" && activeSeries) $("series-badges").innerHTML = seriesBadges(activeSeries);
};
/**
 * Configuration : deux valeurs seulement, la définition de la dalle (4K ou
 * 1080p, sans les pixels) et le système audio réellement disponible.
 */
let audioInfo = null;
const AUDIO_OUTPUT_NAMES = {
  hdmi: "HDMI", arc: "HDMI ARC", earc: "HDMI eARC",
  usb: "USB", bluetooth: "Bluetooth", speaker: "Haut-parleurs",
};
function renderDisplayInfo() {
  const screenEl = $("display-panel"), audioEl = $("display-audio");
  if (!screenEl) return;
  const dpr = window.devicePixelRatio || 1;
  const panelH = Number(device.height) || Math.round(window.innerHeight * dpr);
  screenEl.textContent = resolutionLabel(panelH);
  if (!audioEl) return;
  const channels = Number(audioInfo?.channels) || Number(deviceState.audioChannels) || 2;
  const channelLabel = channels <= 2 ? "Stéréo" : channels <= 6 ? "5.1" : "7.1";
  const output = String(audioInfo?.output || deviceState.audioOutput || "").toLowerCase();
  const outputLabel = AUDIO_OUTPUT_NAMES[output] || "";
  audioEl.textContent = [channelLabel, outputLabel].filter(Boolean).join(" · ");
}
window.addEventListener("resize", renderDisplayInfo);

refreshDisplayNative().then(async () => {
  // Résolution puis canaux audio réels : les badges sont corrigés dès que le
  // pont natif répond, sans attendre de rouvrir la fiche.
  refreshVisibleBadges();
  renderDisplayInfo();
  const audio = await refreshAudioCapabilities();
  if (audio) {
    caps = { ...caps, audioChannels: audio.channels, stereo: audio.stereo, native: true };
    audioInfo = audio;
    renderDisplayInfo();
    refreshVisibleBadges();
  }
  // Décodeurs vidéo (HEVC/AV1/VP9) : évite de réencoder un fichier que la TV
  // lit, et déclenche la préparation quand elle ne le lit pas.
  await refreshVideoCapabilities();
  const nativeCaps = await refreshNativeCapabilities();
  if (nativeCaps) {
    caps = { ...caps, ...nativeCaps };
    refreshVisibleBadges();
  }
});
let caps = detectCapabilities(); // capacités audio/HDR réelles de la TV
let library = []; // films du dossier, pour les suggestions « Contenu similaire »
let backgroundSyncRunning = false; // vérification de lancement en cours
let catalogueToken = 0; // invalide une vérification si une autre synchro démarre
let catalogueLoading = false; // synchro manuelle/complète en cours
let lib = { movies: [], categories: [], series: [] };
let navStack = []; // écran précédent + élément à refocaliser
let navEpoch = 0; // invalide les chargements async après un retour utilisateur
let activeDetail = null, activeSeries = null, activeSeason = null;
// Adaptation de bibliothèque : plan proposé après synchro, file en cours.
let optimizePlan = null;
let optimizeRunning = false;
let optimizeCancelled = false;
let optimizeOpener = null;

// Fichiers dont la copie 1080p manque : vignettes grisées, non sélectionnables.
// Films dont la copie 1080p n'est pas encore prête. Persisté : au lancement
// depuis le cache (sans synchro), les mêmes vignettes restent grisées au lieu
// de redevenir cliquables jusqu'à la prochaine synchronisation.
const PENDING_KEY = "fileify.downscale.pending";
function readPendingState() {
  try { return new Set(JSON.parse(localStorage.getItem(PENDING_KEY) || "[]")); } catch { return new Set(); }
}
function savePendingState() {
  try { localStorage.setItem(PENDING_KEY, JSON.stringify([...pendingPaths])); } catch { /* stockage plein */ }
}
let pendingPaths = readPendingState();

const SCREENS = ["screen-setup", "screen-home", "screen-settings", "screen-detail", "screen-category", "screen-series"];
const currentScreen = () => SCREENS.find((s) => !$(s).classList.contains("hidden"));

/** Dernière vignette visitée sur l'accueil (retour depuis une fiche). */
let homeFocusMemory = null;
function focusHomeDefault() {
  const grid = $("sections");
  const remembered = homeFocusMemory && grid.contains(homeFocusMemory) && homeFocusMemory.offsetParent !== null
    ? homeFocusMemory
    : null;
  (remembered || grid.querySelector(".card"))?.focus({ preventScroll: true });
}

function show(id, focusTarget) {
  SCREENS.forEach((s) => $(s).classList.toggle("hidden", s !== id));
  requestAnimationFrame(() => {
    if (focusTarget && !focusTarget.disabled) focusTarget.focus();
    // L'accueil se pose toujours sur une vignette : `focusFirst` tombait sur
    // l'engrenage des réglages (premier élément du DOM), donc le focus
    // « sautait » vers le coin à chaque retour.
    else if (id === "screen-home") focusHomeDefault();
    else focusFirst($(id));
    // Le focus restauré peut être hors champ (retour sur une vignette du bas) :
    // on le cadre tout de suite, sans animation — un écran qui s'ouvre ne
    // doit pas « glisser ».
    revealFocus(document.activeElement, true);
  });
}

/** Ouvre un écran en mémorisant d'où l'on vient (touche Retour). */
function pushScreen() {
  const el = document.activeElement;
  navEpoch += 1; // toute nouvelle navigation invalide les chargements en cours
  navStack.push({ screen: currentScreen(), el });
}
function goBack() {
  const prev = navStack.pop();
  if (!prev) { show("screen-home"); return; }
  show(prev.screen, prev.el && document.contains(prev.el) ? prev.el : null);
}

/* --- Alimentation : Retour depuis l'accueil propose Quitter / Redémarrer --- */
const powerDialog = document.getElementById("power-dialog");
const powerOpen = () => !!powerDialog && !powerDialog.classList.contains("hidden");

function openPowerDialog() {
  if (!powerDialog) return;
  powerDialog.classList.remove("hidden");
  // Focus sur « Redémarrer » : l'action la moins destructrice des deux.
  setTimeout(() => document.getElementById("power-restart")?.focus(), 30);
}

function closePowerDialog() {
  powerDialog?.classList.add("hidden");
  document.querySelector("#screen-home .card")?.focus?.();
}

document.getElementById("power-quit")?.addEventListener("click", async () => {
  closePowerDialog();
  try { await window.FileifyNative?.quitApp?.(); } catch {}
});

document.getElementById("power-restart")?.addEventListener("click", async () => {
  closePowerDialog();
  try { await window.FileifyNative?.restartApp?.(); } catch {}
});

/** Retour télécommande : le seul bouton retour de l'application. */
function handleBack() {
  // Le panneau d'alimentation est modal : Retour le referme d'abord.
  if (powerOpen()) { closePowerDialog(); return; }
  // Le sélecteur d'affiches est une surcouche : Retour le referme d'abord,
  // sans toucher à l'écran d'où l'on vient.
  if (matchPicker) { closeMatchPicker(); return; }
  const dialog = document.getElementById("smb-dialog");
  if (dialog && !dialog.classList.contains("hidden")) { closeSmbDialog(); return; }
  const optimizeDialog = document.getElementById("optimize-dialog");
  if (optimizeDialog && !optimizeDialog.classList.contains("hidden")) { closeOptimizeDialog(); return; }
  // Préparation 4K → 1080p en cours : Retour l'annule (elle ne doit pas
  // tourner des heures ni ouvrir le film après coup).
  if (prepareJob) {
    prepareJob.cancel();
    prepareJob = null;
    showToast("Préparation annulée.");
  }
  if (window.fileifyClosePlayer) { window.fileifyClosePlayer(); return; }

  navEpoch += 1;
  const screen = currentScreen();
  if (screen === "screen-setup") {
    // Dans l'explorateur de dossiers, Retour remonte d'un niveau.
    if (browser?.stack?.length) {
      browser.path = browser.stack.pop();
      browser.selected = null;
      if (browser.source === "network") browser.labels.pop();
      renderBrowser();
      return;
    }
    // Depuis les réglages ouverts depuis l'accueil : retour à l'accueil.
    if (loadConfig()?.folder) { show("screen-home"); return; }
    return;
  }
  if (screen === "screen-home") { openPowerDialog(); return; }
  if (screen === "screen-settings") { show(loadConfig()?.folder ? "screen-home" : "screen-setup"); return; }
  if (screen === "screen-detail" || screen === "screen-category" || screen === "screen-series") {
    goBack();
    return;
  }
  show(loadConfig()?.folder ? "screen-home" : "screen-setup");
}
window.addEventListener("fileify:back", (e) => {
  e.preventDefault();
  // Un panneau ouvert DANS le lecteur (audio, sous-titres) se ferme d'abord :
  // le Retour ne doit pas faire sortir du film.
  if (window.fileifyPlayerBack?.()) return;
  handleBack();
});
function focusFirst(root) { root?.querySelector(".focusable:not([disabled])")?.focus(); }

/* --- Défilement animé (façon Netflix) ----------------------------------
   Le focus se pose d'abord (preventScroll), puis on amène doucement le
   conteneur scrollable concerné. Un déplacement rapide au D-pad relance
   l'animation DEPUIS la position courante (jamais de file d'attente), et
   une animation par conteneur : la page et un rail horizontal peuvent
   bouger ensemble sans se marcher dessus. */
const scrollFrames = new Map(); // élément scrollable -> requestAnimationFrame
const easeOutQuint = (t) => 1 - Math.pow(1 - t, 5);

const scrollTargets = new Map(); // élément -> dernière cible demandée
function animateScroll(el, toTop, toLeft, instant = false) {
  const pending = scrollFrames.get(el);
  const prev = scrollTargets.get(el);
  const fromTop = el.scrollTop;
  const fromLeft = el.scrollLeft;
  const dy = toTop - fromTop;
  const dx = toLeft - fromLeft;
  // Même cible qu'une animation déjà en cours : on la laisse finir. Sans ça,
  // chaque appui relançait l'animation de zéro et elle n'arrivait jamais.
  if (pending && prev && Math.abs(prev.top - toTop) < 2 && Math.abs(prev.left - toLeft) < 2) return;
  if (pending) cancelAnimationFrame(pending);
  scrollFrames.delete(el);
  scrollTargets.set(el, { top: toTop, left: toLeft });
  if (instant) {
    el.scrollTop = toTop;
    el.scrollLeft = toLeft;
    return;
  }
  // Aucun déplacement : on a déjà annulé l'ancienne animation, donc elle ne
  // peut plus continuer vers une cible qui n'est plus la bonne.
  if (Math.abs(dy) < 1 && Math.abs(dx) < 1) return;
  // Durée proportionnelle à la distance, bornée : un petit pas reste vif,
  // un saut de plusieurs rangées ne traverse pas l'écran en trois images.
  // Une réorientation en cours de route reste courte pour ne pas « rebondir ».
  const ms = pending ? 150 : Math.min(400, 150 + Math.hypot(dx, dy) * 0.4);
  const start = performance.now();
  const step = (now) => {
    const p = Math.min(1, (now - start) / ms);
    const e = easeOutQuint(p);
    el.scrollTop = fromTop + dy * e;
    el.scrollLeft = fromLeft + dx * e;
    if (p < 1) scrollFrames.set(el, requestAnimationFrame(step));
    else { scrollFrames.delete(el); scrollTargets.delete(el); }
  };
  scrollFrames.set(el, requestAnimationFrame(step));
}

/**
 * Déplacement dans une grille de vignettes (accueil, catégorie) : la colonne
 * est conservée quand on monte ou descend, et en bout de rangée on enchaîne
 * sur la rangée suivante au lieu de « buter ».
 * C'est la convention d'une télécommande de TV. Le plus proche voisin
 * géométrique, lui, dérivait d'une colonne dès qu'une rangée n'était pas
 * pleine (dernière rangée, dossier de 5 films…) et ne répondait plus du tout
 * au bord de la grille.
 * @returns {HTMLElement|null} null si la grille ne peut pas répondre (l'appelant
 *          retombe alors sur la navigation géométrique, ex. vers les onglets).
 */
function moveInGrid(cur, key) {
  const grid = cur?.closest?.(".grid");
  if (!grid || !cur.classList.contains("card")) return null;
  // Vignettes réellement atteignables : une carte désactivée (film en
  // préparation 1080p) ne doit pas avaler la flèche haut — sinon on restait
  // bloqué sur place, ou la recherche sautait hors de la grille.
  const cards = [...grid.querySelectorAll(".card.focusable:not([disabled])")]
    .filter((el) => el.offsetParent !== null);
  if (cards.length < 2) return null;
  // Rangées : même `top` de mise en page (insensible au focus agrandi).
  const rows = new Map();
  for (const el of cards) {
    const b = layoutBox(el);
    const top = Math.round(b.top);
    if (!rows.has(top)) rows.set(top, []);
    rows.get(top).push({ el, left: b.left });
  }
  const tops = [...rows.keys()].sort((a, b) => a - b);
  const rowAt = (i) => (rows.get(tops[i]) || [])
    .slice().sort((a, b) => a.left - b.left).map((c) => c.el);
  let rowIndex = -1, col = -1;
  for (let i = 0; i < tops.length; i++) {
    const at = rowAt(i).indexOf(cur);
    if (at >= 0) { rowIndex = i; col = at; break; }
  }
  if (rowIndex < 0) return null;
  if (key === "ArrowRight" || key === "ArrowLeft") {
    const step = key === "ArrowRight" ? 1 : -1;
    const row = rowAt(rowIndex);
    const sameRow = row[col + step];
    if (sameRow) return sameRow;
    // Bord de rangée : première (ou dernière) vignette de la rangée voisine.
    const nextRow = rowAt(rowIndex + step);
    if (!nextRow.length) return null;
    return step > 0 ? nextRow[0] : nextRow[nextRow.length - 1];
  }
  const nextRow = rowAt(rowIndex + (key === "ArrowDown" ? 1 : -1));
  if (!nextRow.length) return null;
  // Rangée plus courte, ou trou laissé par une vignette désactivée (film en
  // préparation 1080p) : on se pose sur la vignette la PLUS PROCHE
  // horizontalement. Un simple index décalait la colonne d'un cran.
  const targetX = layoutBox(cur).left + layoutBox(cur).width / 2;
  let pick = nextRow[0], pickDx = Infinity;
  for (const el of nextRow) {
    const b = layoutBox(el);
    const dx = Math.abs(b.left + b.width / 2 - targetX);
    if (dx < pickDx) { pickDx = dx; pick = el; }
  }
  return pick;
}

/** Boîte de mise en page d'un élément, insensible aux transformations CSS
 *  (focus agrandi / remonté) et à la position de défilement. */
function layoutBox(el) {
  let x = 0, y = 0, n = el;
  while (n && n !== document.body) {
    x += n.offsetLeft;
    y += n.offsetTop;
    n = n.offsetParent;
  }
  const w = el.offsetWidth || 0, h = el.offsetHeight || 0;
  return { left: x, top: y, right: x + w, bottom: y + h, width: w, height: h };
}

/** Amène un élément focalisé dans la zone visible de chaque conteneur scrollable. */
function revealFocus(el, instant = false) {
  if (!el) return;
  let node = el.parentElement;
  while (node && node !== document.body && node !== document.documentElement) {
    const cs = getComputedStyle(node);
    const canY = /(auto|scroll)/.test(cs.overflowY) && node.scrollHeight > node.clientHeight + 1;
    const canX = /(auto|scroll)/.test(cs.overflowX) && node.scrollWidth > node.clientWidth + 1;
    if (canY || canX) {
      let r = el.getBoundingClientRect();
      const nr = node.getBoundingClientRect();
      // scroll-padding réserve la place de la barre d'onglets collante et
      // des bords : un élément ne vient jamais se coller sous elle.
      const padT = (parseFloat(cs.scrollPaddingTop) || 0) + 8;
      // Marge basse plus généreuse (≈4,5 % de l'écran) : la rangée du bas
      // garde de l'air sous l'anneau de focus au lieu de coller au bord.
      const padB = (parseFloat(cs.scrollPaddingBottom) || 0) + Math.round(innerHeight * 0.045) + 8;
      const padL = (parseFloat(cs.scrollPaddingLeft) || 0) + 10;
      const padR = (parseFloat(cs.scrollPaddingRight) || 0) + 10;
      let top = node.scrollTop;
      let left = node.scrollLeft;
      // Accueil : on cadre la RANGÉE focalisée, pas la rubrique entière. Une
      // rubrique plus haute que l'écran était centrée sous la barre d'onglets :
      // la ligne visée disparaissait pendant « la descente ».
      if (canY && node.id === "screen-home") {
        // Position réelle de la rangée (sans l'agrandissement du focus).
        const box = layoutBox(el);
        r = { top: box.top - node.scrollTop, bottom: box.bottom - node.scrollTop, height: box.height };
        const nav = node.querySelector(".home-nav");
        const navBottom = nav ? nav.getBoundingClientRect().bottom : 0;
        const bandTop = Math.max(0, navBottom + 12);
        const bandBottom = innerHeight - Math.min(48, innerHeight * 0.08);
        const bandH = Math.max(1, bandBottom - bandTop);
        // Déplacement idéal : centre de la rangée au centre de la zone utile.
        let d = r.top + r.height / 2 - (bandTop + bandH / 2);
        // Bornes : la carte ne passe ni sous la barre d'onglets, ni sous le
        // bord bas de l'écran.
        const maxDown = r.top - bandTop;
        const maxUp = r.bottom - bandBottom;
        if (maxUp > maxDown) d = maxDown;
        else d = Math.min(Math.max(d, maxUp), maxDown);
        top += d;
      } else if (canY) {
        const min = nr.top + padT;
        const max = nr.bottom - padB;
        if (r.top < min) top += r.top - min;
        else if (r.bottom > max) top += r.bottom - max;
      }
      if (canX) {
        const min = nr.left + padL;
        const max = nr.right - padR;
        if (r.left < min) left += r.left - min;
        else if (r.right > max) left += r.right - max;
      }
      const maxTop = Math.max(0, node.scrollHeight - node.clientHeight);
      const maxLeft = Math.max(0, node.scrollWidth - node.clientWidth);
      top = Math.max(0, Math.min(maxTop, top));
      left = Math.max(0, Math.min(maxLeft, left));
      animateScroll(node, top, left, instant);
    }
    node = node.parentElement;
  }
}

/* Vignettes : la grille qui contient l'affiche focalisée est marquée pour
   assombrir légèrement les autres (effet de mise en avant). Fait en JS et
   non en CSS `:has()`, que les anciennes WebView Android TV ignorent. */
let focusedGrid = null;
function markFocusedGrid(target) {
  const grid = target?.closest?.(".card")?.closest?.(".grid") || null;
  // Ne retoucher le DOM que si la grille change : reposer la classe à chaque
  // flèche dans la même grille relançait 9 transitions d'opacité par appui
  // (clignotement de toute la mosaïque pendant le défilement).
  if (grid === focusedGrid) return;
  focusedGrid?.classList.remove("is-focusing");
  focusedGrid = grid;
  focusedGrid?.classList.add("is-focusing");
}
document.addEventListener("focusin", (e) => markFocusedGrid(e.target));
window.addEventListener("blur", () => markFocusedGrid(null));

/* --- Navigation spatiale télécommande (10-foot UI) ---
   Flèches : on cherche le voisin le plus proche dans la direction,
   basé sur les positions réelles (pas un nombre de colonnes estimé).
   Enter/Espace : activer. Retour (Backspace/Échap) : écran précédent. */
document.addEventListener("keydown", (e) => {
  // Un film occupe l'écran : la télécommande pilote le lecteur (natif ou
  // historique), jamais la bibliothèque qu'il recouvre. Sans ce garde, les
  // flèches et OK atterrissaient parfois sur une vignette invisible.
  if (document.body.classList.contains("player-open")) return;
  const key = e.key;
  const field = /^(INPUT|TEXTAREA)$/.test(document.activeElement?.tagName || "");
  // Dans un champ, le clavier système gère le texte, Backspace et Entrée.
  // Seules les flèches verticales quittent le champ vers les boutons.
  if (field && !["ArrowUp", "ArrowDown"].includes(key)) return;
  // Overlays modaux : le focus reste enfermé dans celui qui est ouvert.
  const smbDialog = document.getElementById("smb-dialog");
  const optimizeDialog = document.getElementById("optimize-dialog");
  const openDialog = [smbDialog, optimizeDialog, powerDialog]
    .find((d) => d && !d.classList.contains("hidden"));
  if (["Backspace", "Escape"].includes(key)) {
    e.preventDefault();
    if (openDialog === smbDialog) closeSmbDialog();
    else if (openDialog === optimizeDialog) closeOptimizeDialog();
    else if (openDialog === powerDialog) closePowerDialog();
    else handleBack();
    return;
  }
  if (!["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Enter", " "].includes(key)) return;
  // Panneau d'alimentation : deux boutons côte à côte, flèches gauche/droite.
  if (openDialog === powerDialog) {
    const btns = [document.getElementById("power-quit"), document.getElementById("power-restart")].filter(Boolean);
    if (["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(key)) {
      e.preventDefault();
      const i = btns.indexOf(document.activeElement);
      const next = key === "ArrowLeft" || key === "ArrowUp"
        ? (i <= 0 ? btns.length - 1 : i - 1)
        : (i + 1) % btns.length;
      btns[next]?.focus();
      return;
    }
    return;
  }
  // On limite la recherche à l'écran affiché : sur l'accueil, mesurer aussi
  // les éléments des fiches et des réglages coûtait cher à chaque flèche.
  const scope = openDialog || document.getElementById(currentScreen()) || document;
  const items = [...scope.querySelectorAll(".focusable:not([disabled])")]
    .filter((el) => el.offsetParent !== null);
  const cur = document.activeElement;
  // Ne jamais refocaliser un élément caché (ancien écran) quand le focus est
  // perdu : on prend le premier élément VISIBLE de la portée courante.
  // Focus perdu (liste reconstruite par une synchro, fiche refermée…) : on
  // revient sur la dernière vignette utilisée, jamais sur le menu du haut.
  // Prendre « le premier élément de l'écran » y faisait sauter sans raison.
  if (!items.includes(cur)) {
    const back = items.includes(homeFocusMemory) ? homeFocusMemory : null;
    (back || items.find((el) => el.closest("#sections")) || items[0])?.focus();
    e.preventDefault();
    return;
  }
  if (key === "Enter" || key === " ") return; // le bouton natif gère le clic
  e.preventDefault();
  // Réglages : depuis le contenu, la flèche gauche revient TOUJOURS sur la
  // catégorie ouverte. Aller sur l'onglet voisin changerait la page sous le
  // doigt, puisque le panneau suit le focus du menu.
  if (key === "ArrowLeft" && cur.closest("#screen-settings .settings-body")) {
    const tab = settingsTabs.find((el) => el.classList.contains("is-active"));
    if (tab) { tab.focus({ preventScroll: true }); return; }
  }
  // Symétrique : la flèche droite entre dans la page ouverte, sur son premier
  // contrôle. La géométrie seule n'y arrivait pas (le menu est collé en haut,
  // les boutons sont plus bas : aucun chevauchement vertical).
  if (key === "ArrowRight" && cur.closest("#settings-nav")) {
    const page = settingsPages.find((el) => !el.classList.contains("hidden"));
    const first = page?.querySelector(".focusable:not([disabled])");
    if (first) { first.focus({ preventScroll: true }); return; }
  }
  // Positions de MISE EN PAGE, pas les rectangles affichés : la carte
  // focalisée est agrandie et remontée de 5 px par sa transition, ce qui
  // faisait paraître ses voisines « en dessous » et faisait sauter le focus
  // sur le côté quand on appuyait sur ↓ en fin de rangée.
  const r = layoutBox(cur);
  const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
  const horizontal = key === "ArrowRight" || key === "ArrowLeft";
  // Barre du haut (Films / Séries / Catégories, réglages) : elle ne s'atteint
  // QUE depuis la toute première rangée de l'accueil. Depuis une rangée plus
  // basse, la flèche haut reste dans la grille même si la vignette juste
  // au-dessus est indisponible. L'en-tête est collant : ses coordonnées de
  // mise en page le placent artificiellement « sous » les vignettes, donc la
  // géométrie seule ne suffit pas à l'exclure.
  let pool = items;
  const homeSections = !openDialog && cur.closest("#sections");
  if (key === "ArrowUp" && homeSections) {
    const firstTop = Math.min(...[...homeSections.querySelectorAll(".card")]
      .filter((el) => el.offsetParent !== null)
      .map((el) => layoutBox(el).top));
    if (layoutBox(cur).top <= firstTop + 4) {
      const tab = $("home-nav").querySelector(".home-nav-tab.active:not(.hidden)") ||
        $("home-nav").querySelector(".home-nav-tab:not(.hidden)");
      if (tab) { tab.focus({ preventScroll: true }); return; }
    } else {
      pool = items.filter((el) => !el.closest("#home-nav, #btn-settings"));
    }
  }
  const choose = (requireOverlap) => {
    let best = null, bestScore = Infinity;
    for (const el of pool) {
      if (el === cur) continue;
      const b = layoutBox(el);
      const x = b.left + b.width / 2, y = b.top + b.height / 2;
      const dx = x - cx, dy = y - cy;
      const inDir = key === "ArrowRight" ? dx > 4 : key === "ArrowLeft" ? dx < -4 : key === "ArrowDown" ? dy > 4 : dy < -4;
      if (!inDir) continue;
      // Pas de saut en diagonale : une flèche horizontale exige de rester sur
      // la même bande verticale, une flèche verticale sur la même colonne.
      const overlapX = Math.min(r.right, b.right) - Math.max(r.left, b.left);
      const overlapY = Math.min(r.bottom, b.bottom) - Math.max(r.top, b.top);
      if (requireOverlap) {
        if (horizontal ? overlapY < Math.min(r.height, b.height) * 0.5
                       : overlapX < Math.min(r.width, b.width) * 0.25) continue;
      }
      // Score : distance principale + pénalité si décalé sur l'autre axe
      const main = horizontal ? Math.abs(dx) : Math.abs(dy);
      const cross = horizontal ? Math.abs(dy) : Math.abs(dx);
      const score = main + cross * 2.2;
      if (score < bestScore) { bestScore = score; best = el; }
    }
    return best;
  };
  // Deux passes verticales : d'abord le voisin vraiment aligné, puis (s'il n'y
  // en a aucun) le plus proche au-dessus/en dessous. Sans cette seconde passe,
  // la première vignette d'une rangée ne pouvait pas rejoindre la barre
  // d'onglets centrée — donc l'engrenage des réglages devenait inatteignable.
  // En horizontal, jamais de repli : en fin de rangée, on reste sur place
  // plutôt que de sauter en diagonale sur la rangée suivante.
  const best = moveInGrid(cur, key) || choose(true) || (horizontal ? null : choose(false));
  if (best) {
    // Le focus se pose sans faire sauter la page, puis le défilement est
    // animé (relancé depuis la position courante si on insiste sur la touche).
    best.focus({ preventScroll: true });
    const screen = document.getElementById(currentScreen());
    if (screen && (screen.id === "screen-detail" || screen.id === "screen-series")) {
      // Fiche et série tiennent en entier dans la fenêtre : les flèches ne
      // font défiler QUE le rail horizontal concerné (suggestions, épisodes,
      // saisons). La page, elle, ne bouge jamais.
      const row = best.closest(".similar-row, .episode-pane, .season-tabs");
      if (row) {
        const br = best.getBoundingClientRect();
        const rr = row.getBoundingClientRect();
        if (br.left < rr.left) animateScroll(row, row.scrollTop, Math.max(0, row.scrollLeft - (rr.left - br.left) - 10));
        else if (br.right > rr.right) animateScroll(row, row.scrollTop, row.scrollLeft + (br.right - rr.right) + 10);
      }
      if (screen.scrollTop) screen.scrollTop = 0;
    } else {
      revealFocus(best);
    }
  }
});

// Libellés compacts pour les vignettes (sinon coupés dans les petites cartes).
const SHORT_LABEL = {
  "Dolby Digital (AC3)": "Dolby Digital",
  "Dolby Digital Plus (E-AC3)": "Dolby Digital+",
  "DTS-HD MA": "DTS-HD",
  "Dolby TrueHD": "TrueHD",
  "Dolby Vision": "Vision",
};
const shortLabel = (t) => SHORT_LABEL[t] || t;

/** Résolution réellement affichée : jamais plus grande que le panneau. */
function effectiveResolution(m) {
  // La fiche annonce la qualité DU FILM (4K, 1080p, 720p, 480p), pas la
  // définition de la dalle : un 4K reste « 4K » même lu sur une TV 1080p.
  const label = qualityLabel({ width: Number(m?.width) || 0, height: Number(m?.height) || 0 });
  if (label) return label;
  // Cache écrit par une version précédente (« 1648p ») : on le normalise.
  const source = String(m?.label || "");
  const legacy = /^(\d{3,4})p$/.exec(source);
  if (legacy) return qualityLabel({ height: Number(legacy[1]) }) || "";
  return source && source !== "?" ? source : "";
}

/** Format audio réellement restitué par la sortie de l'appareil. */
function effectiveAudioLabel(m = {}) {
  const audio = (m.audio || []).filter(Boolean);
  if (!audio.length) return "";
  const channels = Number(caps?.audioChannels) || 2;
  const stereo = caps?.stereo ?? channels <= 2;
  // Sur l'APK, c'est la TV qui décode : DTS/TrueHD restent annoncés tels quels
  // même sur une sortie stéréo. Seul l'Atmos y est réellement downmixé.
  if (caps?.native) {
    if (stereo && isAtmosAudio(audio[0])) return "Stéréo";
    return shortLabel(audio[0]);
  }
  // Version web : sortie stéréo ou codec absent du navigateur -> AAC stéréo.
  if (stereo || !isAudioPlayable(audio[0])) return "Stéréo";
  const supported = audio.filter((t) => supportsAudio(t, caps));
  return shortLabel(supported[0] || audio[0]);
}

function mediaBadges(m = {}) {
  // On ne badge QUE les formats que la TV peut afficher/décoder.
  // La résolution est bornée au panneau, l'audio au format de sortie réel.
  const hdr = (m.hdr || []).filter((t) => supportsHdr(t, caps));
  const audio = effectiveAudioLabel(m);
  const res = effectiveResolution(m);
  const html = [];
  if (res) html.push(`<span class="tag tag-res">${res}</span>`);
  if (audio) html.push(`<span class="tag ${audio.includes("Atmos") ? "tag-hi" : ""}">${audio}</span>`);
  for (const t of hdr) {
    if (!t) continue;
    html.push(`<span class="tag ${t.includes("Vision") ? "tag-hi" : ""}">${shortLabel(t)}</span>`);
  }
  return html.join("");
}

function badges(item) {
  // Aucune information technique sans lecture réelle du fichier : un badge
  // déduit du nom (« 1080p », « DTS ») peut mentir. La fiche déclenche la
  // lecture des propriétés (ensureMovieMedia) et les badges apparaissent.
  return item.media?.fromFile ? mediaBadges(item.media) : "";
}

/** Propriétés du premier épisode, lues une seule fois par série. */
function seriesBadges(node) {
  normalizeSeriesOrder(node);
  return mediaBadges(node.media?.fromFile ? node.media : {});
}

/**
 * Lit les propriétés du premier épisode (ffprobe / plugin natif) : la série
 * affiche la qualité réelle d'un fichier, jamais celle déduite du nom.
 */
async function ensureSeriesMedia(node) {
  if (!node?.episodes?.length || node.media?.fromFile) return;
  const ep = node.episodes[0];
  const info = await readFileInfo(ep.path).catch(() => null);
  if (!info || (!info.width && !info.height && !info.audioCodec && !info.videoCodec)) return;
  node.media = parseMedia(ep.name, info);
  if (activeSeries === node && currentScreen() === "screen-series") {
    $("series-badges").innerHTML = seriesBadges(node);
  }
}

/** "1997 · ★ 6.6" — sans puces vides. */
function metaLine(item) {
  return [item.year, item.rating && item.rating !== "—" ? `★ ${item.rating}` : ""]
    .filter(Boolean).join(" · ");
}

/* ------------------------------------------------------------------
   Médiathèque : Films / Séries / Catégories
   ------------------------------------------------------------------ */

/**
 * Construit un film. On cherche d'abord sur le NOM DE FICHIER ; s'il ne donne
 * rien (film renommé sur le NAS), on réessaie avec le TITRE INSCRIT DANS LE
 * FICHIER (propriétés → Détails → Titre), qui garde le nom d'origine.
 */
const builtByPath = new Map(); // chemin -> film déjà construit

/**
 * Prépare une fiche SANS aucune requête réseau : affiche et fond distants,
 * métadonnées reconstruites depuis le nom. C'est ce qui permet d'afficher
 * l'accueil tout de suite, sans attendre une seule image.
 */
function primeMovieItem(item) {
  if (!item) return item;
  // URL reconstruite depuis le chemin, jamais reprise du snapshot : une URL
  // enregistrée par une session précédente est en w342, insuffisante sur 4K.
  item.poster = item.posterPath ? posterUrl(item.posterPath) : (item.posterRemote || "");
  // Fond : utile seulement sur la fiche, jamais sur la grille. Il reste
  // distant ici et n'est téléchargé qu'à l'ouverture (plus ~50 fonds et donc
  // ~50 requêtes en moins à chaque démarrage).
  item.backdrop = item.backdropPath ? backdropUrl(item.backdropPath) : (item.backdropRemote || "");
  // Ancien snapshot sans media : on reconstruit au moins depuis le nom du
  // fichier. La fiche fera ensuite une lecture ffprobe si nécessaire.
  if (!item.media && (item.file || item.path)) {
    const p = groupAndPick([item.file || item.path], cleanFileName, device)[0];
    if (p?.media) item.media = p.media;
  }
  return item;
}

async function hydrateSeriesNode(node) {
  if (node?.kind === "series") normalizeSeriesOrder(node);
  if (node?.tmdb) {
    const t = node.tmdb;
    t.poster = t.posterPath
      ? await getImageUrl(t.posterPath, posterUrl(t.posterPath))
      : "";
    // Fond distant : chargé par la fiche / les vignettes d'épisode, pas ici.
    t.backdrop = t.backdropPath ? backdropUrl(t.backdropPath) : "";
  }
  for (const child of node?.children || []) await hydrateSeriesNode(child);
  return node;
}

/**
 * Complète les affiches depuis le cache local, en arrière-plan et sans
 * bloquer l'affichage : la carte déjà dessinée reçoit le blob seulement si
 * son image distante n'est pas arrivée. Une vignette qui aurait échoué est
 * ainsi réparée sans recharger l'accueil.
 */
async function warmPosters(items, cards) {
  await Promise.all((items || []).map(async (it) => {
    if (!it?.posterPath) return;
    while (playerIsOpen()) await new Promise((r) => setTimeout(r, 1000));
    const url = await getImageUrl(it.posterPath, posterUrl(it.posterPath)).catch(() => "");
    if (!url) return;
    it.poster = url;
    const img = cards?.get(it.path)?.querySelector("img");
    if (img && !(img.complete && img.naturalWidth) && img.getAttribute("src") !== url) {
      img.src = url;
    }
  }));
}

async function hydrateCachedLibrary(lib) {
  // En parallèle : chaque affiche manquante est une lecture IndexedDB (ou un
  // téléchargement), les enchaîner allongeait le démarrage sans raison.
  await Promise.all([
    ...(lib.series || []).map(hydrateSeriesNode),
    ...(lib.categories || []).map(hydrateSeriesNode),
  ]);
  return lib;
}

/** Copie sans URL blob (invalides au prochain lancement) pour IndexedDB. */
function snapshotPayload(lib, movies) {
  const cleanLib = JSON.parse(JSON.stringify(lib, (key, value) =>
    key === "poster" || key === "backdrop" ? "" : value));
  return {
    lib: cleanLib,
    movies: (movies || []).map(({ poster, backdrop, ...rest }) => rest),
  };
}

async function buildMovieItem(entry) {
  // Même fichier demandé deux fois (grille « Films » puis vignette de sa
  // catégorie) : on réutilise le résultat au lieu de refaire le travail.
  const known = builtByPath.get(entry.path);
  if (known) return known;
  const p = groupAndPick([entry.name], cleanFileName, device)[0];
  if (!p) return null;
  // Métadonnées internes (titre d'origine + durée) : le titre sert de second
  // essai si le nom de fichier est inconnu, la durée départage les candidats.
  const info = await readFileInfo(entry.path).catch(() => ({}));
  // ffprobe (TV) donne la vraie résolution et le codec audio ; le nom du
  // fichier reste le repli quand le média n'a pas pu être lu.
  if (info.width || info.height || info.audioCodec || info.videoCodec) {
    p.media = parseMedia(entry.name, info);
  }
  // Le dossier parent (ex. « Florence Foresti ») sert de contexte de recherche
  // quand le nom du fichier seul ne suffit pas à identifier le film.
  const opts = { folder: folderContext(entry.path) };
  if (info.durationSec) opts.runtimeSec = info.durationSec;
  // Correspondances déjà écartées à la main (sélecteur d'affiches) : on reprend
  // à la suivante, même après un redémarrage ou une resynchronisation.
  const skipIds = await getRematchIds(entry.path).catch(() => []);
  if (skipIds.length) opts.skipIds = skipIds;
  let movie = await searchMovie(entry.name, TMDB_TOKEN, opts).catch(() => null);
  if (!movie && info.title) {
    movie = await searchMovie(info.title, TMDB_TOKEN, opts).catch(() => null);
  }
  const built = {
    ...p,
    // Nom d'origine conservé : c'est la seule source de recherche fiable
    // pour le sélecteur d'affiches (un content:// ne donne aucun résultat,
    // et le titre affiché peut déjà être celui d'un mauvais match).
    name: entry.name,
    file: entry.path,
    path: entry.path,
    // Durée réelle : sert à ne jamais confondre deux films différents qui
    // porteraient le même titre/année lors du rapprochement des versions.
    durationSec: info.durationSec || null,
    title: movie?.title || p.query,
    year: movie?.year || p.year || "",
    rating: movie?.rating || "—",
    poster: movie?.poster || "",
    backdrop: movie?.backdrop || "",
    posterPath: movie?.posterPath || "",
    backdropPath: movie?.backdropPath || "",
    posterRemote: movie?.posterPath ? posterUrl(movie.posterPath) : "",
    backdropRemote: movie?.backdropPath ? backdropUrl(movie.backdropPath) : "",
    overview: movie?.overview || "",
    tmdbId: movie?.id || null,
    genreIds: movie?.genreIds || [],
    matchIndex: movie?.matchIndex || 0,
    matchTotal: movie?.matchTotal || 0,
    matchSkip: skipIds,
  };
  builtByPath.set(entry.path, built);
  return built;
}

/** Films pour les suggestions : un seul exemplaire par fichier, jamais d'épisode. */
function addToLibrary(item) {
  if (item && !library.some((x) => x.path === item.path)) library.push(item);
}

const fallbackFirst = (text) => String(text || "·").charAt(0);

const escapeXml = (text) => String(text || "").replace(/[&<>"']/g, (c) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;",
}[c]));

/** Affiche de secours générée avec un titre (catégorie ou film sans visuel). */
const titlePosterCache = new Map();
function makeTitlePoster(title, kind = "CATÉGORIE") {
  const key = `${kind}|${title}`;
  if (titlePosterCache.has(key)) return titlePosterCache.get(key);
  const words = String(title || "Sans titre").trim().split(/\s+/).filter(Boolean);
  const lines = [];
  let line = "";
  for (const word of words) {
    const next = line ? `${line} ${word}` : word;
    if (next.length > 18 && line) { lines.push(line); line = word; }
    else line = next;
  }
  if (line) lines.push(line);
  const shown = lines.slice(0, 3);
  if (lines.length > 3) shown[2] = `${shown[2].slice(0, 17)}…`;
  const text = shown.map((l, i) => `<tspan x="300" dy="${i ? 64 : 0}">${escapeXml(l)}</tspan>`).join("");
  const label = kind
    ? `<text x="300" y="760" text-anchor="middle" fill="#ff2b2b" font-family="system-ui,-apple-system,Segoe UI,Roboto,sans-serif" font-size="21" font-weight="700" letter-spacing="6">${escapeXml(kind)}</text>`
    : "";
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="900" viewBox="0 0 600 900"><defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#1b1b20"/><stop offset="1" stop-color="#050506"/></linearGradient></defs><rect width="600" height="900" fill="url(#g)"/><rect x="44" y="44" width="512" height="812" rx="28" fill="none" stroke="#ffffff" stroke-opacity=".13"/><text x="300" y="390" text-anchor="middle" fill="#f5f5f7" font-family="system-ui,-apple-system,Segoe UI,Roboto,sans-serif" font-size="52" font-weight="700">${text}</text>${label}</svg>`;
  const url = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  titlePosterCache.set(key, url);
  return url;
}

/**
 * Vignette : affiche + TITRE + « année · note » uniquement.
 * Les badges (format vidéo/audio) sont réservés à la fiche du film : sur la
 * grille ils prenaient trop de place.
 * Titre sur UNE ligne ; s'il est plus long que la vignette, il défile quand
 * la vignette a le focus (télécommande), pour être lu en entier.
 */
function cardShell({ poster, fallbackPoster, titlePosterUrl, title, meta, onLongPress }) {
  const btn = document.createElement("button");
  btn.className = "card focusable";
  // Chaîne de secours : affiche du film, image de la catégorie, puis affiche
  // générée avec le titre de la catégorie. Une carte ne reste jamais vide.
  // Tout le texte vient de noms de fichiers/dossiers : il est inséré avec
  // textContent, jamais dans un innerHTML (un nom de fichier peut contenir
  // des balises HTML).
  const sources = [poster, fallbackPoster, titlePosterUrl]
    .filter(Boolean)
    .filter((src, i, all) => all.indexOf(src) === i);
  let sourceIndex = 0;

  const img = sources.length ? document.createElement("img") : null;
  let art = null;
  if (img) {
    img.alt = "";
    // Chargement immédiat : le lazy-load ne déclenchait l'image qu'en
    // approchant la carte au focus, d'où une affiche vide au démarrage. Les
    // affiches sont en cache local (blob) : les charger toutes est peu coûteux.
    img.loading = "eager";
    // Décodage hors du thread principal : une grille entière d'affiches ne
    // bloque plus la première image au moment où le focus arrive.
    img.decoding = "async";
    // Affiche typographique derrière l'affiche distante : sur une TV lente,
    // TMDB peut mettre plusieurs secondes par vignette. La carte montre donc
    // tout de suite le titre lisible au lieu d'un rectangle noir, puis
    // l'affiche recouvre ce fond dès qu'elle est décodée.
    if (/^https?:/.test(sources[0]) && titlePosterUrl) {
      art = document.createElement("img");
      art.className = "card-art";
      art.alt = "";
      art.src = titlePosterUrl;
      btn.appendChild(art);
    }
    img.src = sources[0];
    btn.appendChild(img);
  } else {
    const fallback = document.createElement("span");
    fallback.className = "card-fallback";
    fallback.textContent = fallbackFirst(title);
    btn.appendChild(fallback);
  }

  const body = document.createElement("span");
  body.className = "card-body";
  const titleEl = document.createElement("span");
  titleEl.className = "card-title";
  titleEl.textContent = title || "";
  const metaEl = document.createElement("span");
  metaEl.className = "card-meta";
  metaEl.textContent = meta || "";
  body.append(titleEl, metaEl);
  btn.appendChild(body);

  img?.addEventListener("error", () => {
    sourceIndex++;
    if (sourceIndex < sources.length) {
      img.src = sources[sourceIndex];
      return;
    }
    // L'affiche typographique de fond montre déjà le titre : inutile d'y
    // superposer une simple initiale. On garde l'image (invisible) pour que
    // la carte conserve sa hauteur et que l'affiche de fond reste alignée.
    if (art) {
      img.style.visibility = "hidden";
      return;
    }
    img.remove();
    const fallback = document.createElement("span");
    fallback.className = "card-fallback";
    fallback.textContent = fallbackFirst(title);
    btn.prepend(fallback);
  });

  // Titre sur deux lignes : plus de défilement automatique au focus (il
  // faisait « sauter » le texte à chaque déplacement à la télécommande).
  btn.addEventListener("focus", () => btn.classList.add("is-focused"));
  btn.addEventListener("blur", () => btn.classList.remove("is-focused"));
  if (onLongPress) attachLongPress(btn, onLongPress);
  return btn;
}

function movieCard(item, fallbackPoster = "", titlePosterUrl = "") {
  const btn = cardShell({
    // L'affiche locale (blob IndexedDB) d'abord : elle est déjà téléchargée,
    // donc l'accueil reste complet même si TMDB est lent ou hors-ligne.
    poster: item.poster || (item.posterPath ? posterUrl(item.posterPath) : ""),
    fallbackPoster,
    titlePosterUrl: titlePosterUrl || makeTitlePoster(item.title, ""),
    title: item.title,
    meta: metaLine(item),
    // Appui court : la fiche. Appui long : le menu de correspondance TMDB.
    onLongPress: () => openMatchPicker(item),
  });
  btn.dataset.path = item.path || "";
  btn.addEventListener("click", () => openDetail(item));
  return btn;
}

function seriesCard(node) {
  normalizeSeriesOrder(node);
  const t = node.tmdb || {};
  const seasons = node.seasons?.length > 1 ? `${node.seasons.length} saisons` : `Saison ${node.seasons?.[0] ?? 1}`;
  const btn = cardShell({
    poster: t.poster || (t.posterPath ? posterUrl(t.posterPath) : ""),
    title: t.title || node.name,
    meta: [t.year, seasons].filter(Boolean).join(" · "),
    titlePosterUrl: makeTitlePoster(t.title || node.name, "SÉRIE"),
    onLongPress: () => openMatchPicker(node),
  });
  btn.dataset.path = node.path || node.name || "";
  btn.addEventListener("click", () => openSeries(node));
  return btn;
}

function categoryCard(node, poster) {
  const n = countCategory(node);
  const btn = cardShell({
    poster: poster || "",
    title: node.name,
    meta: `${n} vidéo${n > 1 ? "s" : ""}`,
    // Regroupement sans affiche TMDB (« Sketchs », « Dragon ball ») : une
    // affiche typographique avec le nom, pas une simple initiale sur fond noir.
    titlePosterUrl: makeTitlePoster(node.name, "CATÉGORIE"),
  });
  btn.addEventListener("click", () => openCategory(node, poster));
  return btn;
}

function shelf(title, cards) {
  const sec = document.createElement("section");
  sec.className = "shelf";
  const h = document.createElement("h3");
  h.className = "shelf-title";
  h.textContent = title;
  const g = document.createElement("div");
  g.className = "grid";
  g.setAttribute("role", "grid");
  cards.forEach((c) => g.appendChild(c));
  sec.append(h, g);
  return sec;
}

/* --- barre de navigation haute : Films / Séries / Catégories --- */
const HOME_SECTIONS = ["films", "series", "categories"];

function setHomeNavActive(name) {
  $("home-nav").querySelectorAll("[data-section]").forEach((btn) => {
    const on = btn.dataset.section === name;
    btn.classList.toggle("active", on);
    btn.setAttribute("aria-current", on ? "page" : "false");
  });
}

function refreshHomeNav() {
  const nav = $("home-nav");
  const sections = $("sections");
  const available = HOME_SECTIONS.filter((name) =>
    !!sections.querySelector(`.shelf[data-section="${name}"] .card`));
  nav.querySelectorAll("[data-section]").forEach((btn) => {
    const has = available.includes(btn.dataset.section);
    btn.classList.toggle("hidden", !has);
    btn.disabled = !has;
  });
  nav.classList.toggle("hidden", !available.length);
  if (!available.length) return;
  const current = nav.querySelector(".home-nav-tab.active")?.dataset.section;
  setHomeNavActive(available.includes(current) ? current : available[0]);
}

function focusHomeSection(name) {
  const sec = $("sections").querySelector(`.shelf[data-section="${name}"]`);
  const card = sec?.querySelector(".card");
  if (!card) return;
  setHomeNavActive(name);
  // Pas de scrollIntoView : il sautait d'un coup et plaquait la rubrique sous
  // la barre d'onglets collante. On cadre la rangée avec la même animation que
  // les flèches.
  card.focus({ preventScroll: true });
  revealFocus(card);
}

$("home-nav").addEventListener("click", (e) => {
  const btn = e.target.closest?.("[data-section]");
  if (btn && !btn.disabled) focusHomeSection(btn.dataset.section);
});
$("sections").addEventListener("focusin", (e) => {
  const sec = e.target.closest?.(".shelf[data-section]");
  if (sec) setHomeNavActive(sec.dataset.section);
  const card = e.target.closest?.(".card");
  if (card) homeFocusMemory = card; // retour depuis une fiche : on la retrouve
});
// Flèche bas sur un onglet : on ouvre SA rubrique (et pas une vignette
// quelconque trouvée par géométrie, qui pouvait appartenir à la rubrique
// précédente quand la liste défilait). Flèche haut : plus rien à faire, les
// onglets sont sur la première ligne ; les réglages sont à leur droite et se
// rejoignent à la flèche droite (il n'y a plus d'engrenage isolé au-dessus).
$("home-nav").addEventListener("keydown", (e) => {
  const tab = e.target.closest?.("[data-section]");
  if (!tab) return;
  if (e.key === "ArrowUp") {
    e.preventDefault();
    e.stopPropagation();
    return;
  }
  if (e.key !== "ArrowDown") return;
  e.preventDefault();
  e.stopPropagation();
  focusHomeSection(tab.dataset.section);
});
// Et retour : engrenage → onglet de la rubrique affichée.
$("btn-settings").addEventListener("keydown", (e) => {
  if (e.key !== "ArrowDown" && e.key !== "ArrowLeft") return;
  const nav = $("home-nav");
  if (nav.classList.contains("hidden")) return;
  const tab = nav.querySelector(".home-nav-tab.active:not(.hidden)") ||
    nav.querySelector(".home-nav-tab:not(.hidden)");
  if (!tab) return;
  e.preventDefault();
  e.stopPropagation();
  tab.focus({ preventScroll: true });
});

/**
 * Premier film DIRECT d'une catégorie : illustre les dossiers de collection
 * (« Austin Power », « Spider Man »). Un simple regroupement (« Sketchs ») n'a
 * pas de film à la racine : il garde une tuile neutre avec ses initiales.
 */
const firstMovieEntry = (node) => node.movies?.[0] || null;

/**
 * Affiche d'un dossier-catégorie (y compris un sous-dossier d'artiste dans
 * « Sketch ») : la photo de la personnalité si le nom du dossier correspond
 * exactement (Florence Foresti, Jarry…), sinon l'affiche du premier film.
 */
async function categoryCover(node, depth = 0) {
  const first = firstMovieEntry(node);
  const [person, item] = await Promise.all([
    searchPerson(node.name, TMDB_TOKEN).catch(() => null),
    first ? buildMovieItem(first).catch(() => null) : Promise.resolve(null),
  ]);
  if (item) addToLibrary(item);
  const own = person?.profile || item?.poster || "";
  if (own) return own;
  // Collection sans film à la racine ("Dragon ball" -> "Dragon Ball Z" / "Dragon
  // Ball Super") : on emprunte l'affiche du premier enfant qui en a une.
  if (depth >= 2) return "";
  for (const child of node.children || []) {
    if (child.kind === "series") {
      const p = child.tmdb?.poster
        || (child.tmdb?.posterPath ? posterUrl(child.tmdb.posterPath) : "");
      if (p) return p;
      continue;
    }
    const p = await categoryCover(child, depth + 1);
    if (p) return p;
  }
  return "";
}

/**
 * Écran de synchronisation : fond noir, la phrase, la barre rouge, le %.
 * La progression est réelle (films traités / total estimé), pas décorative.
 */
function startSync() {
  const el = $("screen-sync");
  const fill = $("sync-fill");
  const pct = $("sync-pct");
  let shown = 0;
  const render = (p) => {
    const v = Math.max(0, Math.min(100, Math.round(p)));
    fill.style.width = `${v}%`;
    pct.textContent = `${v} %`;
  };
  render(0);
  el.classList.remove("hidden");
  return {
    set(p) { if (p <= shown) return; shown = p; render(p); },
    hide() { el.classList.add("hidden"); },
  };
}

async function loadCachedCatalogue(cfg) {
  catalogueToken += 1;
  const cached = await getCatalogueSnapshot(cfg.folder).catch(() => null);
  if (!cached) { loadCatalogue(cfg); return; }
  try {
    // Pas d'écran de synchronisation : la bibliothèque locale est déjà prête.
    await loadCatalogueInner(cfg, { set() {}, hide() {} }, cached);
  } catch (e) {
    console.warn("[Fileify] Cache bibliothèque illisible, rescan :", e);
    loadCatalogue(cfg);
    return;
  }
  // La bibliothèque est déjà à l'écran. Quelques secondes plus tard, on
  // compare UNIQUEMENT la liste des fichiers du serveur à celle qui a été
  // synchronisée : aucun ffprobe, aucun appel TMDB si rien n'a bougé.
  setTimeout(() => { checkLibraryChanges(cfg, cached).catch(() => {}); }, 1500);
}

/**
 * Vérification de lancement : la liste du dossier est comparée au catalogue
 * déjà synchronisé.
 *
 *  - aucun fichier ajouté ni retiré → on ne fait rien du tout ;
 *  - sinon → synchronisation incrémentale : les fiches connues sont réutilisées
 *    telles quelles, seuls les fichiers ajoutés sont sondés (ffprobe) et
 *    recherchés sur TMDB, les disparus sont retirés.
 *
 * Jamais pendant une lecture ni depuis un autre écran : on ne vole pas la
 * main à l'utilisateur.
 */
async function checkLibraryChanges(cfg, cached) {
  if (!cfg?.folder || backgroundSyncRunning || catalogueLoading) return;
  // Ni pendant une lecture, ni depuis un autre écran, ni sous un dialogue :
  // on ne vole pas la main à l'utilisateur (et on évite un listage réseau
  // inutile s'il regarde déjà un film).
  const dialogOpen = ["smb-dialog", "optimize-dialog"].some((id) => {
    const d = document.getElementById(id);
    return d && !d.classList.contains("hidden");
  });
  if (currentScreen() !== "screen-home" || document.getElementById("fileify-player") || dialogOpen) return;
  const token = catalogueToken;
  let fresh;
  try {
    fresh = await scanMediaLibrary(cfg.folder);
  } catch {
    return; // serveur éteint : la bibliothèque en cache reste affichée
  }
  // Une autre synchro (ou un autre dossier) a démarré pendant le listage :
  // ce résultat ne correspond plus à ce qui est affiché.
  if (token !== catalogueToken || loadConfig()?.folder !== cfg.folder) return;
  const paths = libraryPaths(fresh);
  const diff = diffCatalog(await getCatalog(), paths);
  if (!diff.added.length && !diff.removed.length) return;
  if (currentScreen() !== "screen-home" || document.getElementById("fileify-player")) return;
  backgroundSyncRunning = true;
  try {
    await loadCatalogueInner(cfg, { set() {}, hide() {} }, cached, { incremental: true, fresh });
  } catch (e) {
    console.warn("[Fileify] Mise à jour incrémentale impossible :", e);
  } finally {
    backgroundSyncRunning = false;
  }
}

async function loadCatalogue(cfg) {
  catalogueToken += 1;
  const sync = startSync();
  // Laisse le navigateur peindre l'écran de synchro avant le travail lourd :
  // sans ça, l'écran n'apparaît qu'une fois le scan terminé. Le délai de
  // secours évite de bloquer si requestAnimationFrame ne tourne pas (onglet
  // en arrière-plan).
  await new Promise((r) => {
    let settled = false;
    const go = () => { if (!settled) { settled = true; r(); } };
    requestAnimationFrame(() => requestAnimationFrame(go));
    setTimeout(go, 120);
  });
  try {
    catalogueLoading = true;
    await loadCatalogueInner(cfg, sync);
  } finally {
    sync.set(100);
    await new Promise((r) => setTimeout(r, 280));
    sync.hide();
    catalogueLoading = false;
  }
  // La préparation 1080p ne démarre JAMAIS toute seule : elle sondait la
  // bibliothèque entière (90 s de ffprobe SMB) puis lançait des heures
  // d'encodage avec un service de premier plan et un verrou d'éveil, pendant
  // que l'utilisateur naviguait ou lançait un film. Elle reste disponible
  // dans Réglages → Adapter les vidéos à cette TV.
}

/** Tous les chemins réels de la bibliothèque : films, catégories, épisodes. */
function libraryPaths(lib) {
  const out = [];
  const flatten = (node) => {
    (node.movies || []).forEach((m) => out.push(m.path));
    (node.children || []).forEach(flatten);
  };
  (lib?.movies || []).forEach((m) => out.push(m.path));
  (lib?.categories || []).forEach(flatten);
  (lib?.series || []).forEach((s) => (s.episodes || []).forEach((e) => out.push(e.path)));
  return out;
}

/**
 * Rendu de la bibliothèque.
 * @param {object} cached snapshot précédent (démarrage rapide)
 * @param {{incremental?:boolean, fresh?:object}} opts incremental = seule la
 *   liste a été relue ; les fiches déjà construites sont réutilisées et seuls
 *   les fichiers ajoutés/retirés changent.
 */
async function loadCatalogueInner(cfg, sync, cached = null, opts = {}) {
  const { incremental = false, fresh = null } = opts;
  show("screen-home");
  $("status").textContent = "…";
  $("sections").innerHTML = "";
  refreshHomeNav();
  library = [];
  let scanError = "";
  const fromCache = !!cached?.lib && !incremental;

  if (fromCache) {
    // Aucun scan, aucun appel TMDB : on repart de la bibliothèque enregistrée.
    lib = {
      movies: cached.lib.movies || [],
      categories: cached.lib.categories || [],
      series: cached.lib.series || [],
    };
    builtByPath.clear();
    // Aucune attente réseau ici : la grille se dessine avec les URL distantes
    // (ou l'affiche générée) et les blobs IndexedDB arrivent après coup. Avant,
    // deux requêtes par film (affiche + fond) partaient en parallèle et
    // l'accueil restait noir tant que la dernière n'était pas revenue.
    for (const item of cached.movies || []) {
      primeMovieItem(item);
      if (item?.path) builtByPath.set(item.path, item);
    }
    hydrateCachedLibrary(lib).catch(() => {});
  } else {
    // Synchro explicite : on reconstruit les fiches pour prendre en compte
    // un film remplacé ou des métadonnées corrigées. En incrémental, la liste
    // est déjà là et les fiches connues (builtByPath) restent utilisées :
    // seuls les nouveaux fichiers seront sondés et cherchés sur TMDB.
    if (!incremental) builtByPath.clear();
    try {
      lib = fresh || await scanMediaLibrary(cfg.folder);
    } catch (e) {
      lib = { movies: [], categories: [], series: [] };
      scanError = e?.message || "Dossier illisible.";
      // Bibliothèque SMB déjà enregistrée : demander le compte au démarrage
      // plutôt que d'afficher une bibliothèque vide sans explication.
      if (e?.code === "SMB_AUTH") {
        openSmbDialog(smbHostOf(cfg.folder), {
          retry: () => loadCatalogue(cfg),
          reason: scanError,
        });
      }
    }
  }

  // La liste relue ne contient pas les métadonnées TMDB des séries : on les
  // reprend du snapshot, sinon chaque série referait un appel au lancement.
  if (incremental) {
    const knownSeries = new Map((cached?.lib?.series || []).map((s) => [s.name, s.tmdb]));
    for (const s of lib.series || []) {
      if (!s.tmdb && knownSeries.get(s.name)) s.tmdb = knownSeries.get(s.name);
    }
  }

  // Chemins réels (films + films en catégorie + épisodes) : sert à la synchro.
  const allPaths = libraryPaths(lib);

  sync.set(6); // scan du dossier terminé
  let diff = { added: [], removed: [], kept: [] };
  if (!fromCache) {
    diff = diffCatalog(await getCatalog(), allPaths);
    await setCatalog(allPaths);
    if (!scanError && allPaths.length) await pruneRemovedCopies(diff.removed);
  }

  if (!allPaths.length) {
    // Affiche la VRAIE cause (DLNA/SMB/permission) au lieu d'un dossier
    // silencieusement vide, plus le détail du parcours DLNA.
    const dlna = lib?.dlnaContainers != null
      ? ` (DLNA : ${lib.dlnaContainers} dossiers lus, ${lib.dlnaVideos || 0} vidéos trouvées)`
      : "";
    $("status").textContent = (scanError || "Aucun fichier vidéo dans ce dossier.") + dlna;
    refreshHomeNav();
    if (!fromCache && !scanError) {
      await setCatalogueSnapshot(cfg.folder, snapshotPayload(lib, []));
    }
    return;
  }

  const sections = $("sections");

  // 1) Films : racine + tous les films rangés dans des catégories.
  //    Les ÉPISODES de série n'y figurent JAMAIS (ils vivent dans leur série).
  const movieEntries = allMovies(lib);
  const seenPaths = new Set();
  const movieItems = [];
  const total = movieEntries.length;
  let done = 0;

  // La grille se remplit au fur et à mesure : plus d'écran vide derrière un
  // compteur. Tri par titre (la liste mélange la racine et les collections).
  let shelfGrid = null, lastPaint = 0;
  const cardsByPath = new Map(); // chemin → carte déjà construite
  const paintMovies = (final = false) => {
    if (!movieItems.length) return;
    if (!shelfGrid) {
      const sec = shelf("Films", []);
      sec.dataset.section = "films";
      sections.appendChild(sec);
      shelfGrid = sec.querySelector(".grid");
    }
    if (final) {
      // Un seul tri/assemblage final, dans l'ordre alphabétique.
      const sorted = [...movieItems].sort((a, b) => (a.title || "").localeCompare(b.title || "", "fr", { sensitivity: "base" }));
      const frag = document.createDocumentFragment();
      for (const it of sorted) frag.appendChild(cardsByPath.get(it.path) || movieCard(it));
      shelfGrid.replaceChildren(frag);
      return;
    }
    // Ne pas toucher à la grille sous le focus : la télécommande perdrait sa
    // position pendant le chargement.
    if (shelfGrid.contains(document.activeElement)) return;
    // Ajout incrémental : les cartes déjà construites ne sont jamais
    // reconstruites, ce qui garde le défilement fluide sur une TV.
    const frag = document.createDocumentFragment();
    for (const it of movieItems) {
      if (cardsByPath.has(it.path)) continue;
      const card = movieCard(it);
      cardsByPath.set(it.path, card);
      frag.appendChild(card);
    }
    if (frag.childNodes.length) shelfGrid.appendChild(frag);
  };

  // 6 films en parallèle. La lenteur venait de l'enchaînement un par un des
  // allers-retours disque + TMDB (N × latence au lieu de N/6 × latence).
  // Index au lieu de shift() : sur une grosse bibliothèque, retirer le
  // premier élément d'un tableau à chaque film devient quadratique.
  let nextEntry = 0;
  const worker = async () => {
    for (;;) {
      // Ne jamais sonder le serveur pendant une séance : les ffprobe SMB et
      // les appels TMDB continuaient pendant l'ouverture du lecteur et lui
      // volaient CPU, mémoire et bande passante. On reprend après le film.
      while (playerIsOpen()) await new Promise((r) => setTimeout(r, 1000));
      const entry = movieEntries[nextEntry++];
      if (!entry) return;
      if (seenPaths.has(entry.path)) continue;
      seenPaths.add(entry.path);
      const item = await buildMovieItem(entry).catch(() => null);
      if (item) movieItems.push(item);
      done++;
      $("status").textContent = `Chargement ${done}/${total}`;
      sync.set(6 + (done / total) * 78); // les films font l'essentiel du travail
      const now = performance.now();
      if (done % 6 === 0 && now - lastPaint > 400) { lastPaint = now; paintMovies(); }
    }
  };
  await Promise.all(Array.from({ length: Math.min(6, Math.max(1, total)) }, worker));

  if (movieItems.length) {
    paintMovies(true);
    // Même film présent en plusieurs définitions (4K + 1080p) : on relie les
    // versions entre elles. `playMovie()` peut alors ouvrir la 1080p sur une
    // dalle 1080p sans AUCUN réencodage (screen-fit.js) — sinon le 4K serait
    // réduit à la volée, ce qui coûte un long encodage. La durée réelle sert
    // de garde-fou : deux films distincts de même titre/année ne sont jamais
    // confondus.
    const versionsByFilm = new Map();
    for (const it of movieItems) {
      if (!it.file) continue;
      const key = `${String(it.title || "").toLowerCase().trim()}|${it.year || ""}`;
      if (!versionsByFilm.has(key)) versionsByFilm.set(key, []);
      versionsByFilm.get(key).push(it);
    }
    for (const group of versionsByFilm.values()) {
      if (group.length < 2) continue;
      const ref = Number(group[0].durationSec) || 0;
      const sameFilm = group.filter((it) => {
        const d = Number(it.durationSec) || 0;
        return !d || !ref || Math.abs(d - ref) <= 120;
      });
      if (sameFilm.length < 2) continue;
      const variants = sameFilm.map((it) => ({ file: it.file, media: it.media }));
      for (const it of sameFilm) it.variants = variants;
    }
    // Pas de `push(...)` : au-delà de ~100 000 éléments l'appel explose.
    // addToLibrary évite aussi les doublons avec les vignettes de catégorie
    // déjà ajoutées plus haut.
    for (const it of movieItems) addToLibrary(it);
    // « Ce décodeur lit-il ce 4K ? » : quelques questions au natif, une fois,
    // pour que le plan d'adaptation et la lecture ne réencodent plus à tort.
    primeDecodeCache(movieItems).catch(() => {});
  }

  sync.set(84); // films terminés

  // 2) Séries (dossier contenant « Saison N » ou des fichiers SxxExx)
  if (lib.series.length) {
    const cards = [];
    let s = 0;
    for (const node of lib.series) {
      node.tmdb = node.tmdb || await searchSeries(node.name, TMDB_TOKEN).catch(() => null);
      // Synchro incrémentale : les métadonnées TMDB viennent du snapshot, qui
      // ne conserve pas les URL d'images (invalides après redémarrage). Sans
      // cette réhydratation, la pochette de la série disparaissait dès qu'un
      // fichier était ajouté ou retiré.
      if (node.tmdb && !node.tmdb.poster && node.tmdb.posterPath) await hydrateSeriesNode(node);
      cards.push(seriesCard(node));
      sync.set(84 + (++s / lib.series.length) * 5);
    }
    const seriesShelf = shelf("Séries", cards);
    seriesShelf.dataset.section = "series";
    sections.appendChild(seriesShelf);
  }

  // 3) Catégories (tous les autres dossiers)
  const cats = lib.categories.filter((c) => countCategory(c) > 0);
  if (cats.length) {
    const cards = [];
    let c2 = 0;
    for (const node of cats) {
      sync.set(89 + (++c2 / cats.length) * 11);
      cards.push(categoryCard(node, await categoryCover(node)));
    }
    const categoryShelf = shelf("Catégories", cards);
    categoryShelf.dataset.section = "categories";
    sections.appendChild(categoryShelf);
  }

  // Affiches : le cache local remplace les URL distantes en arrière-plan
  // (4 téléchargements à la fois), sans jamais retarder l'affichage.
  warmPosters(movieItems, cardsByPath).catch(() => {});
  refreshHomeNav();
  $("status").textContent = diff.added.length ? `${diff.added.length} nouveau(x)` : "";

  // Uniquement après une vraie synchro : enregistre tout localement pour que
  // le prochain lancement n'ait plus besoin de rescanner.
  if (!fromCache) {
    await setCatalogueSnapshot(cfg.folder, snapshotPayload(lib, movieItems));
  }

  // Grisage connu (synchro précédente) : appliqué même sans nouvelle synchro.
  applyPendingState();
  const firstCard = sections.querySelector(".card");
  if (firstCard) firstCard.focus();
}

/** Complète les badges d’un film si son ancien cache ne contenait pas media. */
async function ensureMovieMedia(m) {
  // `fromFile` = les propriétés du fichier ont déjà été lues. Une fiche
  // ancienne (snapshot d'une version précédente) ou un nom muet n'est jamais
  // complété par une déduction sur le titre.
  if (m.media?.fromFile) return;
  const path = m.file || m.path;
  if (!path) return;
  const info = await readFileInfo(path).catch(() => null);
  if (!info) return;
  const media = parseMedia(path, info);
  if (!media.fromFile) return; // fichier illisible : on n'invente rien
  m.media = media;
  if (activeDetail === m && currentScreen() === "screen-detail") {
    $("detail-badges").innerHTML = badges(m);
  }
}

// Fiche film : affiche, titre, année, note, synopsis court. Lecture immédiate (aucun choix de version).
function openDetail(m) {
  pushScreen();
  activeDetail = m;
  $("detail-title").textContent = m.title;
  $("detail-meta").textContent = metaLine(m);
  $("detail-poster").src = m.poster || "";
  $("detail-poster").classList.toggle("hidden", !m.poster);
  $("detail-backdrop").style.backgroundImage = m.backdrop ? `url(${m.backdrop})` : "";
  $("detail-badges").innerHTML = badges(m);
  $("detail-overview").textContent = m.overview || "";
  $("detail-play").onclick = () => play(m);
  // La fiche ne garde qu'un bouton : « Lecture ». La correction de
  // correspondance TMDB reste accessible par appui long sur la vignette.
  show("screen-detail", $("detail-play"));
  ensureMovieMedia(m);
  renderSimilar(m);
}

/** Catégorie : sous-dossiers (sous-catégories / séries) puis films du dossier. */
async function openCategory(node, categoryPoster = "") {
  pushScreen();
  const epoch = navEpoch;
  $("cat-title").textContent = node.name;
  $("cat-status").textContent = "…";
  const grid = $("cat-grid");
  grid.innerHTML = "";
  show("screen-category");

  for (const child of node.children || []) {
    if (child.kind === "series") {
      child.tmdb = child.tmdb || await searchSeries(child.name, TMDB_TOKEN).catch(() => null);
      if (epoch !== navEpoch) return;
      grid.appendChild(seriesCard(child));
    } else {
      const cover = await categoryCover(child);
      if (epoch !== navEpoch) return;
      grid.appendChild(categoryCard(child, cover));
    }
  }

  const movieItems = [];
  for (const entry of node.movies || []) {
    const item = await buildMovieItem(entry);
    if (epoch !== navEpoch) return;
    if (!item) continue;
    addToLibrary(item);
    movieItems.push(item);
  }
  const fallbackPoster = movieItems.find((m) => m.poster)?.poster || categoryPoster || "";
  // Chaque film sans visuel reçoit SA propre affiche de secours : avant, tous
  // les clips d'un dossier affichaient l'affiche du dossier (« Movies /
  // CATÉGORIE »), ce qui donnait une grille de doublons identiques.
  for (const item of movieItems) {
    grid.appendChild(movieCard(item, fallbackPoster, makeTitlePoster(item.title, "")));
  }

  if (epoch !== navEpoch) return;
  $("cat-status").textContent = grid.children.length ? "" : "Dossier vide.";
  grid.querySelector(".card")?.focus();
}

const seasonLabel = (season) => season === 0 ? "Hors-série" : `Saison ${season}`;

/**
 * Les scanners natifs (SAF/SMB/DLNA/MediaStore) renvoyaient les saisons dans
 * l'ordre de parcours des dossiers (5, 4, 6, 2). On normalise ici, y compris
 * pour les anciens snapshots en cache, avant tout affichage.
 */
function normalizeSeriesOrder(node) {
  if (!node || node.kind !== "series") return node;
  const seasonOf = (ep) => {
    const n = Number(ep?.season);
    return Number.isFinite(n) ? n : 1;
  };
  const episodeOf = (ep) => {
    const n = Number(ep?.episode);
    return Number.isFinite(n) ? n : 0;
  };
  // Certains anciens snapshots JSON contenaient « season » sous forme de
  // chaîne : le filtre strict `ep.season === season` n'affichait alors aucun
  // épisode. On normalise les valeurs en nombres.
  for (const ep of node.episodes || []) {
    ep.season = seasonOf(ep);
    ep.episode = episodeOf(ep);
  }
  node.episodes = [...(node.episodes || [])].sort((a, b) =>
    seasonOf(a) - seasonOf(b) ||
    episodeOf(a) - episodeOf(b) ||
    String(a.name || "").localeCompare(String(b.name || ""), "fr", { sensitivity: "base" }));
  const seasons = [...new Set(node.episodes.map(seasonOf))].sort((a, b) => a - b);
  node.seasons = seasons.length
    ? seasons
    : [...new Set((node.seasons || []).map(Number).filter(Number.isFinite))].sort((a, b) => a - b);
  return node;
}

/** Onglets de saisons : une seule ligne, on ne monte pas toutes les saisons. */
function renderSeriesSeasonTabs(node) {
  normalizeSeriesOrder(node);
  const tabs = $("series-seasons");
  tabs.innerHTML = "";
  for (const season of node.seasons || []) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "season-tab focusable";
    btn.dataset.season = String(season);
    btn.setAttribute("role", "tab");
    btn.textContent = seasonLabel(season);
    // Le focus RESTE sur l'onglet : le déplacer sur le premier épisode faisait
    // sauter la page et sortir les onglets du champ à chaque changement.
    btn.addEventListener("click", () => {
      if (activeSeries !== node) return;
      renderSeriesSeason(node, season);
    });
    tabs.appendChild(btn);
  }
}

// Onglets de saison : ←/→ changent de saison sans quitter l'onglet, ↓ entre
// dans les épisodes de la saison affichée (sans passer par la géométrie).
$("series-seasons").addEventListener("keydown", (e) => {
  const tab = e.target.closest?.("[data-season]");
  if (!tab || !activeSeries) return;
  if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
    e.preventDefault();
    e.stopPropagation();
    const tabs = [...$("series-seasons").querySelectorAll("[data-season]")];
    const next = tabs[tabs.indexOf(tab) + (e.key === "ArrowRight" ? 1 : -1)];
    if (next) { next.focus(); next.click(); }
    return;
  }
  if (e.key === "ArrowDown") {
    const first = $("series-episodes").querySelector(".episode-pane:not(.hidden) .ep-card");
    if (!first) return;
    e.preventDefault();
    e.stopPropagation();
    first.focus({ preventScroll: true });
    first.scrollIntoView({ block: "nearest", inline: "nearest" });
  }
});

// Depuis la PREMIÈRE rangée d'épisodes, ↑ revient à l'onglet de la saison
// affichée (et non au voisin géométrique, qui pouvait être « Saison 2 »).
// Depuis la seconde rangée, la navigation géométrique monte d'abord d'un cran.
$("series-episodes").addEventListener("keydown", (e) => {
  if (e.key !== "ArrowUp") return;
  const card = e.target.closest?.(".ep-card");
  if (!card) return;
  const pane = card.closest(".episode-pane");
  const r = card.getBoundingClientRect();
  const hasAbove = [...pane.querySelectorAll(".ep-card")].some((c) => {
    if (c === card) return false;
    const b = c.getBoundingClientRect();
    return b.bottom <= r.top + 2
      && Math.min(b.right, r.right) - Math.max(b.left, r.left) > 10;
  });
  if (hasAbove) return;
  e.preventDefault();
  e.stopPropagation();
  $("series-seasons").querySelector(".season-tab.active")?.focus();
});

function setSeasonTab(season) {
  $("series-seasons").querySelectorAll("[data-season]").forEach((btn) => {
    const on = Number(btn.dataset.season) === season;
    btn.classList.toggle("active", on);
    btn.setAttribute("aria-selected", on ? "true" : "false");
  });
}

/** Une carte d’épisode : vignette 16:9 TMDB, numéro, titre, synopsis. */
function episodeCard(node, ep, series) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "ep-card focusable";
  const num = ep.episode ? `E${String(ep.episode).padStart(2, "0")}` : "•";
  const localTitle = ep.episode
    ? `Épisode ${ep.episode}`
    : (cleanFileName(ep.name || "").query || "Épisode");

  const media = document.createElement("span");
  media.className = "ep-media";
  const img = document.createElement("img");
  img.alt = "";
  img.loading = "lazy";
  img.decoding = "async";
  const fallback = series?.backdrop || series?.poster || "";
  if (fallback) img.src = fallback;
  else img.classList.add("hidden");
  media.appendChild(img);

  const badge = document.createElement("span");
  badge.className = "ep-card-num";
  badge.textContent = num;
  const runtime = document.createElement("span");
  runtime.className = "ep-card-runtime hidden";
  media.append(badge, runtime);

  const body = document.createElement("span");
  body.className = "ep-card-body";
  const title = document.createElement("span");
  title.className = "ep-card-title";
  title.textContent = localTitle;
  // Toujours présent (même vide) : sans lui, l'arrivée du synopsis TMDB
  // changeait la hauteur de la carte et faisait sauter le carrousel.
  const overview = document.createElement("span");
  overview.className = "ep-card-overview";
  const overviewText = document.createElement("span");
  overviewText.className = "ep-overview-text";
  overview.appendChild(overviewText);
  body.append(title, overview);

  btn.append(media, body);
  btn.setAttribute("aria-label", `${num} ${localTitle}`);
  btn.addEventListener("click", () => playEpisode(node, ep));
  // Prompteur : le synopsis ne défile qu'après 4 s de focus/survol sur CETTE
  // vignette, et s'arrête dès qu'on la quitte.
  btn.addEventListener("focus", () => armPrompter(btn));
  btn.addEventListener("blur", () => stopPrompter(overview));
  btn.addEventListener("mouseenter", () => armPrompter(btn));
  btn.addEventListener("mouseleave", () => stopPrompter(overview));
  return { button: btn, img, title, overview, overviewText, runtime, num, ep };
}

/* --- Prompteur des synopsis d'épisode -------------------------------------
   Le résumé complet reste dans la carte (2 lignes visibles). Après 4 s sur la
   vignette, le texte monte lentement jusqu'à la fin ; quitter la vignette le
   remet en haut. Aucune animation tant qu'on ne s'arrête pas dessus. */
const PROMPTER_DELAY_MS = 4000;

function stopPrompter(box) {
  if (!box) return;
  clearTimeout(box._promptTimer);
  box._promptTimer = null;
  const text = box.firstElementChild;
  if (!text) return;
  text.style.transitionDuration = "200ms";
  text.style.transform = "";
  box.closest(".ep-card")?.classList.remove("prompting");
}

function armPrompter(card) {
  const box = card?.querySelector(".ep-card-overview");
  const text = box?.firstElementChild;
  if (!box || !text) return;
  stopPrompter(box);
  if (text.scrollHeight - box.clientHeight < 4) return; // rien à faire défiler
  box._promptTimer = setTimeout(() => {
    box._promptTimer = null;
    if (!card.matches(":focus, :hover")) return;
    const distance = text.scrollHeight - box.clientHeight;
    if (distance < 4) return;
    // Débit de lecture constant (~6 px/s, une ligne toutes les 2,5 s : le
    // temps de la lire), jamais moins de 8 s. À 32 px/s le résumé défilait
    // plus vite que la lecture et on n'avait rien le temps de voir.
    text.style.transitionDuration = `${Math.max(8000, Math.round(distance * 170))}ms`;
    text.style.transitionTimingFunction = "linear";
    text.style.transform = `translateY(-${distance}px)`;
    card.classList.add("prompting");
  }, PROMPTER_DELAY_MS);
}

/**
 * Une saison = un panneau gardé en mémoire. Changer de saison ne reconstruit
 * plus les cartes (donc plus les images) : on affiche l'autre panneau. Le
 * basculement est immédiat et chaque saison garde sa position de défilement.
 */
const seriesPanes = new Map(); // saison -> { el, refs, first, count, hydrated }
let seriesPanesNode = null;

function resetSeriesPanes(node) {
  if (seriesPanesNode === node) return;
  seriesPanesNode = node;
  seriesPanes.clear();
  $("series-episodes").innerHTML = "";
}

function buildSeasonPane(node, season) {
  const el = document.createElement("div");
  el.className = "episode-pane";
  el.dataset.season = String(season);
  const refs = new Map();
  let first = null;
  const episodes = (node.episodes || []).filter((ep) => ep.season === season);
  for (const ep of episodes) {
    const ref = episodeCard(node, ep, node.tmdb);
    el.appendChild(ref.button);
    if (!first) first = ref.button;
    if (ep.episode != null && !refs.has(ep.episode)) refs.set(ep.episode, ref);
  }
  if (!episodes.length) {
    const empty = document.createElement("p");
    empty.className = "series-empty muted";
    empty.textContent = "Aucun épisode détecté dans cette saison.";
    el.appendChild(empty);
  }
  return { el, refs, first, count: episodes.length, hydrated: false };
}

/** Affiche une seule saison (les autres panneaux restent montés). */
function renderSeriesSeason(node, season) {
  normalizeSeriesOrder(node);
  activeSeason = season;
  resetSeriesPanes(node);
  const wrap = $("series-episodes");
  let pane = seriesPanes.get(season);
  if (!pane) {
    pane = buildSeasonPane(node, season);
    seriesPanes.set(season, pane);
    wrap.appendChild(pane.el);
  }
  for (const [s, p] of seriesPanes) p.el.classList.toggle("hidden", s !== season);
  $("series-episode-count").textContent = `${pane.count} épisode${pane.count > 1 ? "s" : ""}`;
  setSeasonTab(season);
  // L'onglet actif reste visible quand la série a beaucoup de saisons.
  $("series-seasons").querySelector(`[data-season="${season}"]`)
    ?.scrollIntoView({ block: "nearest", inline: "nearest" });
  if (!pane.hydrated) {
    pane.hydrated = true;
    hydrateSeriesSeason(node, season, pane.refs, node.tmdb);
  }
  return pane.first;
}

/** Complète les cartes avec le titre, le synopsis et la photo TMDB. */
async function hydrateSeriesSeason(node, season, refs, series) {
  if (!series?.id) return;
  const details = await getSeasonEpisodes(series.id, season, TMDB_TOKEN).catch(() => []);
  // Le panneau reste valable même si l'utilisateur regarde une autre saison :
  // il sera déjà rempli à son retour. Seule une autre série l'annule.
  if (activeSeries !== node) return;
  for (const ep of details) {
    const ref = refs.get(ep.number);
    if (!ref) continue;
    if (ep.name) {
      ref.title.textContent = ep.name;
      ref.ep.tmdbTitle = ep.name;
      ref.button.setAttribute("aria-label", `${ref.num} ${ep.name}`);
    }
    if (ep.overview) {
      ref.overviewText.textContent = ep.overview;
      // Le résumé arrive après coup : si la vignette est déjà sélectionnée,
      // on relance le délai du prompteur sur le texte complet.
      if (ref.button.matches(":focus, :hover")) armPrompter(ref.button);
    }
    if (ep.still) {
      ref.img.src = ep.still;
      ref.img.classList.remove("hidden");
    }
    if (ep.runtime) {
      ref.runtime.textContent = `${ep.runtime} min`;
      ref.runtime.classList.remove("hidden");
    }
  }
}

/** Série : fond d’affiche fixe + une saison à la fois, en carrousel. */
async function openSeries(node) {
  pushScreen();
  const epoch = navEpoch;
  normalizeSeriesOrder(node);
  activeSeries = node;
  activeSeason = null;
  // La recherche TMDB ne doit pas retenir l'écran : sans elle, une série
  // s'ouvrait après plusieurs secondes (ou jamais, réseau muet) alors que la
  // liste des épisodes est déjà connue localement.
  const t = node.tmdb || (await Promise.race([
    searchSeries(node.name, TMDB_TOKEN).catch(() => null),
    new Promise((resolve) => setTimeout(() => resolve(null), 3000)),
  ]));
  // Retour pressé pendant la recherche TMDB : ne pas rouvrir la série
  // par-dessus l'écran vers lequel l'utilisateur vient de revenir.
  if (epoch !== navEpoch || activeSeries !== node) return;
  if (t) node.tmdb = t;
  $("series-title").textContent = t?.title || node.name;
  $("series-meta").textContent = [
    t?.year,
    node.seasons?.length > 1 ? `${node.seasons.length} saisons` : seasonLabel(node.seasons?.[0] ?? 1),
    `${node.episodes.length} épisode${node.episodes.length > 1 ? "s" : ""}`,
    t?.rating && t.rating !== "—" ? `★ ${t.rating}` : "",
  ].filter(Boolean).join(" · ");
  $("series-badges").innerHTML = seriesBadges(node);
  ensureSeriesMedia(node).catch(() => {});
  $("series-poster").src = t?.poster || "";
  $("series-poster").classList.toggle("hidden", !t?.poster);
  const backdrop = t?.backdrop || t?.poster || "";
  $("series-backdrop").style.backgroundImage = backdrop ? `url(${backdrop})` : "";
  $("series-overview").textContent = t?.overview || "";

  renderSeriesSeasonTabs(node);
  const firstBtn = renderSeriesSeason(node, node.seasons?.[0] ?? 1);
  show("screen-series", firstBtn);
}

async function playEpisode(node, ep) {
  const p = groupAndPick([ep.name], cleanFileName, device)[0];
  if (!p) return;
  // Un épisode n'a pas été passé par buildMovieItem() : sans cette lecture,
  // un 4K/HEVC ou un codec audio non décodable serait lancé en direct sur
  // une TV 1080p/stéréo, simplement parce que son nom ne le disait pas.
  // Jamais plus de 5 s d'attente : un serveur SMB muet laissait sinon la TV
  // « mouliner » sans jamais ouvrir le lecteur.
  const info = await Promise.race([
    readFileInfo(ep.path).catch(() => ({})),
    new Promise((resolve) => setTimeout(() => resolve({}), 5000)),
  ]);
  if (info.width || info.height || info.audioCodec || info.videoCodec) {
    p.media = parseMedia(ep.name, info);
  }
  const season = ep.season === 0 ? "Hors-série" : `Saison ${ep.season}`;
  const subtitle = ep.episode ? `${season}, épisode ${ep.episode}` : season;
  const fallbackTitle = ep.episode
    ? `Épisode ${ep.episode}`
    : (cleanFileName(ep.name || "").query || "Épisode");
  play({
    ...p,
    file: ep.path,
    path: ep.path,
    title: ep.tmdbTitle || fallbackTitle,
    subtitle,
    plan: playbackPlan(p, device),
  });
}

const normTitle = (s) => (s || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "")
  .replace(/[^a-z0-9]+/g, " ").trim();

/** « Contenu similaire » : recommandations TMDB filtrées sur le dossier + genres communs. */
async function renderSimilar(m) {
  const epoch = navEpoch;
  const row = $("detail-similar");
  const title = $("detail-similar-title");
  row.innerHTML = "";
  title.classList.add("hidden");
  const others = library.filter((x) => x.key !== m.key);
  if (!others.length) return;

  const picks = [];
  // 1) SEULE source fiable : les recommandations TMDB, filtrées sur le dossier.
  const recs = await getRecommendations(m.tmdbId, TMDB_TOKEN).catch(() => []);
  // L'utilisateur a pu quitter la fiche pendant l'appel réseau : ne jamais
  // remplir le carrousel d'une autre fiche avec les suggestions précédentes.
  if (activeDetail !== m || epoch !== navEpoch) return;
  for (const r of recs) {
    const hit = others.find((o) => normTitle(o.title) === normTitle(r.title) && Math.abs((o.year || 0) - (r.year || 0)) <= 1);
    if (hit && !picks.includes(hit)) picks.push(hit);
  }
  // 2) Complément : au moins DEUX genres en commun (un seul ne suffit pas —
  //    sinon une comédie policière était « similaire » à n'importe quelle comédie).
  if (picks.length < 6) {
    const mine = new Set(m.genreIds || []);
    others
      .filter((o) => !picks.includes(o))
      .map((o) => ({ o, score: (o.genreIds || []).filter((g) => mine.has(g)).length }))
      .filter((x) => x.score >= 2)
      .sort((a, b) => b.score - a.score)
      .forEach((x) => { if (picks.length < 6) picks.push(x.o); });
  }
  // Aucune correspondance pertinente -> on n'affiche RIEN (pas de films au hasard).
  if (!picks.length) return;

  title.classList.remove("hidden");
  // Mêmes vignettes que l'accueil : poster, titre, année/note, focus TV.
  for (const p of picks.slice(0, 8)) row.appendChild(movieCard(p));
}

// Mise à jour : AUCUN popup dans l'application. On télécharge en silence et
// c'est l'installeur SYSTÈME Android TV / Google TV qui affiche sa propre
// confirmation. Vérification au démarrage, et à la demande depuis
// Réglages → Mises à jour (même chemin, résultat affiché à l'écran).
const UPDATE_OFFERED_KEY = "fileify_update_offered";
let updateStarted = false;
let updateChecking = false;
let pendingUpdate = null; // version détectée, prête pour le bouton « Installer »

function setUpdateStatus(text, { error = false } = {}) {
  const el = $("update-status");
  if (!el) return;
  el.textContent = text || "";
  el.classList.toggle("is-error", !!error);
}

/** Affiche (ou masque) le bouton d'installation de la version détectée. */
function showUpdateAction(update) {
  const btn = $("btn-install-update");
  if (!btn) return;
  btn.classList.toggle("hidden", !update);
  if (update) btn.textContent = `Installer la ${update.version}`;
}

/** Ouvre l'installeur système pour la mise à jour donnée. */
async function installUpdate(update) {
  if (!update) return false;
  if (!window.FileifyNative?.installUpdate) {
    setUpdateStatus("Installation indisponible dans le navigateur.", { error: true });
    return false;
  }
  try {
    await window.FileifyNative.installUpdate(update.apkUrl);
    // Mémorisé SEULEMENT si l'installeur système s'est bien ouvert : une
    // erreur réseau ou un refus d'autorisation doit pouvoir réessayer.
    try { localStorage.setItem(UPDATE_OFFERED_KEY, update.version); } catch { /* ignore */ }
    setUpdateStatus(`Installeur ouvert pour la version ${update.version}.`);
    return true;
  } catch (e) {
    const message = String(e?.message || "");
    // La TV exige d'abord d'autoriser les installations : on retente
    // automatiquement au retour de l'écran système (toujours sans popup).
    if (/Autorisez/i.test(message)) {
      setUpdateStatus("Autorisez Fileify à installer des applications, puis revenez ici.", { error: true });
      const onBack = () => {
        if (document.visibilityState !== "visible") return;
        document.removeEventListener("visibilitychange", onBack);
        updateStarted = false;
        installUpdate(update);
      };
      document.addEventListener("visibilitychange", onBack);
    } else {
      setUpdateStatus(`Mise à jour impossible : ${message || "erreur inconnue"}.`, { error: true });
    }
    return false;
  }
}

/** Vérification automatique : une seule fois par lancement, sans interface. */
async function checkUpdate() {
  if (updateStarted) return;
  updateStarted = true;
  const update = await checkForUpdate(GITHUB_REPO).catch(() => null);
  if (!update) return;
  // Version déjà proposée : on ne retélécharge pas l'APK à chaque lancement.
  try {
    if (localStorage.getItem(UPDATE_OFFERED_KEY) === update.version) return;
  } catch { /* stockage indisponible : on continue */ }
  if (!window.FileifyNative?.installUpdate) return;
  await installUpdate(update);
}

/** Vérification manuelle (Réglages → Mises à jour). */
async function searchUpdate() {
  if (updateChecking) return;
  updateChecking = true;
  const btn = $("btn-check-update");
  // Pas de `disabled` : désactiver un bouton lui retire le focus à la
  // télécommande, et on se retrouvait sans sélection à la fin de la recherche.
  setUpdateStatus("Recherche d’une mise à jour…");
  const update = await checkForUpdate(GITHUB_REPO).catch(() => null);
  updateChecking = false;
  pendingUpdate = update;
  showUpdateAction(update);
  if (!update) {
    setUpdateStatus(`Fileify ${APP_VERSION} est à jour.`);
    btn?.focus();
    return;
  }
  setUpdateStatus(`Version ${update.version} disponible.`);
  $("btn-install-update")?.focus();
}

/* --- Choix du dossier : RÉEL uniquement --- */
let browser = { source: "local", path: "", stack: [], labels: [], selected: null, browsing: false };
let browserEpoch = 0; // invalide un listage réseau/local qui répond après un changement d'onglet

function startFromFolder(path) {
  if (!path) return;
  saveConfig({ folder: path });
  loadCatalogue({ folder: path });
  checkUpdate();
}

/** Entre dans l'explorateur intégré (télécommande) en vérifiant l'accès. */
async function openBrowser() {
  const perm = await window.FileifyNative?.ensureFilesPermission?.().catch(() => null);
  browser.browsing = true;
  browser.permission = perm ? perm.granted !== false : true;
  browser.path = "";
  browser.stack = [];
  browser.labels = [];
  browser.selected = null;
  renderBrowser();
}

/** Libellé lisible d'une source mémorisée (jamais d'URI brute à l'écran). */
function savedLabel(folder) {
  if (folder === "mediastore") return "Bibliothèque locale";
  if (folder.startsWith("mediastore:")) return "Dossier local";
  if (folder.startsWith("content://")) return "Dossier enregistré";
  if (folder.startsWith("dlna://")) return "Dossier DLNA";
  return folder;
}
/* --- Connexion SMB : un compte par serveur, clavier TV --- */
let smbTarget = null;
let smbHasPassword = false;
let smbHasAccount = false;
let smbInherited = false;
let smbGuest = false;
let smbOriginal = { username: "", domain: "" };
let smbPrompting = false;

/** Serveur d'un chemin « hôte/partage/... » ("" si local, DLNA ou racine). */
function smbHostOf(path) {
  const p = String(path || "");
  if (!p || p.startsWith("dlna://") || p.startsWith("mediastore:")
      || p.startsWith("content://") || p.startsWith("/")) return "";
  let clean = p;
  if (clean.startsWith("smb://")) clean = clean.slice(6);
  return clean.split("/")[0].trim();
}

function closeSmbDialog() {
  $("smb-dialog").classList.add("hidden");
  $("smb-pass").value = "";
  smbPrompting = false;
  smbTarget = null;
  const tab = $("tab-network");
  if (tab && tab.offsetParent !== null) requestAnimationFrame(() => tab.focus());
}

/**
 * host = serveur concerné ("" = compte par défaut, saisi à la racine).
 * opts.retry = action relancée après une connexion réussie.
 */
async function openSmbDialog(host = "", opts = {}) {
  if (!window.FileifyNative?.getSmbCredentials) return;
  if (smbPrompting) return;
  const targetHost = smbHostOf(host);
  smbTarget = { host: targetHost, retry: opts.retry || null };
  smbPrompting = true;
  try {
    const info = await window.FileifyNative.getSmbCredentials(targetHost);
    smbOriginal = { username: info?.username || "", domain: info?.domain || "" };
    smbHasPassword = !!info?.hasPassword;
    smbHasAccount = !!info?.hasAccount;
    smbInherited = !!info?.inherited;
    smbGuest = !!info?.guest;
    $("smb-host").textContent = targetHost
      ? `Serveur : ${targetHost}`
      : "Compte par défaut, utilisé pour les serveurs sans compte dédié.";
    $("smb-user").value = smbOriginal.username;
    $("smb-domain").value = smbOriginal.domain;
    $("smb-pass").value = "";
    $("smb-pass").placeholder = smbHasPassword
      ? "Mot de passe enregistré (laisser vide pour le garder)"
      : "Mot de passe";
    $("smb-status").textContent = opts.reason
      || (smbGuest ? "Accès invité pour ce serveur." : "")
      || (smbInherited ? "Compte par défaut proposé pour ce serveur." : "");
    $("smb-dialog").classList.remove("hidden");
    requestAnimationFrame(() => $("smb-user").focus());
  } catch (e) {
    smbPrompting = false;
    smbTarget = null;
    $("browser-status").textContent = e?.message || "Identifiants illisibles.";
  }
}

async function saveSmbDialog() {
  if (!smbTarget) return;
  const target = smbTarget;
  const username = $("smb-user").value.trim();
  const domain = $("smb-domain").value.trim();
  const password = $("smb-pass").value;
  const unchanged = username === smbOriginal.username && domain === smbOriginal.domain;
  // Compte par défaut déjà en place et inchangé : rien à réécrire.
  if (smbInherited && !smbHasAccount && unchanged && !password) {
    closeSmbDialog();
    if (target.retry) target.retry();
    return;
  }
  const payload = { host: target.host, username, domain };
  if (password) {
    payload.password = password;
  } else if (smbHasPassword && unchanged) {
    // Champ vide + même compte : conserver le mot de passe enregistré.
    payload.keepPassword = true;
  } else {
    // Nouveau compte ou utilisateur changé : un mot de passe vide est voulu.
    payload.password = "";
  }
  $("smb-status").textContent = "Connexion…";
  try {
    await window.FileifyNative.setSmbCredentials(payload);
    closeSmbDialog();
    // Rejoue exactement le dossier qui a échoué, au lieu de repartir à zéro.
    if (target.retry) target.retry();
    else if (browser.source === "network") renderBrowser();
  } catch (e) {
    $("smb-status").textContent = e?.message || "Identifiants non enregistrés.";
  }
}

async function clearSmbDialog() {
  const host = smbTarget?.host || "";
  try {
    await window.FileifyNative.clearSmbCredentials(host);
    smbHasPassword = false;
    smbHasAccount = false;
    smbInherited = false;
    smbGuest = false;
    smbOriginal = { username: "", domain: "" };
    $("smb-user").value = "";
    $("smb-domain").value = "";
    $("smb-pass").value = "";
    $("smb-pass").placeholder = "Mot de passe";
    $("smb-status").textContent = host
      ? "Compte effacé pour ce serveur."
      : "Tous les comptes SMB sont effacés.";
  } catch (e) {
    $("smb-status").textContent = e?.message || "Effacement impossible.";
  }
}
$("smb-save").addEventListener("click", saveSmbDialog);
$("smb-clear").addEventListener("click", clearSmbDialog);
$("smb-cancel").addEventListener("click", closeSmbDialog);

/* Icônes des lignes du navigateur (SVG inline, aucune dépendance). */
const BI_FOLDER = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 7.5A2.5 2.5 0 0 1 5.5 5H9l2 2h7.5A2.5 2.5 0 0 1 21 9.5v8A2.5 2.5 0 0 1 18.5 20h-13A2.5 2.5 0 0 1 3 17.5z"/></svg>`;
const BI_SERVER = `<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="6" rx="2"/><rect x="3" y="14" width="18" height="6" rx="2"/><path d="M7 7h.01M7 17h.01M12 7h5M12 17h5"/></svg>`;
const BI_KEY = `<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="8" cy="12" r="4"/><path d="M12 12h9M17 12v3M20 12v2"/></svg>`;
const BI_REFRESH = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 11a8 8 0 1 0-2.3 5.7"/><path d="M20 4v7h-7"/></svg>`;
const BI_BACK = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 5l-7 7 7 7"/></svg>`;

async function renderBrowser() {
  const epoch = ++browserEpoch;
  const list = $("browser-list");
  list.innerHTML = "";
  // Chemin interne DLNA = base64 illisible : on n'affiche que les noms.
  $("breadcrumb").textContent = browser.source === "network"
    ? (browser.labels.length ? browser.labels.join("  ›  ") : "Serveur local")
    : (browser.path?.startsWith("mediastore:")
        ? browser.path.slice("mediastore:".length).replace(/\/$/, "")
        : browser.path || "Stockage");
  const networkItem = (node, isServer = false) => {
    const b = document.createElement("button");
    b.className = "browser-item focusable";
    const sub = isServer
      ? (node.type === "dlna" ? "Serveur DLNA" : "Serveur SMB")
      : "Dossier";
    b.innerHTML = `<span class="bi-icon">${isServer ? BI_SERVER : BI_FOLDER}</span><span class="browser-copy"><strong></strong><small></small></span><span class="bi-chevron" aria-hidden="true">›</span>`;
    b.querySelector("strong").textContent = node.name;
    b.querySelector("small").textContent = sub;
    b.addEventListener("click", () => {
      browser.stack.push(browser.path);
      browser.labels.push(node.name);
      browser.path = node.path;
      browser.selected = node;
      renderBrowser();
    });
    list.appendChild(b);
    return b;
  };
  const authButton = (reason = "") => {
    const b = document.createElement("button");
    b.className = "browser-item focusable auth-item";
    b.innerHTML = `<span class="bi-icon">${BI_KEY}</span><span class="browser-copy"><strong>Identifiants SMB…</strong><small>Compte, domaine et mot de passe</small></span><span class="bi-chevron" aria-hidden="true">›</span>`;
    b.addEventListener("click", () => openSmbDialog(browser.path || "", {
      retry: () => renderBrowser(),
      reason,
    }));
    return b;
  };
  if (browser.source === "network") {
    if (!hasNativeNetwork()) { $("browser-status").textContent = NETWORK_WEB_MESSAGE; return; }
    // À la racine : recherche des serveurs SMB ET DLNA sur le réseau local.
    // Ensuite : partages SMB ou conteneurs DLNA, puis dossiers.
    if (!browser.path) {
      $("browser-status").textContent = "Recherche des serveurs…";
      const devices = await scanNetwork().catch(() => []);
      if (epoch !== browserEpoch) return;
      // Aucun clavier sur une TV : pas de saisie d'adresse, on rescanne.
      const rescan = document.createElement("button");
      rescan.className = "browser-item focusable action-item";
      rescan.innerHTML = `<span class="bi-icon">${BI_REFRESH}</span><span class="browser-copy"><strong>Rechercher à nouveau</strong><small>Relancer la découverte SMB et DLNA</small></span><span class="bi-chevron" aria-hidden="true">›</span>`;
      rescan.addEventListener("click", () => renderBrowser());
      list.appendChild(rescan);
      // Compte SMB optionnel : indispensable sur les NAS/Windows qui
      // refusent l'accès invité ou exigent la signature SMB.
      if (window.FileifyNative?.getSmbCredentials) list.appendChild(authButton());
      $("browser-status").textContent = devices.length
        ? "Serveurs trouvés :"
        : "Aucun serveur détecté. Vérifiez que le serveur DLNA ou SMB est allumé, puis relancez la recherche.";
      devices.forEach((node) => networkItem(node, true));
      $("btn-pick").disabled = true;
      focusFirst(list);
      return;
    }
    $("browser-status").textContent = "…";
    let children = [];
    let networkError = "";
    let authNeeded = false;
    try {
      children = await listChildren("network", browser.path);
    } catch (e) {
      if (epoch !== browserEpoch) return;
      networkError = e?.message || "Serveur illisible.";
      // Le serveur exige un compte : on le demande tout de suite, puis on
      // rejoue ce dossier précis après la connexion.
      if (e?.code === "SMB_AUTH" && !browser.path.startsWith("dlna://")) {
        authNeeded = true;
        $("browser-status").textContent = networkError;
        if (!smbPrompting) {
          openSmbDialog(browser.path, {
            retry: () => renderBrowser(),
            reason: networkError,
          });
        }
      }
    }
    if (epoch !== browserEpoch) return;
    if (networkError && !browser.path.startsWith("dlna://")) {
      networkError += " Vérifiez « Identifiants SMB… » si le serveur est protégé.";
    }
    $("browser-status").textContent = networkError || (children.length
      ? ""
      : "Aucun sous-dossier. Vous pouvez choisir ce dossier.");
    if (authNeeded) list.appendChild(authButton(networkError));
    children.forEach((node) => networkItem(node, false));
    $("btn-pick").disabled = !browser.selected;
    focusFirst(list);
  } else {
    // --- « Cet appareil » : 100 % télécommande, aucun clavier ---
    const native = window.FileifyNative;
    const item = (label, onClick, sub = "Dossier") => {
      const btn = document.createElement("button");
      btn.className = "browser-item focusable";
      btn.innerHTML = `<span class="bi-icon">${BI_FOLDER}</span><span class="browser-copy"><strong></strong><small></small></span><span class="bi-chevron" aria-hidden="true">›</span>`;
      btn.querySelector("strong").textContent = label;
      btn.querySelector("small").textContent = sub;
      btn.addEventListener("click", onClick);
      list.appendChild(btn);
      return btn;
    };
    if (!native?.pickFolder) {
      // Navigateur de bureau : dialogue du navigateur.
      if (!supportsPicker) {
        $("browser-status").textContent = "Ce navigateur ne permet pas de choisir un dossier — utilisez l'APK sur la TV.";
        return;
      }
      item("Ouvrir un dossier…", pickRealFolder, "Parcourir le stockage");
      focusFirst(list);
      return;
    }
    if (!browser.browsing) {
      // Point d'entrée : la bibliothèque du stockage, ou l'explorateur de
      // dossiers (D-pad uniquement, comme le gestionnaire de fichiers TV).
      item("Bibliothèque locale", () => startFromFolder("mediastore"), "Toutes les vidéos indexées par la TV");
      // Gestionnaire de fichiers de la TV ; s'il n'y en a aucun, bascule
      // automatique sur l'explorateur intégré (même navigation D-pad).
      item("Choisir un dossier…", pickRealFolder, "Parcourir le stockage de la TV");
      const savedNative = loadConfig()?.folder;
      if (savedNative) item(savedLabel(savedNative), () => startFromFolder(savedNative), "Dossier enregistré");
      focusFirst(list);
      return;
    }
    // Navigation réelle dans les dossiers, à la télécommande.
    $("breadcrumb").textContent = browser.path || "Stockage";
    if (browser.permission === false) {
      // Raison RÉELLE : l'autorisation de stockage a été refusée.
      $("browser-status").textContent =
        "Accès refusé par la TV : autorisez Fileify à lire le stockage dans les réglages, puis revenez ici.";
      $("btn-pick").classList.add("hidden");
      focusFirst(list);
      return;
    }
    $("browser-status").textContent = "…";
    let dirs = [];
    let err = "";
    try {
      dirs = await native.listLocal(browser.path);
    } catch (e) {
      if (epoch !== browserEpoch) return;
      err = e?.message || "Dossier illisible.";
    }
    if (epoch !== browserEpoch) return;
    // On affiche la VRAIE raison (permission, chemin, stockage) au lieu d'un
    // « aucun sous-dossier » trompeur.
    $("browser-status").textContent = dirs.length ? ""
      : err || (browser.path ? "Ce dossier ne contient aucun sous-dossier." : "Aucun stockage détecté sur cet appareil.");
    // Remonter d'un dossier (la touche Retour fait la même chose). Le bouton
    // n'existe qu'à partir d'un sous-dossier : à la racine, il n'y a nulle
    // part où remonter.
    if (browser.path) {
      const up = document.createElement("button");
      up.className = "browser-item focusable action-item";
      up.innerHTML = `<span class="bi-icon">${BI_BACK}</span><span class="browser-copy"><strong>Remonter</strong><small>Dossier parent</small></span><span class="bi-chevron" aria-hidden="true">›</span>`;
      up.addEventListener("click", () => {
        browser.path = browser.stack.pop() || "";
        browser.selected = null;
        renderBrowser();
      });
      list.appendChild(up);
    }
    dirs.forEach((d) => item(d.name, () => {
      browser.stack.push(browser.path);
      browser.path = d.path;
      browser.selected = null;
      renderBrowser();
    }));
    $("btn-pick").classList.remove("hidden");
    $("btn-pick").textContent = browser.path ? "Choisir ce dossier" : "Choisir la racine";
    // À la racine il n'y a rien à scanner : on invite à entrer dans un
    // dossier (les dossiers de vidéos sont proposés en premier).
    $("btn-pick").disabled = !browser.path;
    focusFirst(list);
  }
}
async function pickRealFolder() {
  // TV (APK) : sélecteur de dossier natif Android (SAF) — la WebView n'a
  // ni showDirectoryPicker ni <input webkitdirectory>.
  if (window.FileifyNative?.pickFolder) {
    try {
      const picked = await window.FileifyNative.pickFolder();
      // Aucun gestionnaire de fichiers système : explorateur intégré.
      if (picked?.browse) { await openBrowser(); return; }
      if (!picked?.name) return;
      // « mediastore » / chemin absolu = repli sans DocumentsUI : scanLibrary
      // route selon la valeur. En SAF (content://), on garde le nom (l'URI
      // persistée côté natif sert au scan).
      const where = picked.path && !picked.path.startsWith("content://") ? picked.path : picked.name;
      saveConfig({ folder: where });
      loadCatalogue({ folder: where });
      checkUpdate();
    } catch (e) {
      $("browser-status").textContent = e?.message || "Sélection annulée.";
    }
    return;
  }
  if (supportsPicker) {
    const handle = await pickLocalFolder();
    if (!handle) return; // annulé
    await saveFolderHandle(handle);
    saveConfig({ folder: handle.name });
    loadCatalogue({ folder: handle.name });
    checkUpdate();
  } else {
    const names = await pickWithInputFallback();
    if (!names.length) return;
    setFallbackFiles(names);
    saveConfig({ folder: "local" });
    loadCatalogue({ folder: "local" });
    checkUpdate();
  }
}
function setSource(source) {
  browser = { source, path: "", stack: [], labels: [], selected: null, browsing: false };
  $("tab-local").classList.toggle("active", source === "local");
  $("tab-network").classList.toggle("active", source === "network");
  $("tab-local").setAttribute("aria-selected", source === "local" ? "true" : "false");
  $("tab-network").setAttribute("aria-selected", source === "network" ? "true" : "false");
  $("btn-pick").classList.toggle("hidden", source === "local");
  renderBrowser();
}
$("tab-local").addEventListener("click", () => setSource("local"));
$("tab-network").addEventListener("click", () => setSource("network"));
$("btn-pick").addEventListener("click", () => {
  if (browser.source === "local" && browser.browsing) { startFromFolder(browser.path); return; }
  if (!browser.selected) return;
  startFromFolder(browser.selected.path);
});
/* ------------------------------------------------------------------
   Adaptation de la bibliothèque aux capacités de la TV
   ------------------------------------------------------------------
   Proposée une fois la synchronisation terminée (et depuis les réglages).
   Rien n'est converti sans accord : le dialogue liste les préparations
   utiles, puis la file tourne en arrière-plan pendant que l'on navigue. */

/** Racine de la bibliothèque : sert à déduire le dossier `.fileify`. */
function optimizeFolder() {
  return loadConfig()?.folder || "";
}

function closeOptimizeDialog() {
  $("optimize-dialog").classList.add("hidden");
  optimizePlan = null;
  if (optimizeOpener && document.contains(optimizeOpener)) {
    optimizeOpener.focus({ preventScroll: true });
  }
  optimizeOpener = null;
}

/** Ouvre le dialogue avec le plan calculé (aucune conversion lancée). */
function showOptimizeDialog(plan) {
  const list = $("optimize-list");
  list.innerHTML = "";
  // Un film = une ligne, titre seul. Le détail technique (remux, réencodage,
  // piste audio) n'apporte rien à l'utilisateur devant sa TV.
  const titles = [];
  const seen = new Set();
  for (const job of plan) {
    const title = String(job.title || "Sans titre").trim();
    const key = title.toLocaleLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    titles.push(title);
  }
  for (const title of titles.slice(0, 10)) {
    const li = document.createElement("li");
    li.textContent = title;
    list.appendChild(li);
  }
  if (titles.length > 10) {
    const li = document.createElement("li");
    li.textContent = `… et ${titles.length - 10} autre${titles.length - 10 > 1 ? "s" : ""} film${titles.length - 10 > 1 ? "s" : ""}`;
    list.appendChild(li);
  }
  optimizeOpener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  $("optimize-dialog").classList.remove("hidden");
  requestAnimationFrame(() => $("optimize-start").focus({ preventScroll: true }));
}

/** Films et épisodes complets (pas seulement leurs chemins). */
function libraryItems(source = lib) {
  const out = [];
  const flatten = (node) => {
    (node.movies || []).forEach((m) => out.push(m));
    (node.children || []).forEach(flatten);
  };
  (source?.movies || []).forEach((m) => out.push(m));
  (source?.categories || []).forEach(flatten);
  (source?.series || []).forEach((s) => (s.episodes || []).forEach((e) => out.push(e)));
  return out;
}

/** Grisage des vignettes dont la copie 1080p n'existe pas encore. */
function applyPendingState() {
  document.querySelectorAll(".card[data-path]").forEach((btn) => {
    const waiting = pendingPaths.has(btn.dataset.path);
    btn.classList.toggle("card-pending", waiting);
    btn.disabled = waiting;
    if (waiting) btn.setAttribute("aria-disabled", "true");
    else btn.removeAttribute("aria-disabled");
  });
  const playBtn = $("detail-play");
  if (playBtn && activeDetail && currentScreen() === "screen-detail") {
    const waiting = pendingPaths.has(activeDetail.path);
    playBtn.disabled = waiting;
    playBtn.textContent = waiting ? "Version 1080p en préparation…" : "▶  Lecture";
  }
}

/** Une promesse ne doit jamais bloquer la file : au-delà du délai, on passe. */
function withTimeout(promise, ms) {
  return Promise.race([
    Promise.resolve(promise).catch(() => null),
    new Promise((r) => setTimeout(() => r(null), ms)),
  ]);
}

/** Relit les propriétés manquantes (4 ffprobe en parallèle, cache par fichier). */
let probeStop = false; // le budget est écoulé : les ouvriers s'arrêtent

async function probeLibraryMedia(items) {
  const todo = items.filter((it) => !it.media?.height && (it.file || it.path));
  let i = 0;
  const worker = async () => {
    // S'arrêter net au budget : sinon les 6 ouvriers continuaient d'ouvrir
    // 471 fichiers SMB pendant la lecture d'un film et la saturaient
    // (premier plan à 18 s au lieu de 2 s).
    while (i < todo.length && !probeStop && !playerIsOpen()) {
      const item = todo[i++];
      try {
        const path = item.file || item.path;
        // 5 s max par fichier : un partage lent ou un nom exotique ne doit
        // pas figer la préparation de toute la bibliothèque.
        const info = await withTimeout(readFileInfo(path), 5000);
        let height = Number(info?.height) || 0;
        if (!height) {
          // Cache muet ou ffprobe partiel : on interroge le décodeur une fois.
          const meta = await withTimeout(window.FileifyNative?.readMetadata?.(path), 5000);
          height = Number(meta?.height) || 0;
          if (height) {
            item.media = { ...(item.media || {}), width: Number(meta.width) || 0, height,
              durationSec: Number(meta.durationSec) || item.media?.durationSec || 0,
              videoCodec: meta.videoCodec || null, audioCodec: meta.audioCodec || null };
            continue;
          }
        }
        if (height) {
          item.media = {
            ...(item.media || {}),
            width: Number(info.width) || 0,
            height,
            durationSec: Number(info.durationSec) || item.media?.durationSec || 0,
            videoCodec: info.videoCodec || null,
            audioCodec: info.audioCodec || null,
          };
        }
      } catch { /* fichier illisible : on ne le touche pas */ }
    }
  };
  await Promise.all([worker(), worker(), worker(), worker(), worker(), worker()]);
}

/**
 * Une copie 1080p préparée par un AUTRE appareil est déjà dans `.fileify` :
 * on la reconnaît AVANT de griser, pour ne jamais reconvertir un film que la
 * maison a déjà préparé. Le plugin répond sans encoder (`check: true`).
 * @returns {Promise<number>} copies adoptées
 */
async function adoptPreparedCopies(items) {
  const done = readDownscaleDone();
  const todo = items.filter((it) => needsDownscaleFor(it) && !done.has(it.path));
  if (!todo.length) return 0;
  let i = 0;
  let found = 0;
  const worker = async () => {
    while (i < todo.length && !playerIsOpen()) {
      const item = todo[i++];
      try {
        const r = await withTimeout(window.FileifyNative?.transcodeVideo?.({
          inputPath: item.file || item.path,
          targetHeight: DOWNSCALE_TARGET,
          downscale: true,
          background: true,
          check: true,
        }), 15000);
        if (r?.cached && r.path) {
          rememberCopy(item.path, r.path);
          markDownscaleDone(item.path);
          found += 1;
        }
      } catch { /* aucune copie : la file s'en occupera */ }
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
  return found;
}

/**
 * Un film retiré de la bibliothèque est le SEUL cas où sa copie préparée est
 * supprimée : `.fileify` n'est jamais purgé par ancienneté.
 */
async function pruneRemovedCopies(removed) {
  if (!removed?.length) return;
  const copies = readCopies();
  let deleted = 0;
  for (const path of removed) {
    const copy = copies[path];
    if (!copy) continue;
    const gone = await withTimeout(window.FileifyNative?.deleteConversion?.({ path: copy }), 10000)
      .catch(() => null);
    // Serveur injoignable : on garde la trace et on réessaiera à la synchro
    // suivante. Seul un refus explicite laisse le fichier en place.
    if (gone?.deleted === false) continue;
    deleted += 1;
    forgetCopy(path);
    markDownscaleDone(path, false);
    pendingPaths.delete(path);
  }
  if (!deleted) return;
  savePendingState();
  applyPendingState();
}

/**
 * Après une synchronisation, prépare SANS RIEN DEMANDER une copie 1080p de
 * chaque fichier plus grand que 1080p : les TV qui décodent le 4K lisent
 * l'original, les autres liront cette copie. La file tourne en arrière-plan,
 * s'arrête dès qu'un film est ouvert, et la navigation reste libre.
 */
async function downscaleLibrary({ manual = false } = {}) {
  if (optimizeRunning) {
    if (manual) showToast("Une préparation est déjà en cours.");
    return;
  }
  if (!window.FileifyNative) {
    if (manual) showToast("La préparation nécessite l'application sur la TV.");
    return;
  }
  const items = libraryItems();
  if (!items.length) {
    if (manual) showToast("Bibliothèque vide ou encore en cours de chargement.");
    return;
  }
  // Les décodeurs/canaux arrivent du pont natif : on relit avant de décider.
  await Promise.all([
    refreshAudioCapabilities(),
    refreshVideoCapabilities(),
  ]).catch(() => {});
  // Budget global : 90 s par synchronisation. Le cache des propriétés garde
  // ce qui est déjà lu, donc les passes suivantes ne sondent que le reste
  // (471 fichiers au premier passage : 14 films + tous les épisodes).
  probeStop = false;
  await withTimeout(probeLibraryMedia(items), 90000);
  probeStop = true; // le reste attendra la prochaine synchro
  // Le plugin doit savoir où chercher AVANT qu'on parle de copies : c'est ce
  // réglage qui lui fait regarder `.fileify` sur le serveur, pas la TV.
  const serverFolder = await applyStorageChoice(optimizeFolder()).catch(() => "");
  // Un autre appareil (salon, chambre…) a peut-être déjà fait le travail :
  // une copie trouvée n'est ni grisée, ni reconvertie.
  if (serverFolder) await adoptPreparedCopies(items);
  // On grise AVANT de démarrer : ce qui n'est pas prêt ne se lance pas.
  const done = readDownscaleDone();
  pendingPaths = new Set(items
    .filter((it) => needsDownscaleFor(it) && !done.has(it.path))
    .map((it) => it.path));
  savePendingState();
  applyPendingState();
  const plan = planForLibrary(items, device);
  if (!plan.length) {
    if (manual) showToast("Toutes les vidéos sont déjà lisibles par toutes les TV.");
    return;
  }
  optimizePlan = plan;
  const videos = plan.filter((j) => j.downscale).length;
  if (videos) {
    showToast(`${videos} film${videos > 1 ? "s" : ""} à préparer en 1080p — vous pouvez regarder un autre film.`);
  }
  startOptimization();
}

/** Durée lisible pour une estimation : « ≈ 45 min », « ≈ 3 h 20 », « ≈ 2 j ». */
function formatEta(seconds) {
  const s = Math.round(Number(seconds) || 0);
  if (s <= 0) return "";
  if (s < 60) return "≈ moins d'une minute";
  const m = Math.round(s / 60);
  if (m < 60) return `≈ ${m} min`;
  const h = Math.floor(m / 60);
  const rest = m % 60;
  if (h < 24) return `≈ ${h} h${rest ? ` ${String(rest).padStart(2, "0")}` : ""}`;
  return `≈ ${Math.round(h / 24)} j`;
}

/**
 * Vrai quand un film occupe le lecteur. Le lecteur natif Media3 ne crée pas
 * d'élément `#fileify-player` (il dessine sa propre surface) : il marque
 * `body.player-open`. Tester le seul élément laissait donc la file tourner
 * pendant toute la séance, et un 4K mettait ~10 s à afficher sa première image.
 */
function playerIsOpen() {
  return document.body.classList.contains("player-open")
    || !!document.getElementById("fileify-player");
}

/** Lance la file : une conversion native à la fois, sans bloquer l'interface. */
async function startOptimization() {
  if (optimizeRunning || !optimizePlan?.length) return;
  const jobs = optimizePlan;
  // Films qui recevront une copie 1080p : c'est le seul chiffre utile sur la
  // pastille (le reste de la file est de l'adaptation audio, plus rapide).
  const filmCount = jobs.filter((j) => j.downscale).length;
  closeOptimizeDialog();
  optimizeRunning = true;
  optimizeCancelled = false;

  // Le stockage est appliqué AVANT la première conversion : le résultat part
  // directement dans `.temp` au lieu de remplir la TV puis d'être recopié.
  const wantedSmb = readStorageChoice() !== "local" && !!smbTempFolderFor(optimizeFolder());
  const smbFolder = await applyStorageChoice(optimizeFolder());
  if (wantedSmb && !smbFolder) {
    // Dossier .temp inaccessible (NAS éteint, droits…) : on continue sur la
    // TV plutôt que de bloquer, et on le dit clairement.
    showToast("Dossier des copies inaccessible : conversions conservées sur la TV.");
  }

  const panel = $("optimize-panel");
  const fill = $("optimize-fill");
  const task = $("optimize-task");
  const count = $("optimize-count");
  const detail = $("optimize-detail");
  // Estimation du temps restant. On part de la mesure réelle (20 s de 4K en
  // 110 s sur ce projecteur = 0,18×) et on corrige avec la vitesse observée
  // pendant la file, film après film.
  const AUDIO_RATE = 12;       // extraction audio : ~12× temps réel mesuré
  let encodeRate = 0.18;
  let jobStartAt = 0;
  let lastEtaPaint = 0;
  const jobEstimate = (job, rate = encodeRate) => {
    const d = Number(job.durationSec) || 0;
    if (!d) return job.kind === "audio" ? 120 : 900; // inconnue : forfait court
    return d / (job.kind === "audio" ? AUDIO_RATE : Math.max(0.02, rate));
  };
  const remainingEstimate = (index, progress) => {
    let total = 0;
    for (let i = index; i < jobs.length; i++) {
      let s = jobEstimate(jobs[i]);
      if (i === index) s *= Math.max(0, 1 - (Number(progress) || 0));
      total += s;
    }
    return total;
  };
  const filmsLeft = (index) => jobs.slice(index).filter((j) => j.downscale).length;
  /** Pastille : « 10 films à préparer · ≈ 4 h 10 ». Jamais de dossier affiché. */
  const setEta = (index, progress, force = false) => {
    const now = Date.now();
    if (!force && now - lastEtaPaint < 1000) return;
    lastEtaPaint = now;
    const left = filmsLeft(index);
    const eta = formatEta(remainingEstimate(index, progress));
    detail.textContent = `${left || filmCount} film${(left || filmCount) > 1 ? "s" : ""} à préparer`
      + (eta ? ` · ${eta}` : "");
  };
  // Service de premier plan : Android garde le processus et réveille le CPU
  // pendant la conversion, même écran éteint ou app en arrière-plan.
  const notifyQueue = (text) => {
    window.FileifyNative?.updateConversionService?.({ text })?.catch?.(() => {});
  };
  const setProgress = (v) => {
    fill.style.width = `${Math.max(0, Math.min(100, Number(v) || 0))}%`;
  };
  panel.classList.remove("hidden");
  // La notification d'erreur/progression se décale sous la file d'adaptation
  // au lieu de la recouvrir (même coin de l'écran).
  document.body.classList.add("optimizing");
  $("optimize-cancel").classList.remove("hidden");
  setProgress(0);
  count.textContent = `0/${jobs.length}`;
  setEta(0, 0, true);
  if (filmCount) {
    window.FileifyNative?.startConversionService?.({
      text: `${filmCount} film${filmCount > 1 ? "s" : ""} à préparer`,
    })?.catch?.(() => {});
  }

  let current = 0;
  try {
    const res = await runAdaptationJobs(jobs, {
      cancelled: () => optimizeCancelled,
      // Regarder un film passe avant la conversion : la file attend le lecteur
      // fermé ET annule la tâche en cours dès qu'un film démarre (voir
      // runAdaptationJobs) — sinon un 4K garde 1 Go jusqu'à la fin de la séance.
      shouldPause: playerIsOpen,
      shouldYield: playerIsOpen,
      onYield: (job) => {
        task.textContent = `En pause · ${job.title}`;
        detail.textContent = "Le film en cours passe avant la conversion";
        // Le service de premier plan tient un verrou d'éveil PARTIAL : le
        // laisser actif pendant la séance empêche la TV de se reposer et garde
        // la notification affichée. On le coupe avec la conversion.
        window.FileifyNative?.stopConversionService?.()?.catch?.(() => {});
      },
      onStart: (job, index, total) => {
        current = index;
        const kind = job.kind === "audio" ? "Audio"
          : job.downscale ? "Réduction 1080p"
          : job.force ? "Réencodage"
          : "Remux";
        task.textContent = `${kind} · ${job.title}`;
        count.textContent = `${index + 1}/${total}`;
        jobStartAt = Date.now();
        setEta(index, 0, true);
        notifyQueue(`${kind} · ${job.title}`);
        // La file reprend après une séance : on remet le service (et son
        // verrou d'éveil) maintenant, pas pendant la lecture.
        if (filmCount) {
          window.FileifyNative?.startConversionService?.({
            text: `${filmCount} film${filmCount > 1 ? "s" : ""} à préparer`,
          })?.catch?.(() => {});
        }
        setProgress((index / total) * 100);
      },
      onProgress: (p, info) => {
        const step = Math.max(0, Math.min(1, Number(p) || 0));
        if (info?.phase === "upload") {
          // La copie est encodée : il ne reste que l'envoi. On ne dit pas
          // « où » — seulement que ça avance.
          const mo = (b) => `${(b / 1048576).toFixed(b >= 1073741824 ? 0 : 1)} Mo`;
          detail.textContent = info.uploadTotal
            ? `Envoi de la copie · ${Math.round(step * 100)} %`
              + ` (${mo(info.uploaded || 0)} / ${mo(info.uploadTotal)})`
            : `Envoi de la copie · ${Math.round(step * 100)} %`;
        } else {
          // Vitesse réelle observée sur ce film : elle affine l'estimation.
          const job = jobs[current];
          if (job?.durationSec && jobStartAt) {
            const elapsed = (Date.now() - jobStartAt) / 1000;
            if (elapsed > 5 && step > 0.02) {
              const observed = (step * job.durationSec) / elapsed;
              encodeRate = encodeRate * 0.5 + observed * 0.5;
            }
          }
          setEta(current, step);
        }
        // Avec stockage NAS, la copie fait partie de la tâche : 0–50 % pour
        // FFmpeg, 50–100 % pour l'envoi. En local, la progression reste
        // pleine (0→100 %) et ne recule jamais.
        const barStep = smbFolder
          ? (info?.phase === "upload" ? 0.5 + step * 0.5 : step * 0.5)
          : step;
        setProgress(((current + barStep) / jobs.length) * 100);
      },
      onDone: (job, error, index, total, prepared) => {
        count.textContent = `${index + 1}/${jobs.length}`;
        if (error) console.warn("[Fileify] Adaptation impossible :", job.path, error.message);
        else if (job.downscale) {
          // Copie prête : on retient où elle est, pour pouvoir la supprimer
          // le jour où le film quittera la bibliothèque.
          if (prepared?.path) rememberCopy(job.path, prepared.path);
          markDownscaleDone(job.path);
          pendingPaths.delete(job.path);
          savePendingState();
          applyPendingState();
        }
      },
    });
    setProgress(100);
    task.textContent = optimizeCancelled ? "Adaptation annulée" : "Bibliothèque adaptée";
    count.textContent = "";
    detail.textContent = `${res.done} préparation${res.done > 1 ? "s" : ""}`
      + `${res.failed ? ` · ${res.failed} échec${res.failed > 1 ? "s" : ""}` : ""}`;
    if (!optimizeCancelled && res.done) {
      showToast(`Adaptation terminée : ${res.done} vidéo${res.done > 1 ? "s" : ""} prête${res.done > 1 ? "s" : ""}${res.failed ? `, ${res.failed} échec${res.failed > 1 ? "s" : ""}` : ""}.`);
    }
  } finally {
    optimizeRunning = false;
    optimizeCancelled = false;
    window.FileifyNative?.stopConversionService?.()?.catch?.(() => {});
    // Plus rien à annuler : le bouton disparaît pour ne jamais couper une
    // préparation de lecture lancée entre-temps.
    $("optimize-cancel").classList.add("hidden");
    // Le panneau s'efface seul : l'utilisateur garde la main sur la navigation.
    setTimeout(() => {
      if (!optimizeRunning) {
        panel.classList.add("hidden");
        document.body.classList.remove("optimizing");
      }
    }, 9000);
  }
}

/* -------------------------------------------------------------------------
 * Correspondance TMDB — correction manuelle au sélecteur d'affiches
 *
 * Le matching automatique ne peut pas deviner qu'un fichier est l'homonyme
 * d'un autre film. Un appui long (> 1 s) sur une vignette ouvre la liste de
 * TOUTES les propositions TMDB, avec leurs affiches : aux flèches gauche et
 * droite on parcourt, OK valide. La position choisie est mémorisée par
 * fichier, donc conservée au prochain scan.
 * ---------------------------------------------------------------------- */

// 700 ms : assez pour ne pas se déclencher sur un appui normal, assez court
// pour qu'un maintien de télécommande soit reconnu avant que la TV ne
// transforme l'appui en clic.
const LONG_PRESS_MS = 700;
let matchPicker = null;
let matchPickerKeyHandler = null;

// Un appui long ouvre le sélecteur TMDB ; le relâchement produit ensuite un
// `click` sur la vignette, qui lançait le film par-dessus le menu. On avale
// tout clic qui suit immédiatement un appui long.
let suppressClicksUntil = 0;
const markLongPress = () => { suppressClicksUntil = performance.now() + 900; };
document.addEventListener("click", (e) => {
  if (performance.now() < suppressClicksUntil) {
    e.preventDefault();
    e.stopPropagation();
  }
}, true);

/** Appui long (télécommande ou pointeur) sans casser le clic normal. */
function attachLongPress(btn, fire) {
  let timer = null;
  let fired = false;
  const fireLongPress = () => { markLongPress(); fire(); };
  const start = () => {
    // Ne JAMAIS repousser l'échéance : une télécommande qui répète `keydown`
    // relançait sinon le minuteur à l'infini et le menu ne s'ouvrait jamais.
    if (timer) return;
    fired = false;
    timer = setTimeout(() => { timer = null; fired = true; fireLongPress(); }, LONG_PRESS_MS);
  };
  const stop = () => { if (timer) { clearTimeout(timer); timer = null; } };
  btn.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" && e.key !== " ") return;
    e.preventDefault();     // pas d'activation native à l'appui
    start();
  });
  btn.addEventListener("keyup", (e) => {
    if (e.key !== "Enter" && e.key !== " ") return;
    e.preventDefault();
    const wasFired = fired;
    fired = false;
    if (!timer) return;     // le menu s'est déjà ouvert
    stop();
    if (!wasFired) btn.click(); // appui court : comportement habituel
  });
  btn.addEventListener("pointerdown", (e) => { if (e.button === 0 || e.pointerType !== "mouse") start(); });
  // Appui long tactile : la WebView Android émet `contextmenu`.
  btn.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    stop();
    fired = true;
    fireLongPress();
  });
  // Pas de `blur` ici : le focus peut être déplacé par l'app pendant l'attente
  // (retour d'une fiche), ce qui annulait le maintien sans que l'utilisateur
  // relâche la touche.
  ["pointerup", "pointercancel", "pointerleave"].forEach((ev) => btn.addEventListener(ev, stop));
}

const isSeriesNode = (node) => node?.kind === "series" || Array.isArray(node?.episodes);

function closeMatchPicker() {
  if (matchPickerKeyHandler) window.removeEventListener("keydown", matchPickerKeyHandler, true);
  matchPickerKeyHandler = null;
  matchPicker?.remove();
  matchPicker = null;
}

/** Amène le focus sur une affiche et la recentre dans le carrousel. */
function focusMatchCard(index, smooth = true) {
  const cards = matchPicker ? [...matchPicker.querySelectorAll(".match-card")] : [];
  if (!cards.length) return;
  const i = Math.max(0, Math.min(index, cards.length - 1));
  const card = cards[i];
  card.focus({ preventScroll: true });
  // On fait défiler le carrousel lui-même (et seulement lui) pour amener la
  // vignette au centre : sur une TV, bouger la page ferait sortir le panneau
  // de l'écran.
  const row = matchPicker?.querySelector(".match-picker-row");
  if (!row) return;
  const cRect = card.getBoundingClientRect();
  const rRect = row.getBoundingClientRect();
  const delta = cRect.left - rRect.left - (rRect.width - cRect.width) / 2;
  row.scrollTo({
    left: Math.max(0, row.scrollLeft + delta),
    behavior: smooth ? "smooth" : "auto",
  });
}

/**
 * Sélecteur d'affiches : toutes les propositions TMDB pour ce fichier.
 * Flèches ←/→ pour parcourir, OK pour valider, Retour pour annuler.
 */
function openMatchPicker(item) {
  if (!item) return;
  closeMatchPicker();

  const el = document.createElement("div");
  el.id = "match-picker";
  el.className = "match-picker";
  el.innerHTML = `
    <div class="match-picker-panel" role="dialog" aria-modal="true" aria-label="Choisir la correspondance TMDB">
      <div class="match-picker-head">
        <span class="match-picker-name">Choisissez l'affiche correspondante</span>
        <span class="match-picker-hint">OK pour choisir · Retour pour annuler</span>
      </div>
      <div class="match-picker-row"></div>
    </div>`;
  el.querySelector(".match-picker-row").innerHTML =
    '<div class="match-picker-note">Recherche des correspondances…</div>';

  matchPickerKeyHandler = (e) => {
    if (!matchPicker) return;
    if (e.key === "Escape" || e.key === "Backspace") {
      e.preventDefault(); e.stopPropagation(); closeMatchPicker(); return;
    }
    const cards = [...matchPicker.querySelectorAll(".match-card")];
    const i = cards.indexOf(document.activeElement);
    if (e.key === "ArrowRight" || e.key === "ArrowDown") {
      e.preventDefault(); e.stopPropagation(); focusMatchCard(i < 0 ? 0 : i + 1); return;
    }
    if (e.key === "ArrowLeft" || e.key === "ArrowUp") {
      e.preventDefault(); e.stopPropagation(); focusMatchCard(i < 0 ? 0 : i - 1); return;
    }
    // Entrée : le bouton natif gère le clic, on empêche seulement la
    // navigation spatiale globale de reprendre la main.
    if (e.key === "Enter" || e.key === " ") e.stopPropagation();
  };
  window.addEventListener("keydown", matchPickerKeyHandler, true);

  document.body.appendChild(el);
  matchPicker = el;
  fillMatchPicker(item).catch(() => {});
}

/** Remplit le carrousel dès que la liste TMDB est arrivée. */
async function fillMatchPicker(item) {
  const series = isSeriesNode(item);
  const meta = series ? (item.tmdb || {}) : item;
  const currentId = String((series ? meta.id : item.tmdbId) || "");
  const opts = {};
  if (!series) {
    opts.folder = folderContext(item.path || item.file);
    if (item.durationSec) opts.runtimeSec = item.durationSec;
  }
  // Requête = nom d'origine du fichier (jamais un content:// ni le titre
  // TMDB déjà appliqué, qui ne retrouverait pas les autres candidats).
  const raw = series ? (item.name || item.path || "") : (item.name || item.file || item.path || "");
  const query = (series || !String(raw).includes("://")) ? raw : (item.title || "");
  const ask = (q) => (series
    ? listSeriesCandidates(q, TMDB_TOKEN, opts)
    : listMovieCandidates(q, TMDB_TOKEN, opts));
  let list = await ask(query);
  // Nom de fichier trop abrégé pour TMDB (« DBS Broly ») : on retente avec le
  // titre déjà reconnu par le matching automatique, sinon la liste serait vide
  // alors que le film est correctement identifié.
  const fallbackTitle = item.title || "";
  if (!list.length && fallbackTitle && fallbackTitle !== query) list = await ask(fallbackTitle);
  // Le panneau a pu être fermé pendant la requête.
  const row = matchPicker?.querySelector(".match-picker-row");
  if (!row) return;
  if (!list.length) {
    row.innerHTML = '<div class="match-picker-note">Aucune correspondance TMDB pour ce fichier.</div>';
    return;
  }
  row.innerHTML = "";
  list.forEach((c, i) =>
    row.appendChild(matchCard(item, list, c, i, String(c.id) === currentId)));
  const start = list.findIndex((c) => String(c.id) === currentId);
  focusMatchCard(start > 0 ? start : 0, false);
}

function matchCard(item, list, c, index, isCurrent) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = `match-card focusable${isCurrent ? " is-current" : ""}`;
  btn.dataset.id = String(c.id);

  const art = document.createElement("span");
  art.className = "match-card-poster";
  if (c.poster) {
    const img = document.createElement("img");
    img.src = c.poster;
    img.alt = "";
    img.loading = "lazy";
    art.appendChild(img);
  } else {
    art.classList.add("is-empty");
    art.textContent = "Pas d'affiche";
  }

  const name = document.createElement("span");
  name.className = "match-card-title";
  name.textContent = c.title || "";

  const metaEl = document.createElement("span");
  metaEl.className = "match-card-meta";
  metaEl.textContent = [c.year || "", index === 0 ? "Meilleur match" : `N° ${index + 1}`]
    .filter(Boolean).join(" · ");

  btn.append(art, name, metaEl);
  btn.addEventListener("click", () => selectMatchCandidate(item, list, index));
  return btn;
}

/** Applique l'affiche choisie et mémorise le choix (il survit au rescan). */
async function selectMatchCandidate(item, list, index) {
  const c = list[index];
  if (!c) return;
  const path = item.path || item.file || item.name || "";
  // Tout ce qui précède le choix devient la liste des correspondances
  // écartées : au prochain scan, la recherche repart de cette position.
  const skip = list.slice(0, index).map((x) => x.id);
  const match = { ...c, matchIndex: index, matchTotal: list.length, matchSkip: skip };
  closeMatchPicker();
  applyMatch(item, match, skip);
  await setRematchIds(path, skip).catch(() => {});
  saveSnapshotSoon();
  showToast(`${c.title || item.title || ""}${c.year ? ` (${c.year})` : ""}`);
}

/** La bibliothèque a changé : le snapshot doit la refléter tout de suite. */
let snapshotTimer = null;
function saveSnapshotSoon() {
  clearTimeout(snapshotTimer);
  snapshotTimer = setTimeout(() => {
    const folder = loadConfig()?.folder;
    if (!folder) return;
    setCatalogueSnapshot(folder, snapshotPayload(lib, library)).catch(() => {});
  }, 500);
}

/** Applique la nouvelle correspondance à la fiche ET à la vignette. */
function applyMatch(item, match, skip) {
  if (isSeriesNode(item)) {
    item.tmdb = { ...(item.tmdb || {}), ...match, matchSkip: skip };
  } else {
    Object.assign(item, {
      title: match.title || item.title,
      year: match.year || item.year,
      rating: match.rating || item.rating,
      overview: match.overview || "",
      poster: match.poster || "",
      backdrop: match.backdrop || "",
      posterPath: match.posterPath || "",
      backdropPath: match.backdropPath || "",
      posterRemote: match.posterPath ? posterUrl(match.posterPath) : "",
      backdropRemote: match.backdropPath ? backdropUrl(match.backdropPath) : "",
      tmdbId: match.id || null,
      genreIds: match.genreIds || [],
      matchIndex: match.matchIndex || 0,
      matchTotal: match.matchTotal || 0,
      matchSkip: skip,
    });
  }

  // Vignette remplacée sur place : pas de re-tri de la grille, donc pas de
  // saut de défilement sous le focus de la télécommande.
  const selector = `.card[data-path="${CSS.escape(item.path || item.name || "")}"]`;
  const card = document.querySelector(selector);
  if (card) card.replaceWith(isSeriesNode(item) ? seriesCard(item) : movieCard(item));

  // Fiche ouverte : elle doit suivre, sans empiler un écran de plus.
  if (!isSeriesNode(item) && activeDetail === item && currentScreen() === "screen-detail") {
    $("detail-title").textContent = item.title;
    $("detail-meta").textContent = metaLine(item);
    $("detail-poster").src = item.poster || "";
    $("detail-poster").classList.toggle("hidden", !item.poster);
    $("detail-backdrop").style.backgroundImage = item.backdrop ? `url(${item.backdrop})` : "";
    $("detail-badges").innerHTML = badges(item);
    $("detail-overview").textContent = item.overview || "";
  }
}

$("optimize-start").addEventListener("click", () => { startOptimization(); });
$("optimize-later").addEventListener("click", () => closeOptimizeDialog());
$("optimize-cancel").addEventListener("click", () => {
  if (!optimizeRunning) return;
  optimizeCancelled = true;
  $("optimize-task").textContent = "Annulation…";
  cancelNativeJob();
});
$("btn-optimize").addEventListener("click", () => { downscaleLibrary({ manual: true }); });

/* Support des copies 1080p — c'est l'utilisateur qui décide où elles vivent. */
function paintStorageChoice() {
  const nasBtn = $("btn-store-nas");
  const tvBtn = $("btn-store-tv");
  if (!nasBtn || !tvBtn) return;
  const smbPath = smbTempFolderFor(optimizeFolder());
  const nas = !!smbPath && readStorageChoice() !== "local";
  nasBtn.setAttribute("aria-pressed", nas ? "true" : "false");
  tvBtn.setAttribute("aria-pressed", nas ? "false" : "true");
  const status = $("store-status");
  if (status) {
    status.textContent = nas
      ? `Copies rangées dans ${smbPath} (dossier caché du serveur).`
      : "Copies rangées sur la TV (dossier privé de l'application).";
  }
}
async function chooseStorage(choice) {
  writeStorageChoice(choice);
  paintStorageChoice();
  await applyStorageChoice(optimizeFolder()).catch(() => {});
  showToast(choice === "local"
    ? "Copies 1080p conservées sur la TV."
    : "Copies 1080p rangées sur le serveur (.fileify).");
}
$("btn-store-nas")?.addEventListener("click", () => chooseStorage("smb"));
$("btn-store-tv")?.addEventListener("click", () => chooseStorage("local"));

/* Réglages : menu des catégories à gauche, contenu à droite. Sur une TV on
   parcourt les catégories à la flèche : le panneau suit le focus, sans
   validation à appuyer. Le contenu n'est pas enfermé dans des cartes, il n'y
   a qu'une seule page affichée à la fois. */
const settingsPages = [...document.querySelectorAll("[data-settings-page]")];
const settingsTabs = [...document.querySelectorAll("#settings-nav [data-settings-tab]")];
function showSettingsPage(name) {
  if (!settingsPages.some((page) => page.dataset.settingsPage === name)) return;
  settingsPages.forEach((page) => {
    page.classList.toggle("hidden", page.dataset.settingsPage !== name);
  });
  settingsTabs.forEach((tab) => {
    const on = tab.dataset.settingsTab === name;
    tab.classList.toggle("is-active", on);
    tab.setAttribute("aria-current", on ? "page" : "false");
  });
}
$("settings-nav").addEventListener("click", (e) => {
  const tab = e.target.closest?.("[data-settings-tab]");
  if (tab) showSettingsPage(tab.dataset.settingsTab);
});
$("settings-nav").addEventListener("focusin", (e) => {
  const tab = e.target.closest?.("[data-settings-tab]");
  if (tab) showSettingsPage(tab.dataset.settingsTab);
});

// Réglages : synchronisation manuelle ou choix d'un nouveau dossier.
// Aucun des deux ne supprime le dossier tant qu'un nouveau n'est pas choisi.
$("btn-settings").addEventListener("click", () => {
  const screen = $("screen-settings");
  screen.scrollTop = 0;
  renderDisplayInfo();
  paintStorageChoice();
  show("screen-settings");
  // Le focus TV peut avoir laissé l'écran défilé : on le rouvre toujours en haut.
  // Le focus se pose sur la catégorie ouverte, pas sur un bouton du contenu.
  requestAnimationFrame(() => {
    screen.scrollTop = 0;
    settingsTabs.find((tab) => tab.classList.contains("is-active"))
      ?.focus({ preventScroll: true });
  });
});
$("btn-sync-now").addEventListener("click", () => {
  const cfg = loadConfig();
  if (cfg?.folder) loadCatalogue(cfg);
  else { show("screen-setup"); setSource("local"); }
});
$("btn-change-folder").addEventListener("click", () => { show("screen-setup"); setSource("local"); });

// Mises à jour : vérification et installation à la demande.
$("btn-check-update").addEventListener("click", () => { searchUpdate(); });
$("btn-install-update").addEventListener("click", () => { installUpdate(pendingUpdate); });
$("settings-version").textContent = APP_VERSION;
const existing = loadConfig();
if (existing?.folder) loadCachedCatalogue(existing);
else { show("screen-setup"); setSource("local"); }
// La vérification de MAJ tourne TOUJOURS (même sans dossier choisi) :
// avant, elle n'était appelée qu'après le choix du dossier, donc jamais
// visible depuis l'écran de réglages.
checkUpdate();

// Catégorie « Home Cinema » : la pièce et ses enceintes sont déjà dans le
// document, on branche seulement les repères et le choix 5.1 / 7.1.
initCinema();
