// Pont natif Android TV : expose window.FileifyNative depuis le plugin
// Capacitor FileifyFfmpeg (builds/native/fileify-ffmpeg).
//
// Sans ça, la TV ne pouvait ni choisir de dossier local (pas de
// showDirectoryPicker dans la WebView) ni chercher de serveur local
// (pas de scan réseau dans un navigateur).
//
// Importé EN PREMIER dans app.js : browser.js évalue hasNativeNetwork au
// chargement du module, il faut donc que le pont existe avant lui.

function install() {
  if (typeof window === "undefined") return false;
  const p = window.Capacitor?.Plugins?.FileifyFfmpeg;
  if (!p) return false;
  window.FileifyNative = {
    pickFolder: () => p.pickFolder(),
    scanLibrary: (path) => p.scanLibrary({ path: path || "" }),
    listMovieFiles: async (path) => {
      const library = await p.scanLibrary({ path: path || "" });
      const out = [];
      const walk = (node) => {
        for (const movie of node?.movies || []) if (movie?.name) out.push(movie.name);
        for (const child of node?.children || []) walk(child);
      };
      for (const movie of library?.movies || []) if (movie?.name) out.push(movie.name);
      for (const category of library?.categories || []) walk(category);
      return out;
    },
    // Le plugin renvoie { result: [...] } (PluginCall.resolve n'accepte
    // que des objets) : on déballe pour browser.js.
    scanNetwork: async () => (await p.scanNetwork())?.result ?? [],
    listDirectory: async (path) => (await p.listDirectory({ path: path || "" }))?.result ?? [],
    readMetadata: (path) => p.readMetadata({ path }),
    // Capacité réelle du décodeur (codec + définition) : sans cette entrée
    // dans le pont, device.js croyait toujours la réponse inconnue et
    // lançait la lecture directe d'un HEVC illisible par la WebView.
    canDecodeVideo: (options) => p.canDecodeVideo(options || {}),
    // Taille + date sans lire le fichier : clé du cache de métadonnées, pour
    // ne pas relancer ffprobe sur chaque film à chaque synchronisation.
    stat: (path) => p.stat({ path }),
    installUpdate: (url) => p.installUpdate({ url }),
    // Lecteur intégré : le plugin sert le fichier en local (content://, smb://
    // ou chemin) et renvoie les pistes réelles du fichier.
    openMedia: (path) => p.openMedia({ path }),
    // Nouveau moteur : un seul lecteur Media3 décode l'image ET le son. Ces
    // appels remplacent openMedia + openNativeAudio quand PLAYBACK_ENGINE
    // vaut "native". Aucun fichier n'est préparé ni extrait.
    playerOpen: (options) => p.playerOpen(options || {}),
    playerPlay: () => p.playerPlay(),
    playerPause: () => p.playerPause(),
    playerSeek: (positionMs) => p.playerSeek({
      positionMs: Math.max(0, Math.round(Number(positionMs) || 0)),
    }),
    playerSelectAudio: (index) => p.playerSelectAudio({
      index: Math.max(0, Math.round(Number(index) || 0)),
    }),
    playerSetVolume: (volume) => p.playerSetVolume({
      volume: Math.max(0, Math.min(1, Number(volume) || 0)),
    }),
    playerGetState: () => p.playerGetState(),
    playerClose: () => p.playerClose(),
    // Piste audio d'origine lue par le décodeur de la TV (MediaPlayer) :
    // aucune conversion, aucun ré-encodage. Repli AAC si prepare() échoue.
    openNativeAudio: (options) => p.openNativeAudio(options || {}),
    playNativeAudio: () => p.playNativeAudio(),
    pauseNativeAudio: () => p.pauseNativeAudio(),
    seekNativeAudio: (positionMs) => p.seekNativeAudio({
      positionMs: Math.max(0, Math.round(Number(positionMs) || 0)),
    }),
    setNativeAudioVolume: (volume) => p.setNativeAudioVolume({
      volume: Math.max(0, Math.min(1, Number(volume) || 0)),
    }),
    getNativeAudioPosition: () => p.getNativeAudioPosition(),
    releaseNativeAudio: () => p.releaseNativeAudio(),
    remuxAudio: (path, audioIndex, reencode) => p.remuxAudio({ path, audioIndex, reencode }),
    // Piste audio seule (M4A/AAC), sans copier la vidéo : rapide et léger.
    // durationMs est indispensable pour la progression quand FFprobe n'arrive
    // pas à lire la durée d'une source SMB/DLNA.
    // channels : 2 = downmix stéréo, 0 = garder le 5.1/7.1 source.
    extractAudio: (path, audioIndex, durationMs = 0, channels = 2, background = false) => p.extractAudio({
      path,
      audioIndex,
      durationMs: Math.max(0, Math.round(Number(durationMs) || 0)),
      channels: Math.max(0, Math.min(8, Math.round(Number(channels) || 0))),
      background: background === true,
    }),
    // Bloc audio seul (début + durée) pour la conversion progressive.
    extractAudioSegment: (path, audioIndex, startMs, durationMs, channels = 2) => p.extractAudioSegment({
      path,
      audioIndex,
      startMs: Math.max(0, Math.round(Number(startMs) || 0)),
      durationMs: Math.max(1000, Math.round(Number(durationMs) || 120000)),
      channels: Math.max(2, Math.min(6, Math.round(Number(channels) || 2))),
    }),
    transcodeAudio: (options) => p.transcodeAudio(options || {}),
    transcodeVideo: (options) => p.transcodeVideo(options || {}),
    getProgress: () => p.getProgress(),
    cancel: () => p.cancel(),
    // Emplacement des conversions faites en arrière-plan : TV (défaut) ou
    // dossier .temp du partage SMB, pour ne pas remplir le stockage de la TV.
    setConversionStorage: (options) => p.setConversionStorage(options || {}),
    // Supprime UNE copie préparée. Appelé seulement quand le film quitte la
    // bibliothèque : `.fileify` n'est jamais purgé par ancienneté.
    deleteConversion: (options) => p.deleteConversion(options || {}),
    // Service de premier plan : la préparation continue écran éteint et quand
    // l'app passe en arrière-plan.
    startConversionService: (options) => p.startConversionService(options || {}),
    updateConversionService: (options) => p.updateConversionService(options || {}),
    stopConversionService: () => p.stopConversionService(),
    getConversionStorage: () => p.getConversionStorage(),
    getCapabilities: () => p.getCapabilities(),
    extractSubtitle: (path, subIndex) => p.extractSubtitle({ path, subIndex }),
    // Résolution réelle du panneau (3840×2160 sur une TV 4K, même si la
    // WebView ne voit qu'un buffer 1080p) — sinon tout est transcodé en 1080p.
    getDisplayInfo: () => p.getDisplayInfo(),
    // Canaux réellement disponibles en sortie (2 = stéréo, 6/8 = surround).
    getAudioCapabilities: () => p.getAudioCapabilities(),
    // Home Cinema : une phrase musicale dans UN seul canal (AudioTrack 5.1/7.1).
    speakerTest: (options) => p.speakerTest(options || {}),
    speakerStop: () => p.speakerStop(),
    // Décodeurs vidéo de la TV (h264, hevc, vp9, av1…) : décide d'un
    // réencodage seulement si le codec du fichier est absent.
    getVideoCapabilities: () => p.getVideoCapabilities(),
    // Explorateur de dossiers (télécommande uniquement) + autorisation.
    ensureFilesPermission: () => p.ensureFilesPermission(),
    listLocal: async (path) => (await p.listLocal({ path: path || "" }))?.result ?? [],
    // Identifiants SMB (NAS/PC protégé) : stockés côté natif uniquement.
    // Un compte par serveur : host vide = compte par défaut.
    setSmbCredentials: (creds) => p.setSmbCredentials(creds || {}),
    // Alimentation : fermer l'application ou la relancer proprement.
    quitApp: () => p.quitApp(),
    restartApp: () => p.restartApp(),
    getSmbCredentials: (host) => p.getSmbCredentials({ host: host || "" }),
    clearSmbCredentials: (host) => p.clearSmbCredentials({ host: host || "" }),
  };
  return true;
}

if (!install()) {
  // Le pont Capacitor peut arriver apres le premier module (APK) :
  // on retente périodiquement (max ~10 s) au lieu d'une seule fois.
  let tries = 0;
  const timer = setInterval(() => {
    if (install() || ++tries >= 20) clearInterval(timer);
  }, 500);
}
