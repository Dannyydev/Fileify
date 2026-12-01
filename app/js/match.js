// Choix de la correspondance TMDB — et passage à la suivante.
//
// Le matching automatique se trompe parfois (homonyme, remake, titre traduit)
// et l'utilisateur est le seul à pouvoir trancher. On garde donc la liste des
// candidats ORDONNÉE, avec leur score : « Rematch » écarte la correspondance
// courante et prend la suivante, sans jamais la remettre en cause.
//
// Module pur (aucun DOM, aucun import) : testable seul.

/** Score minimal pour accepter un candidat (en dessous : nom de fichier brut). */
export const MATCH_MIN_SCORE = 35;

/**
 * Premier candidat acceptable qui n'a pas déjà été essayé.
 * @param {Array<{id:number|string, score:number}>} ranked triés du meilleur au moins bon
 * @param {Array<number|string>} [skipIds] identifiants déjà essayés (ordre indifférent)
 * @param {number} [minScore]
 * @returns {{candidate:object|null, index:number, total:number, exhausted:boolean}}
 *   index = nombre de correspondances sautées (0 = la meilleure), total = nombre
 *   de candidats acceptables au total.
 */
export function pickCandidate(ranked, skipIds = [], minScore = MATCH_MIN_SCORE) {
  const eligible = (ranked || []).filter((c) => c && Number(c.score) >= minScore);
  const skip = new Set((skipIds || []).map(String));
  let skipped = 0;
  for (const c of eligible) {
    if (skip.has(String(c.id))) { skipped += 1; continue; }
    return { candidate: c, index: skipped, total: eligible.length, exhausted: false };
  }
  return { candidate: null, index: skipped, total: eligible.length, exhausted: true };
}

/**
 * Liste à transmettre au prochain rematch : les correspondances déjà vues,
 * plus celle affichée en ce moment.
 */
export function nextSkipList(item) {
  const out = Array.isArray(item?.matchSkip) ? [...item.matchSkip] : [];
  const id = item?.tmdbId;
  if (id != null && !out.some((x) => String(x) === String(id))) out.push(id);
  return out;
}

/**
 * Sigle d'un nom de fichier abrégé : « DBS », « DBZ », « US ».
 * 2 à 5 capitales (chiffres tolérés après la première lettre).
 */
export function isAcronymToken(token) {
  const t = String(token || "");
  return /^[A-Z][A-Z0-9]{1,4}$/.test(t) && /[A-Z]/.test(t.slice(1));
}

/**
 * Les initiales d'une suite de mots développent-elles le sigle ?
 * « DBS » + [dragon, ball, super, broly] → vrai (Dragon Ball Super).
 * C'est ce qui distingue « DBS Broly » de « Dragon Ball Z - Broly ».
 */
export function expandsAcronym(acronym, words) {
  const a = String(acronym || "").toLowerCase();
  const n = a.length;
  const list = (words || []).filter(Boolean);
  if (n < 2 || list.length < n) return false;
  for (let i = 0; i + n <= list.length; i++) {
    if (list.slice(i, i + n).map((w) => String(w)[0]).join("") === a) return true;
  }
  return false;
}

/** Mots trop courants pour servir de requête à eux seuls. */
const FALLBACK_STOP = new Set([
  "le", "la", "les", "de", "des", "du", "un", "une", "et", "the", "a", "an",
  "of", "and", "au", "aux", "en", "pour", "par", "sur", "avec", "dans", "film",
]);

/**
 * Jetons à interroger seuls quand le nom complet ne renvoie RIEN chez TMDB
 * (« DBS Broly » → 0 résultat, mais « Broly » retrouve le film).
 * Les plus longs d'abord : c'est le plus souvent le nom propre.
 */
export function fallbackTokens(query, max = 3) {
  const out = [];
  const seen = new Set();
  for (const raw of String(query || "").split(/\s+/)) {
    const t = raw.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
    if (t.length < 3 || /^\d+$/.test(t)) continue;
    const k = t.toLowerCase();
    if (FALLBACK_STOP.has(k) || seen.has(k)) continue;
    seen.add(k);
    out.push(t);
  }
  return out.sort((a, b) => b.length - a.length).slice(0, max);
}

/**
 * Libellé discret de la correspondance courante : « 2/5 ».
 * Une seule correspondance connue ne s'affiche pas.
 */
export function matchLabel(item) {
  const total = Number(item?.matchTotal) || 0;
  if (total < 2) return "";
  const index = Math.min(Number(item?.matchIndex) || 0, total - 1);
  return `${index + 1}/${total}`;
}
