import test from "node:test";
import assert from "node:assert/strict";
import {
  pickCandidate, nextSkipList, matchLabel, MATCH_MIN_SCORE,
  isAcronymToken, expandsAcronym, fallbackTokens,
} from "../js/match.js";

const ranked = [
  { id: 11, score: 120 },
  { id: 22, score: 90 },
  { id: 33, score: 40 },
  { id: 44, score: 20 }, // sous le seuil : jamais proposé
];

test("sans rematch, le meilleur candidat gagne", () => {
  const r = pickCandidate(ranked);
  assert.equal(r.candidate.id, 11);
  assert.equal(r.index, 0);
  assert.equal(r.total, 3);
  assert.equal(r.exhausted, false);
});

test("rematch : passe au candidat suivant, dans l'ordre du score", () => {
  assert.equal(pickCandidate(ranked, [11]).candidate.id, 22);
  assert.equal(pickCandidate(ranked, [11, 22]).candidate.id, 33);
});

test("l'ordre de la liste des sauts n'a pas d'importance", () => {
  const r = pickCandidate(ranked, [22, 11]);
  assert.equal(r.candidate.id, 33);
  assert.equal(r.index, 2);
});

test("après le dernier candidat, plus rien", () => {
  const r = pickCandidate(ranked, [11, 22, 33]);
  assert.equal(r.candidate, null);
  assert.equal(r.exhausted, true);
});

test("un score trop bas n'est jamais retenu", () => {
  assert.equal(pickCandidate(ranked, [], MATCH_MIN_SCORE).candidate.id, 11);
  assert.equal(pickCandidate([{ id: 1, score: MATCH_MIN_SCORE - 1 }]).candidate, null);
});

test("un candidat déjà écarté ne revient pas même sous le seuil", () => {
  const r = pickCandidate([{ id: 7, score: 10 }, { id: 8, score: 5 }]);
  assert.equal(r.candidate, null);
  assert.equal(r.total, 0);
});

test("nextSkipList ajoute l'identifiant courant une seule fois", () => {
  assert.deepEqual(nextSkipList({ tmdbId: 11 }), [11]);
  assert.deepEqual(nextSkipList({ tmdbId: 11, matchSkip: [11, 22] }), [11, 22]);
  assert.deepEqual(nextSkipList({ tmdbId: 33, matchSkip: [11] }), [11, 33]);
  assert.deepEqual(nextSkipList({}), []);
});

test("seuls les sigles en capitales sont reconnus", () => {
  assert.equal(isAcronymToken("DBS"), true);
  assert.equal(isAcronymToken("DBZ"), true);
  assert.equal(isAcronymToken("VF2"), true);
  assert.equal(isAcronymToken("Broly"), false);
  assert.equal(isAcronymToken("D"), false);
  assert.equal(isAcronymToken(""), false);
});

test("un sigle est développé par les initiales du titre TMDB", () => {
  assert.equal(expandsAcronym("dbs", ["dragon", "ball", "super", "broly"]), true);
  assert.equal(expandsAcronym("dbz", ["dragon", "ball", "z", "fusions"]), true);
  // « Dragon Ball Z - Broly » ne développe pas DBS : c'est un autre film.
  assert.equal(expandsAcronym("dbs", ["dragon", "ball", "z", "broly"]), false);
  assert.equal(expandsAcronym("dbs", ["broly"]), false);
});

test("le repli par jeton garde le nom propre, pas les mots outils", () => {
  assert.deepEqual(fallbackTokens("DBS Broly"), ["Broly", "DBS"]);
  assert.deepEqual(fallbackTokens("DBZ Fusions"), ["Fusions", "DBZ"]);
  assert.deepEqual(fallbackTokens("Le Monde de Nemo"), ["Monde", "Nemo"]);
  assert.deepEqual(fallbackTokens("1984"), []);
});

test("matchLabel : discret, et muet s'il n'y a qu'une correspondance", () => {
  assert.equal(matchLabel({ matchIndex: 0, matchTotal: 1 }), "");
  assert.equal(matchLabel({ matchIndex: 0, matchTotal: 3 }), "1/3");
  assert.equal(matchLabel({ matchIndex: 1, matchTotal: 3 }), "2/3");
  assert.equal(matchLabel({}), "");
});
