// Explorateur de dossiers — UNIQUEMENT réel, aucune simulation.
//
// - "Cet appareil" (web) : le dossier est choisi via le dialogue natif du
//   navigateur (showDirectoryPicker) — voir localfs.js. Il n'y a donc pas
//   d'arborescence à afficher ici : l'utilisateur navigue dans le dialogue
//   système, pas dans une fausse liste.
// - "Réseau / Serveur local" : impossible dans un navigateur (pas de scan réseau,
//   pas de smb://). Disponible uniquement dans l'APK Android TV via le pont
//   natif window.FileifyNative (scanNetwork + listDirectory). En web, on
//   l'explique au lieu d'inventer des appareils.

/** Appareils réseau RÉELS (natif uniquement). */
export async function scanNetwork() {
  if (typeof window !== "undefined" && window.FileifyNative?.scanNetwork) {
    return window.FileifyNative.scanNetwork();
  }
  return [];
}

export const NETWORK_WEB_MESSAGE =
  "Le réseau local n'a pas pu être scanné depuis cet appareil, Veuillez vérifier les autorisations de l'application.";

/** Contenu d'un chemin réseau (natif uniquement). */
export async function listChildren(source, path) {
  if (typeof window !== "undefined" && window.FileifyNative?.listDirectory) {
    return window.FileifyNative.listDirectory(path);
  }
  return []; // web : rien à lister honnêtement côté réseau
}

export function isSelectableFolder(node) {
  return !!node?.path;
}
/** Vérifié à l'appel (pas au chargement du module) : sur la TV, le pont
 *  Capacitor peut arriver APRÈS l'évaluation du module — une constante
 *  figée à false rendrait l'onglet réseau inutilisable pour toujours. */
export function hasNativeNetwork() {
  return typeof window !== "undefined" && !!window.FileifyNative?.scanNetwork;
}
