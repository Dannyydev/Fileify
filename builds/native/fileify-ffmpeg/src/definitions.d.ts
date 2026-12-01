export interface TranscodeResult {
  /** Chemin absolu du fichier préparé (« direct » : le fichier d'origine). */
  path: string;
  /** URI file:// du fichier préparé. */
  uri: string;
  returnCode: number;
  /** local | direct | remux | encode */
  mode?: "direct" | "remux" | "encode";
  /** URL servie à la WebView (le fichier d'origine n'est pas toujours lisible). */
  url?: string;
  /** Résultat déjà présent dans le cache. */
  cached?: boolean;
}

export interface TranscodeAudioOptions {
  inputPath: string;
  outputName?: string;
}

export interface TranscodeVideoOptions {
  inputPath: string;
  /** Hauteur cible (défaut 1080). Jamais d'upscale : min(cible, source). */
  targetHeight?: number;
  /** Force le réencodage même si le codec est décodable. */
  force?: boolean;
  /**
   * true = réduire une source plus haute que `targetHeight` (4K sur une dalle
   * 1080p). Sans ce drapeau, la définition n'est jamais un motif d'encodage.
   */
  downscale?: boolean;
  /**
   * Conversion lancée par l'adaptation de bibliothèque : le résultat peut être
   * rangé dans `.temp` sur le serveur SMB. La lecture à la demande reste locale.
   */
  background?: boolean;
  outputName?: string;
}

export interface ExtractAudioResult {
  /** URL locale de la piste M4A/AAC. */
  url: string;
  cached: boolean;
}

export interface FileifyFfmpegPlugin {
  /** Vidéo copiée à l'identique, audio ré-encodé en AAC stéréo. */
  transcodeAudio(options: TranscodeAudioOptions): Promise<TranscodeResult>;
  /** Piste AAC seule ; channels 2 = stéréo, 0 = garder le 5.1/7.1 source. */
  extractAudio(options: {
    path: string;
    audioIndex?: number;
    durationMs?: number;
    channels?: number;
    /** Conversion d'arrière-plan : peut être publiée dans `.temp` (SMB). */
    background?: boolean;
  }): Promise<ExtractAudioResult>;
  /**
   * Emplacement des conversions d'arrière-plan. `smb:true` range les fichiers
   * dans `folder` (hôte/partage/.temp/fileify), créé au besoin ; sinon la TV.
   */
  setConversionStorage(options: { smb: boolean; folder?: string }): Promise<{ smb: boolean; folder: string }>;
  getConversionStorage(): Promise<{ smb: boolean; folder: string }>;
  /** Décodeurs vidéo déclarés (h264, hevc, vp9, av1, mpeg2…), null = inconnu. */
  getVideoCapabilities(): Promise<{ codecs: string[] | null }>;
  /**
   * Taille + date du fichier, sans lecture : clé du cache de métadonnées.
   * Évite de relancer ffprobe sur un fichier inchangé à chaque synchro.
   */
  stat(options: { path: string }): Promise<{ size: number | null; lastModified: number | null }>;
  /**
   * Prépare un fichier : le sonde, puis remux sans perte si seul le conteneur
   * bloque, sinon réencodage H.264 (downscale inclus). Audio toujours copié.
   */
  transcodeVideo(options: TranscodeVideoOptions): Promise<TranscodeResult>;
  /**
   * Sortie audio réelle : 2 canaux = stéréo, 6/8 = surround ; codecs = ceux que
   * la TV décode ; output = hdmi/arc/earc/usb/bluetooth/speaker (une sortie HDMI
   * peut transmettre DTS/TrueHD en passthrough sans décodeur déclaré).
   */
  getAudioCapabilities(): Promise<{
    channels: number;
    stereo: boolean;
    label: string;
    codecs: string[] | null;
    output: string;
    hdmi: boolean;
  }>;
  /** HDR réellement supporté par la dalle. */
  getCapabilities(): Promise<{ hdr: string[] | null; audio: null }>;
  /**
   * Lecture audio NATIVE : la piste d'origine est décodée par le lecteur
   * système (aucune conversion). Rejette si l'appareil ne possède pas le
   * décodeur — l'appelant garde alors l'extraction AAC en repli.
   */
  openNativeAudio(options: {
    url: string;
    audioIndex?: number;
    positionMs?: number;
    volume?: number;
  }): Promise<{ ok: boolean; durationMs: number; audioTracks: number }>;
  playNativeAudio(): Promise<void>;
  pauseNativeAudio(): Promise<void>;
  seekNativeAudio(options: { positionMs: number }): Promise<void>;
  setNativeAudioVolume(options: { volume: number }): Promise<void>;
  getNativeAudioPosition(): Promise<{ positionMs: number; playing: boolean }>;
  releaseNativeAudio(): Promise<void>;
  /** Progression 0..1 de la transcodage en cours (à interroger en boucle). */
  getProgress(): Promise<{ progress: number }>;
  /** Annule la transcodage en cours. */
  cancel(): Promise<void>;
}
