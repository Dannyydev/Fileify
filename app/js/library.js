// Classement de la médiathèque : Films / Séries / Catégories.
//
// Règles (validées sur la vraie arborescence du serveur local) :
//  - un dossier contenant « Saison 1 », « Season 2 », « S01 » ou des fichiers
//    « …S01E02… »  -> SÉRIE (avec ses saisons et épisodes)
//  - tout autre dossier (y compris un dossier de collection comme « Austin Power »
//    ou un regroupement comme « Sketchs > Jarry ») -> CATÉGORIE
//  - les fichiers vidéo à la racine -> FILMS

import { isVideoFile } from "./formats.js";

const SEASON_DIR = /^(saison|season|s\d{1,2})\b/i;
const EP_RE = /\bS(\d{1,2})\s*[._-]?\s*E(\d{1,3})\b/i;
const EP_ALT = /\b(\d{1,2})x(\d{1,3})\b/;

/** « 9-1-1.2018.S01E02… » -> { season: 1, episode: 2 } */
export function parseEpisode(name) {
  const m = EP_RE.exec(name) || EP_ALT.exec(name);
  return m ? { season: Number(m[1]), episode: Number(m[2]) } : null;
}

const seasonFromFolder = (name) => {
  const m = /(\d{1,2})/.exec(name || "");
  return m ? Number(m[1]) : null;
};

async function entriesOf(dir) {
  const out = [];
  for await (const e of dir.values()) {
    // `.temp` (conversions), `.git`… ne font jamais partie de la médiathèque.
    if (!e.name || e.name.startsWith(".")) continue;
    out.push(e);
  }
  return out;
}

/** Parcourt un dossier et renvoie ses fichiers vidéo (chemins relatifs). */
async function collectMovies(dir, prefix, depth, out) {
  if (depth > 4) return;
  for (const e of await entriesOf(dir)) {
    if (e.kind === "file" && isVideoFile(e.name)) out.push({ name: e.name, path: `${prefix}${e.name}` });
    else if (e.kind === "directory") await collectMovies(e, `${prefix}${e.name}/`, depth + 1, out);
  }
}

async function collectSeries(dir, prefix, depth, node, season) {
  if (depth > 4) return;
  for (const e of await entriesOf(dir)) {
    if (e.kind === "directory") {
      const isSeason = SEASON_DIR.test(e.name);
      await collectSeries(e, `${prefix}${e.name}/`, depth + 1, node, isSeason ? e.name : season);
    } else if (e.kind === "file" && isVideoFile(e.name)) {
      const ep = parseEpisode(e.name);
      node.episodes.push({
        name: e.name,
        path: `${prefix}${e.name}`,
        season: ep?.season ?? seasonFromFolder(season) ?? 1,
        episode: ep?.episode ?? null,
      });
    }
  }
}

async function classifyDir(dir, prefix, depth) {
  const entries = await entriesOf(dir);
  const subdirs = entries.filter((e) => e.kind === "directory");
  const vids = entries.filter((e) => e.kind === "file" && isVideoFile(e.name));

  const isSeries = subdirs.some((d) => SEASON_DIR.test(d.name)) || vids.some((f) => parseEpisode(f.name));

  if (isSeries) {
    const node = { kind: "series", name: dir.name, path: prefix.replace(/\/$/, ""), episodes: [] };
    await collectSeries(dir, prefix, depth, node, null);
    node.episodes.sort((a, b) =>
      a.season - b.season ||
      (a.episode ?? 0) - (b.episode ?? 0) ||
      a.name.localeCompare(b.name));
    node.seasons = [...new Set(node.episodes.map((e) => e.season))].sort((a, b) => a - b);
    return node;
  }

  // CATÉGORIE : contient des films et/ou d'autres dossiers (sous-catégories
  // ou séries, ex. « Mariés, deux enfants » rangé dans un regroupement).
  const node = { kind: "category", name: dir.name, path: prefix.replace(/\/$/, ""), movies: [], children: [] };
  if (depth > 3) return node;
  for (const e of entries) {
    if (e.kind === "file" && isVideoFile(e.name)) node.movies.push({ name: e.name, path: `${prefix}${e.name}` });
    else if (e.kind === "directory") node.children.push(await classifyDir(e, `${prefix}${e.name}/`, depth + 1));
  }
  return node;
}

/**
 * Scanne la racine choisie.
 * @param {FileSystemDirectoryHandle} root
 * @returns {Promise<{movies:Array, categories:Array, series:Array}>}
 */
export async function scanLibrary(root) {
  const movies = [], categories = [], series = [];
  if (!root) return { movies, categories, series };
  for (const e of await entriesOf(root)) {
    if (e.kind === "file" && isVideoFile(e.name)) {
      movies.push({ name: e.name, path: e.name });
    } else if (e.kind === "directory") {
      const node = await classifyDir(e, `${e.name}/`, 0);
      if (node.kind === "series") series.push(node);
      else categories.push(node);
    }
  }
  const byName = (a, b) => a.name.localeCompare(b.name, "fr", { sensitivity: "base" });
  return {
    movies: movies.sort(byName),
    categories: categories.sort(byName),
    series: series.sort(byName),
  };
}

/**
 * Tous les films de la médiathèque : racine + films rangés dans des catégories
 * (récursif). Les ÉPISODES de série ne sortent jamais d'ici — une série ne
 * s'ouvre que depuis ses saisons.
 * @returns {Array<{name:string, path:string}>}
 */
export function allMovies(lib) {
  const out = [...(lib.movies || [])];
  const walk = (node) => {
    for (const m of node.movies || []) out.push(m);
    for (const c of node.children || []) if (c.kind !== "series") walk(c);
  };
  for (const c of lib.categories || []) walk(c);
  return out;
}

/** Compte les vidéos d'une catégorie (récursif). */
export function countCategory(node) {
  let n = node.movies?.length || 0;
  for (const c of node.children || []) n += c.kind === "series" ? c.episodes.length : countCategory(c);
  return n;
}
