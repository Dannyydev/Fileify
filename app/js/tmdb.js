// Client TMDB — matching optimisé (pas juste le 1er résultat).
// Docs : https://developer.themoviedb.org/docs/search-and-query-for-details
const API = "https://api.themoviedb.org/3";
const IMG = "https://image.tmdb.org/t/p";
const cache = new Map(); // mémoire (session)
let authFailed = false; // 401 : on arrête de spammer TMDB pour tous les films
import { getCachedMovie, setCachedMovie, cacheKey, getImageUrl } from "./cache.js";
import { pickCandidate, isAcronymToken, expandsAcronym, fallbackTokens, MATCH_MIN_SCORE } from "./match.js";

/** Normalise la clé : enlève "Bearer ", guillemets, espaces. */
export function normalizeToken(raw) {
  return (raw || "").trim().replace(/^Bearer\s+/i, "").replace(/^["']|["']$/g, "").trim();
}
/** Clé API v3 (32 hex) vs Read Access Token (JWT eyJ...) — TMDB accepte les deux, pas de la même façon. */
export const isApiKey = (t) => /^[a-f0-9]{32}$/i.test(t || "");

const norm = (s) => (s || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "")
  .replace(/[^a-z0-9]+/g, " ").replace(/\b(le|la|les|de|des|du|the|a|an)\b/g, " ").replace(/\s+/g, " ").trim();

// Jetons qui marquent la FIN du titre (qualité, source, codec, langue, release…).
const TECH_STRICT = /^(multi|vf|vf1|vf2|vff|vfi|vfq|vostfr|truefrench|subfrench|bluray|blu-ray|webrip|web-dl|brrip|bdrip|remux|hdtv|dvdrip|uhd)$/i;
const TECH_TOKEN = /^(4320p|3240p|2160p|1080p|1080i|720p|576p|480p|4k|8k|uhd|bluray|blu-ray|brrip|bdrip|bd25|bd50|webrip|web-dl|hdtv|dvdrip|dvd|remux|hdr|hdr10|hdr10plus|hlg|dv|dolby|vision|atmos|truehd|dts|dtshd|dtsx|ddp|dd|ac3|eac3|aac|flac|opus|mp3|x264|x265|h264|h265|hevc|av1|10bit|10b|8bit|multi|vf|vf1|vf2|vff|vfi|vfq|vostfr|truefrench|subfrench|extended|director|cut|edition|proper|repack|internal|limited|imax|remastered|uncut|complete|integrale)$/i;
// « French » et « Web » sont aussi des mots de vrais titres (French Kiss,
// The French Connection, Web of Lies). Ils ne coupent donc le titre que
// lorsqu'ils sont suivis d'un autre marqueur technique ou de la fin du nom.
const SOFT_TECH = /^(french|web)$/i;

/**
 * "Austin.Powers.The.Spy.Who.Shagged.Me.1999.MULTi.VF2.1080p.BluRay.x264.AC3-RiFiFi.mkv"
 *   -> { query: "Austin Powers The Spy Who Shagged Me", year: 1999 }
 * On coupe au PREMIER jeton technique : tout ce qui suit (qualité, codec,
 * langue, groupe de release) est ignoré, ce qui évite les faux négatifs TMDB.
 */
export function cleanFileName(fileName) {
  const raw0 = (fileName || "").replace(/\.[^.]+$/, "");
  const parenYear = /\((19|20)\d{2}\)/.exec(raw0); // ex. "Spider-Man (2002) 1080p"
  const base = raw0.replace(/\([^)]*\)|\[[^\]]*\]|\{[^}]*\}/g, " ");
  const tokens = base.split(/[\s._]+/);
  const words = [];
  let year = parenYear ? Number(parenYear[0].slice(1, 5)) : null;

  for (let i = 0; i < tokens.length; i++) {
    const all = tokens[i].replace(/^[-–—]+|[-–—]+$/g, "").trim();
    if (!all) continue;
    const asYear = /^(19|20)\d{2}$/.exec(all);
    if (asYear) { if (!year) year = Number(all); break; } // l'année termine le titre
    if (TECH_STRICT.test(all)) break;
    if (TECH_TOKEN.test(all)) break;                      // qualité/codec/langue
    if (SOFT_TECH.test(all) && words.length > 0) {
      const next = tokens.slice(i + 1)
        .map((t) => t.replace(/^[-–—]+|[-–—]+$/g, "").trim())
        .find(Boolean);
      if (!next || /^(19|20)\d{2}$/.test(next) || TECH_STRICT.test(next) || TECH_TOKEN.test(next)) break;
    }
    words.push(all);
  }

  // Balises résiduelles (VF2, RiFiFi…) si aucun jeton technique n'a coupé
  const query = words.join(" ")
    .replace(/[._\-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return { query, year };
}

/** Similarité 0..1 entre le titre cherché et un résultat TMDB (mots en commun). */
function titleScore(query, result) {
  const q = norm(query).split(" ").filter(Boolean);
  if (!q.length) return 0;
  const qj = q.join(" ");
  // Sigles du nom de fichier (« DBS Broly ») : les initiales du titre TMDB les
  // développent (« Dragon Ball Super: Broly »). Compté comme un mot trouvé,
  // c'est ce qui sépare le bon film de ses homonymes.
  const acronyms = [...new Set(String(query || "").split(/\s+/)
    .filter(isAcronymToken).map((t) => t.toLowerCase()))];
  let best = 0;
  for (const c of [norm(result.title), norm(result.original_title)]) {
    if (!c) continue;
    if (c === qj) { best = 1; continue; } // titre identique : imbattable
    const words = c.split(" ").filter(Boolean);
    // Correspondance en MULTISET : un mot du titre ne peut satisfaire qu'un
    // seul mot de la requête. Sinon « boys boys boys » trouvait ses trois
    // « boys » dans le seul mot « boys » de « Good Boys » → 100 % pour un
    // film qui n'a rien à voir.
    const used = new Array(words.length).fill(false);
    let hits = 0;
    for (const w of q) {
      const i = words.findIndex((x, k) => !used[k] && x === w);
      if (i >= 0) { used[i] = true; hits++; }
    }
    for (const a of acronyms) if (expandsAcronym(a, words)) hits++;
    // Coefficient de Dice : pénalise les titres qui ajoutent des mots
    // (sinon « Les Trois Frères : Le Retour » battait « Les Trois Frères »).
    const dice = Math.min(1, (2 * hits) / (q.length + words.length));
    if (dice > best) best = dice;
  }
  return best;
}

// Dossiers qui n'apportent AUCUNE information sur le film : les ajouter à la
// recherche ne ferait que la polluer.
// (entrées déjà normalisées : sans accent ni majuscule, comme norm())
const GENERIC_FOLDERS = new Set([
  "film", "films", "movie", "movies", "video", "videos",
  "serie", "series", "tv", "tvshow", "tvshows",
  "animation", "animations", "anime", "animes", "dessin anime", "dessins animes",
  "documentaire", "documentaires", "documentary", "spectacle", "spectacles",
  "comedie", "drame", "action", "aventure", "horreur", "thriller", "policier",
  "science fiction", "fantastique", "guerre", "western", "romance", "famille",
  "divers", "autre", "autres", "non classe", "unsorted", "inclassables",
  "downloads", "telechargements", "mediatheque", "media", "bibliotheque",
  "films et series", "nouveautes", "a voir", "archive", "archives",
]);

/**
 * Nom du dossier parent d'un chemin relatif, s'il aide à identifier le film.
 * "Florence Foresti/Boys Boys Boys.mkv" -> "Florence Foresti".
 * Un film à la racine de la médiathèque n'a évidemment pas de contexte.
 */
export function folderContext(path) {
  // Un média DLNA est une URL HTTP : son « dossier parent » (MediaItems,
  // Res…) ne renseigne en rien sur le film et polluait la recherche TMDB.
  // Les URI de stockage (content://, mediastore:) n'ont pas de nom de dossier
  // exploitable : leur « parent » est un identifiant numérique MediaStore.
  if (/^(https?|dlna):\/\//i.test(String(path || ""))
      || /^(content|mediastore):/i.test(String(path || ""))) return "";
  const parts = String(path || "").replace(/\\/g, "/").split("/").filter(Boolean);
  if (parts.length < 2) return "";
  const name = parts[parts.length - 2]
    .replace(/\.[a-z0-9]{2,4}$/i, "")
    .replace(/[._]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!name) return "";
  const n = norm(name);
  if (!n) return "";
  if (/^(saison|season|s)\s*\d+$/.test(n)) return "";   // dossier de saison
  if (/^(19|20)\d{2}$/.test(n)) return "";              // classé par année
  if (GENERIC_FOLDERS.has(n)) return "";
  return name;
}

function scoreResult(query, year, r) {
  let s = titleScore(query, r) * 100;
  const ry = r.release_date ? Number(r.release_date.slice(0, 4)) : null;
  if (year && ry) s += ry === year ? 25 : Math.abs(ry - year) <= 1 ? 8 : -20;
  s += Math.min(10, (r.popularity || 0) / 10); // départage : le plus populaire gagne
  if (r.poster_path) s += 3;
  return s;
}

/**
 * Bonus/malus selon l'écart entre la durée du fichier et la durée TMDB.
 * Critère décisif entre deux titres proches (« Un monde merveilleux » 78 min
 * contre « Un monde fragile et merveilleux » 110 min pour un fichier de 75 min).
 */
export function runtimeScore(fileSec, tmdbRuntimeMin) {
  if (!fileSec || !tmdbRuntimeMin) return 0;
  const diff = Math.abs(fileSec / 60 - tmdbRuntimeMin);
  if (diff <= 3) return 25;
  if (diff <= 6) return 18;
  if (diff <= 10) return 10;
  if (diff <= 15) return 4;
  if (diff <= 25) return -5;
  if (diff <= 40) return -25;
  return -60;
}

/** Détail d'un film (runtime + genres) — le runtime n'est pas dans /search/movie. */
async function getMovieDetails(movieId, token) {
  return apiGet(`/movie/${movieId}`, { language: "fr-FR" }, token).catch(() => null);
}

async function apiGet(path, params, token) {
  if (authFailed || !token) return null;
  const qs = new URLSearchParams(params || {});
  let res;
  if (isApiKey(token)) {
    // Clé API v3 : ?api_key=... (PAS d'en-tête Bearer, sinon 401)
    qs.set("api_key", token);
    res = await fetch(`${API}${path}?${qs}`);
  } else {
    // Read Access Token (JWT) : en-tête Bearer
    res = await fetch(`${API}${path}?${qs}`, { headers: { Authorization: `Bearer ${token}` } });
  }
  if (res.status === 401 || res.status === 403) {
    if (!authFailed) console.warn("[TMDB] Clé refusée (401). Vérifiez TMDB_TOKEN dans app/js/config.js : soit la clé API v3 (32 caractères), soit le Read Access Token (eyJ...).");
    authFailed = true;
    return null;
  }
  if (!res.ok) return null;
  return res.json();
}

async function fetchSearch(query, year, token, language) {
  const params = { query, language, include_adult: "false" };
  if (year) params.year = String(year);
  const data = await apiGet("/search/movie", params, token).catch(() => null);
  return data?.results || [];
}

// Taille des images TMDB selon l'écran RÉEL. Une affiche occupe ~140 px CSS
// (280 px physiques sur une TV 1080p, 560 sur une TV 4K en DPR 4) : servir du
// w342 sur une dalle 4K revenait à agrandir 1,6× une image déjà petite, d'où
// l'impression d'interface « pas nette ». Le cache IndexedDB est indexé par
// variante (voir cache.js), donc changer de taille ne réutilise pas les
// anciennes images basse résolution.
const SCREEN_DPR = typeof window !== "undefined" ? Number(window.devicePixelRatio) || 1 : 1;
export const POSTER_SIZE = SCREEN_DPR >= 3 ? "w780" : SCREEN_DPR >= 2 ? "w500" : "w342";
// Les fonds ne dépassent pas w1280 : un « original » pèse plusieurs Mo et
// saturait le réseau des TV au moment d'ouvrir une fiche.
export const BACKDROP_SIZE = "w1280";
export const PROFILE_SIZE = SCREEN_DPR >= 3 ? "original" : "w342";

export function posterUrl(path, size = POSTER_SIZE) { return path ? `${IMG}/${size}${path}` : ""; }
export function backdropUrl(path, size = BACKDROP_SIZE) { return path ? `${IMG}/${size}${path}` : ""; }
// Vignettes d'épisodes : nombreuses, elles restent en w780/w1280 (pas d'original).
export function stillUrl(path, size = SCREEN_DPR >= 3 ? "w1280" : "w780") { return path ? `${IMG}/${size}${path}` : ""; }

/** Candidat TMDB brut → entrée affichable dans le sélecteur d'affiches. */
function toListCandidate(r) {
  const date = r.release_date || r.first_air_date || "";
  return {
    id: r.id,
    title: r.title || r.name || "",
    year: date ? Number(String(date).slice(0, 4)) : null,
    overview: r.overview || "",
    rating: r.vote_average ? r.vote_average.toFixed(1) : "—",
    posterPath: r.poster_path || "",
    backdropPath: r.backdrop_path || "",
    poster: posterUrl(r.poster_path),
    backdrop: backdropUrl(r.backdrop_path),
    genreIds: r.genre_ids || [],
    runtime: r.runtime || null,
    score: r.score,
  };
}

/**
 * TOUTES les correspondances TMDB d'un film, du meilleur au moins bon.
 * Alimente le sélecteur d'affiches (appui long sur une vignette).
 * @returns {Promise<Array<object>>} liste vide si rien ne répond
 */
export async function listMovieCandidates(fileName, rawToken, opts = {}) {
  const list = await searchMovie(fileName, rawToken, { ...opts, list: true }).catch(() => null);
  return Array.isArray(list) ? list : [];
}

/** Idem pour une série (le nom passé est celui du dossier). */
export async function listSeriesCandidates(folderName, rawToken, opts = {}) {
  const list = await searchSeries(folderName, rawToken, { ...opts, list: true }).catch(() => null);
  return Array.isArray(list) ? list : [];
}

/**
 * Cherche le MEILLEUR film TMDB pour un nom de fichier.
 * Stratégie : FR avec année -> FR sans année -> EN avec année -> EN sans année.
 * Chaque liste est notée (titre + année + popularité), puis les meilleurs
 * candidats sont vérifiés sur la DURÉE (fichier vs runtime TMDB).
 * @param {string} fileName nom de fichier ou titre interne
 * @param {string} rawToken
 * @param {{runtimeSec?: number}} [opts] durée réelle du fichier, en secondes
 * @returns {{title, year, overview, rating, poster, backdrop, id, runtime} | null}
 */
export async function searchMovie(fileName, rawToken, opts = {}) {
  const token = normalizeToken(rawToken);
  if (!token || authFailed) return null;
  const { query, year } = cleanFileName(fileName);
  if (!query) return null;
  const runtimeSec = opts.runtimeSec || null;
  // Contexte du dossier parent (« Florence Foresti » pour « Boys Boys Boys »).
  // C'est ce qui retrouve les spectacles, documentaires et films dont le nom
  // de fichier seul est trop vague ou trop répétitif pour TMDB.
  const folder = opts.folder ? String(opts.folder).trim() : "";
  const folderUsable = folder && !norm(query).includes(norm(folder));
  // v5 : correspondance en multiset + contexte dossier + bonus dossier dans le
  // titre → invalide les anciens matchs (des « boys boys boys » → « Good Boys »
  // sont restés en cache).
  const key = `v5|${folderUsable ? `${norm(folder)}|` : ""}${cacheKey(query, year)}`;
  // Rematch : on doit ignorer les correspondances déjà essayées, donc les
  // caches (mémoire + IndexedDB) ne servent à rien — ils contiennent le
  // résultat précédent. Le réseau est interrogé à nouveau, puis renoté.
  const skipIds = Array.isArray(opts.skipIds) ? opts.skipIds : [];
  const wantsNext = skipIds.length > 0 || opts.list === true;
  const mem = wantsNext ? null : cache.get(key);
  // Même règle que pour le cache persistant : une entrée non vérifiée par la
  // durée est refaite quand on connaît maintenant la durée du fichier.
  if (mem && !(runtimeSec && !mem.runtimeVerified)) return mem;
  // Cache local d'abord : 0 appel réseau si déjà vu
  const cached = wantsNext ? null : await getCachedMovie(key);
  // Entrée en cache antérieure au critère de durée : on la refait si on a
  // maintenant la durée du fichier (elle peut être un mauvais match).
  if (cached && !(runtimeSec && !cached.runtimeVerified)) {
    // Taille reconstruite depuis le chemin : une entrée en cache gardait
    // l'URL w342 d'une ancienne session, donc une TV 4K restait floue.
    cached.poster = await getImageUrl(cached.posterPath, posterUrl(cached.posterPath) || cached.poster);
    // Fond : distant ici, téléchargé à l'ouverture de la fiche seulement.
    cached.backdrop = backdropUrl(cached.backdropPath) || cached.backdrop;
    // Entrées mises en cache avant l'ajout des genres : on les complète une fois.
    if (!cached.genreIds?.length && cached.id) {
      const g = await getGenres(cached.id, token);
      if (g.length) { cached.genreIds = g; await setCachedMovie(key, cached); }
    }
    cache.set(key, cached);
    return cached;
  }

  const candidates = new Map(); // id -> { r, score }
  const folderKey = folderUsable ? norm(folder) : "";
  const addResults = (results) => {
    for (const r of results) {
      let s = scoreResult(query, year, r);
      if (folderKey) {
        // Note aussi le candidat sur « dossier + titre » : pour un spectacle,
        // le titre TMDB est « Florence Foresti : Épilogue », que le seul mot
        // « Épilogue » ne rapproche pas assez.
        s = Math.max(s, scoreResult(`${folder} ${query}`, year, r));
        // Et le dossier qui réapparaît dans le titre TMDB est une preuve
        // forte : c'est bien ce film-là, pas un homonyme.
        if (norm(`${r.title || ""} ${r.original_title || ""}`).includes(folderKey)) s += 25;
      }
      const prev = candidates.get(r.id);
      if (!prev || s > prev.score) candidates.set(r.id, { r, score: s });
    }
  };
  const topScore = () => (candidates.size ? Math.max(...[...candidates.values()].map((c) => c.score)) : 0);
  const searchAll = async (q, y) => {
    for (const lang of ["fr-FR", "en-US"]) {
      if (authFailed) return;
      addResults(await fetchSearch(q, y, token, lang).catch(() => []));
    }
  };

  // 1) Le nom du film, seul — c'est le signal le plus fiable.
  await searchAll(query, year);
  if (year) await searchAll(query, null);

  // 2) Si ça reste vague, on élargit avec le dossier parent. Les résultats
  //    sont notés contre le NOM DU FILM uniquement : un candidat trouvé grâce
  //    au dossier ne passe devant que s'il correspond mieux au titre.
  //    (« Florence Foresti Boys Boys Boys » trouve le spectacle, que la
  //    recherche « Boys Boys Boys » ne renvoie jamais.)
  if (folderUsable && !authFailed && topScore() < 95) {
    await searchAll(`${folder} ${query}`, null);
    if (topScore() < 60) await searchAll(`${query} ${folder}`, null);
  }

  // Nom abrégé : TMDB ne connaît pas « DBS Broly » (0 résultat), mais le jeton
  // distinctif seul retrouve le film (« Broly », « Fusions »). On interroge les
  // jetons les plus longs l'un après l'autre, et on s'arrête dès qu'un candidat
  // atteint le seuil de confiance (le développement des sigles fait le tri).
  // Réservé aux noms qui contiennent un sigle : sans lui, aucun résultat veut
  // dire que TMDB ne connaît pas le film — chercher « Criminel » seul ne
  // ramènerait qu'un homonyme.
  const fallbackQueries = String(query).split(/\s+/).some(isAcronymToken)
    ? fallbackTokens(query).filter((t) => !isAcronymToken(t))
    : [];
  if (!candidates.size && !authFailed) {
    for (const tokenQuery of fallbackQueries) {
      for (const lang of ["fr-FR", "en-US"]) {
        if (authFailed) break;
        addResults(await fetchSearch(tokenQuery, null, token, lang).catch(() => []));
      }
      if (topScore() >= MATCH_MIN_SCORE) break;
    }
  }
  if (!candidates.size) return null;

  const detailCache = new Map();
  // Tous les candidats notés, du meilleur au moins bon : le rematch a besoin
  // de la liste ordonnée complète, pas seulement du gagnant.
  const rankAll = async (maxN = 8) => {
    const top = [...candidates.values()].sort((a, b) => b.score - a.score).slice(0, maxN);
    let bestDiff = Infinity;
    const ranked = [];
    for (const { r, score } of top) {
      let finalScore = score;
      let runtime = null;
      if (runtimeSec) {
        if (!detailCache.has(r.id)) detailCache.set(r.id, await getMovieDetails(r.id, token));
        runtime = detailCache.get(r.id)?.runtime || null;
        finalScore += runtimeScore(runtimeSec, runtime);
        if (runtime != null) bestDiff = Math.min(bestDiff, Math.abs(runtimeSec / 60 - runtime));
      }
      ranked.push({ ...r, score: finalScore, runtime });
    }
    ranked.sort((a, b) => b.score - a.score);
    return { ranked, bestDiff };
  };
  // Sélecteur d'affiches : 20 propositions (la liste défile à la télécommande).
  // Assez de candidats pour pouvoir en sauter plusieurs à la suite.
  const maxCandidates = opts.list ? 20 : Math.min(12, 5 + skipIds.length);

  let { ranked, bestDiff } = await rankAll(maxCandidates);
  // Rematch : le seuil de confiance ne s'applique plus. L'utilisateur a
  // demandé explicitement « le résultat suivant » : on lui propose donc le
  // 2e, puis le 3e… même si le score est faible (il juge sur l'affiche).
  const floor = skipIds.length ? 0 : undefined;
  let chosen = pickCandidate(ranked, skipIds, floor);

  // Le meilleur candidat dure trop loin du fichier : le bon film n'était
  // peut-être pas dans les résultats (« Un monde fragile et merveilleux »
  // ne renvoie QUE le film de 110 min). On cherche par fenêtres de mots
  // (« monde merveilleux » retrouve le film de 78 min).
  if (runtimeSec && bestDiff > 12 && !authFailed) {
    const words = query.split(" ").filter(Boolean);
    const windows = new Set();
    for (let i = 0; i < words.length; i++)
      for (const len of [2, 3])
        if (i + len <= words.length) windows.add(words.slice(i, i + len).join(" "));
    for (const w of windows) {
      const results = await fetchSearch(w, null, token, "fr-FR").catch(() => []);
      for (const r of results) {
        const s = scoreResult(query, year, r);
        const prev = candidates.get(r.id);
        if (!prev || s > prev.score) candidates.set(r.id, { r, score: s });
      }
      if (authFailed) break;
    }
    ({ ranked } = await rankAll(maxCandidates));
    chosen = pickCandidate(ranked, skipIds, floor);
  }
  // Sélecteur d'affiches : on renvoie TOUTE la liste ordonnée, y compris les
  // candidats sous le seuil de confiance — c'est l'utilisateur qui tranche.
  if (opts.list) return ranked.map(toListCandidate);
  if (!chosen.candidate) return null; // pas assez sûr : on garde le nom nettoyé
  const best = chosen.candidate;
  const movie = {
    id: best.id,
    title: best.title,
    year: best.release_date ? Number(best.release_date.slice(0, 4)) : year,
    overview: best.overview || "",
    rating: best.vote_average ? best.vote_average.toFixed(1) : "—",
    runtime: best.runtime,
    runtimeVerified: !!best.runtime,
    // Position dans la liste des correspondances : 0 = la meilleure, 1 = la
    // suivante... matchTotal sert à afficher « 2/5 ».
    matchIndex: chosen.index,
    matchTotal: chosen.total,
    matchSkip: skipIds.slice(),
    genreIds: best.genre_ids || [],
    posterPath: best.poster_path || "",
    backdropPath: best.backdrop_path || "",
    poster: posterUrl(best.poster_path),
    backdrop: backdropUrl(best.backdrop_path),
  };
  if (!wantsNext) {
    cache.set(key, movie);
    await setCachedMovie(key, movie); // persistant : plus d'appel au prochain lancement
  }
  movie.poster = await getImageUrl(movie.posterPath, movie.poster);
  // Pas de fond ici : il n'est utile que sur la fiche, et chaque film payait
  // sinon deux téléchargements pendant la construction de la bibliothèque.
  movie.backdrop = backdropUrl(movie.backdropPath) || movie.backdrop;
  return movie;
}

/** Genres (ids) d'un film — utile pour compléter d'anciennes entrées de cache. */
async function getGenres(movieId, token) {
  const data = await apiGet(`/movie/${movieId}`, { language: "fr-FR" }, token).catch(() => null);
  return (data?.genres || []).map((g) => g.id);
}

/**
 * Films réellement similaires selon TMDB.
 * Deux sources croisées : /recommendations ("les gens qui ont vu… ont aimé…")
 * et /similar (même genres/mots-clés). On ne renvoie QUE du TMDB, jamais
 * un film du dossier choisi au hasard.
 * Mis en cache local : un seul appel par film.
 * @returns {Promise<Array<{id,title,year,genreIds}>>}
 */
export async function getRecommendations(movieId, rawToken) {
  const token = normalizeToken(rawToken);
  if (!movieId || !token || authFailed) return [];
  const key = `sim2|${movieId}`;
  if (cache.has(key)) return cache.get(key);
  const stored = await getCachedMovie(key);
  if (stored?.recommendations) { cache.set(key, stored.recommendations); return stored.recommendations; }

  const [rec, sim] = await Promise.all([
    apiGet(`/movie/${movieId}/recommendations`, { language: "fr-FR" }, token).catch(() => null),
    apiGet(`/movie/${movieId}/similar`, { language: "fr-FR" }, token).catch(() => null),
  ]);
  const seen = new Set();
  const list = [];
  for (const r of [...(rec?.results || []), ...(sim?.results || [])]) {
    if (seen.has(r.id)) continue;
    seen.add(r.id);
    list.push({
      id: r.id,
      title: r.title,
      year: r.release_date ? Number(r.release_date.slice(0, 4)) : null,
      genreIds: r.genre_ids || [],
    });
  }
  cache.set(key, list);
  await setCachedMovie(key, { recommendations: list });
  return list;
}

/** Note une série TV (mêmes règles que pour les films). */
function scoreTvResult(query, r) {
  let s = titleScore(query, { title: r.name, original_title: r.original_name }) * 100;
  // Un titre nettement plus court (« 9/1 » face à « 9-1-1 ») n'est pas le bon.
  const qn = norm(query).split(" ").filter(Boolean).length;
  const rn = norm(r.name).split(" ").filter(Boolean).length;
  if (qn && rn) s *= Math.min(qn, rn) / Math.max(qn, rn);
  const ry = r.first_air_date ? Number(r.first_air_date.slice(0, 4)) : null;
  if (ry) s += 6;
  s += Math.min(10, (r.popularity || 0) / 10);
  if (r.poster_path) s += 3;
  return s;
}

/**
 * Cherche la série TMDB correspondant à un NOM DE DOSSIER
 * (ex. « X-Files Aux frontières du mal », « Mariés, deux enfants », « 9-1-1 »).
 * @returns {{id,title,year,overview,rating,poster,backdrop,genreIds}|null}
 */
export async function searchSeries(folderName, rawToken, opts = {}) {
  const token = normalizeToken(rawToken);
  if (!token || authFailed || !folderName) return null;
  const query = folderName.replace(/[._]+/g, " ").replace(/\s+/g, " ").trim();
  const key = `tv2|${norm(query)}`; // v2 : invalide les anciens matchs de séries
  // Rematch : le cache contient la correspondance précédente, inutilisable.
  const skipIds = Array.isArray(opts.skipIds) ? opts.skipIds : [];
  const wantsNext = skipIds.length > 0 || opts.list === true;
  if (!wantsNext && cache.has(key)) return cache.get(key);
  const cached = wantsNext ? null : await getCachedMovie(key);
  if (cached) {
    cached.poster = await getImageUrl(cached.posterPath, posterUrl(cached.posterPath) || cached.poster);
    cached.backdrop = backdropUrl(cached.backdropPath) || cached.backdrop;
    cache.set(key, cached);
    return cached;
  }
  const search = async (q, lang) =>
    (await apiGet("/search/tv", { query: q, language: lang, include_adult: "false" }, token).catch(() => null))?.results || [];

  // Tous les candidats, pas seulement le gagnant : le rematch a besoin de la
  // liste ordonnée pour passer au suivant.
  const candidates = new Map();
  const addAll = (results, score = null) => {
    for (const r of results) {
      const s = score == null ? scoreTvResult(query, r) : score;
      const prev = candidates.get(r.id);
      if (!prev || s > prev.score) candidates.set(r.id, { ...r, score: s });
    }
  };
  let anyResult = false;
  for (const lang of ["fr-FR", "en-US"]) {
    const results = await search(query, lang);
    if (results.length) anyResult = true;
    addAll(results);
  }

  // Dossier nommé avec un sous-titre (« X-Files Aux frontières du mal ») :
  // la recherche complète ne donne RIEN chez TMDB. On retente mot à mot,
  // en n'acceptant qu'un titre EXACT (sinon on prendrait n'importe quoi).
  if (!anyResult) {
    const words = query.split(" ").filter(Boolean);
    for (let n = words.length - 1; n >= 1 && !candidates.size; n--) {
      const prefix = words.slice(0, n).join(" ");
      const np = norm(prefix);
      if (np.split(" ").length < 2) continue; // un seul mot : trop vague
      for (const lang of ["fr-FR", "en-US"]) {
        const results = await search(prefix, lang);
        const hits = results.filter((r) => {
          const a = norm(r.name), b = norm(r.original_name);
          return a === np || b === np || a.startsWith(`${np} `) || b.startsWith(`${np} `);
        });
        if (hits.length) {
          hits.sort((x, y) => (y.popularity || 0) - (x.popularity || 0));
          // Titre EXACT : le candidat doit gagner quoi qu'il arrive.
          addAll([hits[0]], 100);
          break;
        }
      }
    }
  }
  // Dossier abrégé (« DBZ ») : même repli que pour les films, seulement quand
  // le nom contient un sigle (sinon on inventerait une correspondance).
  const fallbackQueries = String(query).split(/\s+/).some(isAcronymToken)
    ? fallbackTokens(query).filter((t) => !isAcronymToken(t))
    : [];
  if (!candidates.size && !authFailed) {
    for (const tokenQuery of fallbackQueries) {
      for (const lang of ["fr-FR", "en-US"]) {
        if (authFailed) break;
        addAll(await search(tokenQuery, lang));
      }
      if (candidates.size) break;
    }
  }
  const rankedShows = [...candidates.values()].sort((a, b) => b.score - a.score);
  // Sélecteur d'affiches : toute la liste ordonnée (20 max), seuil de confiance ignoré.
  if (opts.list) return rankedShows.slice(0, 20).map(toListCandidate);
  const { candidate, index, total } = pickCandidate(rankedShows, skipIds, skipIds.length ? 0 : undefined);
  if (!candidate) return null;
  const best = candidate;
  const show = {
    id: best.id,
    title: best.name,
    year: best.first_air_date ? Number(best.first_air_date.slice(0, 4)) : null,
    overview: best.overview || "",
    rating: best.vote_average ? best.vote_average.toFixed(1) : "—",
    genreIds: best.genre_ids || [],
    posterPath: best.poster_path || "",
    backdropPath: best.backdrop_path || "",
    poster: posterUrl(best.poster_path),
    backdrop: backdropUrl(best.backdrop_path),
    matchIndex: index,
    matchTotal: total,
    matchSkip: skipIds.slice(),
  };
  if (!wantsNext) {
    cache.set(key, show);
    await setCachedMovie(key, show);
  }
  show.poster = await getImageUrl(show.posterPath, show.poster);
  show.backdrop = backdropUrl(show.backdropPath) || show.backdrop;
  return show;
}

/**
 * Photo d'une personnalité TMDB pour un dossier portant son nom.
 * On n'accepte qu'une correspondance EXACTE du nom normalisé : « Florence
 * Foresti » donne sa photo, « Austin Power » ne prend pas un homonyme.
 * Une absence de résultat est mise en cache ; une erreur réseau ne l'est pas
 * (on pourra réessayer au prochain lancement).
 * @returns {{id,name,profilePath,profile}|null}
 */
export async function searchPerson(folderName, rawToken) {
  const token = normalizeToken(rawToken);
  if (!token || authFailed || !folderName) return null;
  const query = String(folderName).replace(/[._]+/g, " ").replace(/\s+/g, " ").trim();
  const q = norm(query);
  if (!q) return null;
  const key = `person1|${q}`;
  if (cache.has(key)) return cache.get(key);

  const stored = await getCachedMovie(key);
  if (stored) {
    if (stored.none) { cache.set(key, null); return null; }
    stored.profile = await getImageUrl(stored.profilePath, stored.profile || posterUrl(stored.profilePath, PROFILE_SIZE));
    cache.set(key, stored);
    return stored;
  }

  const data = await apiGet("/search/person", { query, language: "fr-FR", include_adult: "false" }, token);
  if (!data) return null; // réseau/auth : ne pas mémoriser un échec temporaire
  const matches = (data.results || [])
    .filter((r) => r.profile_path && norm(r.name) === q)
    .sort((a, b) => (b.popularity || 0) - (a.popularity || 0));
  const best = matches[0];
  if (!best) {
    cache.set(key, null);
    await setCachedMovie(key, { none: true });
    return null;
  }
  const person = {
    id: best.id,
    name: best.name,
    profilePath: best.profile_path,
    profile: posterUrl(best.profile_path, PROFILE_SIZE),
  };
  cache.set(key, person);
  await setCachedMovie(key, person);
  person.profile = await getImageUrl(person.profilePath, person.profile);
  return person;
}

/**
 * Titres réels des épisodes d'une saison (FR).
 * Sans eux, tous les fichiers d'une série affichent le nom de la série.
 * @returns {Promise<Array<{number:number,name:string}>>}
 */
export async function getSeasonEpisodes(showId, season, rawToken) {
  const token = normalizeToken(rawToken);
  if (!showId || !token || authFailed) return [];
  const key = `season3|${showId}|${season}`;
  if (cache.has(key)) return cache.get(key);
  const stored = await getCachedMovie(key);
  if (stored?.episodes) { cache.set(key, stored.episodes); return stored.episodes; }
  const data = await apiGet(`/tv/${showId}/season/${season}`, { language: "fr-FR" }, token).catch(() => null);
  const episodes = (data?.episodes || []).map((e) => ({
    number: e.episode_number,
    name: e.name || "",
    overview: e.overview || "",
    runtime: e.runtime || null,
    airDate: e.air_date || "",
    stillPath: e.still_path || "",
    still: stillUrl(e.still_path),
  }));
  cache.set(key, episodes);
  if (episodes.length) await setCachedMovie(key, { episodes });
  return episodes;
}
