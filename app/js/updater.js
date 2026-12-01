// Vérification des mises à jour via GitHub Releases.
//
// Aucune interface dans l'application : l'app interroge {repo}/releases/latest
// en silence, puis le plugin natif télécharge l'APK et ouvre l'installeur
// SYSTÈME Android TV / Google TV (qui affiche sa propre confirmation).
// Le lien <a download> d'une WebView ne fait rien — c'est pour ça que la
// mise à jour « ne fonctionnait pas » auparavant.

import { APP_VERSION } from "./config.js";

export function compareVersions(a, b) {
  const pa = a.replace(/^v/, "").split(".").map(Number);
  const pb = b.replace(/^v/, "").split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
  }
  return 0;
}

/**
 * @param {string} repo ex. "moncompte/fileify"
 * @returns {Promise<{version, apkUrl, notes} | null>} null si à jour / aucun repo / hors-ligne
 */
export async function checkForUpdate(repo) {
  if (!repo) return null;
  // Accepte « compte/dépôt » comme une URL GitHub complète (celle de la config).
  const slug = String(repo)
    .replace(/^https?:\/\/(www\.)?github\.com\//i, "")
    .replace(/\.git$/i, "")
    .replace(/\/+$/, "");
  try {
    const res = await fetch(`https://api.github.com/repos/${slug}/releases/latest`, {
      headers: { Accept: "application/vnd.github+json" },
      cache: "no-store",
    });
    if (!res.ok) return null;
    const release = await res.json();
    const latest = release.tag_name;
    if (!latest || compareVersions(latest, APP_VERSION) <= 0) return null;
    // Une release sans APK (notes de version, archive…) ne doit JAMAIS être
    // proposée : l'ancien repli sur html_url téléchargeait la page GitHub et
    // l'installeur Android recevait un fichier HTML au lieu d'un APK.
    const apk = release.assets?.find((a) =>
      String(a?.name || "").toLowerCase().endsWith(".apk")
      && /^https:\/\//i.test(String(a?.browser_download_url || "")));
    if (!apk) return null;
    return {
      version: latest.replace(/^v/, ""),
      apkUrl: apk.browser_download_url,
      notes: release.body || "",
    };
  } catch {
    return null; // hors-ligne : on ignore silencieusement
  }
}
