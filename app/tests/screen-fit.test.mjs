import test from "node:test";
import assert from "node:assert/strict";
import { pickScreenVariant, needsDownscale, decodeKey, supportsSize } from "../js/screen-fit.js";

const device1080 = { maxHeight: 1080 };

test("4K sur une dalle 1080p : on préfère la version 1080p du même film", () => {
  const item = {
    file: "Dune.2160p.mkv",
    media: { height: 2160, width: 3840, fromFile: true },
    variants: [
      { file: "Dune.2160p.mkv", media: { height: 2160, fromFile: true } },
      { file: "Dune.1080p.mkv", media: { height: 1080, fromFile: true } },
    ],
  };
  const v = pickScreenVariant(item, device1080);
  assert.equal(v.file, "Dune.1080p.mkv");
});

test("une définition déduite du nom ne sert jamais à changer de version", () => {
  const item = {
    file: "Dune.2160p.mkv",
    media: { height: 2160, fromFile: false },
    variants: [{ file: "Dune.1080p.mkv", media: { height: 1080, fromFile: false } }],
  };
  assert.equal(pickScreenVariant(item, device1080), null);
});

test("une source qui tient dans l'écran n'est jamais remplacée", () => {
  const item = { file: "a.mkv", media: { height: 1080, fromFile: true }, variants: [] };
  assert.equal(pickScreenVariant(item, device1080), null);
});

test("réduction : seulement si la source dépasse la dalle", () => {
  assert.equal(needsDownscale(2160, 1080), true);
  assert.equal(needsDownscale(1080, 1080), false);
  assert.equal(needsDownscale(0, 1080), false);
  assert.equal(needsDownscale(2160, 0), false);
});

test("réduction : jamais si le décodeur annonce qu'il lit cette définition", () => {
  assert.equal(needsDownscale(2160, 1080, true), false);
  assert.equal(needsDownscale(2160, 1080, false), true);
  // Décodeur muet : on garde la règle prudente (comportement d'avant).
  assert.equal(needsDownscale(2160, 1080, null), true);
});

test("supportsSize lit le cache du décodeur, sans inventer", () => {
  const media = { videoCodec: "hevc", width: 3840, height: 2160 };
  const key = decodeKey(media);
  assert.equal(key, "hevc|3840x2160");
  assert.equal(supportsSize({ decodeCache: { [key]: true } }, media), true);
  assert.equal(supportsSize({ decodeCache: { [key]: false } }, media), false);
  assert.equal(supportsSize({ decodeCache: {} }, media), null);
  assert.equal(supportsSize({}, media), null);
});
