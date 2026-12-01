// Cache LOCAL persistant (IndexedDB) — TMDB + images.
// But : ne pas refaire d'appels API à chaque lancement.
// - movies : résultat TMDB par titre nettoyé+année (nom corrigé, note, affiche, backdrop)
// - images : blobs des affiches/backdrops (téléchargées une fois, réutilisées hors-ligne)
// - catalog : liste des fichiers vus au dernier lancement (pour la synchro)
//
// Au lancement, app.js recharge le snapshot complet (bibliothèque + fiches)
// sans rescanner le dossier. Le scan n'est relancé que par « Synchroniser »
// ou par le choix d'un nouveau dossier :
//   nouveau fichier  -> 1 seul appel TMDB (+ images), puis cache
//   fichier inchangé  -> 0 appel, lu depuis le cache
//   fichier supprimé -> retiré après la synchro explicite

const DB = "fileify-cache", V = 1;
// v3 : les infos techniques viennent des propriétés du fichier (plus du nom).
// Les snapshots v2 contiennent des qualités déduites du titre : ils sont
// ignorés et la bibliothèque est relue une fois avec ffprobe.
const SNAPSHOT_VERSION = 3;


function idb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, V);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains("movies")) db.createObjectStore("movies");
      if (!db.objectStoreNames.contains("images")) db.createObjectStore("images");
      if (!db.objectStoreNames.contains("meta")) db.createObjectStore("meta");
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
async function tx(store, mode, fn) {
  const db = await idb();
  return new Promise((resolve, reject) => {
    const t = db.transaction(store, mode);
    const req = fn(t.objectStore(store));
    t.oncomplete = () => resolve(req?.result);
    t.onerror = () => reject(t.error);
  });
}

export const cacheKey = (query, year) =>
  `${(query || "").toLowerCase().replace(/\s+/g, " ").trim()}|${year || ""}`;

// --- Films TMDB ---
export async function getCachedMovie(key) {
  try { return await tx("movies", "readonly", (s) => s.get(key)) || null; } catch { return null; }
}
export async function setCachedMovie(key, movie) {
  try { await tx("movies", "readwrite", (s) => s.put({ ...movie, cachedAt: Date.now() }, key)); } catch {}
}

// --- Images (blobs) ---
const objectUrls = new Map();
/**
 * Variante de taille d'une URL TMDB (/w342/, /w500/, /w780/, /original/…).
 * Elle fait partie de la clé de cache : sans ça, une affiche w342 déjà
 * stockée restait servie sur une TV 4K où il faut du w780 (interface floue
 * même après avoir demandé des images plus grandes).
 */
const imageVariant = (url) => {
  const m = /\/(w\d+|h\d+|original)\//.exec(String(url || ""));
  return m ? m[1] : "orig";
};

// Téléchargements d'affiches : 4 à la fois au maximum. Sans cette limite, un
// démarrage à froid envoyait une requête par film (affiche + fond) en
// parallèle : la TV saturait son réseau et son CPU, la grille attendait la
// dernière image, et les cartes dont la requête échouait restaient noires.
const IMAGE_PARALLEL = 4;
const IMAGE_TIMEOUT_MS = 12000;
let imageSlots = 0;
const imageWaiters = [];
const pendingFetches = new Map();

function acquireImageSlot() {
  return new Promise((resolve) => {
    if (imageSlots < IMAGE_PARALLEL) { imageSlots += 1; resolve(); return; }
    imageWaiters.push(resolve);
  });
}
function releaseImageSlot() {
  const next = imageWaiters.shift();
  if (next) next(); else imageSlots = Math.max(0, imageSlots - 1);
}

/** Télécharge un blob avec délai maximal : une requête qui pend ne bloque
 *  plus indéfiniment la fiche (et donc l'accueil). */
async function fetchImageBlob(url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), IMAGE_TIMEOUT_MS);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.blob();
  } finally {
    clearTimeout(timer);
  }
}

export async function getImageUrl(path, remoteUrl) {
  if (!path) return "";
  const key = `${path}|${imageVariant(remoteUrl)}`;
  if (objectUrls.has(key)) return objectUrls.get(key);
  try {
    const blob = await tx("images", "readonly", (s) => s.get(key));
    if (blob) {
      const url = URL.createObjectURL(blob);
      objectUrls.set(key, url);
      return url;
    }
  } catch {}
  if (!remoteUrl) return "";
  // Même affiche demandée deux fois (grille + fiche) : un seul téléchargement.
  if (pendingFetches.has(key)) return pendingFetches.get(key);
  const job = (async () => {
    await acquireImageSlot();
    try {
      // Un échec réseau ponctuel (TV lente, Wi-Fi qui vacille) ne doit pas
      // laisser une vignette vide pour toute la séance : un second essai.
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          const blob = await fetchImageBlob(remoteUrl);
          await tx("images", "readwrite", (s) => s.put(blob, key)).catch(() => {});
          const url = URL.createObjectURL(blob);
          objectUrls.set(key, url);
          return url;
        } catch {
          if (attempt === 1) return remoteUrl;
        }
      }
      return remoteUrl;
    } finally {
      releaseImageSlot();
      pendingFetches.delete(key);
    }
  })();
  pendingFetches.set(key, job);
  return job;
}

// --- Métadonnées lues DANS les fichiers (titre interne + durée) ---
// Sans ça, chaque lancement relisait plusieurs Mo par film sur le serveur
// local juste pour retrouver le même titre et la même durée.
// Clé = chemin + taille + date de modification : un fichier remplacé
// (autre montage, autre durée) est relu, un fichier inchangé jamais.
export async function getCachedFileInfo(key) {
  try { return (await tx("meta", "readonly", (s) => s.get(`file|${key}`))) || null; } catch { return null; }
}
export async function setCachedFileInfo(key, info) {
  try { await tx("meta", "readwrite", (s) => s.put({ ...info, at: Date.now() }, `file|${key}`)); } catch {}
}

// --- Catalogue (synchro ajouts / retraits) ---
export async function getCatalog() {
  try { return (await tx("meta", "readonly", (s) => s.get("catalog"))) || []; } catch { return []; }
}
export async function setCatalog(fileNames) {
  try { await tx("meta", "readwrite", (s) => s.put([...fileNames], "catalog")); } catch {}
}

/** Bibliothèque complète persistée : au lancement suivant, affichage
 *  immédiat sans rescanner le dossier ni reconstruire les fiches. */
export async function getCatalogueSnapshot(folder) {
  if (!folder) return null;
  try {
    const data = await tx("meta", "readonly", (s) => s.get(`catalogue|${folder}`));
    return data && data.version === SNAPSHOT_VERSION ? data : null;
  } catch { return null; }
}
export async function setCatalogueSnapshot(folder, snapshot) {
  if (!folder) return;
  try {
    await tx("meta", "readwrite", (s) => s.put({
      ...snapshot,
      version: SNAPSHOT_VERSION,
      folder,
      savedAt: Date.now(),
    }, `catalogue|${folder}`));
  } catch {}
}

/** Diff entre l'ancien et le nouveau catalogue. */
export function diffCatalog(oldList, newList) {
  const oldSet = new Set(oldList), newSet = new Set(newList);
  return {
    added: newList.filter((f) => !oldSet.has(f)),
    removed: [...oldSet].filter((f) => !newSet.has(f)),
    kept: newList.filter((f) => oldSet.has(f)),
  };
}

// --- Rematch : correspondances TMDB écartées à la main ---
// Liste d'identifiants TMDB déjà essayés pour un fichier. Stockée à part du
// snapshot : elle survit aux resynchronisations et aux changements de version
// du cache, et ne dépend d'aucun scan.
export async function getRematchIds(path) {
  if (!path) return [];
  try {
    const raw = await tx("meta", "readonly", (s) => s.get(`rematch|${path}`));
    return Array.isArray(raw) ? raw : [];
  } catch { return []; }
}
export async function setRematchIds(path, ids) {
  if (!path) return;
  try {
    await tx("meta", "readwrite", (s) => s.put([...(ids || [])], `rematch|${path}`));
  } catch {}
}
