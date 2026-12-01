// VRAI accès disque local (navigateur Chrome/Edge) via File System Access API.
// - showDirectoryPicker() : l'utilisateur choisit un dossier réel sur son disque.
// - Le handle est persisté en IndexedDB pour le retrouver au prochain lancement
//   (avec re-demande d'autorisation si nécessaire).
// - listVideoFiles() parcourt le dossier (1 niveau de sous-dossiers) et renvoie
//   les VRAIS fichiers vidéo — aucun fichier simulé.
// Firefox/Safari : pas de File System Access → fallback <input webkitdirectory>
// (liste les fichiers choisis, sans persistance du handle).
// Sur Android TV (APK), c'est le plugin natif SAF/SMB qui fournira les vrais
// dossiers — même interface (voir storage.js).

import { isVideoFile } from "./formats.js";

const DB = "fileify-fs", STORE = "handles", KEY = "movies-folder";

function idb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
async function idbPut(value) { const db = await idb(); return new Promise((res, rej) => { const tx = db.transaction(STORE, "readwrite"); tx.objectStore(STORE).put(value, KEY); tx.oncomplete = res; tx.onerror = () => rej(tx.error); }); }
async function idbGet() { const db = await idb(); return new Promise((res, rej) => { const req = db.transaction(STORE).objectStore(STORE).get(KEY); req.onsuccess = () => res(req.result || null); req.onerror = () => rej(req.error); }); }

export const supportsPicker = typeof window !== "undefined" && "showDirectoryPicker" in window;

/** Ouvre le dialogue natif de choix de dossier. Annule -> null. */
export async function pickLocalFolder() {
  if (!supportsPicker) return null;
  try { return await window.showDirectoryPicker({ mode: "read" }); }
  catch { return null; } // annulé par l'utilisateur
}

export async function saveFolderHandle(handle) { try { await idbPut(handle); } catch {} }
export async function loadFolderHandle() {
  try {
    const h = await idbGet();
    if (!h) return null;
    // Re-vérifier l'autorisation (Chrome peut la révoquer)
    const opts = { mode: "read" };
    if ((await h.queryPermission?.(opts)) === "granted") return h;
    if ((await h.requestPermission?.(opts)) === "granted") return h;
    return null;
  } catch { return null; }
}
export async function clearFolderHandle() {
  try { const db = await idb(); db.transaction(STORE, "readwrite").objectStore(STORE).delete(KEY); } catch {}
}

/** Tous les noms de fichiers du dossier (profondeur 3) — sert aux sous-titres
 *  annexes, y compris pour un épisode rangé dans « Saison 01/ ». */
export async function listAllFileNames(handle) {
  const out = [];
  if (!handle) return out;
  const walk = async (dir, depth) => {
    if (depth > 3) return;
    for await (const entry of dir.values()) {
      if (entry.kind === "file") out.push(entry.name);
      else if (entry.kind === "directory") await walk(entry, depth + 1);
    }
  };
  await walk(handle, 0);
  return out;
}

/** Vrais fichiers vidéo du dossier choisi (+ 1 niveau de sous-dossiers). */
export async function listVideoFilesFromHandle(handle) {
  const out = [];
  if (!handle) return out;
  for await (const entry of handle.values()) {
    if (entry.kind === "file" && isVideoFile(entry.name)) out.push(entry.name);
    else if (entry.kind === "directory") {
      for await (const sub of entry.values()) {
        if (sub.kind === "file" && isVideoFile(sub.name)) out.push(sub.name);
      }
    }
  }
  return [...new Set(out)];
}

async function searchByName(dir, name, depth) {
  if (depth > 5) return null;
  for await (const entry of dir.values()) {
    if (entry.kind === "file" && entry.name === name) return entry.getFile();
    if (entry.kind === "directory") {
      const found = await searchByName(entry, name, depth + 1);
      if (found) return found;
    }
  }
  return null;
}

/**
 * Retrouve le File réel.
 * @param {string} target nom simple (« film.mkv ») ou chemin relatif
 *   (« 9-1-1/Saison 01/9-1-1.S01E01.mkv ») — utile pour les séries.
 */
export async function findFile(handle, target) {
  if (!handle || !target) return null;
  const parts = String(target).split("/").filter(Boolean);
  // 1) chemin exact (le plus rapide : pas de parcours complet du dossier)
  if (parts.length > 1) {
    try {
      let dir = handle;
      for (let i = 0; i < parts.length - 1; i++) dir = await dir.getDirectoryHandle(parts[i]);
      return await (await dir.getFileHandle(parts[parts.length - 1])).getFile();
    } catch {}
  }
  // 2) sinon, recherche récursive par nom
  return searchByName(handle, parts[parts.length - 1], 0);
}

/** Lit un fichier réel pour lecture web (blob URL). */
export async function fileToBlobUrl(handle, fileName) {
  const f = await findFile(handle, fileName);
  return f ? URL.createObjectURL(f) : null;
}

/** Fallback sans File System Access : <input webkitdirectory> */
export function pickWithInputFallback() {
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.webkitdirectory = true;
    input.onchange = () => resolve([...input.files].map((f) => f.name).filter(isVideoFile));
    input.oncancel = () => resolve([]);
    input.click();
  });
}
