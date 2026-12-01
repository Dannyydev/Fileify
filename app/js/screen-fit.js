// Choix de la version adaptée à l'écran.
//
// Règle : une source plus haute que la dalle n'est jamais lue telle quelle.
// Un 4K sur un écran 1080p ne s'affiche pas en 4K de toute façon, et le
// décoder coûte du processeur et du réseau pour rien.
//
//  1. on prend d'abord une version du MÊME film qui tient dans l'écran
//     (4K → le 1080p déjà présent dans la bibliothèque) : instantané, aucune
//     conversion, aucune perte. La hauteur des deux fichiers doit venir de
//     leurs propriétés, jamais de leur nom (`media.fromFile`) ;
//  2. sinon le plugin prépare un downscale H.264 à la hauteur de la dalle,
//     mis en cache comme toute préparation.
//
// Module pur (aucun DOM, aucun import) : testable seul.

/**
 * Meilleure variante qui tient dans l'écran.
 * @param {{file?:string, media?:{height?:number}, variants?:Array}} item
 * @param {{maxHeight?:number}} device
 * @returns {object|null} variante `{file, media}` ou null si la version
 *   courante tient déjà dans l'écran (ou si aucune variante ne convient).
 */
export function pickScreenVariant(item, device) {
  const max = Number(device?.maxHeight) || 0;
  // Hauteur issue des propriétés du fichier (jamais du nom) : sans cette
  // preuve, on ne remplace pas un fichier au hasard. playMovie() sonde alors
  // le fichier (FFprobe) avant de décider.
  const height = item?.media?.fromFile === true ? Number(item.media.height) || 0 : 0;
  if (!max || !height || height <= max) return null;
  const candidates = (item.variants || [])
    .filter((v) => v?.file && v.file !== item.file)
    .map((v) => ({ ...v, height: Number(v.media?.height) || 0 }))
    .filter((v) => v.height > 0 && v.height <= max && v.media?.fromFile === true)
    // La plus haute qui tient : 1080p plutôt que 720p.
    .sort((a, b) => b.height - a.height);
  return candidates[0] || null;
}

/** Clé de cache « codec|largeur x hauteur » des capacités du décodeur. */
export function decodeKey(media) {
  return `${String(media?.videoCodec || "").toLowerCase()}|${Number(media?.width) || 0}x${Number(media?.height) || 0}`;
}

/**
 * Réponse du décodeur pour cette source, telle que mémorisée par device.js.
 * @returns {boolean|null} true = décodable, false = refusé, null = inconnu
 */
export function supportsSize(device, media) {
  const cache = device?.decodeCache;
  if (!cache) return null;
  const v = cache[decodeKey(media)];
  return typeof v === "boolean" ? v : null;
}

/**
 * Vrai si la source doit être réduite à la hauteur de la dalle.
 *
 * Une source plus haute que l'écran n'est PAS réduite d'office : si le décodeur
 * annonce qu'il lit cette définition, la TV décode et son scaler réduit — un
 * réencodage de deux heures et 8 Go de disque n'apporterait rien. On ne réduit
 * que si le décodeur refuse (decodable === false) ou si on ne sait pas
 * (null : on garde alors l'ancienne règle, prudente).
 *
 * @param {number} height hauteur réelle du fichier (0 = inconnue)
 * @param {number} maxHeight hauteur du panneau (0 = inconnue)
 * @param {boolean|null} [decodable] le décodeur lit-il cette définition ?
 */
export function needsDownscale(height, maxHeight, decodable = null) {
  const h = Number(height) || 0;
  const max = Number(maxHeight) || 0;
  if (!(h > 0 && max > 0 && h > max)) return false;
  return decodable !== true;
}
