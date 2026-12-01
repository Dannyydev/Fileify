package com.fileify.ffmpeg;

import android.Manifest;
import android.app.Activity;
import android.media.AudioAttributes;
import android.media.MediaCodec;
import android.media.MediaExtractor;
import android.media.MediaFormat;
import android.media.MediaMuxer;
import android.media.MediaPlayer;
import android.content.ContentResolver;
import android.content.ContentUris;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ResolveInfo;
import android.content.res.Configuration;
import android.database.Cursor;
import android.net.Uri;
import android.net.wifi.WifiManager;
import android.os.Environment;
import android.provider.MediaStore;
import android.provider.Settings;
import android.util.Base64;

import java.nio.ByteBuffer;

import androidx.core.content.FileProvider;

import androidx.core.content.ContextCompat;

import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.contract.ActivityResultContract;
import androidx.documentfile.provider.DocumentFile;

import com.arthenica.ffmpegkit.FFmpegKit;
import com.arthenica.ffmpegkit.FFmpegSession;
import com.arthenica.ffmpegkit.FFprobeKit;
import com.arthenica.ffmpegkit.MediaInformation;
import com.arthenica.ffmpegkit.MediaInformationSession;
import com.arthenica.ffmpegkit.StreamInformation;
import com.arthenica.ffmpegkit.ReturnCode;
import com.arthenica.ffmpegkit.Statistics;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.StringReader;
import java.net.DatagramPacket;
import java.net.DatagramSocket;
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.NetworkInterface;
import java.net.Socket;
import java.net.SocketTimeoutException;
import java.net.URI;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Enumeration;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.TreeMap;
import java.util.TreeSet;
import java.util.concurrent.Callable;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicLong;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

import jcifs.CIFSContext;
import jcifs.config.PropertyConfiguration;
import jcifs.context.BaseContext;
import jcifs.context.SingletonContext;
import jcifs.smb.NtlmPasswordAuthenticator;
import jcifs.smb.SmbFile;

import org.json.JSONArray;
import org.json.JSONObject;
import org.xmlpull.v1.XmlPullParser;
import org.xmlpull.v1.XmlPullParserFactory;

/**
 * FFmpeg embarqué dans l'APK (AAR FFmpegKit, aucun téléchargement au runtime).
 *
 * - transcodeAudio : vidéo copiée à l'identique, audio ré-encodé en AAC stéréo
 *   (Dolby/DTS -> stéréo). Pour TV 1080p sans décodeur Dolby.
 * - transcodeVideo : n'encode QUE si aucun décodeur ne peut prendre le codec
 *   (ou sur demande explicite `force`, utilisée comme repli après un échec
 *   réel de lecture). La mise à l'échelle n'est jamais un motif : un 4K sur
 *   une dalle 1080p est affiché réduit. Quand un encodage a lieu,
 *   scale=-2:min(h,ih) borne la hauteur, audio copié dans un MKV pour ne pas
 *   convertir DTS/TrueHD si la TV peut le lire. Jamais d'upscale.
 * - getProgress / cancel : suivi et annulation (une transcodage à la fois).
 *
 * Les conversions vidéo temporaires vont dans le cache système
 * (fileify-transcodes/). Les remux audio sont mis en cache dans
 * audio-cache/ (dossier persistant de l'app) pendant 30 jours :
 * une deuxième lecture ne relit plus le film.
 */
// Permissions de lecture des vidéos : READ_MEDIA_VIDEO sur Android 13+,
// READ_EXTERNAL_STORAGE avant. Deux alias distincts, car Capacitor refuse un
// alias qui contient une permission absente du manifest : READ_EXTERNAL_STORAGE
// y est plafonnée à l'API 32, donc l'ancien alias commun échouait sur Android
// 13+ (« Missing the following permissions in AndroidManifest.xml »).
@CapacitorPlugin(
        name = "FileifyFfmpeg",
        permissions = {
                @Permission(alias = "media", strings = { Manifest.permission.READ_MEDIA_VIDEO }),
                @Permission(alias = "files", strings = { Manifest.permission.READ_EXTERNAL_STORAGE })
        }
)
public class FileifyFfmpegPlugin extends Plugin {

    private final AtomicLong sessionId = new AtomicLong(-1);
    private final AtomicLong lastTimeMs = new AtomicLong(0);
    private final AtomicLong totalMs = new AtomicLong(0);
    /** Envoi de la conversion vers `.temp` du serveur : octets déjà écrits. */
    private final AtomicLong uploadDone = new AtomicLong(0);
    private final AtomicLong uploadTotal = new AtomicLong(0);
    /** « time=00:12:34.56 » dans la sortie FFmpeg (progression audio seule). */
    private static final java.util.regex.Pattern FFMPEG_TIME =
            java.util.regex.Pattern.compile("time=(\\d+):(\\d+):(\\d+(?:\\.\\d+)?)");
    // Annulation demandée : une commande de repli ne doit pas relancer un
    // réencodage que l'utilisateur vient d'arrêter.
    private final java.util.concurrent.atomic.AtomicBoolean cancelRequested =
            new java.util.concurrent.atomic.AtomicBoolean(false);

    // Moteur de lecture natif (image + son dans un seul ExoPlayer). Il vit
    // au-dessus de la WebView et ne dépend d'aucun cache ni d'aucune
    // conversion : c'est le remplaçant de la chaîne « <video> + second
    // lecteur audio recalé en JS ».
    private final NativePlayerController nativePlayer = new NativePlayerController();

    // Cache persistant des remux audio : un film déjà converti se relit
    // immédiatement. Les fichiers sont supprimés après 30 jours.
    private static final long AUDIO_CACHE_TTL_MS = 30L * 24L * 60L * 60L * 1000L;
    private static final long AUDIO_CACHE_PART_TTL_MS = 24L * 60L * 60L * 1000L;
    // v6 : les extractions 2.0 passées par MediaCodec conservaient le 5.1
    // source ; on invalide ces fichiers pour forcer un vrai downmix.
    private static final String AUDIO_CACHE_VERSION = "v6";

    // Cache des préparations vidéo (remux/rencodage) : une TV n'a pas 20 Go
    // libres, donc 7 jours et 6 Go maximum, les plus anciens partent d'abord.
    private static final String VIDEO_CACHE_VERSION = "v1";
    private static final long VIDEO_CACHE_TTL_MS = 7L * 24L * 60L * 60L * 1000L;
    private static final long VIDEO_CACHE_MAX_BYTES = 6L * 1024L * 1024L * 1024L;
    /** Conteneurs que la WebView (Chromium) demuxe elle-même. */
    private static final Set<String> WEBVIEW_CONTAINERS = new LinkedHashSet<>();
    static {
        // TS/M2TS exclus : Chromium ne les demuxe pas en progressif, ils
        // passent par le remux MKV `-c copy` (rapide, sans perte).
        Collections.addAll(WEBVIEW_CONTAINERS, new String[]{
                "mp4", "m4v", "mov", "mkv", "webm", "3gp", "3g2"});
    }

    // ==================================================================
    // Emplacement des conversions faites en arrière-plan
    // ==================================================================
    // Par défaut tout reste sur la TV (dossier persistant de l'app). Si
    // l'utilisateur adapte sa bibliothèque depuis un partage SMB, les
    // fichiers préparés peuvent être rangés dans `<partage>/.temp/fileify` :
    // la TV ne se remplit pas, et la lecture les retrouve après redémarrage
    // (le dossier est mémorisé ici, côté natif).
    private static final String PREF_CONVERSION_SMB = "conversion_smb";
    private static final String PREF_CONVERSION_FOLDER = "conversion_folder";

    /** Dossier SMB actif ("" = stockage local sur la TV). */
    private String conversionFolder() {
        try {
            android.content.SharedPreferences p = getContext().getSharedPreferences(PREFS, 0);
            if (!p.getBoolean(PREF_CONVERSION_SMB, false)) return "";
            String folder = p.getString(PREF_CONVERSION_FOLDER, "");
            return folder == null ? "" : folder;
        } catch (Exception e) {
            return "";
        }
    }

    /**
     * Choisit où ranger les conversions. Le dossier SMB est créé au besoin
     * (`mkdirs`), puis mémorisé : aucun accès réseau n'est refait à chaque
     * lecture. Un dossier inaccessible rejette l'appel et le JS reste local.
     */
    @PluginMethod
    public void setConversionStorage(PluginCall call) {
        final boolean smb = Boolean.TRUE.equals(call.getBoolean("smb", false));
        String raw = call.getString("folder", "");
        final String folder = raw == null ? "" : raw.trim()
                .replaceAll("^smb://", "").replaceAll("/+$", "");
        if (!smb) {
            getContext().getSharedPreferences(PREFS, 0).edit()
                    .putBoolean(PREF_CONVERSION_SMB, false)
                    .remove(PREF_CONVERSION_FOLDER).apply();
            JSObject out = new JSObject();
            out.put("smb", false);
            out.put("folder", "");
            call.resolve(out);
            return;
        }
        if (folder.isEmpty() || !folder.contains("/")) {
            call.reject("Dossier SMB manquant");
            return;
        }
        new Thread(() -> {
            try {
                SmbFile dir = new SmbFile("smb://" + folder, smbContext(smbHostOf(folder)));
                if (!dir.exists()) dir.mkdirs();
                if (!dir.exists()) {
                    call.reject("Dossier SMB inaccessible : " + folder);
                    return;
                }
                getContext().getSharedPreferences(PREFS, 0).edit()
                        .putBoolean(PREF_CONVERSION_SMB, true)
                        .putString(PREF_CONVERSION_FOLDER, folder).apply();
                JSObject out = new JSObject();
                out.put("smb", true);
                out.put("folder", folder);
                call.resolve(out);
            } catch (Exception e) {
                call.reject("Dossier SMB inaccessible : " + e.getMessage());
            }
        }).start();
    }

    @PluginMethod
    public void getConversionStorage(PluginCall call) {
        String folder = conversionFolder();
        JSObject out = new JSObject();
        out.put("smb", !folder.isEmpty());
        out.put("folder", folder);
        call.resolve(out);
    }

    /** Une conversion trouvée : chemin local ou distant + date de création. */
    private static final class CacheEntry {
        final String path;
        final long length;
        final long lastModified;

        CacheEntry(String path, long length, long lastModified) {
            this.path = path;
            this.length = length;
            this.lastModified = lastModified;
        }
    }

    /**
     * Cherche une conversion dans `.temp` (serveur) puis sur la TV. Le nom
     * contient déjà le hash du fichier source, sa taille et sa date : une
     * conversion ne peut pas être confondue avec celle d'un autre montage.
     */
    private CacheEntry cacheLookup(String name) {
        if (name == null || name.isEmpty()) return null;
        String folder = conversionFolder();
        if (!folder.isEmpty()) {
            try {
                SmbFile f = new SmbFile("smb://" + folder + "/" + name,
                        smbContext(smbHostOf(folder)));
                if (f.exists() && f.isFile() && f.length() > 0) {
                    // Réutilisé par le proxy de lecture : sans cet objet, chaque
                    // requête Range refaisait un stat SMB (seek très lent).
                    if (SMB_FILES.size() < 8000) SMB_FILES.put(folder + "/" + name, f);
                    return new CacheEntry(folder + "/" + name, f.length(), f.lastModified());
                }
            } catch (Exception ignored) {
                // Serveur éteint : on continue avec le cache local.
            }
        }
        File local = new File(audioCacheDir(), name);
        if (local.isFile() && local.length() > 0) {
            return new CacheEntry(local.getAbsolutePath(), local.length(), local.lastModified());
        }
        return null;
    }

    private static boolean cacheFresh(CacheEntry entry, long ttlMs) {
        return entry != null && entry.lastModified >= System.currentTimeMillis() - ttlMs;
    }

    /** Fichier vidéo de `.temp` avec sa date, pour trier sans refaire d'appel
     *  réseau dans le comparateur (lastModified() peut échouer). */
    private static final class SmbCacheEntry {
        final SmbFile file;
        final long lastModified;

        SmbCacheEntry(SmbFile file, long lastModified) {
            this.file = file;
            this.lastModified = lastModified;
        }
    }

    /**
     * Range la conversion terminée. En arrière-plan avec stockage SMB actif,
     * le fichier est copié dans `.temp` (en `.part` puis renommé) et supprimé
     * de la TV. Tout échec réseau laisse simplement la copie locale : une
     * conversion n'est jamais perdue et la lecture reste possible.
     * @return chemin à servir (SMB « hôte/partage/… » ou chemin local)
     */
    private String publishCache(File local, String name, boolean background) {
        if (local == null) return "";
        String folder = background ? conversionFolder() : "";
        if (folder.isEmpty() || !local.isFile()) return local.getAbsolutePath();
        String remote = folder + "/" + name;
        SmbFile part = null;
        try {
            CIFSContext ctx = smbContext(smbHostOf(folder));
            SmbFile target = new SmbFile("smb://" + remote, ctx);
            part = new SmbFile("smb://" + remote + ".part", ctx);
            try (InputStream in = new java.io.FileInputStream(local);
                 java.io.OutputStream os = part.getOutputStream()) {
                // 4 Mo : les 64 Ko par défaut de jcifs faisaient plafonner
                // l'envoi à ~5 Mo/s, et la copie entière restait invisible
                // dans la progression (le panneau semblait figé).
                byte[] buf = new byte[4 * 1024 * 1024];
                uploadTotal.set(local.length());
                uploadDone.set(0);
                long written = 0;
                int n;
                while ((n = in.read(buf)) != -1) {
                    os.write(buf, 0, n);
                    written += n;
                    uploadDone.set(written);
                }
            }
            if (part.length() != local.length()) {
                throw new java.io.IOException("copie incomplète");
            }
            if (target.exists()) target.delete();
            part.renameTo(target);
            if (SMB_FILES.size() < 8000) SMB_FILES.put(remote, target);
            // La TV ne garde rien : le fichier préparé vit sur le serveur.
            if (!local.delete()) local.deleteOnExit();
            return remote;
        } catch (Exception e) {
            uploadTotal.set(0);
            uploadDone.set(0);
            if (part != null) {
                try { part.delete(); } catch (Exception ignored) { }
            }
            android.util.Log.w("FileifyFfmpeg",
                    "Stockage SMB indisponible, conversion gardée sur la TV : " + e.getMessage());
            return local.getAbsolutePath();
        }
    }

    @PluginMethod
    public void transcodeAudio(PluginCall call) {
        String input = call.getString("inputPath");
        if (input == null) {
            call.reject("inputPath manquant");
            return;
        }
        String output = outputFile(call.getString("outputName"), ".mp4");
        transcode(call, input, output,
                "-y -i " + q(inputForFfmpeg(input))
                        + " -map 0:v:0 -map 0:a:0"
                        + " -c:v copy"                       // vidéo intacte : rapide, sans perte
                        + " -c:a aac -ac 2 -b:a 160k"        // Dolby/DTS -> AAC stéréo
                        + " -threads 0 -f mp4 " + q(output));
    }

    /**
     * Prépare un fichier pour la WebView, avec le minimum de travail :
     *  - direct : conteneur et décodeur vidéo OK → le fichier d'origine ;
     *  - remux  : conteneur inconnu de Chromium (AVI, MPG, VOB, ASF…) mais
     *             codecs lisibles → MKV en `-c copy`, sans perte ;
     *  - encode : codec vidéo absent des décodeurs de la TV (MPEG-2, VC-1,
     *             DivX, HEVC sur un vieux modèle…), `force` (repli après un
     *             échec réel), ou `downscale` demandé explicitement pour une
     *             source plus haute que la dalle (4K -> 1080p).
     *             Sans `downscale`, la définition n'est jamais un motif.
     * L'audio est TOUJOURS copié : le lecteur gère le passthrough et
     * l'extraction AAC d'une piste isolée. Les sous-titres sont copiés.
     */
    /** Démarre le service qui maintient la file en vie (veille / arrière-plan). */
    @PluginMethod
    public void startConversionService(PluginCall call) {
        String text = call.getString("text", "Préparation 1080p");
        Intent intent = new Intent(getContext(), ConversionService.class)
                .putExtra(ConversionService.EXTRA_TEXT, text);
        if (android.os.Build.VERSION.SDK_INT >= 26) {
            getContext().startForegroundService(intent);
        } else {
            getContext().startService(intent);
        }
        call.resolve();
    }

    /** Change le texte de la notification (film en cours, avancement). */
    @PluginMethod
    public void updateConversionService(PluginCall call) {
        String text = call.getString("text", "Préparation 1080p");
        getContext().startService(new Intent(getContext(), ConversionService.class)
                .putExtra(ConversionService.EXTRA_TEXT, text));
        call.resolve();
    }

    @PluginMethod
    public void stopConversionService(PluginCall call) {
        getContext().stopService(new Intent(getContext(), ConversionService.class));
        call.resolve();
    }

    /**
     * Supprime UNE copie préparée. Appelé uniquement quand le film quitte la
     * bibliothèque : les copies de `.fileify` ne sont jamais purgées par
     * ancienneté ni par plafond de taille.
     */
    @PluginMethod
    public void deleteConversion(PluginCall call) {
        final String path = call.getString("path", "");
        if (path == null || path.isEmpty()) { call.reject("path manquant"); return; }
        final String folder = conversionFolder();
        final boolean smb = isSmbPath(path);
        if (smb && (folder.isEmpty() || !path.startsWith(folder + "/"))) {
            call.reject("Chemin hors du dossier de conversions");
            return;
        }
        new Thread(() -> {
            try {
                boolean gone;
                if (smb) {
                    SmbFile f = new SmbFile("smb://" + path, smbContext(smbHostOf(folder)));
                    if (f.exists()) f.delete();
                    gone = !f.exists();
                    if (gone) SMB_FILES.remove(path);
                } else {
                    File f = new File(path);
                    File parent = f.getParentFile();
                    if (parent == null || !parent.equals(audioCacheDir())) {
                        call.reject("Chemin refusé");
                        return;
                    }
                    if (f.exists()) f.delete();
                    gone = !f.exists();
                }
                JSObject out = new JSObject();
                out.put("deleted", gone);
                call.resolve(out);
            } catch (Exception e) {
                call.reject("Suppression impossible : " + e.getMessage());
            }
        }).start();
    }

    @PluginMethod
    public void transcodeVideo(PluginCall call) {
        final String input = call.getString("inputPath");
        if (input == null) { call.reject("inputPath manquant"); return; }
        int targetHeight = call.getInt("targetHeight", 1080);
        if (targetHeight <= 0) targetHeight = 1080;
        final int target = targetHeight;
        final boolean force = Boolean.TRUE.equals(call.getBoolean("force", false));
        // true = conversion lancée par l'adaptation de bibliothèque : elle peut
        // être publiée dans .temp sur le serveur. Une préparation déclenchée
        // par la lecture reste locale (lecture immédiate, sans upload).
        final boolean background = Boolean.TRUE.equals(call.getBoolean("background", false));
        // true = la source doit être ramenée à `targetHeight` (4K sur une dalle
        // 1080p). Sinon la résolution ne justifie jamais un encodage.
        final boolean downscale = Boolean.TRUE.equals(call.getBoolean("downscale", false));
        new Thread(() -> {
            try {
                cancelRequested.set(false);
                final String ffInput = inputForFfmpeg(input);
                String vcodec = "";
                int srcHeight = 0;
                boolean srcHdr = false;
                String probedFormat = "";
                try {
                    MediaInformationSession probe = FFprobeKit.getMediaInformation(ffInput);
                    MediaInformation info = probe != null ? probe.getMediaInformation() : null;
                    if (info != null && info.getFormat() != null) probedFormat = info.getFormat();
                    List<StreamInformation> streams = info != null ? info.getStreams() : null;
                    if (streams != null) {
                        for (StreamInformation st : streams) {
                            if (st == null || !"video".equals(st.getType())) continue;
                            vcodec = st.getCodec() == null ? "" : st.getCodec();
                            Long sh = st.getHeight();
                            if (sh != null) srcHeight = sh.intValue();
                            srcHdr = !hdrTags(st).isEmpty();
                            break;
                        }
                    }
                } catch (Exception ignored) { }

                String vkey = videoCodecKey(vcodec);
                boolean decoderOk = vkey.isEmpty() || hasVideoDecoder(vkey);
                // Downscale uniquement si le lecteur le demande : un 4K sur une
                // dalle 1080p n'a rien à faire en 4K (ni à l'affichage, ni en
                // décodage). Hors de ce cas, la résolution ne force rien.
                boolean tooBig = downscale && srcHeight > 0 && srcHeight > target;
                boolean encode = force || !decoderOk || tooBig;
                // Un média de la bibliothèque locale arrive en `content://…` :
                // aucun nom de fichier, donc aucune extension. Il était alors
                // TOUJOURS remuxé « au cas où » — une préparation inutile qui
                // restait à 0 % quand FFmpeg n'arrivait pas à relire le proxy
                // local. FFprobe vient de nommer le conteneur : on s'en sert.
                String ext = extensionOf(input);
                if (ext.isEmpty()) ext = extensionFromFormat(probedFormat);
                boolean containerOk = WEBVIEW_CONTAINERS.contains(ext);

                if (!encode && containerOk) {
                    // Déjà lisible : ne rien copier, ne rien réencoder.
                    JSObject out = new JSObject();
                    out.put("path", input);
                    out.put("mode", "direct");
                    out.put("cached", true);
                    call.resolve(out);
                    return;
                }

                final String mode = encode ? "encode" : "remux";
                final String cacheName = videoCacheName(input, target, mode);
                CacheEntry hit = cacheLookup(cacheName);
                // Une copie rangée dans `.fileify` appartient à la bibliothèque,
                // pas à cette TV : elle ne périme jamais par ancienneté. Seul
                // le cache local de la TV garde une durée de vie.
                final boolean cachedHit = hit != null
                        && (isSmbPath(hit.path) || cacheFresh(hit, VIDEO_CACHE_TTL_MS));
                // `check` : répond « une copie existe-t-elle déjà ? » SANS
                // encoder. C'est ainsi qu'une deuxième TV adopte le downscale
                // fait par la première au lieu de le refaire.
                if (Boolean.TRUE.equals(call.getBoolean("check", false))) {
                    JSObject probe = new JSObject();
                    probe.put("cached", cachedHit);
                    if (cachedHit) {
                        probe.put("path", hit.path);
                        probe.put("mode", mode);
                    }
                    call.resolve(probe);
                    return;
                }
                if (cachedHit) {
                    totalMs.set(1);
                    lastTimeMs.set(1);
                    JSObject out = new JSObject();
                    out.put("path", hit.path);
                    if (!isSmbPath(hit.path)) out.put("uri", Uri.fromFile(new File(hit.path)).toString());
                    out.put("url", servePath(hit.path));
                    out.put("mode", mode);
                    out.put("cached", true);
                    call.resolve(out);
                    return;
                }
                final File cached = new File(audioCacheDir(), cacheName);
                if (cached.exists()) cached.delete();

                // 0:v:0 = la piste principale ; l'audio et les sous-titres sont
                // facultatifs (`?`) : un fichier sans sous-titres ne doit pas
                // faire échouer la commande.
                String base = "-y -i " + q(ffInput)
                        + " -map 0:v:0 -map 0:a:0? -map 0:s?"
                        + " -max_muxing_queue_size 2048";
                // Hauteur finale calculée ici, jamais dans une expression
                // `min(...)` : la virgule de l'expression était avalée par le
                // parseur de ffmpeg-kit, qui la transformait en séparateur de
                // filtres (« No such filter: 'ih)' »). Toutes les commandes
                // d'encodage échouaient donc, et le downscale 4K→1080p ne
                // s'exécutait jamais.
                int outHeight = srcHeight > 0 ? Math.min(target, srcHeight) : target;
                String scale = " -vf scale=-2:" + outHeight + " -pix_fmt yuv420p";
                // HDR -> SDR : sans conversion de dynamique, un HDR réduit (4K
                // vers 1080p) ou réencodé sortait gris et délavé (le scale 10
                // bits vers yuv420p ne tonemappe rien). zscale + tonemap est
                // tenté d'abord ; la variante simple reste en repli si le
                // build FFmpeg n'expose pas zscale.
                // Pas de zscale/tonemap : cette chaîne fait planter ffmpeg-kit
                // (SIGSEGV natif sur le build x86, donc l'app entière). Le
                // filtre `colorspace` est intégré à FFmpeg, convertit
                // BT.2020/PQ vers BT.709 SDR et garde des couleurs justes
                // sur un HDR réduit en 1080p.
                String scaleTone = " -vf scale=-2:" + outHeight
                        + ",colorspace=all=bt709:iall=bt2020:fast=1,format=yuv420p"
                        + " -color_primaries bt709 -color_trc bt709 -colorspace bt709";
                // Logiciel : référence, qualité stable, mais lent sur une TV.
                String swCodec = " -c:v libx264 -preset veryfast -crf 22";
                // Matériel : 10 à 20× plus rapide quand le SoC expose un
                // encodeur AVC. MediaCodec ignore -crf : on impose un débit
                // adapté à la hauteur cible. Si l'encodeur refuse (source
                // exotique, alignement), on bascule sur libx264 sans rien
                // demander à l'utilisateur.
                boolean hwEncoder = encode && hasVideoEncoder("h264");
                String hwCodec = " -c:v h264_mediacodec"
                        + " -b:v " + hwBitrate(target)
                        + " -maxrate " + hwBitrate(target)
                        + " -bufsize " + hwBitrate(target);
                List<String> filters = new ArrayList<>();
                if (srcHdr) filters.add(scaleTone);
                filters.add(scale);
                List<String> commands = new ArrayList<>();
                int swStart = 0;
                if (encode) {
                    for (String vf : filters) {
                        if (hwEncoder) {
                            String hw = base + vf + hwCodec;
                            commands.add(hw + " -c:a copy -c:s copy -threads 0 -f matroska");
                            commands.add(hw + " -c:a copy -sn -threads 0 -f matroska");
                            commands.add(hw + " -c:a aac -b:a 192k -sn -threads 0 -f matroska");
                        }
                        if (swStart == 0) swStart = commands.size(); // échec matériel → logiciel direct
                        String sw = base + vf + swCodec;
                        commands.add(sw + " -c:a copy -c:s copy -threads 0 -f matroska");
                        // Sous-titres non copiables dans MKV : on garde la vidéo.
                        commands.add(sw + " -c:a copy -sn -threads 0 -f matroska");
                        // Audio non muxable (WMA…) : réencodage AAC en dernier recours.
                        commands.add(sw + " -c:a aac -b:a 192k -sn -threads 0 -f matroska");
                    }
                } else {
                    commands.add(base + " -c copy -threads 0 -f matroska");
                    commands.add(base + " -c copy -sn -threads 0 -f matroska");
                    commands.add(base + " -c:v copy -c:a aac -b:a 192k -sn -threads 0 -f matroska");
                }
                runVideoJob(call, ffInput, cached, commands, 0, mode, background, swStart);
            } catch (Exception e) {
                call.reject("Préparation vidéo impossible : " + e.getMessage());
            }
        }).start();
    }

    /**
     * Lance la première commande qui réussit. Un remux peut échouer sur un
     * codec audio non muxable, un réencodage sur des sous-titres exotiques :
     * les variantes suivantes rattrapent le coup sans intervention.
     */
    private void runVideoJob(PluginCall call, String input, File target, List<String> commands,
                             int index, String mode, boolean background, int swStart) {
        if (index >= commands.size()) {
            call.reject("Réencodage impossible pour ce fichier");
            return;
        }
        final File part = new File(target.getAbsolutePath() + "." + System.nanoTime() + ".part");
        prepareProgress(input);
        // Une conversion de fond ne doit pas affamer la lecture : on laisse un
        // cœur libre et on abaisse la priorité du thread. Sur ce projecteur
        // (4 cœurs), x264 prenait sinon toute la machine : le premier plan d'un
        // film passait de 1,9 s à 27,7 s pendant un réencodage.
        int cores = Runtime.getRuntime().availableProcessors();
        int encThreads = Math.max(1, Math.min(3, cores - 2));
        String command = commands.get(index).replace("-threads 0", "-threads " + encThreads);
        android.os.Process.setThreadPriority(android.os.Process.THREAD_PRIORITY_BACKGROUND);
        FFmpegSession session = FFmpegKit.executeAsync(
                command + " " + q(part.getAbsolutePath()),
                completedSession -> {
                    sessionId.set(-1);
                    if (!ReturnCode.isSuccess(completedSession.getReturnCode())) {
                        part.delete();
                        // Annulation : ne pas tenter la commande de repli
                        // suivante, elle relancerait un encodage complet.
                        if (cancelRequested.get()) {
                            call.reject("Conversion annulée");
                            return;
                        }
                        try {
                            String log = completedSession.getOutput();
                            if (log != null && log.length() > 600) log = log.substring(log.length() - 600);
                            android.util.Log.w("FileifyFfmpeg", "commande " + index + " : " + log);
                        } catch (Exception ignored) { }
                        // Une tentative matérielle échouée ne se réessaie pas
                        // en matériel : on passe tout de suite aux commandes
                        // logicielles, déjà présentes dans la liste.
                        int next = swStart > 0 && index < swStart ? swStart : index + 1;
                        runVideoJob(call, input, target, commands, next, mode, background, swStart);
                        return;
                    }
                    try {
                        if (!part.renameTo(target)) {
                            if (!target.isFile() || target.length() <= 0) {
                                part.delete();
                                call.reject("Cache vidéo inaccessible");
                                return;
                            }
                            part.delete();
                        }
                        pruneVideoCache(target);
                        String published = publishCache(target, target.getName(), background);
                        JSObject out = new JSObject();
                        out.put("path", published);
                        if (!isSmbPath(published)) out.put("uri", Uri.fromFile(target).toString());
                        out.put("url", servePath(published));
                        out.put("mode", mode);
                        out.put("cached", false);
                        call.resolve(out);
                    } catch (Exception e) {
                        part.delete();
                        call.reject("Cache vidéo inaccessible : " + e.getMessage());
                    }
                },
                log -> {
                    // « -c copy » ne décode aucune image : les statistiques de
                    // session restent bloquées près de 0 et la barre d'un
                    // remux complet ne bougeait jamais. Les lignes « time= »
                    // de FFmpeg avancent dans tous les modes.
                    String line = log != null && log.getMessage() != null ? log.getMessage() : "";
                    java.util.regex.Matcher t = FFMPEG_TIME.matcher(line);
                    if (t.find()) {
                        long ms = (Long.parseLong(t.group(1)) * 3600L
                                + Long.parseLong(t.group(2)) * 60L) * 1000L
                                + Math.round(Double.parseDouble(t.group(3)) * 1000);
                        if (ms > lastTimeMs.get()) lastTimeMs.set(ms);
                    }
                },
                statistics -> {
                    if (statistics != null) lastTimeMs.set((long) statistics.getTime());
                });
        sessionId.set(session.getSessionId());
    }

    /** Décodeurs vidéo déclarés par l'appareil (h264, hevc, vp9, av1…). */
    @PluginMethod
    public void getVideoCapabilities(PluginCall call) {
        LinkedHashSet<String> codecs = new LinkedHashSet<>();
        boolean known = false;
        try {
            android.media.MediaCodecList list = new android.media.MediaCodecList(
                    android.media.MediaCodecList.REGULAR_CODECS);
            for (android.media.MediaCodecInfo info : list.getCodecInfos()) {
                if (info == null || info.isEncoder()) continue;
                String[] types = info.getSupportedTypes();
                if (types == null) continue;
                for (String type : types) {
                    String key = videoKeyOfMime(type);
                    if (key != null) codecs.add(key);
                }
            }
            known = true;
        } catch (Exception ignored) { }
        JSArray arr = new JSArray();
        for (String key : codecs) arr.put(key);
        JSObject out = new JSObject();
        out.put("codecs", known ? arr : JSONObject.NULL);
        call.resolve(out);
    }

    /**
     * Ce décodeur lit-il ce codec à cette définition précise ?
     *
     * getVideoCapabilities() ne dit QUE « hevc est présent » ; il ne dit pas
     * qu'un HEVC 4K peut être décodé. VideoCapabilities.isSizeSupported()
     * répond pour la taille exacte, ce qui évite de réencoder deux heures un
     * 4K que la TV lit très bien.
     *
     * Réponse : { known, supported, hardware } — known=false signifie que le
     * codec n'est pas dans la liste (ou qu'elle est illisible) : le JS garde
     * alors sa règle prudente au lieu de conclure.
     */
    @PluginMethod
    public void canDecodeVideo(PluginCall call) {
        String key = videoCodecKey(call.getString("codec"));
        int w = call.getInt("width", 0);
        int h = call.getInt("height", 0);
        boolean known = false;
        boolean supported = false;
        boolean hardware = false;
        try {
            android.media.MediaCodecList list = new android.media.MediaCodecList(
                    android.media.MediaCodecList.REGULAR_CODECS);
            for (android.media.MediaCodecInfo info : list.getCodecInfos()) {
                if (info == null || info.isEncoder()) continue;
                String[] types = info.getSupportedTypes();
                if (types == null) continue;
                for (String type : types) {
                    if (key == null || key.isEmpty() || !key.equals(videoKeyOfMime(type))) continue;
                    known = true;
                    boolean sizeOk = true;
                    try {
                        android.media.MediaCodecInfo.VideoCapabilities caps =
                                info.getCapabilitiesForType(type).getVideoCapabilities();
                        if (w > 0 && h > 0) sizeOk = caps.isSizeSupported(w, h);
                    } catch (Exception ignored) {
                        // Pas de VideoCapabilities : le codec existe, on suppose
                        // qu'il lit la définition et le repli à la lecture tranchera.
                        sizeOk = true;
                    }
                    if (sizeOk) {
                        supported = true;
                        if (isHardwareDecoder(info)) hardware = true;
                    }
                }
            }
        } catch (Exception ignored) { }
        // Chromium n'expose HEVC/AV1 que si le SoC les décode en matériel : un
        // décodeur logiciel MediaCodec (c2.android.hevc.decoder des
        // émulateurs) fait répondre oui à MediaCodecList alors que la WebView
        // échoue ensuite avec DEMUXER_ERROR_NO_SUPPORTED_STREAMS. On ne
        // promet donc ces codecs que s'ils sont matériels.
        if (needsHardwareDecoder(key) && known) supported = hardware;
        com.getcapacitor.JSObject out = new com.getcapacitor.JSObject();
        out.put("known", known);
        out.put("supported", supported);
        out.put("hardware", hardware);
        call.resolve(out);
    }

    /** Clé vidéo commune entre MediaCodecList et le lecteur JS. */
    private static String videoKeyOfMime(String mime) {
        if (mime == null) return null;
        String m = mime.toLowerCase(Locale.US).trim();
        if (m.equals("video/avc") || m.equals("video/h264")) return "h264";
        if (m.startsWith("video/hevc") || m.equals("video/h265")) return "hevc";
        if (m.equals("video/av01")) return "av1";
        if (m.contains("vp9")) return "vp9";
        if (m.contains("vp8")) return "vp8";
        if (m.contains("mpeg2")) return "mpeg2";
        if (m.equals("video/mp4v-es")) return "mpeg4";
        if (m.contains("vc1") || m.contains("wmv")) return "vc1";
        if (m.contains("theora")) return "theora";
        if (m.contains("3gpp")) return "h263";
        return null;
    }

    /**
     * HDR réel d'une piste vidéo, lu dans le fichier (primaires + transfert +
     * métadonnées Dolby Vision / HDR10+). Sans cela l'app ne pouvait pas
     * distinguer un HDR d'un SDR : ni badge, ni décision de conversion.
     */
    private static List<String> hdrTags(StreamInformation st) {
        List<String> out = new ArrayList<>();
        try {
            JSONObject props = st.getAllProperties();
            if (props == null) return out;
            String transfer = props.optString("color_transfer", "").toLowerCase(Locale.US);
            String primaries = props.optString("color_primaries", "").toLowerCase(Locale.US);
            String codecTag = props.optString("codec_tag_string", "").toLowerCase(Locale.US);
            String side = "";
            JSONArray sideList = props.optJSONArray("side_data_list");
            if (sideList != null) side = sideList.toString().toLowerCase(Locale.US);
            // Un réencodage SDR garde parfois les métadonnées HDR/DV de la
            // source dans le conteneur (ffmpeg les recopie au niveau de la
            // piste). Un H.264 8 bits BT.709 n'est jamais du HDR : sans ce
            // filtre, la fiche affichait « Dolby Vision » sur un fichier SDR
            // et le téléviseur pouvait basculer en mode HDR pour rien.
            String codecName = props.optString("codec_name", "").toLowerCase(Locale.US);
            boolean canCarryHdr = codecName.equals("hevc") || codecName.equals("av1")
                    || codecName.equals("vp9") || codecName.equals("vp8");
            boolean dolbyVision = canCarryHdr && (codecTag.startsWith("dvh") || codecTag.startsWith("dvi")
                    || side.contains("dovi") || side.contains("dolby vision"));
            if (dolbyVision) out.add("Dolby Vision");
            if (canCarryHdr && (side.contains("smpte2094-40") || side.contains("hdr10+"))) out.add("HDR10+");
            if ("arib-std-b67".equals(transfer)) out.add("HLG");
            else if (transfer.contains("2084") || transfer.contains("smpte428")) out.add("HDR10");
            if (out.isEmpty() && "bt2020".equals(primaries) && !transfer.contains("709")) {
                // Certains MKV n'écrivent que la primaire : BT.2020 = HDR.
                out.add("HDR10");
            }
        } catch (Exception ignored) { }
        return out;
    }

    /** Nom FFprobe (« h264 », « hevc », « mpeg2video »…) → clé commune. */
    private static String videoCodecKey(String codec) {
        String c = codec == null ? "" : codec.toLowerCase(Locale.US).trim();
        if (c.isEmpty()) return "";
        if (c.startsWith("h264") || c.startsWith("avc")) return "h264";
        if (c.startsWith("hevc") || c.startsWith("h265")) return "hevc";
        if (c.startsWith("av1")) return "av1";
        if (c.startsWith("vp9")) return "vp9";
        if (c.startsWith("vp8")) return "vp8";
        if (c.startsWith("mpeg2")) return "mpeg2";
        if (c.startsWith("mpeg4") || c.startsWith("msmpeg") || c.startsWith("divx")) return "mpeg4";
        if (c.startsWith("vc1") || c.startsWith("wmv")) return "vc1";
        if (c.startsWith("theora")) return "theora";
        if (c.startsWith("h263")) return "h263";
        return c;
    }

    /** Encodeur matériel disponible pour ce codec (AVC sur presque toutes les TV). */
    private static boolean hasVideoEncoder(String key) {
        try {
            android.media.MediaCodecList list = new android.media.MediaCodecList(
                    android.media.MediaCodecList.REGULAR_CODECS);
            for (android.media.MediaCodecInfo info : list.getCodecInfos()) {
                if (info == null || !info.isEncoder()) continue;
                String[] types = info.getSupportedTypes();
                if (types == null) continue;
                for (String type : types) {
                    if (key.equals(videoKeyOfMime(type))) return true;
                }
            }
            return false;
        } catch (Exception e) {
            return false; // liste indisponible : on reste en logiciel
        }
    }

    /** Débit de l'encodeur matériel, selon la hauteur réellement produite. */
    private static String hwBitrate(int height) {
        if (height >= 2000) return "14M";
        if (height >= 1000) return "7M";
        if (height >= 700) return "4M";
        return "2M";
    }

    /** Codecs que la WebView n'ouvre que grâce au décodeur matériel. */
    private static boolean needsHardwareDecoder(String key) {
        return "hevc".equals(key) || "av1".equals(key);
    }

    /** Décodeur matériel ? (avant Android 10, isHardwareAccelerated est muet.) */
    private static boolean isHardwareDecoder(android.media.MediaCodecInfo info) {
        if (android.os.Build.VERSION.SDK_INT >= 29) {
            // Réponse autoritaire : ne PAS la compléter par une heuristique de
            // nom. c2.goldfish.hevc.decoder (émulateur) n'est pas « c2.android »
            // et passait donc pour du matériel, alors que la WebView ne sait
            // pas le lire.
            try {
                return info.isHardwareAccelerated();
            } catch (Exception ignored) {
                return false;
            }
        }
        String name = info.getName() == null ? "" : info.getName().toLowerCase(Locale.US);
        // Avant Android 10 : les décodeurs logiciels s'appellent c2.android.*,
        // c2.goldfish.* ou OMX.google.*
        return !(name.startsWith("c2.android.") || name.startsWith("c2.goldfish.")
                || name.startsWith("omx.google."));
    }

    private static boolean hasVideoDecoder(String key) {
        try {
            android.media.MediaCodecList list = new android.media.MediaCodecList(
                    android.media.MediaCodecList.REGULAR_CODECS);
            for (android.media.MediaCodecInfo info : list.getCodecInfos()) {
                if (info == null || info.isEncoder()) continue;
                String[] types = info.getSupportedTypes();
                if (types == null) continue;
                for (String type : types) {
                    if (key.equals(videoKeyOfMime(type))) {
                        // Même règle que canDecodeVideo : un HEVC/AV1 purement
                        // logiciel n'est pas lisible par la WebView.
                        if (!needsHardwareDecoder(key) || isHardwareDecoder(info)) return true;
                    }
                }
            }
            return false;
        } catch (Exception e) {
            return true; // liste indisponible : ne pas réencoder au hasard
        }
    }

    /**
     * Conteneur réel d'après le nom de format FFprobe ("matroska,webm",
     * "mov,mp4,m4a,3gp,3g2,mj2"…) : seul moyen de le connaître pour un
     * `content://…`, qui n'a pas d'extension de fichier.
     */
    private static String extensionFromFormat(String format) {
        if (format == null) return "";
        String f = format.toLowerCase(Locale.US);
        if (f.contains("matroska")) return "mkv";
        if (f.contains("webm")) return "webm";
        if (f.contains("mp4") || f.contains("mov") || f.contains("m4a") || f.contains("3gp")) return "mp4";
        if (f.contains("avi")) return "avi";
        if (f.contains("mpegts")) return "ts";
        if (f.contains("mpeg")) return "mpg";
        if (f.contains("asf")) return "wmv";
        if (f.contains("flv")) return "flv";
        return "";
    }

    private static String extensionOf(String path) {
        if (path == null) return "";
        String clean = path;
        int q = clean.indexOf('?');
        if (q >= 0) clean = clean.substring(0, q);
        int dot = clean.lastIndexOf('.');
        if (dot < 0 || dot < clean.length() - 6) return "";
        return clean.substring(dot + 1).toLowerCase(Locale.US);
    }

    private String videoCacheName(String path, int targetHeight, String mode) {
        String raw = VIDEO_CACHE_VERSION + "|" + path + "|" + targetHeight + "|" + mode
                + "|" + sizeOf(path) + "|" + lastModifiedOf(path);
        return "video-" + sha256(raw) + ".mkv";
    }

    /** TTL + plafond de taille : le cache vidéo ne remplit jamais la TV. */
    private void pruneVideoCache(File keep) {
        File[] files = audioCacheDir().listFiles();
        if (files == null) return;
        long now = System.currentTimeMillis();
        List<File> videos = new ArrayList<>();
        long total = 0;
        for (File f : files) {
            if (f == null || !f.isFile()) continue;
            if (f.getName().startsWith("video-") && f.getName().endsWith(".mkv")) {
                if (f.lastModified() < now - VIDEO_CACHE_TTL_MS && !f.equals(keep)) {
                    f.delete();
                    continue;
                }
                videos.add(f);
                total += f.length();
            } else if (f.getName().endsWith(".part")
                    && f.lastModified() < now - AUDIO_CACHE_PART_TTL_MS) {
                f.delete();
            }
        }
        if (total <= VIDEO_CACHE_MAX_BYTES) return;
        videos.sort((a, b) -> Long.compare(a.lastModified(), b.lastModified()));
        for (File f : videos) {
            if (total <= VIDEO_CACHE_MAX_BYTES) break;
            if (f.equals(keep)) continue;
            long len = f.length();
            if (f.delete()) total -= len;
        }
    }

    @PluginMethod
    public void getProgress(PluginCall call) {
        JSObject ret = new JSObject();
        long upTotal = uploadTotal.get();
        if (upTotal > 0) {
            // Phase d'envoi vers `.temp` : sans elle, la progression restait
            // à 100 % pendant toute la copie (plusieurs minutes par film).
            long up = Math.min(upTotal, uploadDone.get());
            ret.put("phase", "upload");
            ret.put("progress", (double) up / (double) upTotal);
            ret.put("uploaded", up);
            ret.put("uploadTotal", upTotal);
        } else {
            long total = totalMs.get();
            double progress = total > 0 ? (double) lastTimeMs.get() / (double) total : 0.0;
            if (progress < 0) progress = 0;
            if (progress > 1) progress = 1;
            ret.put("phase", "convert");
            ret.put("progress", progress);
        }
        call.resolve(ret);
    }

    /**
     * Mise à jour : télécharge l'APK (URL GitHub) puis ouvre l'installeur
     * système via FileProvider. Le lien <a download> du JS ne fait RIEN
     * dans une WebView — c'est pour ça que la MAJ « ne fonctionnait pas ».
     */
    @PluginMethod
    public void installUpdate(PluginCall call) {
        String url = call.getString("url");
        if (url == null || url.isEmpty()) { call.reject("URL manquante"); return; }
        // Jamais de mise à jour en clair : l'URL vient de l'API GitHub, elle
        // doit être HTTPS (redirections vers le CDN comprises).
        if (!url.startsWith("https://")) { call.reject("Mise à jour non sécurisée"); return; }
        new Thread(() -> {
            try {
                File dir = new File(getContext().getCacheDir(), "fileify-updates");
                dir.mkdirs();
                File downloaded = new File(dir, "fileify-update.apk");
                if (downloaded.exists()) downloaded.delete();
                // Téléchargement direct (GitHub redirige vers S3 : on suit les
                // redirections) dans le cache — couvert par le FileProvider.
                String current = url;
                for (int hops = 0; hops < 6; hops++) {
                    java.net.HttpURLConnection conn =
                            (java.net.HttpURLConnection) new java.net.URL(current).openConnection();
                    conn.setInstanceFollowRedirects(false);
                    conn.setRequestProperty("User-Agent", "Fileify-Android");
                    conn.setConnectTimeout(30000);
                    conn.setReadTimeout(60000);
                    int code = conn.getResponseCode();
                    if (code >= 300 && code < 400 && conn.getHeaderField("Location") != null) {
                        current = conn.getHeaderField("Location");
                        conn.disconnect();
                        continue;
                    }
                    if (code != 200) { call.reject("Téléchargement impossible (HTTP " + code + ")"); return; }
                    try (InputStream in = conn.getInputStream();
                         FileOutputStream fos = new FileOutputStream(downloaded)) {
                        byte[] buf = new byte[65536];
                        int n;
                        while ((n = in.read(buf)) != -1) fos.write(buf, 0, n);
                    }
                    conn.disconnect();
                    break;
                }
                if (!downloaded.exists() || downloaded.length() < 1000000) {
                    call.reject("Téléchargement de la mise à jour incomplet");
                    return;
                }
                // Vérifie que l'APK est bien le nôtre avant de lancer
                // l'installeur (un fichier tronqué ferait un dialogue cassé).
                android.content.pm.PackageInfo pkg = getContext().getPackageManager()
                        .getPackageArchiveInfo(downloaded.getAbsolutePath(), 0);
                if (pkg == null || !getContext().getPackageName().equals(pkg.packageName)) {
                    call.reject("APK de mise à jour illisible");
                    return;
                }
                // La signature doit être CELLE de l'application installée :
                // l'installeur Android refuserait une autre clé, mais on ne
                // présente pas un écran d'installation pour un APK étranger.
                if (!sameSigner(downloaded)) {
                    call.reject("APK de mise à jour non signé par Fileify");
                    return;
                }
                // Android 8+ : sans cette autorisation, l'installeur reste
                // fermé. On ouvre l'écran SYSTÈME correspondant. Certaines
                // builds TV n'ont pas ce réglage : on ne doit JAMAIS planter,
                // on signale et le JS retentera au retour.
                if (android.os.Build.VERSION.SDK_INT >= 26
                        && !getContext().getPackageManager().canRequestPackageInstalls()) {
                    try {
                        Intent allow = new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                                Uri.parse("package:" + getContext().getPackageName()));
                        allow.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                        if (getActivity() != null) getActivity().startActivity(allow);
                    } catch (Exception ignored) {
                        // Aucun écran système : l'utilisateur autorisera
                        // depuis les réglages de la TV.
                    }
                    call.reject("Autorisez Fileify à installer des applications");
                    return;
                }
                Uri apkUri = FileProvider.getUriForFile(getContext(),
                        getContext().getPackageName() + ".fileprovider", downloaded);
                // C'est l'installeur SYSTÈME (dialogue Android TV / Google TV)
                // qui s'affiche : aucun popup dans l'application. Certaines
                // TV ne gèrent que ACTION_VIEW : on choisit celui qui existe.
                Intent chosen = new Intent(Intent.ACTION_INSTALL_PACKAGE);
                chosen.setData(apkUri);
                chosen.putExtra(Intent.EXTRA_NOT_UNKNOWN_SOURCE, true);
                chosen.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_GRANT_READ_URI_PERMISSION);
                if (!canResolve(chosen)) {
                    chosen = new Intent(Intent.ACTION_VIEW);
                    chosen.setDataAndType(apkUri, "application/vnd.android.package-archive");
                    chosen.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_GRANT_READ_URI_PERMISSION);
                }
                final Intent intent = chosen;
                getActivity().runOnUiThread(() -> {
                    try {
                        getActivity().startActivity(intent);
                        JSObject ret = new JSObject();
                        ret.put("status", "installer-ouvert");
                        call.resolve(ret);
                    } catch (Exception e) {
                        call.reject("Installeur indisponible : " + e.getMessage());
                    }
                });
            } catch (Exception e) {
                call.reject("Mise à jour impossible : " + e.getMessage());
            }
        }).start();
    }

    /** Vrai si l'APK porte exactement la signature de l'application installée. */
    private boolean sameSigner(File apk) {
        try {
            android.content.pm.PackageManager pm = getContext().getPackageManager();
            int flags = android.os.Build.VERSION.SDK_INT >= 28
                    ? android.content.pm.PackageManager.GET_SIGNING_CERTIFICATES
                    : android.content.pm.PackageManager.GET_SIGNATURES;
            android.content.pm.PackageInfo mine = pm.getPackageInfo(getContext().getPackageName(), flags);
            android.content.pm.PackageInfo theirs = pm.getPackageArchiveInfo(apk.getAbsolutePath(), flags);
            if (mine == null || theirs == null) return false;
            java.util.List<byte[]> a = signerDigests(mine);
            java.util.List<byte[]> b = signerDigests(theirs);
            if (a.isEmpty() || a.size() != b.size()) return false;
            for (byte[] x : a) {
                boolean found = false;
                for (byte[] y : b) {
                    if (java.util.Arrays.equals(x, y)) { found = true; break; }
                }
                if (!found) return false;
            }
            return true;
        } catch (Exception e) {
            return false;
        }
    }

    /** Empreintes SHA-256 des certificats signataires d'un paquet. */
    private static java.util.List<byte[]> signerDigests(android.content.pm.PackageInfo info) {
        java.util.List<byte[]> out = new java.util.ArrayList<>();
        try {
            android.content.pm.Signature[] sigs;
            if (android.os.Build.VERSION.SDK_INT >= 28) {
                if (info.signingInfo == null) return out;
                sigs = info.signingInfo.hasMultipleSigners()
                        ? info.signingInfo.getApkContentsSigners()
                        : info.signingInfo.getSigningCertificateHistory();
            } else {
                sigs = info.signatures;
            }
            if (sigs == null) return out;
            java.security.MessageDigest md = java.security.MessageDigest.getInstance("SHA-256");
            for (android.content.pm.Signature s : sigs) {
                if (s == null) continue;
                out.add(md.digest(s.toByteArray()));
            }
        } catch (Exception ignored) { }
        return out;
    }

    /** Résolution de la DALLE, pas celle du buffer d'interface.
     *
     *  Sur beaucoup de TV Android (dont les TCL), l'interface est rendue en
     *  1920×1080 puis agrandie par la TV sur la dalle 4K : getRealMetrics()
     *  ne voit que ce buffer 1080p. DisplayCompat expose les modes réels de
     *  la dalle (3840×2160) même dans ce cas. On garde aussi les modes du
     *  framework en secours, puis la plus grande résolution trouvée.
     */
    @PluginMethod
    public void getDisplayInfo(PluginCall call) {
        try {
            android.util.DisplayMetrics m = new android.util.DisplayMetrics();
            android.hardware.display.DisplayManager dm = (android.hardware.display.DisplayManager)
                    getContext().getSystemService(android.content.Context.DISPLAY_SERVICE);
            android.view.Display display = dm != null ? dm.getDisplay(android.view.Display.DEFAULT_DISPLAY) : null;
            if (display != null) display.getRealMetrics(m);
            else m = getContext().getResources().getDisplayMetrics();

            int uiWidth = m.widthPixels;
            int uiHeight = m.heightPixels;
            int panelWidth = uiWidth;
            int panelHeight = uiHeight;
            StringBuilder modes = new StringBuilder();

            if (display != null) {
                // API AndroidX : corrige les TV qui déclarent 1080p alors que
                // leur dalle et leurs modes vidéo sont 4K.
                try {
                    for (androidx.core.view.DisplayCompat.ModeCompat mode :
                            androidx.core.view.DisplayCompat.getSupportedModes(getContext(), display)) {
                        int w = mode.getPhysicalWidth();
                        int h = mode.getPhysicalHeight();
                        modes.append(w).append('x').append(h).append(' ');
                        if (h > panelHeight || (h == panelHeight && w > panelWidth)) {
                            panelWidth = w;
                            panelHeight = h;
                        }
                    }
                } catch (Exception ignored) {
                }
                // Secours : certains firmwares n'alimentent pas DisplayCompat.
                try {
                    for (android.view.Display.Mode mode : display.getSupportedModes()) {
                        int w = mode.getPhysicalWidth();
                        int h = mode.getPhysicalHeight();
                        modes.append(w).append('x').append(h).append(' ');
                        if (h > panelHeight || (h == panelHeight && w > panelWidth)) {
                            panelWidth = w;
                            panelHeight = h;
                        }
                    }
                } catch (Exception ignored) {
                }
            }

            android.util.Log.i("FileifyDisplay", "UI=" + uiWidth + "x" + uiHeight
                    + " panel=" + panelWidth + "x" + panelHeight + " modes=" + modes);

            JSObject ret = new JSObject();
            ret.put("width", panelWidth);
            ret.put("height", panelHeight);
            ret.put("uiWidth", uiWidth);
            ret.put("uiHeight", uiHeight);
            ret.put("densityDpi", m.densityDpi);
            ret.put("dpr", m.densityDpi > 0 ? (double) m.densityDpi / 160.0 : 1.0);
            ret.put("modes", modes.toString().trim());
            call.resolve(ret);
        } catch (Exception e) {
            call.reject("Affichage illisible : " + e.getMessage());
        }
    }

    /** HDR réellement supporté par la dalle. L'audio reste volontairement
     *  non filtré : la TV peut décoder/downmixer une piste que la liste des
     *  codecs ne déclare pas, et masquer un badge serait pire que l'afficher. */
    @PluginMethod
    public void getCapabilities(PluginCall call) {
        JSArray hdr = new JSArray();
        boolean known = false;
        try {
            android.hardware.display.DisplayManager dm =
                    (android.hardware.display.DisplayManager) getContext()
                            .getSystemService(Context.DISPLAY_SERVICE);
            android.view.Display display = dm != null
                    ? dm.getDisplay(android.view.Display.DEFAULT_DISPLAY) : null;
            if (display != null) {
                int[] types = display.getHdrCapabilities().getSupportedHdrTypes();
                known = true;
                for (int type : types) {
                    if (type == android.view.Display.HdrCapabilities.HDR_TYPE_DOLBY_VISION) {
                        hdr.put("Dolby Vision");
                    } else if (type == android.view.Display.HdrCapabilities.HDR_TYPE_HDR10) {
                        hdr.put("HDR10");
                    } else if (type == android.view.Display.HdrCapabilities.HDR_TYPE_HDR10_PLUS) {
                        hdr.put("HDR10+");
                    } else if (type == android.view.Display.HdrCapabilities.HDR_TYPE_HLG) {
                        hdr.put("HLG");
                    }
                }
            }
        } catch (Exception ignored) { }
        JSObject out = new JSObject();
        out.put("hdr", known ? hdr : JSONObject.NULL);
        out.put("audio", JSONObject.NULL);
        call.resolve(out);
    }

    /**
     * Canaux réellement disponibles sur la sortie audio (HDMI/ARC, optique,
     * enceintes de la TV…). Sert à afficher le format que l'appareil peut
     * réellement restituer : un Atmos sur une sortie stéréo sera annoncé
     * comme stéréo, pas comme Atmos.
     */
    @PluginMethod
    public void getAudioCapabilities(PluginCall call) {
        int channels = 2;
        android.media.AudioManager am = null;
        try {
            am = (android.media.AudioManager) getContext().getSystemService(Context.AUDIO_SERVICE);
            if (am != null) {
                for (android.media.AudioDeviceInfo d :
                        am.getDevices(android.media.AudioManager.GET_DEVICES_OUTPUTS)) {
                    if (d == null || !d.isSink()) continue;
                    for (int c : d.getChannelCounts()) {
                        if (c > channels) channels = c;
                    }
                }
            }
        } catch (Exception ignored) { }
        if (channels < 2) channels = 2;
        int rawChannels = channels;
        JSObject out = new JSObject();
        out.put("rawChannels", rawChannels);

        // Sortie réelle. Une TV reliée en HDMI/ARC/eARC peut transmettre DTS
        // ou TrueHD en passthrough vers un ampli SANS posséder le décodeur :
        // le lecteur s'en sert pour ne pas convertir cette piste d'office.
        String output = outputRoute(am);

        // Le 7.1 n'est réel que si la liaison peut le porter : eARC ou HDMI
        // direct. En ARC (cas du TCL), la TV annonce 8 canaux mais ne
        // transmet que le cœur 5.1 ; on ramène donc la configuration à 6.
        if (channels > 6 && !("earc".equals(output) || "hdmi".equals(output))) {
            channels = 6;
        }
        out.put("channels", channels);
        out.put("stereo", channels <= 2);
        out.put("label", channels <= 2 ? "Stéréo" : channels >= 8 ? "7.1" : "5.1");
        out.put("output", output);
        out.put("hdmi", "hdmi".equals(output) || "arc".equals(output) || "earc".equals(output));

        // Codecs audio réellement décodables par la TV. Sans cette liste, le
        // lecteur supposait que la TV lisait tout et ne convertissait que
        // l'Atmos ; avec elle, DTS/TrueHD/AC3 ne sont convertis QUE si aucun
        // décodeur correspondant n'existe. null = capacité inconnue : on ne
        // convertit pas au hasard.
        LinkedHashSet<String> codecs = new LinkedHashSet<>();
        boolean codecsKnown = false;
        try {
            android.media.MediaCodecList list = new android.media.MediaCodecList(
                    android.media.MediaCodecList.REGULAR_CODECS);
            for (android.media.MediaCodecInfo info : list.getCodecInfos()) {
                if (info == null || info.isEncoder()) continue;
                String[] types = info.getSupportedTypes();
                if (types == null) continue;
                for (String type : types) {
                    String key = audioKeyOfMime(type);
                    if (key != null) codecs.add(key);
                }
            }
            codecsKnown = true;
        } catch (Exception ignored) { }
        JSArray codecArray = new JSArray();
        for (String key : codecs) codecArray.put(key);
        out.put("codecs", codecsKnown ? codecArray : JSONObject.NULL);
        call.resolve(out);
    }

    /** Nature de la sortie audio active (hdmi/arc/earc/usb/bluetooth/speaker). */
    private static String outputRoute(android.media.AudioManager am) {
        if (am == null) return "unknown";
        String route = null;
        int best = 0;
        try {
            for (android.media.AudioDeviceInfo d :
                    am.getDevices(android.media.AudioManager.GET_DEVICES_OUTPUTS)) {
                if (d == null || !d.isSink()) continue;
                int type = d.getType();
                int rank;
                String name;
                if (type == android.media.AudioDeviceInfo.TYPE_HDMI_EARC) {
                    rank = 6; name = "earc";
                } else if (type == android.media.AudioDeviceInfo.TYPE_HDMI_ARC) {
                    rank = 5; name = "arc";
                } else if (type == android.media.AudioDeviceInfo.TYPE_HDMI) {
                    rank = 4; name = "hdmi";
                } else if (type == android.media.AudioDeviceInfo.TYPE_USB_DEVICE
                        || type == android.media.AudioDeviceInfo.TYPE_USB_HEADSET
                        || type == android.media.AudioDeviceInfo.TYPE_USB_ACCESSORY) {
                    rank = 3; name = "usb";
                } else if (type == android.media.AudioDeviceInfo.TYPE_BLUETOOTH_A2DP
                        || type == android.media.AudioDeviceInfo.TYPE_BLUETOOTH_SCO) {
                    rank = 2; name = "bluetooth";
                } else if (type == android.media.AudioDeviceInfo.TYPE_BUILTIN_SPEAKER) {
                    rank = 1; name = "speaker";
                } else {
                    continue;
                }
                if (rank > best) { best = rank; route = name; }
            }
        } catch (Exception ignored) { }
        return route == null ? "unknown" : route;
    }

    /** Clé audio commune entre MediaCodecList et le lecteur JS. */
    private static String audioKeyOfMime(String mime) {
        if (mime == null) return null;
        String m = mime.toLowerCase(Locale.US).trim();
        if (m.equals("audio/mp4a-latm") || m.equals("audio/aac")) return "aac";
        // startsWith : certains firmwares ajoutent « ;profile=… » ou « -joc ».
        if (m.startsWith("audio/vnd.dts.hd")) return "dtshd";
        if (m.startsWith("audio/vnd.dts")) return "dts";
        if (m.startsWith("audio/eac3")) return "eac3";
        if (m.startsWith("audio/ac3") || m.startsWith("audio/ac-3")) return "ac3";
        if (m.startsWith("audio/true") || m.equals("audio/mlp")) return "truehd";
        if (m.equals("audio/flac") || m.equals("audio/x-flac")) return "flac";
        if (m.equals("audio/opus")) return "opus";
        if (m.equals("audio/vorbis")) return "vorbis";
        if (m.equals("audio/mpeg") || m.equals("audio/mp3")) return "mp3";
        if (m.equals("audio/raw") || m.equals("audio/pcm")) return "pcm";
        if (m.equals("audio/x-ms-wma") || m.equals("audio/wma")) return "wma";
        return null;
    }

    @PluginMethod
    public void cancel(PluginCall call) {
        cancelRequested.set(true);
        long id = sessionId.get();
        if (id >= 0) FFmpegKit.cancel(id);
        // L'identifiant suivi peut être périmé : le callback de fin d'une
        // session précédente remet `sessionId` à -1, et un encodage 4K lancé
        // juste après n'était alors jamais interrompu (mesuré : 30 s de
        // conversion encore en cours après cancel(), progress 0,0017 → 0,0028).
        // L'application n'a qu'une session à la fois : annuler toutes les
        // sessions est le seul geste fiable pour libérer la mémoire tout de suite.
        FFmpegKit.cancel();
        // Un encodage lit le partage via le proxy local : tant que cette lecture
        // SMB est bloquée, le SIGINT n'aboutit pas (5 s mesurées). Fermer le
        // flux lui fait rendre la main tout de suite.
        for (java.net.Socket stream : FFMPEG_SOCKETS) {
            try { stream.close(); } catch (Exception ignored) { }
        }
        FFMPEG_SOCKETS.clear();
        call.resolve();
    }

    // ------------------------------------------------------------------
    // Dossier local (SAF) + serveur local (SMB) — corrige les réglages TV
    // ------------------------------------------------------------------

    private static final String PREFS = "fileify";
    private static final String KEY_TREE_URI = "folder_tree_uri";
    private static final Set<String> VIDEO_EXTS = new LinkedHashSet<>();
    static {
        Collections.addAll(VIDEO_EXTS, new String[]{
            "mp4", "m4v", "mov", "mkv", "webm", "ts", "m2ts", "mts", "3gp", "3g2",
            "avi", "mpg", "mpeg", "mpe", "vob", "asf", "wmv", "flv", "rm", "rmvb",
            "ogv"});
    }
    private static final Pattern SEASON_DIR =
            Pattern.compile("(?i)^(saison|season|specials?|bonus)(\\s*\\d+)?$");
    private static final Pattern EPISODE =
            Pattern.compile("(?i)(?:S(\\d{1,2})E(\\d{1,2})|(\\d{1,2})x(\\d{1,2}))");

    private ActivityResultLauncher<Void> treeLauncher;
    private ActivityResultLauncher<Void> docLauncher;
    private PluginCall pendingPick;

    /** Contrat générique : l'intent est FABRIQUÉ ici, exactement celui que le
     *  gestionnaire de fichiers de la TV attend (pas de variante Capacitor). */
    private static class PickFolderContract extends ActivityResultContract<Void, Uri> {
        private final boolean tree;
        PickFolderContract(boolean tree) { this.tree = tree; }
        @Override
        public Intent createIntent(Context context, Void input) {
            Intent i;
            if (tree) {
                i = new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE);
            } else {
                i = new Intent(Intent.ACTION_OPEN_DOCUMENT)
                        .setType("vnd.android.document/directory");
                i.addCategory(Intent.CATEGORY_OPENABLE);
            }
            i.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION
                    | Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION);
            return i;
        }
        @Override
        public Uri parseResult(int resultCode, Intent intent) {
            if (resultCode != Activity.RESULT_OK || intent == null) return null;
            return intent.getData();
        }
    }

    @Override
    public void load() {
        super.load();
        // Purge les conversions audio expirées dès le lancement de l'app.
        cleanupAudioCache();
        cleanupOldTranscodeCache();
        // Purge du dossier .temp sur le serveur : sur un thread séparé, un
        // NAS endormi ne doit jamais retarder l'affichage de l'application.
        new Thread(this::cleanupSmbCache).start();
        // Capacitor 6 : l'enregistrement passe par le Bridge, pas le Plugin.
        treeLauncher = getBridge().registerForActivityResult(new PickFolderContract(true), this::onFolderPicked);
        docLauncher = getBridge().registerForActivityResult(new PickFolderContract(false), this::onFolderPicked);
    }

    private void onFolderPicked(Uri result) {
        PluginCall call = pendingPick;
        pendingPick = null;
        if (call == null) return;
        if (result == null) { call.reject("Sélection annulée"); return; }
        try {
            // Lecture seule : demander WRITE faisait échouer
            // l'enregistrement sur certains fournisseurs.
            getContext().getContentResolver()
                    .takePersistableUriPermission(result, Intent.FLAG_GRANT_READ_URI_PERMISSION);
            getContext().getSharedPreferences(PREFS, 0).edit()
                    .putString(KEY_TREE_URI, result.toString()).apply();
            DocumentFile dir = DocumentFile.fromTreeUri(getContext(), result);
            JSObject ret = new JSObject();
            ret.put("name", dir != null ? dir.getName() : "Dossier");
            ret.put("path", result.toString());
            call.resolve(ret);
        } catch (Exception e) {
            call.reject("Dossier illisible : " + e.getMessage());
        }
    }

    /** Demande d'abord l'autorisation de lecture des fichiers (dialogue
     *  système), puis ouvre le sélecteur de dossier natif (SAF). */
    @PluginMethod
    public void pickFolder(PluginCall call) {
        if (getActivity() == null || treeLauncher == null) {
            call.reject("Activité indisponible");
            return;
        }
        // Pas de demande d'autorisation ici : le SAF n'en a pas besoin et,
        // sur une TV, l'explorateur intégré la demande lui-même. Cela évite
        // deux dialogues de permission à la suite.
        launchPicker(call);
    }

    @PermissionCallback
    private void onFilesPermissionResult(PluginCall call) {
        // Même refusée, on ouvre le sélecteur SAF : l'accès au dossier choisi
        // reste possible via l'URI persistée (le dialogue est un plus, pas
        // le seul chemin).
        launchPicker(call);
    }

    /**
     * Ouvre le gestionnaire de fichiers de la TV, dans cet ordre :
     *   1. ACTION_OPEN_DOCUMENT_TREE (sélecteur de dossier standard) ;
     *   2. ACTION_OPEN_DOCUMENT avec le type « dossier » (certains
     *      gestionnaires TV n'implémentent que celui-là) ;
     *   3. explorateur intégré (listLocal), navigable à la télécommande,
     *      quand la TV n'a AUCUN gestionnaire de fichiers système — c'est ce
     *      qui évite définitivement « aucune application ne permet
     *      d'effectuer cette action ».
     */
    private void launchPicker(PluginCall call) {
        pendingPick = call;
        // Android TV / Google TV n'a presque jamais de vrai gestionnaire de
        // documents : l'intent est intercepté par un « stub » qui affiche
        // « aucune application ne peut effectuer cette action » et ne
        // renvoie JAMAIS de résultat. On ouvre donc directement notre
        // explorateur intégré sur une TV. Le SAF ne sert que hors TV.
        if (!isTelevision()) {
            if (canResolve(new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE))) {
                try { treeLauncher.launch(null); return; } catch (Exception ignored) { }
            }
            Intent doc = new Intent(Intent.ACTION_OPEN_DOCUMENT)
                    .setType("vnd.android.document/directory");
            if (canResolve(doc)) {
                try { docLauncher.launch(null); return; } catch (Exception ignored) { }
            }
        }
        pendingPick = null;
        JSObject ret = new JSObject();
        ret.put("browse", true);
        call.resolve(ret);
    }

    /** Une vraie TV, même si le boîtier se déclare parfois en mode normal. */
    private boolean isTelevision() {
        Configuration cfg = getContext().getResources().getConfiguration();
        boolean uiTv = (cfg.uiMode & Configuration.UI_MODE_TYPE_MASK)
                == Configuration.UI_MODE_TYPE_TELEVISION;
        return uiTv || getContext().getPackageManager()
                .hasSystemFeature(PackageManager.FEATURE_LEANBACK);
    }

    /** Ignore le stub système chargé d'afficher « aucune application… ».
     *  Il répond à l'intent mais ne renvoie jamais d'URI : le considérer
     *  comme un gestionnaire de fichiers bloquait le choix du dossier. */
    private boolean canResolve(Intent intent) {
        for (ResolveInfo ri : getContext().getPackageManager()
                .queryIntentActivities(intent, PackageManager.MATCH_ALL)) {
            if (ri.activityInfo == null) continue;
            String pkg = ri.activityInfo.packageName;
            String cls = ri.activityInfo.name;
            if (pkg != null && pkg.contains("frameworkpackagestubs")) continue;
            if (cls != null && cls.contains("DocumentsStub")) continue;
            return true;
        }
        return false;
    }

    /** Autorisation de lecture demandée AVANT d'ouvrir l'explorateur intégré. */
    @PluginMethod
    public void ensureFilesPermission(PluginCall call) {
        String needed = android.os.Build.VERSION.SDK_INT >= 33
                ? Manifest.permission.READ_MEDIA_VIDEO
                : Manifest.permission.READ_EXTERNAL_STORAGE;
        if (ContextCompat.checkSelfPermission(getContext(), needed) == PackageManager.PERMISSION_GRANTED) {
            call.resolve(permissionResult(true));
        } else {
            requestPermissionForAlias(mediaAlias(), call, "onEnsurePermission");
        }
    }

    @PermissionCallback
    private void onEnsurePermission(PluginCall call) {
        String needed = android.os.Build.VERSION.SDK_INT >= 33
                ? Manifest.permission.READ_MEDIA_VIDEO
                : Manifest.permission.READ_EXTERNAL_STORAGE;
        call.resolve(permissionResult(
                ContextCompat.checkSelfPermission(getContext(), needed) == PackageManager.PERMISSION_GRANTED));
    }

    private JSObject permissionResult(boolean granted) {
        JSObject o = new JSObject();
        o.put("granted", granted);
        return o;
    }

    /**
     * Explorateur de dossiers intégré : liste les SOUS-DOSSIERS d'un chemin
     * (chaîne vide = racines de stockage). Aucune saisie clavier : tout se
     * fait au D-pad. Sert de gestionnaire de fichiers sur les TV qui n'en
     * ont aucun.
     */
    @PluginMethod
    public void listLocal(PluginCall call) {
        final String path = call.getString("path", "");
        // Sans cette autorisation, File.listFiles() et MediaStore renvoient
        // zéro résultat : l'écran afficherait « aucun dossier » alors que
        // c'est un refus. On rejette avec la vraie raison AVANT de lister.
        String needed = android.os.Build.VERSION.SDK_INT >= 33
                ? Manifest.permission.READ_MEDIA_VIDEO
                : Manifest.permission.READ_EXTERNAL_STORAGE;
        if (ContextCompat.checkSelfPermission(getContext(), needed) != PackageManager.PERMISSION_GRANTED) {
            call.reject("Accès au stockage refusé : autorisez Fileify dans les réglages de la TV.");
            return;
        }
        new Thread(() -> {
            try {
                JSArray out = new JSArray();
                if (path == null || path.isEmpty()) {
                    // 1) Dossiers qui contiennent RÉELLEMENT des vidéos, lus
                    //    via MediaStore : sélectionnables même quand la TV
                    //    n'a aucun gestionnaire de fichiers et interdit la
                    //    lecture brute du stockage (Android 11+).
                    if (android.os.Build.VERSION.SDK_INT >= 29) {
                        for (String folder : mediaStoreFolders()) {
                            JSObject o = new JSObject();
                            o.put("name", folder.replaceAll("/$", ""));
                            o.put("path", "mediastore:" + folder);
                            out.put(o);
                        }
                    }
                    // 2) Racines de stockage, pour parcourir le reste.
                    List<File> roots = storageRoots();
                    if (roots.isEmpty() && out.length() == 0) {
                        call.reject("Aucun stockage accessible sur cet appareil.");
                        return;
                    }
                    for (File root : roots) {
                        JSObject o = new JSObject();
                        o.put("name", rootLabel(root));
                        o.put("path", root.getAbsolutePath());
                        out.put(o);
                    }
                } else if (path.startsWith("mediastore:")) {
                    // Sous-dossiers du dossier MediaStore courant.
                    String prefix = normalizeFolder(path.substring("mediastore:".length()));
                    for (String sub : mediaStoreSubfolders(prefix)) {
                        JSObject o = new JSObject();
                        o.put("name", sub.substring(prefix.length()).replaceAll("/$", ""));
                        o.put("path", "mediastore:" + sub);
                        out.put(o);
                    }
                } else {
                    File dir = new File(path);
                    if (!dir.exists()) {
                        call.reject("Dossier introuvable : " + path);
                        return;
                    }
                    if (!dir.isDirectory()) {
                        call.reject("Ce chemin n'est pas un dossier : " + path);
                        return;
                    }
                    File[] kids = dir.listFiles();
                    if (kids == null) {
                        call.reject("Android bloque la lecture de « " + dir.getName()
                                + " » (stockage restreint pour cette application).");
                        return;
                    }
                    List<File> dirs = new ArrayList<>();
                    for (File k : kids) {
                        if (k.isDirectory() && !k.getName().startsWith(".")) dirs.add(k);
                    }
                    Collections.sort(dirs, (a, b) ->
                            a.getName().compareToIgnoreCase(b.getName()));
                    for (File d : dirs) {
                        JSObject o = new JSObject();
                        o.put("name", d.getName());
                        o.put("path", d.getAbsolutePath());
                        out.put(o);
                    }
                }
                call.resolve(new JSObject().put("result", out));
            } catch (Exception e) {
                call.reject("Dossier illisible : " + e.getMessage());
            }
        }).start();
    }

    /** Dossiers de vidéos du stockage, triés par nombre de vidéos : le
     *  dossier principal apparaît en premier, sans arborescence à explorer. */
    private List<String> mediaStoreFolders() {
        Map<String, Integer> counts = new HashMap<>();
        ContentResolver cr = getContext().getContentResolver();
        String[] proj = {MediaStore.Video.Media.DISPLAY_NAME,
                MediaStore.Video.Media.RELATIVE_PATH};
        try (Cursor c = cr.query(MediaStore.Video.Media.EXTERNAL_CONTENT_URI,
                proj, null, null, null)) {
            if (c != null) {
                int nameIdx = c.getColumnIndex(MediaStore.Video.Media.DISPLAY_NAME);
                int relIdx = c.getColumnIndex(MediaStore.Video.Media.RELATIVE_PATH);
                while (c.moveToNext()) {
                    String name = nameIdx >= 0 ? c.getString(nameIdx) : null;
                    if (!isVideo(name)) continue;
                    String folder = relIdx >= 0 ? normalizeFolder(c.getString(relIdx)) : "";
                    if (folder.isEmpty()) continue;
                    Integer n = counts.get(folder);
                    counts.put(folder, n == null ? 1 : n + 1);
                }
            }
        } catch (Exception ignored) { }
        List<String> folders = new ArrayList<>(counts.keySet());
        Collections.sort(folders, (a, b) -> {
            int ca = counts.getOrDefault(a, 0);
            int cb = counts.getOrDefault(b, 0);
            if (ca != cb) return cb - ca;
            return a.compareToIgnoreCase(b);
        });
        return folders.size() > 40 ? new ArrayList<>(folders.subList(0, 40)) : folders;
    }

    /** Sous-dossiers immédiats d'un dossier MediaStore (« Movies/ »). */
    private List<String> mediaStoreSubfolders(String prefix) {
        Set<String> subs = new TreeSet<>();
        ContentResolver cr = getContext().getContentResolver();
        String[] proj = {MediaStore.Video.Media.DISPLAY_NAME,
                MediaStore.Video.Media.RELATIVE_PATH};
        try (Cursor c = cr.query(MediaStore.Video.Media.EXTERNAL_CONTENT_URI,
                proj, null, null, null)) {
            if (c != null) {
                int nameIdx = c.getColumnIndex(MediaStore.Video.Media.DISPLAY_NAME);
                int relIdx = c.getColumnIndex(MediaStore.Video.Media.RELATIVE_PATH);
                while (c.moveToNext()) {
                    String name = nameIdx >= 0 ? c.getString(nameIdx) : null;
                    if (!isVideo(name)) continue;
                    String folder = relIdx >= 0 ? normalizeFolder(c.getString(relIdx)) : "";
                    if (!folder.startsWith(prefix) || folder.equals(prefix)) continue;
                    String rest = folder.substring(prefix.length());
                    int slash = rest.indexOf('/');
                    if (slash > 0) subs.add(prefix + rest.substring(0, slash + 1));
                }
            }
        } catch (Exception ignored) { }
        return new ArrayList<>(subs);
    }

    private String normalizeFolder(String folder) {
        if (folder == null) return "";
        String f = folder.replace('\\', '/');
        while (f.startsWith("/")) f = f.substring(1);
        if (!f.isEmpty() && !f.endsWith("/")) f += "/";
        return f;
    }

    /** Racines visibles : stockage interne + clés USB / cartes montées. */
    private List<File> storageRoots() {
        List<File> roots = new ArrayList<>();
        File primary = Environment.getExternalStorageDirectory();
        if (primary != null && primary.isDirectory()) roots.add(primary);
        File storage = new File("/storage");
        File[] vols = storage.listFiles();
        if (vols != null) {
            for (File v : vols) {
                String n = v.getName();
                if (!v.isDirectory() || n.equals("emulated") || n.equals("self")) continue;
                if (roots.contains(v)) continue;
                roots.add(v);
            }
        }
        return roots;
    }

    private String rootLabel(File root) {
        return root.getAbsolutePath().equals(Environment.getExternalStorageDirectory().getAbsolutePath())
                ? "Stockage interne"
                : "Périphérique " + root.getName();
    }

    private Uri storedTreeUri() {
        String s = getContext().getSharedPreferences(PREFS, 0).getString(KEY_TREE_URI, null);
        return s == null ? null : Uri.parse(s);
    }

    // --- Identifiants SMB (NAS / PC protégé) -------------------------
    // Un compte PAR SERVEUR : un NAS et un PC Windows n'ont pas forcément
    // le même utilisateur. La clé "" est le compte par défaut (saisi à la
    // racine de l'écran Serveur local). Les mots de passe restent dans les
    // préférences privées de l'app, jamais dans la configuration web.
    private static final String SMB_ACCOUNTS = "smb_accounts";
    private final Map<String, CIFSContext> smbContexts = new HashMap<>();

    private static class SmbAccount {
        String user = "";
        String pass = "";
        String domain = "";
        // Compte invité explicite pour CE serveur : empêche le compte par
        // défaut d'être réutilisé quand l'utilisateur choisit « sans compte ».
        boolean guest = false;
    }

    /** Clé de compte : « 192.168.1.20 », sans smb:// ni chemin. */
    private static String normalizeSmbHost(String h) {
        if (h == null) return "";
        String s = h.trim();
        if (s.startsWith("smb://")) s = s.substring(6);
        int slash = s.indexOf('/');
        if (slash >= 0) s = s.substring(0, slash);
        return s.toLowerCase(Locale.US);
    }

    private static String smbHostOf(String path) {
        if (path == null) return "";
        String s = path.startsWith("smb://") ? path.substring(6) : path;
        int slash = s.indexOf('/');
        return normalizeSmbHost(slash > 0 ? s.substring(0, slash) : s);
    }

    /** Comptes enregistrés + migration des anciennes clés globales. */
    private Map<String, SmbAccount> smbAccounts() {
        Map<String, SmbAccount> out = new HashMap<>();
        android.content.SharedPreferences p = getContext().getSharedPreferences(PREFS, 0);
        String raw = p.getString(SMB_ACCOUNTS, null);
        if (raw != null) {
            try {
                JSONObject map = new JSONObject(raw);
                java.util.Iterator<String> keys = map.keys();
                while (keys.hasNext()) {
                    String key = keys.next();
                    JSONObject o = map.optJSONObject(key);
                    if (o == null) continue;
                    SmbAccount a = new SmbAccount();
                    a.user = o.optString("user", "");
                    a.pass = o.optString("pass", "");
                    a.domain = o.optString("domain", "");
                    a.guest = o.optBoolean("guest", false);
                    if (!a.user.isEmpty() || a.guest) out.put(normalizeSmbHost(key), a);
                }
            } catch (Exception ignored) { }
        }
        if (!out.containsKey("")) {
            String user = p.getString("smb_user", "").trim();
            if (!user.isEmpty()) {
                SmbAccount legacy = new SmbAccount();
                legacy.user = user;
                legacy.pass = p.getString("smb_pass", "");
                legacy.domain = p.getString("smb_domain", "");
                out.put("", legacy);
            }
        }
        return out;
    }

    private void saveSmbAccounts(Map<String, SmbAccount> accounts) {
        JSONObject map = new JSONObject();
        try {
            for (Map.Entry<String, SmbAccount> e : accounts.entrySet()) {
                JSONObject o = new JSONObject();
                o.put("user", e.getValue().user);
                o.put("pass", e.getValue().pass);
                o.put("domain", e.getValue().domain);
                o.put("guest", e.getValue().guest);
                map.put(e.getKey(), o);
            }
        } catch (Exception ignored) { }
        // Les anciennes clés ne doivent plus ressusciter un compte effacé.
        getContext().getSharedPreferences(PREFS, 0).edit()
                .putString(SMB_ACCOUNTS, map.toString())
                .remove("smb_user").remove("smb_pass").remove("smb_domain")
                .apply();
    }

    private SmbAccount smbAccountFor(String host) {
        Map<String, SmbAccount> accounts = smbAccounts();
        SmbAccount a = accounts.get(normalizeSmbHost(host));
        return a != null ? a : accounts.get("");
    }

    private CIFSContext smbContext(String host) {
        String key = normalizeSmbHost(host);
        synchronized (smbContexts) {
            CIFSContext cached = smbContexts.get(key);
            if (cached != null) return cached;
            java.util.Properties props = new java.util.Properties();
            // Signature négociée quand le serveur la propose, sans exiger
            // qu'un serveur ancien l'annonce (« IPC signing is enforced »).
            props.setProperty("jcifs.smb.client.ipcSigningEnforced", "false");
            props.setProperty("jcifs.smb.client.signingPreferred", "true");
            // SMB3 est nécessaire pour les NAS récents ; SMB1 reste accepté
            // pour les vieux partages. L'ancien plafond SMB210 faisait
            // échouer les serveurs configurés en SMB3 uniquement.
            props.setProperty("jcifs.smb.client.minVersion", "SMB1");
            props.setProperty("jcifs.smb.client.maxVersion", "SMB311");
            // Ne jamais retomber silencieusement en invité quand un compte
            // a été saisi : l'utilisateur doit voir le refus et le corriger.
            props.setProperty("jcifs.smb.client.allowGuestFallback", "false");
            // Gros tampons d'écriture : l'envoi des conversions dans `.temp`
            // plafonnait avec les 64 Ko par défaut de jcifs.
            props.setProperty("jcifs.smb.client.sendBufferSize", "1048576");
            props.setProperty("jcifs.smb.client.receiveBufferSize", "1048576");
            props.setProperty("jcifs.smb.client.maxRequestSize", "1048576");

            SmbAccount account = smbAccountFor(key);
            CIFSContext ctx;
            try {
                BaseContext base = new BaseContext(new PropertyConfiguration(props));
                if (account != null && !account.guest && !account.user.isEmpty()) {
                    ctx = base.withCredentials(new NtlmPasswordAuthenticator(
                            account.domain, account.user, account.pass));
                } else {
                    ctx = base.withGuestCrendentials();
                }
            } catch (Exception e) {
                ctx = SingletonContext.getInstance();
            }
            smbContexts.put(key, ctx);
            return ctx;
        }
    }

    private void resetSmbContexts() {
        SMB_FILES.clear();
        for (java.util.concurrent.ConcurrentLinkedDeque<jcifs.smb.SmbRandomAccessFile> q : SMB_POOL.values()) {
            for (jcifs.smb.SmbRandomAccessFile r : q) {
                try { r.close(); } catch (Exception ignored) { }
            }
        }
        SMB_POOL.clear();
        SMB_READER_USE.clear();
        synchronized (smbContexts) {
            for (CIFSContext ctx : smbContexts.values()) {
                try { ctx.close(); } catch (Exception ignored) { }
            }
            smbContexts.clear();
        }
    }

    @PluginMethod
    public void setSmbCredentials(PluginCall call) {
        String host = normalizeSmbHost(call.getString("host", ""));
        String user = call.getString("username", "").trim();
        String domain = call.getString("domain", "").trim();
        String pass = call.getString("password", "");
        boolean keep = Boolean.TRUE.equals(call.getBoolean("keepPassword", false));
        // « DOMAINE/utilisateur » saisi d'un bloc : on sépare le domaine.
        int bs = user.indexOf('\\');
        if (bs > 0) {
            if (domain.isEmpty()) domain = user.substring(0, bs).trim();
            user = user.substring(bs + 1).trim();
        }
        Map<String, SmbAccount> accounts = smbAccounts();
        SmbAccount old = accounts.get(host);
        if (user.isEmpty()) {
            if (host.isEmpty()) {
                // Racine : aucun compte par défaut.
                accounts.remove("");
            } else {
                // Serveur précis : invité explicite, sans réutiliser le
                // compte par défaut.
                SmbAccount guest = new SmbAccount();
                guest.guest = true;
                accounts.put(host, guest);
            }
        } else {
            SmbAccount a = new SmbAccount();
            a.user = user;
            a.domain = domain;
            // Vide + compte inchangé = conserver ; sinon un mot de passe
            // vide efface réellement l'ancien (partage sans mot de passe).
            a.pass = keep && old != null ? old.pass : pass;
            accounts.put(host, a);
        }
        saveSmbAccounts(accounts);
        resetSmbContexts();
        JSObject out = new JSObject();
        out.put("saved", !user.isEmpty());
        out.put("host", host);
        out.put("username", user);
        out.put("domain", domain);
        out.put("hasPassword", !pass.isEmpty() || (keep && old != null && !old.pass.isEmpty()));
        call.resolve(out);
    }

    @PluginMethod
    public void getSmbCredentials(PluginCall call) {
        String host = normalizeSmbHost(call.getString("host", ""));
        Map<String, SmbAccount> accounts = smbAccounts();
        SmbAccount a = accounts.get(host);
        boolean inherited = false;
        if (a == null) {
            a = accounts.get("");
            inherited = a != null;
        }
        JSObject out = new JSObject();
        out.put("host", host);
        out.put("username", a != null ? a.user : "");
        out.put("domain", a != null ? a.domain : "");
        out.put("hasPassword", a != null && !a.pass.isEmpty());
        out.put("hasAccount", accounts.containsKey(host));
        out.put("inherited", inherited);
        out.put("guest", a != null && a.guest);
        call.resolve(out);
    }

    @PluginMethod
    public void clearSmbCredentials(PluginCall call) {
        String hostArg = call.getString("host");
        Map<String, SmbAccount> accounts = smbAccounts();
        if (hostArg == null || hostArg.trim().isEmpty()) {
            accounts.clear();
        } else {
            accounts.remove(normalizeSmbHost(hostArg));
        }
        saveSmbAccounts(accounts);
        resetSmbContexts();
        JSObject out = new JSObject();
        out.put("cleared", true);
        out.put("host", normalizeSmbHost(hostArg));
        call.resolve(out);
    }

    /** Erreur d'authentification (ou signature SMB) plutôt qu'un simple
     *  dossier vide : déclenche la demande d'identifiants côté TV. */
    private boolean isSmbAuthFailure(Throwable e) {
        for (Throwable t = e; t != null; t = t.getCause()) {
            if (t instanceof jcifs.smb.SmbAuthException) return true;
            String m = t.getMessage();
            if (m == null) continue;
            String s = m.toLowerCase(Locale.US);
            if (s.contains("logon failure") || s.contains("access denied")
                    || s.contains("access is denied") || s.contains("status_logon_failure")
                    || s.contains("nt_status_access_denied") || s.contains("ipc signing")
                    || s.contains("signing is enforced") || s.contains("more processing required")
                    || s.contains("account is disabled") || s.contains("password expired")) {
                return true;
            }
        }
        return false;
    }

    private void smbReject(PluginCall call, Exception e, String host, String prefix) {
        if (isSmbAuthFailure(e)) {
            String h = normalizeSmbHost(host);
            call.reject("Ce serveur demande une identification"
                    + (h.isEmpty() ? "" : " (" + h + ")")
                    + ". Vérifiez l'utilisateur, le domaine, le mot de passe et les droits.",
                    "SMB_AUTH");
        } else {
            call.reject(prefix + (e.getMessage() == null ? "erreur inconnue" : e.getMessage()));
        }
    }

    /** Scanne le dossier choisi et le classe Films / Séries / Catégories,
     *  exactement comme app/js/library.js le fait côté web.
     *  Si path n'est pas un content:// (ex. « 192.168.1.10/Films »), c'est un
     *  dossier réseau choisi dans l'onglet Serveur local : scan SMB. */
    /** READ_MEDIA_VIDEO (13+) / READ_EXTERNAL_STORAGE : sans elle, MediaStore
     *  renvoie zéro vidéo — l'écran afficherait « aucun fichier » alors que
     *  c'est un refus d'autorisation. */
    /** Alias Capacitor correspondant à la permission du niveau d'API courant. */
    private String mediaAlias() {
        return android.os.Build.VERSION.SDK_INT >= 33 ? "media" : "files";
    }

    private boolean mediaPermissionGranted() {
        String needed = android.os.Build.VERSION.SDK_INT >= 33
                ? Manifest.permission.READ_MEDIA_VIDEO
                : Manifest.permission.READ_EXTERNAL_STORAGE;
        return ContextCompat.checkSelfPermission(getContext(), needed)
                == PackageManager.PERMISSION_GRANTED;
    }

    /** Demande l'autorisation puis rejoue le scan. false = ne pas continuer. */
    private boolean requireMediaPermission(PluginCall call) {
        if (mediaPermissionGranted()) return true;
        requestPermissionForAlias(mediaAlias(), call, "onMediaPermission");
        return false;
    }

    @PermissionCallback
    private void onMediaPermission(PluginCall call) {
        if (!mediaPermissionGranted()) {
            call.reject("Accès aux vidéos refusé : autorisez Fileify dans les réglages de la TV.");
            return;
        }
        scanLibrary(call);
    }

    @PluginMethod
    public void scanLibrary(PluginCall call) {
        String pathArg = call.getString("path");
        // Dossier choisi sur un serveur DLNA (ContentDirectory).
        if (pathArg != null && pathArg.startsWith(DLNA_PREFIX)) {
            scanDlnaLibrary(call, pathArg);
            return;
        }
        // Réseau = « hôte/partage/... », y compris un hôte sans point
        // (nom NetBIOS). Un dossier local n'a jamais cette forme : il est
        // mediastore:, content:// ou absolu.
        if (isSmbPath(pathArg)) {
            scanSmbLibrary(call, pathArg);
            return;
        }
        // Dossier choisi dans l'explorateur intégré (dossier MediaStore).
        if (pathArg != null && pathArg.startsWith("mediastore:")) {
            if (!requireMediaPermission(call)) return;
            scanMediaStoreLibrary(call, pathArg.substring("mediastore:".length()));
            return;
        }
        // Repli sans DocumentsUI : bibliothèque reconstruite via MediaStore.
        if ("mediastore".equals(pathArg)) {
            if (!requireMediaPermission(call)) return;
            scanMediaStoreLibrary(call, "");
            return;
        }
        // Chemin absolu saisi à la main (USB, Android <= 10, etc.).
        if (pathArg != null && pathArg.startsWith("/")) { scanLocalFileLibrary(call, pathArg); return; }
        Uri tree = storedTreeUri();
        if (pathArg != null && pathArg.startsWith("content://")) {
            try { tree = Uri.parse(pathArg); } catch (Exception ignored) {}
        }
        if (tree == null) { call.reject("Aucun dossier choisi"); return; }
        DocumentFile root = DocumentFile.fromTreeUri(getContext(), tree);
        if (root == null || !root.isDirectory()) { call.reject("Dossier introuvable"); return; }
        try {
            JSArray movies = new JSArray();
            JSArray categories = new JSArray();
            JSArray series = new JSArray();
            for (DocumentFile child : children(root)) {
                if (child.isFile() && isVideo(child.getName())) {
                    movies.put(entry(child));
                } else if (child.isDirectory()) {
                    JSONObject node = classifyDir(child, 0);
                    if ("series".equals(node.optString("kind"))) series.put(node);
                    else categories.put(node);
                }
            }
            JSObject out = new JSObject();
            out.put("movies", movies);
            out.put("categories", categories);
            out.put("series", series);
            call.resolve(out);
        } catch (Exception e) {
            call.reject("Scan impossible : " + e.getMessage());
        }
    }

    /** Repli sans DocumentsUI : énumère les vidéos du stockage via
     *  MediaStore, reconstruit l'arborescence depuis RELATIVE_PATH
     *  (ex. « Movies/Action/ ») et applique le même classement
     *  Films / Séries / Catégories que le scan SAF. */
    private void scanMediaStoreLibrary(PluginCall call, String folderPrefix) {
        final String prefix = normalizeFolder(folderPrefix);
        new Thread(() -> {
            try {
                Map<String, List<JSONObject>> byFolder = new TreeMap<>();
                ContentResolver cr = getContext().getContentResolver();
                String[] proj = {MediaStore.Video.Media._ID, MediaStore.Video.Media.DISPLAY_NAME,
                        MediaStore.Video.Media.RELATIVE_PATH, MediaStore.Video.Media.DATA,
                        MediaStore.Video.Media.SIZE};
                Cursor c = cr.query(MediaStore.Video.Media.EXTERNAL_CONTENT_URI, proj, null, null, null);
                if (c != null) {
                    int idIdx = c.getColumnIndex(MediaStore.Video.Media._ID);
                    int nameIdx = c.getColumnIndex(MediaStore.Video.Media.DISPLAY_NAME);
                    int relIdx = c.getColumnIndex(MediaStore.Video.Media.RELATIVE_PATH);
                    int dataIdx = c.getColumnIndex(MediaStore.Video.Media.DATA);
                    while (c.moveToNext()) {
                        String name = nameIdx >= 0 ? c.getString(nameIdx) : null;
                        if (!isVideo(name)) continue;
                        String folder;
                        if (relIdx >= 0) {
                            folder = normalizeFolder(c.getString(relIdx));
                        } else {
                            String data = dataIdx >= 0 ? c.getString(dataIdx) : null;
                            folder = data != null
                                    ? normalizeFolder(data.substring(0, data.lastIndexOf('/') + 1))
                                    : "";
                            String root = "/storage/emulated/0/";
                            if (folder.startsWith(root)) folder = folder.substring(root.length());
                        }
                        // On ne garde que le sous-arbre demandé et ses clés
                        // deviennent relatives à sa racine.
                        if (!prefix.isEmpty()) {
                            if (!folder.startsWith(prefix)) continue;
                            folder = folder.substring(prefix.length());
                        }
                        JSONObject o = new JSONObject();
                        o.put("name", name);
                        o.put("path", ContentUris.withAppendedId(
                                MediaStore.Video.Media.EXTERNAL_CONTENT_URI,
                                c.getLong(Math.max(idIdx, 0))).toString());
                        byFolder.computeIfAbsent(folder, k -> new ArrayList<>()).add(o);
                    }
                    c.close();
                }
                JSArray movies = new JSArray();
                for (JSONObject o : byFolder.getOrDefault("", Collections.emptyList())) movies.put(o);
                JSArray categories = new JSArray();
                JSArray series = new JSArray();
                Set<String> tops = new TreeSet<>();
                for (String folder : byFolder.keySet()) {
                    if (folder.isEmpty()) continue;
                    String seg = folder.split("/")[0];
                    if (!seg.isEmpty()) tops.add(seg);
                }
                for (String top : tops) {
                    JSONObject node = classifyMediaFolder(top, top + "/", byFolder, 0);
                    if ("series".equals(node.optString("kind"))) series.put(node);
                    else categories.put(node);
                }
                JSObject out = new JSObject();
                out.put("movies", movies);
                out.put("categories", categories);
                out.put("series", series);
                call.resolve(out);
            } catch (Exception e) {
                call.reject("Scan impossible : " + e.getMessage());
            }
        }).start();
    }

    private JSONObject classifyMediaFolder(String name, String prefix,
                                           Map<String, List<JSONObject>> byFolder, int depth) throws Exception {
        List<JSONObject> files = byFolder.getOrDefault(prefix, Collections.emptyList());
        Set<String> subs = new TreeSet<>();
        for (String f : byFolder.keySet()) {
            if (!f.startsWith(prefix) || f.equals(prefix)) continue;
            String seg = f.substring(prefix.length()).split("/")[0];
            if (!seg.isEmpty()) subs.add(seg);
        }
        boolean isSeries = false;
        for (JSONObject o : files) if (EPISODE.matcher(o.optString("name", "")).find()) isSeries = true;
        for (String s : subs) if (SEASON_DIR.matcher(s).matches()) isSeries = true;
        if (isSeries) {
            JSONObject node = new JSONObject();
            node.put("kind", "series");
            node.put("name", name);
            node.put("path", prefix);
            JSONArray eps = new JSONArray();
            Set<Integer> seasons = new TreeSet<>();
            collectMediaEpisodes(prefix, byFolder, 1, 0, eps, seasons);
            node.put("episodes", eps);
            JSONArray sn = new JSONArray();
            for (int s : seasons) sn.put(s);
            node.put("seasons", sn);
            return node;
        }
        JSONObject node = new JSONObject();
        node.put("kind", "category");
        node.put("name", name);
        node.put("path", prefix);
        JSONArray mv = new JSONArray();
        for (JSONObject o : files) mv.put(o);
        JSONArray cats = new JSONArray();
        if (depth <= 3) {
            for (String s : subs) cats.put(classifyMediaFolder(s, prefix + s + "/", byFolder, depth + 1));
        }
        node.put("movies", mv);
        node.put("children", cats);
        return node;
    }

    private void collectMediaEpisodes(String prefix, Map<String, List<JSONObject>> byFolder,
                                      int depth, int parentSeason, JSONArray out, Set<Integer> seasons) throws Exception {
        if (depth > 4) return;
        for (JSONObject o : byFolder.getOrDefault(prefix, Collections.emptyList())) {
            String kn = o.optString("name", "");
            Matcher m = EPISODE.matcher(kn);
            int season = parentSeason, episode = 0;
            if (m.find()) {
                String s = m.group(1) != null ? m.group(1) : m.group(3);
                String e = m.group(2) != null ? m.group(2) : m.group(4);
                try { season = Integer.parseInt(s); episode = Integer.parseInt(e); } catch (Exception ignored) {}
            }
            if (season <= 0) season = 1;
            seasons.add(season);
            JSONObject ep = new JSONObject();
            ep.put("name", kn);
            ep.put("path", o.getString("path"));
            ep.put("season", season);
            ep.put("episode", episode);
            out.put(ep);
        }
        Set<String> subs = new TreeSet<>();
        for (String f : byFolder.keySet()) {
            if (!f.startsWith(prefix) || f.equals(prefix)) continue;
            String seg = f.substring(prefix.length()).split("/")[0];
            if (!seg.isEmpty()) subs.add(seg);
        }
        for (String s : subs) {
            int season = seasonFromName(s);
            collectMediaEpisodes(prefix + s + "/", byFolder, depth + 1,
                    season > 0 ? season : parentSeason, out, seasons);
        }
    }

    /** Chemin absolu saisi à la main (USB, Android <= 10…), passé par
     *  java.io.File : même classement que le scan SAF. */
    private void scanLocalFileLibrary(PluginCall call, String path) {
        File root = new File(path);
        if (!root.exists() || !root.isDirectory()) { call.reject("Dossier introuvable : " + path); return; }
        try {
            JSArray movies = new JSArray();
            JSArray categories = new JSArray();
            JSArray series = new JSArray();
            for (File child : fileChildren(root)) {
                if (child.isFile() && isVideo(child.getName())) {
                    movies.put(fileEntry(child));
                } else if (child.isDirectory()) {
                    JSONObject node = classifyFileDir(child, 0);
                    if ("series".equals(node.optString("kind"))) series.put(node);
                    else categories.put(node);
                }
            }
            JSObject out = new JSObject();
            out.put("movies", movies);
            out.put("categories", categories);
            out.put("series", series);
            call.resolve(out);
        } catch (Exception e) {
            call.reject("Scan impossible : " + e.getMessage());
        }
    }

    /** Un nom caché (`.temp`, `.git`…) n'est jamais un film ni une série. */
    private static boolean isHiddenName(String name) {
        return name == null || name.startsWith(".");
    }

    private List<File> fileChildren(File dir) {
        List<File> out = new ArrayList<>();
        File[] kids = dir.listFiles();
        if (kids == null) return out;
        for (File k : kids) {
            if (k != null && !isHiddenName(k.getName())) out.add(k);
        }
        return out;
    }

    private JSONObject fileEntry(File f) throws Exception {
        JSONObject o = new JSONObject();
        o.put("name", f.getName());
        o.put("path", f.getAbsolutePath());
        return o;
    }

    private JSONObject classifyFileDir(File dir, int depth) throws Exception {
        List<File> kids = fileChildren(dir);
        boolean isSeries = false;
        for (File k : kids) {
            if (k.isDirectory() && SEASON_DIR.matcher(k.getName()).matches()) isSeries = true;
            if (k.isFile() && EPISODE.matcher(k.getName()).find()) isSeries = true;
        }
        if (isSeries) {
            JSONObject node = new JSONObject();
            node.put("kind", "series");
            node.put("name", dir.getName());
            node.put("path", dir.getAbsolutePath());
            JSONArray eps = new JSONArray();
            Set<Integer> seasons = new TreeSet<>();
            collectFileEpisodes(dir, 1, 0, eps, seasons);
            node.put("episodes", eps);
            JSONArray sn = new JSONArray();
            for (int s : seasons) sn.put(s);
            node.put("seasons", sn);
            return node;
        }
        JSONObject node = new JSONObject();
        node.put("kind", "category");
        node.put("name", dir.getName());
        node.put("path", dir.getAbsolutePath());
        JSONArray mv = new JSONArray();
        JSONArray cats = new JSONArray();
        if (depth <= 3) {
            for (File k : kids) {
                if (k.isFile() && isVideo(k.getName())) mv.put(fileEntry(k));
                else if (k.isDirectory()) cats.put(classifyFileDir(k, depth + 1));
            }
        }
        node.put("movies", mv);
        node.put("children", cats);
        return node;
    }

    private void collectFileEpisodes(File dir, int depth, int parentSeason,
                                     JSONArray out, Set<Integer> seasons) throws Exception {
        if (depth > 4) return;
        for (File k : fileChildren(dir)) {
            if (k.isDirectory()) {
                int season = seasonFromName(k.getName());
                collectFileEpisodes(k, depth + 1, season > 0 ? season : parentSeason, out, seasons);
            } else if (k.isFile() && isVideo(k.getName())) {
                Matcher m = EPISODE.matcher(k.getName());
                int season = parentSeason, episode = 0;
                if (m.find()) {
                    String s = m.group(1) != null ? m.group(1) : m.group(3);
                    String e = m.group(2) != null ? m.group(2) : m.group(4);
                    try { season = Integer.parseInt(s); episode = Integer.parseInt(e); } catch (Exception ignored) {}
                }
                if (season <= 0) season = 1;
                seasons.add(season);
                JSONObject o = fileEntry(k);
                o.put("season", season);
                o.put("episode", episode);
                out.put(o);
            }
        }
    }

    /** Scan récursif d'un dossier SMB (« hôte/partage/sous-dossier »),
     *  même classement Films / Séries / Catégories que le dossier local. */
    private void scanSmbLibrary(PluginCall call, String pathArg) {
        new Thread(() -> {
            try {
                String[] parts = pathArg.split("/", 2);
                String host = parts[0];
                String sub = parts.length > 1 ? parts[1] : "";
                SmbFile root = new SmbFile(smbUrl(host, sub), smbContext(host));
                // listFiles() jette une vraie erreur (partage absent, accès
                // refusé) : sans ça, un scan en échec passait pour un dossier vide.
                SmbFile[] rootChildren;
                try {
                    rootChildren = root.listFiles();
                } catch (Exception e) {
                    smbReject(call, e, host, "Serveur local illisible : ");
                    return;
                }
                JSArray movies = new JSArray();
                JSArray categories = new JSArray();
                JSArray series = new JSArray();
                for (SmbFile child : rootChildren) {
                    if (!child.isDirectory() && isVideo(child.getName())) {
                        movies.put(smbEntry(child, host, sub));
                    } else if (child.isDirectory()) {
                        JSONObject node = classifySmbDir(child, host, sub, 0);
                        if ("series".equals(node.optString("kind"))) series.put(node);
                        else categories.put(node);
                    }
                }
                JSObject out = new JSObject();
                out.put("movies", movies);
                out.put("categories", categories);
                out.put("series", series);
                call.resolve(out);
            } catch (Exception e) {
                smbReject(call, e, smbHostOf(pathArg), "Serveur local illisible : ");
            }
        }).start();
    }

    /** Les erreurs d'accès remontent : un sous-dossier protégé ne doit pas
     *  passer pour un dossier vide. */
    private List<SmbFile> smbChildren(SmbFile dir) throws Exception {
        List<SmbFile> out = new ArrayList<>();
        SmbFile[] kids = dir.listFiles();
        if (kids == null) return out;
        for (SmbFile k : kids) {
            // `.temp/fileify` contient les conversions, pas la bibliothèque.
            if (k != null && !isHiddenName(k.getName().replaceAll("/$", ""))) out.add(k);
        }
        return out;
    }

    /** Objets SMB réels des vidéos scannées, indexés par le chemin affiché.
     *  Le proxy ne reconstruit plus « smb://hôte/... » à partir d'une chaîne
     *  (les espaces et caractères spéciaux cassaient la lecture), il réutilise
     *  l'objet construit par le scan. */
    private static final Map<String, SmbFile> SMB_FILES =
            new java.util.concurrent.ConcurrentHashMap<>();

    // Descripteurs SMB partagés : rouvrir le fichier à chaque plage coûtait
    // ~60 ms. Le verrou n'est pris QUE le temps d'un bloc de 1 Mo (seek + read),
    // jamais pendant l'écriture réseau : plusieurs requêtes (lecteur + FFmpeg)
    // peuvent ainsi progresser sans se bloquer.
    private static final Map<String, Long> SMB_READER_USE =
            new java.util.concurrent.ConcurrentHashMap<>();
    private static final int SMB_POOL_MAX = 4;
    /** Un descripteur persistant par connexion de lecture (jusqu'à
     *  SMB_POOL_MAX par fichier), rendus au pool en fin de requête. */
    private static final Map<String, java.util.concurrent.ConcurrentLinkedDeque<jcifs.smb.SmbRandomAccessFile>> SMB_POOL =
            new java.util.concurrent.ConcurrentHashMap<>();

    private JSONObject smbEntry(SmbFile f, String host, String parentSub) throws Exception {
        JSONObject o = new JSONObject();
        String name = f.getName().replaceAll("/$", "");
        String path = host + "/" + parentSub
                + (parentSub.isEmpty() ? "" : "/") + name;
        o.put("name", name);
        o.put("path", path);
        if (SMB_FILES.size() > 8000) SMB_FILES.clear();
        SMB_FILES.put(path, f);
        return o;
    }

    private JSONObject classifySmbDir(SmbFile dir, String host, String parentSub, int depth) throws Exception {
        String name = dir.getName().replaceAll("/$", "");
        String sub = parentSub.isEmpty() ? name : parentSub + "/" + name;
        List<SmbFile> kids = smbChildren(dir);
        boolean isSeries = false;
        for (SmbFile k : kids) {
            String kn = k.getName().replaceAll("/$", "");
            if (k.isDirectory() && SEASON_DIR.matcher(kn).matches()) isSeries = true;
            if (!k.isDirectory() && EPISODE.matcher(kn).find()) isSeries = true;
        }
        if (isSeries) {
            JSONObject node = new JSONObject();
            node.put("kind", "series");
            node.put("name", name);
            node.put("path", host + "/" + sub);
            JSONArray eps = new JSONArray();
            Set<Integer> seasons = new TreeSet<>();
            collectSmbEpisodes(dir, host, sub, 1, 0, eps, seasons);
            node.put("episodes", eps);
            JSONArray sn = new JSONArray();
            for (int s : seasons) sn.put(s);
            node.put("seasons", sn);
            return node;
        }
        JSONObject node = new JSONObject();
        node.put("kind", "category");
        node.put("name", name);
        node.put("path", host + "/" + sub);
        JSONArray movies = new JSONArray();
        JSONArray cats = new JSONArray();
        if (depth <= 3) {
            for (SmbFile k : kids) {
                if (!k.isDirectory() && isVideo(k.getName())) movies.put(smbEntry(k, host, sub));
                else if (k.isDirectory()) cats.put(classifySmbDir(k, host, sub, depth + 1));
            }
        }
        node.put("movies", movies);
        node.put("children", cats);
        return node;
    }

    private void collectSmbEpisodes(SmbFile dir, String host, String sub, int depth, int parentSeason,
                                    JSONArray out, Set<Integer> seasons) throws Exception {
        if (depth > 4) return;
        for (SmbFile k : smbChildren(dir)) {
            String kn = k.getName().replaceAll("/$", "");
            if (k.isDirectory()) {
                int s = seasonFromName(kn);
                collectSmbEpisodes(k, host, sub + "/" + kn, depth + 1, s > 0 ? s : parentSeason, out, seasons);
            } else if (isVideo(kn)) {
                Matcher m = EPISODE.matcher(kn);
                int season = parentSeason, episode = 0;
                if (m.find()) {
                    String s = m.group(1) != null ? m.group(1) : m.group(3);
                    String e = m.group(2) != null ? m.group(2) : m.group(4);
                    try { season = Integer.parseInt(s); episode = Integer.parseInt(e); } catch (Exception ignored) {}
                }
                if (season <= 0) season = 1;
                seasons.add(season);
                JSONObject o = new JSONObject();
                o.put("name", kn);
                o.put("path", host + "/" + sub + "/" + kn);
                o.put("season", season);
                o.put("episode", episode);
                out.put(o);
            }
        }
    }

    /** Titre interne + durée d'un fichier (copie en cache si content://). */
    /**
     * Taille + date du fichier, sans le lire : c'est la clé du cache de
     * métadonnées. Une synchro ne relance ffprobe que sur un fichier modifié.
     */
    @PluginMethod
    public void stat(PluginCall call) {
        final String path = call.getString("path");
        if (path == null) { call.reject("path manquant"); return; }
        new Thread(() -> {
            long size = 0, modified = 0;
            try {
                if (path.startsWith("content://")) {
                    DocumentFile df = DocumentFile.fromSingleUri(getContext(), Uri.parse(path));
                    if (df != null && df.exists()) { size = df.length(); modified = df.lastModified(); }
                } else if (isSmbPath(path)) {
                    SmbFile f = SMB_FILES.get(path);
                    if (f == null) f = new SmbFile("smb://" + path, smbContext(smbHostOf(path)));
                    if (f.exists()) { size = f.length(); modified = f.lastModified(); }
                } else if (!isHttpUrl(path)) {
                    File f = new File(path);
                    if (f.exists()) { size = f.length(); modified = f.lastModified(); }
                }
            } catch (Exception ignored) { }
            JSObject out = new JSObject();
            out.put("size", size > 0 ? size : JSONObject.NULL);
            out.put("lastModified", modified > 0 ? modified : JSONObject.NULL);
            call.resolve(out);
        }).start();
    }

    @PluginMethod
    public void readMetadata(PluginCall call) {
        String path = call.getString("path");
        if (path == null) { call.reject("path manquant"); return; }
        try {
            // Les content:// (même de plusieurs Go), les vidéos SMB et les
            // URLs HTTP DLNA passent par le proxy local déjà utilisé par le
            // lecteur : ffprobe lit l'en-tête sans recopier tout le film.
            File probeFile = path.startsWith("content://") ? null : new File(path);
            String probeTarget = probeFile != null && probeFile.exists()
                    ? probeFile.getAbsolutePath()
                    : ((path.startsWith("content://") || isHttpUrl(path)
                        || (!path.startsWith(DLNA_PREFIX) && isSmbPath(path)))
                        ? servePath(path) : null);
            JSObject out = new JSObject();
            out.put("title", JSONObject.NULL);
            out.put("durationSec", JSONObject.NULL);
            if (probeTarget != null) {
                MediaInformationSession session = FFprobeKit.getMediaInformation(probeTarget);
                MediaInformation info = session != null ? session.getMediaInformation() : null;
                if (info != null && info.getDuration() != null) {
                    try { out.put("durationSec", Double.parseDouble(info.getDuration())); } catch (Exception ignored) {}
                }
                // Titre inscrit dans le conteneur (propriétés → Détails →
                // Titre). Il sert de second essai TMDB quand le fichier a été
                // renommé ; il manquait côté natif alors que le web le lisait.
                if (info != null) {
                    try {
                        JSONObject tags = info.getTags();
                        String title = tags != null ? tags.optString("title", "").trim() : "";
                        if (!title.isEmpty()) out.put("title", title);
                    } catch (Exception ignored) { }
                }
                // Infos réelles du fichier : indispensables quand le nom ne
                // contient ni « 1080p » ni codec audio.
                int width = 0, height = 0;
                String audioCodec = null, videoCodec = null;
                List<String> hdr = new ArrayList<>();
                List<StreamInformation> streams = info != null ? info.getStreams() : null;
                if (streams != null) {
                    for (StreamInformation st : streams) {
                        if (width == 0 && "video".equals(st.getType())) {
                            Long w = st.getWidth();
                            Long h = st.getHeight();
                            if (w != null) width = w.intValue();
                            if (h != null) height = h.intValue();
                            if (videoCodec == null) videoCodec = st.getCodec();
                            hdr = hdrTags(st);
                        } else if (audioCodec == null && "audio".equals(st.getType())) {
                            audioCodec = st.getCodec();
                        }
                    }
                }
                JSArray hdrArr = new JSArray();
                for (String tag : hdr) hdrArr.put(tag);
                out.put("width", width > 0 ? width : JSONObject.NULL);
                out.put("height", height > 0 ? height : JSONObject.NULL);
                out.put("audioCodec", audioCodec != null ? audioCodec : JSONObject.NULL);
                out.put("videoCodec", videoCodec != null ? videoCodec : JSONObject.NULL);
                out.put("hdr", hdrArr);
            }
            call.resolve(out);
        } catch (Exception e) {
            call.reject("Métadonnées illisibles : " + e.getMessage());
        }
    }

    private File copyToCache(String contentUri) throws Exception {
        Uri uri = Uri.parse(contentUri);
        String name = "meta-" + Math.abs(contentUri.hashCode()) + ".bin";
        File out = new File(getContext().getCacheDir(), "fileify-meta/" + name);
        out.getParentFile().mkdirs();
        if (out.exists() && out.length() > 0) return out;
        try (InputStream in = getContext().getContentResolver().openInputStream(uri);
             FileOutputStream fos = new FileOutputStream(out)) {
            byte[] buf = new byte[8192];
            int n;
            while ((n = in.read(buf)) != -1) fos.write(buf, 0, n);
        }
        return out;
    }

    // --- Réseau : serveurs SMB + serveurs DLNA/UPnP ---

    /** Cherche les serveurs SMB du sous-réseau ET les MediaServer DLNA. */
    @PluginMethod
    public void scanNetwork(PluginCall call) {
        new Thread(() -> {
            JSArray out = new JSArray();
            ExecutorService dlnaPool = Executors.newSingleThreadExecutor();
            Future<List<DlnaServer>> dlnaFuture = dlnaPool.submit(this::discoverDlnaServers);
            try {
                // Une TV peut être sur Ethernet ET Wi-Fi : on balaie tous
                // les sous-réseaux locaux, pas seulement la première carte.
                List<String> prefixes = localPrefixes();
                if (!prefixes.isEmpty()) {
                    ExecutorService pool = Executors.newFixedThreadPool(48);
                    List<Future<String>> futures = new ArrayList<>();
                    for (String prefix : prefixes) {
                        for (int i = 1; i < 255; i++) {
                            final String ip = prefix + i;
                            futures.add(pool.submit((Callable<String>) () -> smbOpen(ip) ? ip : null));
                        }
                    }
                    Set<String> seen = new LinkedHashSet<>();
                    for (Future<String> f : futures) {
                        try {
                            String ip = f.get();
                            if (ip != null && seen.add(ip)) {
                                JSObject o = new JSObject();
                                o.put("name", ip);
                                o.put("path", ip);
                                out.put(o);
                            }
                        } catch (Exception ignored) {}
                    }
                    pool.shutdownNow();
                }
            } catch (Exception ignored) {}
            // Les serveurs DLNA n'exposent aucun partage SMB : leur
            // arborescence se parcourt en SOAP (ContentDirectory).
            try {
                for (DlnaServer server : dlnaFuture.get(8, TimeUnit.SECONDS)) {
                    JSObject o = new JSObject();
                    o.put("name", server.name);
                    o.put("path", dlnaPath(server.controlUrl, "0"));
                    o.put("type", "dlna");
                    out.put(o);
                }
            } catch (Exception ignored) {}
            dlnaPool.shutdownNow();
            call.resolve(new JSObject().put("result", out));
        }).start();
    }

    /** Liste les dossiers d'un partage SMB ou d'un conteneur DLNA. */
    @PluginMethod
    public void listDirectory(PluginCall call) {
        String pathArg = call.getString("path");
        final String path = pathArg == null ? "" : pathArg;
        new Thread(() -> {
            try {
                JSArray out = new JSArray();
                if (path.startsWith(DLNA_PREFIX)) {
                    String[] target = parseDlnaPath(path);
                    if (target == null) throw new Exception("Chemin DLNA invalide");
                    Map<String, List<DlnaEntry>> cache = new HashMap<>();
                    int[] budget = {120};
                    for (DlnaEntry entry : dlnaChildrenStrict(target[0], target[1], cache, budget)) {
                        if (!entry.container) continue;
                        JSObject o = new JSObject();
                        o.put("name", entry.title);
                        o.put("path", dlnaPath(target[0], entry.id));
                        out.put(o);
                    }
                } else {
                    String[] parts = path.split("/", 2);
                    String host = parts[0];
                    String sub = parts.length > 1 ? parts[1] : "";
                    // smb://hôte/ (et non smb://hôte//) : sinon la liste
                    // des partages revient vide et l'utilisateur ne peut
                    // jamais entrer dans le serveur.
                    SmbFile dir = new SmbFile(smbUrl(host, sub), smbContext(host));
                    for (SmbFile f : dir.listFiles()) {
                        if (!f.isDirectory()) continue;
                        String name = f.getName().replaceAll("/$", "");
                        JSObject o = new JSObject();
                        o.put("name", name);
                        o.put("path", sub.isEmpty() ? host + "/" + name : host + "/" + sub + "/" + name);
                        out.put(o);
                    }
                }
                call.resolve(new JSObject().put("result", out));
            } catch (Exception e) {
                // Ne plus avaler l'erreur : identifiants SMB requis, serveur
                // DLNA éteint, partage refusé… la TV doit le dire.
                if (path.startsWith(DLNA_PREFIX)) {
                    call.reject("Serveur DLNA illisible : " + e.getMessage());
                } else {
                    smbReject(call, e, smbHostOf(path), "Serveur local illisible : ");
                }
            }
        }).start();
    }

    /** URL JCFS canonique : smb://hôte/ à la racine, sinon smb://hôte/partage/. */
    private String smbUrl(String host, String sub) {
        String clean = sub == null ? "" : sub.replaceAll("^/+|/+$", "");
        return "smb://" + host + "/" + (clean.isEmpty() ? "" : clean + "/");
    }

    private List<String> localPrefixes() throws Exception {
        Set<String> prefixes = new LinkedHashSet<>();
        Enumeration<NetworkInterface> ifaces = NetworkInterface.getNetworkInterfaces();
        while (ifaces.hasMoreElements()) {
            NetworkInterface ni = ifaces.nextElement();
            if (!ni.isUp() || ni.isLoopback() || ni.isVirtual()) continue;
            String niName = ni.getName() == null ? "" : ni.getName().toLowerCase(Locale.US);
            if (niName.startsWith("tun") || niName.startsWith("ppp")) continue;
            Enumeration<InetAddress> addrs = ni.getInetAddresses();
            while (addrs.hasMoreElements()) {
                InetAddress a = addrs.nextElement();
                if (!(a instanceof java.net.Inet4Address)
                        || a.isLoopbackAddress() || a.isLinkLocalAddress()) continue;
                String host = a.getHostAddress();
                if (host != null && host.matches("\\d+\\.\\d+\\.\\d+\\.\\d+")) {
                    prefixes.add(host.substring(0, host.lastIndexOf('.') + 1));
                }
            }
            if (prefixes.size() >= 3) break;
        }
        return new ArrayList<>(prefixes);
    }

    private boolean smbOpen(String ip) {
        for (int port : new int[]{445, 139}) {
            try (Socket s = new Socket()) {
                s.connect(new java.net.InetSocketAddress(ip, port), 300);
                return true;
            } catch (Exception ignored) {}
        }
        return false;
    }

    // ==================================================================
    // DLNA / UPnP : découverte SSDP + navigation ContentDirectory
    // ------------------------------------------------------------------
    // Un serveur DLNA n'expose aucun partage SMB : son arborescence se
    // parcourt en SOAP. Le chemin interne est autoportant :
    //   dlna://<base64(controlURL)>/<base64(objectID)>
    // Il contient de quoi relire le dossier mémorisé après un redémarrage,
    // sans refaire une découverte SSDP. L'affichage TV utilise des libellés
    // de dossiers, jamais ce chemin brut.
    // ==================================================================

    private static final String DLNA_PREFIX = "dlna://";
    private static final String DLNA_CD_SERVICE =
            "urn:schemas-upnp-org:service:ContentDirectory:1";

    private static class DlnaServer {
        final String name;
        final String controlUrl;
        DlnaServer(String name, String controlUrl) {
            this.name = name;
            this.controlUrl = controlUrl;
        }
    }

    private static class DlnaEntry {
        String id;
        String title;
        String upnpClass;
        String mediaUrl;
        String mediaProtocol;
        String duration;
        String fallbackRes;
        String resProtocol;
        long size;
        int resCount;
        boolean container;
        boolean resIsVideo;
    }

    private static class DlnaPage {
        List<DlnaEntry> entries = new ArrayList<>();
        int total;
    }

    /** Découvre les MediaServer DLNA du réseau local via SSDP. */
    private List<DlnaServer> discoverDlnaServers() {
        Set<String> locations = new LinkedHashSet<>();
        DatagramSocket socket = null;
        // Réception multicast : sans ce verrou, Android filtre les paquets
        // SSDP sur beaucoup de TV Wi-Fi et aucun serveur n'apparaît.
        WifiManager.MulticastLock multicastLock = null;
        try {
            WifiManager wifi = (WifiManager) getContext().getApplicationContext()
                    .getSystemService(Context.WIFI_SERVICE);
            if (wifi != null) {
                multicastLock = wifi.createMulticastLock("fileify-dlna");
                multicastLock.setReferenceCounted(false);
                multicastLock.acquire();
            }
        } catch (Exception ignored) { }
        try {
            socket = new DatagramSocket();
            socket.setSoTimeout(350);
            byte[] buf = new byte[8192];
            String[] searchTargets = {
                "urn:schemas-upnp-org:device:MediaServer:1",
                "upnp:rootdevice"
            };
            InetAddress group = InetAddress.getByName("239.255.255.250");
            long deadline = System.currentTimeMillis() + 2600;
            long nextSend = 0;
            int sent = 0;
            while (System.currentTimeMillis() < deadline) {
                long now = System.currentTimeMillis();
                if (sent < 6 && now >= nextSend) {
                    String msg = "M-SEARCH * HTTP/1.1\r\n"
                            + "HOST: 239.255.255.250:1900\r\n"
                            + "MAN: \"ssdp:discover\"\r\n"
                            + "MX: 2\r\n"
                            + "ST: " + searchTargets[sent % searchTargets.length] + "\r\n\r\n";
                    byte[] data = msg.getBytes(StandardCharsets.UTF_8);
                    socket.send(new DatagramPacket(data, data.length, group, 1900));
                    sent++;
                    nextSend = now + 420;
                }
                try {
                    DatagramPacket packet = new DatagramPacket(buf, buf.length);
                    socket.receive(packet);
                    String text = new String(packet.getData(), 0, packet.getLength(),
                            StandardCharsets.UTF_8);
                    for (String line : text.split("\r?\n")) {
                        if (line.toLowerCase(Locale.US).startsWith("location:")) {
                            String loc = line.substring(9).trim();
                            if (loc.startsWith("http")) locations.add(loc);
                            break;
                        }
                    }
                } catch (SocketTimeoutException ignored) {
                } catch (Exception ignored) { }
                if (locations.size() >= 16) break;
            }
        } catch (Exception ignored) {
        } finally {
            if (socket != null) socket.close();
            if (multicastLock != null && multicastLock.isHeld()) multicastLock.release();
        }

        List<DlnaServer> servers = new ArrayList<>();
        if (locations.isEmpty()) return servers;
        ExecutorService pool = Executors.newFixedThreadPool(6);
        List<Future<DlnaServer>> futures = new ArrayList<>();
        for (String location : locations) {
            futures.add(pool.submit(() -> describeDlna(location)));
        }
        Set<String> seen = new LinkedHashSet<>();
        for (Future<DlnaServer> future : futures) {
            try {
                DlnaServer server = future.get(4, TimeUnit.SECONDS);
                if (server != null && seen.add(server.controlUrl)) servers.add(server);
            } catch (Exception ignored) { }
        }
        pool.shutdownNow();
        return servers;
    }

    /** Lit la description d'un appareil UPnP et garde son ContentDirectory. */
    private DlnaServer describeDlna(String location) {
        HttpURLConnection conn = null;
        try {
            conn = (HttpURLConnection) new URL(location).openConnection();
            conn.setConnectTimeout(1400);
            conn.setReadTimeout(1800);
            conn.setRequestProperty("User-Agent", "Fileify/1.0 UPnP/1.1");
            String xml = readText(conn.getInputStream(), 400000);
            XmlPullParser parser = newPullParser(xml);
            String friendly = null, control = null;
            boolean contentDirectory = false;
            for (int ev = parser.getEventType(); ev != XmlPullParser.END_DOCUMENT; ev = parser.next()) {
                if (ev != XmlPullParser.START_TAG) continue;
                String tag = localName(parser.getName());
                if ("friendlyName".equals(tag) && friendly == null) {
                    friendly = nextText(parser);
                } else if ("serviceType".equals(tag)) {
                    String service = nextText(parser);
                    contentDirectory = service != null && service.contains("ContentDirectory");
                } else if ("controlURL".equals(tag) && contentDirectory && control == null) {
                    control = nextText(parser);
                }
            }
            if (control == null || control.trim().isEmpty()) return null;
            String resolved = URI.create(location).resolve(control.trim()).toString();
            String name = friendly != null && !friendly.trim().isEmpty()
                    ? friendly.trim() : URI.create(location).getHost();
            return new DlnaServer(name, resolved);
        } catch (Exception e) {
            return null;
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private String dlnaPath(String controlUrl, String objectId) {
        return DLNA_PREFIX + b64(controlUrl) + "/" + b64(objectId);
    }

    private String b64(String value) {
        return Base64.encodeToString(value.getBytes(StandardCharsets.UTF_8),
                Base64.URL_SAFE | Base64.NO_WRAP);
    }

    private String[] parseDlnaPath(String path) {
        try {
            String rest = path.substring(DLNA_PREFIX.length());
            int slash = rest.indexOf('/');
            if (slash <= 0) return null;
            byte[] control = Base64.decode(rest.substring(0, slash),
                    Base64.URL_SAFE | Base64.NO_WRAP);
            byte[] id = Base64.decode(rest.substring(slash + 1),
                    Base64.URL_SAFE | Base64.NO_WRAP);
            return new String[]{
                new String(control, StandardCharsets.UTF_8),
                new String(id, StandardCharsets.UTF_8)
            };
        } catch (Exception e) {
            return null;
        }
    }

    private List<DlnaEntry> dlnaChildren(String controlUrl, String objectId,
                                         Map<String, List<DlnaEntry>> cache, int[] budget) {
        try {
            return dlnaChildrenStrict(controlUrl, objectId, cache, budget);
        } catch (Exception e) {
            List<DlnaEntry> empty = new ArrayList<>();
            cache.put(objectId, empty);
            return empty;
        }
    }

    /** Variante qui propage l'erreur : le dossier choisi doit être signalé
     *  comme illisible au lieu de faire croire qu'il est vide. */
    private List<DlnaEntry> dlnaChildrenStrict(String controlUrl, String objectId,
                                               Map<String, List<DlnaEntry>> cache, int[] budget) throws Exception {
        List<DlnaEntry> cached = cache.get(objectId);
        if (cached != null) return cached;
        List<DlnaEntry> all = new ArrayList<>();
        if (budget[0] <= 0) {
            cache.put(objectId, all);
            return all;
        }
        budget[0]--;
        int start = 0;
        while (start < 4000) {
            DlnaPage page = dlnaBrowsePage(controlUrl, objectId, start, 200);
            all.addAll(page.entries);
            start += page.entries.size();
            if (page.entries.isEmpty()) break;
            // Certains serveurs plafonnent une page à 50 malgré
            // RequestedCount=200 : seul TotalMatches dit quand s'arrêter.
            if (page.total > 0) {
                if (start >= page.total) break;
            } else if (page.entries.size() < 200) {
                break;
            }
        }
        cache.put(objectId, all);
        return all;
    }

    private DlnaPage dlnaBrowsePage(String controlUrl, String objectId,
                                    int start, int count) throws Exception {
        String body = "<?xml version=\"1.0\" encoding=\"utf-8\"?>"
                + "<s:Envelope xmlns:s=\"http://schemas.xmlsoap.org/soap/envelope/\""
                + " s:encodingStyle=\"http://schemas.xmlsoap.org/soap/encoding/\">"
                + "<s:Body><u:Browse xmlns:u=\"" + DLNA_CD_SERVICE + "\">"
                + "<ObjectID>" + xmlEscape(objectId) + "</ObjectID>"
                + "<BrowseFlag>BrowseDirectChildren</BrowseFlag>"
                + "<Filter>*</Filter>"
                + "<StartingIndex>" + start + "</StartingIndex>"
                + "<RequestedCount>" + count + "</RequestedCount>"
                + "<SortCriteria></SortCriteria>"
                + "</u:Browse></s:Body></s:Envelope>";
        HttpURLConnection conn = (HttpURLConnection) new URL(controlUrl).openConnection();
        conn.setConnectTimeout(2500);
        conn.setReadTimeout(5000);
        conn.setRequestMethod("POST");
        conn.setDoOutput(true);
        conn.setRequestProperty("Content-Type", "text/xml; charset=\"utf-8\"");
        conn.setRequestProperty("SOAPAction", "\"" + DLNA_CD_SERVICE + "#Browse\"");
        byte[] data = body.getBytes(StandardCharsets.UTF_8);
        conn.setFixedLengthStreamingMode(data.length);
        try (java.io.OutputStream os = conn.getOutputStream()) {
            os.write(data);
        }
        int code = conn.getResponseCode();
        if (code < 200 || code >= 300) {
            conn.disconnect();
            throw new Exception("DLNA HTTP " + code);
        }
        String xml = readText(conn.getInputStream(), 3000000);
        conn.disconnect();

        StringBuilder result = new StringBuilder();
        int total = 0;
        XmlPullParser parser = newPullParser(xml);
        boolean inResult = false;
        for (int ev = parser.getEventType(); ev != XmlPullParser.END_DOCUMENT; ev = parser.next()) {
            if (ev == XmlPullParser.START_TAG) {
                String tag = localName(parser.getName());
                if ("Result".equals(tag)) {
                    inResult = true;
                } else if ("TotalMatches".equals(tag)) {
                    total = (int) parseLong(nextText(parser), 0);
                }
            } else if ((ev == XmlPullParser.TEXT || ev == XmlPullParser.CDSECT) && inResult) {
                result.append(parser.getText());
            } else if (ev == XmlPullParser.END_TAG
                    && "Result".equals(localName(parser.getName()))) {
                inResult = false;
            }
        }
        DlnaPage page = new DlnaPage();
        page.entries = parseDidl(result.toString());
        page.total = total;
        return page;
    }

    /** Parse le DIDL-Lite renvoyé dans <Result> (conteneurs + vidéos). */
    private List<DlnaEntry> parseDidl(String xml) {
        List<DlnaEntry> out = new ArrayList<>();
        if (xml == null || xml.trim().isEmpty()) return out;
        try {
            XmlPullParser parser = newPullParser(xml);
            DlnaEntry current = null;
            String field = null;
            StringBuilder text = new StringBuilder();
            for (int ev = parser.getEventType(); ev != XmlPullParser.END_DOCUMENT; ev = parser.next()) {
                if (ev == XmlPullParser.START_TAG) {
                    String tag = localName(parser.getName());
                    if ("container".equals(tag) || "item".equals(tag)) {
                        current = new DlnaEntry();
                        current.container = "container".equals(tag);
                        current.id = parser.getAttributeValue(null, "id");
                        field = null;
                    } else if (current != null
                            && ("title".equals(tag) || "class".equals(tag) || "res".equals(tag))) {
                        field = tag;
                        text.setLength(0);
                        current.resIsVideo = false;
                        if ("res".equals(tag)) {
                            String proto = parser.getAttributeValue(null, "protocolInfo");
                            current.resProtocol = proto;
                            current.size = parseLong(parser.getAttributeValue(null, "size"), 0);
                            current.duration = parser.getAttributeValue(null, "duration");
                            current.resIsVideo = isVideoResource(proto);
                        }
                    }
                } else if ((ev == XmlPullParser.TEXT || ev == XmlPullParser.CDSECT)
                        && current != null && field != null) {
                    text.append(parser.getText());
                } else if (ev == XmlPullParser.END_TAG) {
                    String tag = localName(parser.getName());
                    if (current != null && field != null && tag.equals(field)) {
                        String value = text.toString().trim();
                        if ("title".equals(field)) {
                            current.title = value;
                        } else if ("class".equals(field)) {
                            current.upnpClass = value;
                        } else if ("res".equals(field)) {
                            current.resCount++;
                            boolean video = current.resIsVideo || isVideoUrl(value);
                            boolean image = current.resProtocol != null
                                    && current.resProtocol.toLowerCase(Locale.US).contains(":image/");
                            if (video && current.mediaUrl == null) {
                                current.mediaUrl = value;
                                current.mediaProtocol = current.resProtocol;
                            } else if (!image && current.fallbackRes == null) current.fallbackRes = value;
                        }
                        field = null;
                        text.setLength(0);
                    } else if (("container".equals(tag) || "item".equals(tag)) && current != null) {
                        if (current.title == null || current.title.isEmpty()) {
                            current.title = "Sans titre";
                        }
                        if (!current.container && current.mediaUrl == null
                                && current.fallbackRes != null) {
                            String cls = current.upnpClass == null
                                    ? "" : current.upnpClass.toLowerCase(Locale.US);
                            // Dernier repli : beaucoup de serveurs annoncent
                            // application/octet-stream et omettent upnp:class.
                            if (!cls.contains("audio") && !cls.contains("image")) {
                                current.mediaUrl = current.fallbackRes;
                            }
                        }
                        if (current.container || current.mediaUrl != null) out.add(current);
                        current = null;
                        field = null;
                    }
                }
            }
        } catch (Exception ignored) { }
        return out;
    }

    private boolean isVideoResource(String protocolInfo) {
        return protocolInfo != null
                && protocolInfo.toLowerCase(Locale.US).contains(":video/");
    }

    private boolean isVideoUrl(String url) {
        if (url == null) return false;
        String clean = url;
        int query = clean.indexOf('?');
        if (query >= 0) clean = clean.substring(0, query);
        return isVideo(clean);
    }

    private String xmlEscape(String value) {
        return value.replace("&", "&amp;").replace("<", "&lt;")
                .replace(">", "&gt;").replace("\"", "&quot;")
                .replace("'", "&apos;");
    }

    private String readText(InputStream in, int max) throws Exception {
        java.io.ByteArrayOutputStream bos = new java.io.ByteArrayOutputStream();
        byte[] buf = new byte[8192];
        int total = 0;
        while (total < max) {
            int n = in.read(buf, 0, Math.min(buf.length, max - total));
            if (n < 0) break;
            bos.write(buf, 0, n);
            total += n;
        }
        return new String(bos.toByteArray(), StandardCharsets.UTF_8);
    }

    private XmlPullParser newPullParser(String xml) throws Exception {
        XmlPullParserFactory factory = XmlPullParserFactory.newInstance();
        factory.setNamespaceAware(false);
        XmlPullParser parser = factory.newPullParser();
        parser.setInput(new StringReader(xml));
        return parser;
    }

    private String localName(String name) {
        if (name == null) return "";
        int colon = name.indexOf(':');
        return colon >= 0 ? name.substring(colon + 1) : name;
    }

    private String nextText(XmlPullParser parser) {
        try {
            return parser.nextText();
        } catch (Exception e) {
            return null;
        }
    }

    private long parseLong(String value, long fallback) {
        try {
            return Long.parseLong(value.trim());
        } catch (Exception e) {
            return fallback;
        }
    }

    /** Transforme un dossier DLNA en bibliothèque Films / Séries / Catégories. */
    private void scanDlnaLibrary(PluginCall call, String pathArg) {
        new Thread(() -> {
            try {
                String[] target = parseDlnaPath(pathArg);
                if (target == null) throw new Exception("chemin DLNA invalide");
                String control = target[0];
                Map<String, List<DlnaEntry>> cache = new HashMap<>();
                int[] budget = {240};
                List<DlnaEntry> rootChildren;
                try {
                    rootChildren = dlnaChildrenStrict(control, target[1], cache, budget);
                } catch (Exception browseError) {
                    call.reject("Serveur DLNA illisible : " + browseError.getMessage());
                    return;
                }
                JSArray movies = new JSArray();
                JSArray categories = new JSArray();
                JSArray series = new JSArray();
                for (DlnaEntry child : rootChildren) {
                    if (!child.container) {
                        if (child.mediaUrl != null) movies.put(dlnaMovie(child));
                    } else {
                        JSONObject node = classifyDlnaDir(control, child, 0, cache, budget);
                        if ("series".equals(node.optString("kind"))) series.put(node);
                        else categories.put(node);
                    }
                }
                // Repli : si le classement n'a sorti aucun film (arborescence
                // DLNA plus profonde ou classes UPnP inhabituelles), on remonte
                // toutes les vidéos du sous-arbre. Les épisodes restent exclus
                // de « Films ».
                int movieCount = movies.length();
                for (int i = 0; i < categories.length(); i++) {
                    movieCount += dlnaMovieCount(categories.getJSONObject(i));
                }
                if (movieCount == 0) {
                    for (DlnaEntry video : dlnaCollectVideos(control, target[1], cache, budget)) {
                        if (!EPISODE.matcher(video.title).find()) movies.put(dlnaMovie(video));
                    }
                }
                // Diagnostic affiché seulement si la bibliothèque reste vide.
                int videoTotal = 0;
                for (List<DlnaEntry> entries : cache.values()) {
                    for (DlnaEntry entry : entries) {
                        if (!entry.container && entry.mediaUrl != null) videoTotal++;
                    }
                }
                JSObject out = new JSObject();
                out.put("movies", movies);
                out.put("categories", categories);
                out.put("series", series);
                out.put("dlnaContainers", cache.size());
                out.put("dlnaVideos", videoTotal);
                call.resolve(out);
            } catch (Exception e) {
                call.reject("Serveur DLNA illisible : " + e.getMessage());
            }
        }).start();
    }

    private JSONObject dlnaMovie(DlnaEntry entry) throws Exception {
        JSONObject o = new JSONObject();
        o.put("name", entry.title);
        o.put("path", entry.mediaUrl);
        // Beaucoup d'URL DLNA sont opaques (…/stream?id=…) : le type MIME du
        // DIDL (<res protocolInfo="http-get:*:video/mp4:…">) est la seule
        // information disponible avant le premier HEAD du proxy local.
        rememberRemoteProtocol(entry.mediaUrl, entry.mediaProtocol != null
                ? entry.mediaProtocol : entry.resProtocol);
        return o;
    }

    private void rememberRemoteProtocol(String url, String protocolInfo) {
        if (url == null || protocolInfo == null) return;
        try {
            String[] parts = protocolInfo.split(":");
            if (parts.length < 3) return;
            String type = parts[2].trim().toLowerCase(Locale.US);
            if (type.startsWith("video/") || type.startsWith("audio/")) {
                REMOTE_TYPES.put(url, type);
            }
        } catch (Exception ignored) { }
    }

    private int dlnaMovieCount(JSONObject node) {
        int n = 0;
        JSONArray movies = node.optJSONArray("movies");
        if (movies != null) n += movies.length();
        JSONArray children = node.optJSONArray("children");
        if (children != null) {
            for (int i = 0; i < children.length(); i++) {
                JSONObject child = children.optJSONObject(i);
                if (child != null) n += dlnaMovieCount(child);
            }
        }
        return n;
    }

    /** Toutes les vidéos du sous-arbre, en largeur d'abord (les dossiers
     *  proches passent avant les branches profondes si le budget s'épuise). */
    private List<DlnaEntry> dlnaCollectVideos(String control, String rootId,
                                              Map<String, List<DlnaEntry>> cache, int[] budget) {
        List<DlnaEntry> videos = new ArrayList<>();
        Set<String> urls = new LinkedHashSet<>();
        Set<String> seen = new LinkedHashSet<>();
        Map<String, Integer> depths = new HashMap<>();
        ArrayDeque<String> queue = new ArrayDeque<>();
        queue.add(rootId);
        depths.put(rootId, 0);
        while (!queue.isEmpty() && budget[0] > 0) {
            String objectId = queue.poll();
            if (!seen.add(objectId)) continue;
            int depth = depths.containsKey(objectId) ? depths.get(objectId) : 0;
            for (DlnaEntry entry : dlnaChildren(control, objectId, cache, budget)) {
                if (entry.container) {
                    if (depth < 8 && !seen.contains(entry.id)) {
                        queue.add(entry.id);
                        depths.put(entry.id, depth + 1);
                    }
                } else if (entry.mediaUrl != null && urls.add(entry.mediaUrl)) {
                    videos.add(entry);
                }
            }
        }
        return videos;
    }

    private JSONObject classifyDlnaDir(String control, DlnaEntry dir, int depth,
                                       Map<String, List<DlnaEntry>> cache, int[] budget) throws Exception {
        List<DlnaEntry> kids = dlnaChildren(control, dir.id, cache, budget);
        boolean isSeries = false;
        for (DlnaEntry k : kids) {
            if (k.container && SEASON_DIR.matcher(k.title).matches()) isSeries = true;
            if (!k.container && EPISODE.matcher(k.title).find()) isSeries = true;
        }
        if (isSeries) {
            JSONObject node = new JSONObject();
            node.put("kind", "series");
            node.put("name", dir.title);
            node.put("path", dlnaPath(control, dir.id));
            JSONArray episodes = new JSONArray();
            Set<Integer> seasons = new TreeSet<>();
            collectDlnaEpisodes(control, dir.id, 1, 0, episodes, seasons, cache, budget);
            node.put("episodes", episodes);
            JSONArray sn = new JSONArray();
            for (int s : seasons) sn.put(s);
            node.put("seasons", sn);
            return node;
        }
        JSONObject node = new JSONObject();
        node.put("kind", "category");
        node.put("name", dir.title);
        node.put("path", dlnaPath(control, dir.id));
        JSONArray movies = new JSONArray();
        JSONArray cats = new JSONArray();
        // Les films DIRECTS de ce dossier comptent quel que soit le niveau :
        // sinon une galerie à 5 niveaux perdait tous ses films.
        for (DlnaEntry k : kids) {
            if (!k.container && k.mediaUrl != null) movies.put(dlnaMovie(k));
            else if (k.container && depth < 6) cats.put(classifyDlnaDir(control, k, depth + 1, cache, budget));
        }
        node.put("movies", movies);
        node.put("children", cats);
        return node;
    }

    private void collectDlnaEpisodes(String control, String parentId, int depth, int parentSeason,
                                     JSONArray out, Set<Integer> seasons,
                                     Map<String, List<DlnaEntry>> cache, int[] budget) {
        if (depth > 6) return;
        for (DlnaEntry k : dlnaChildren(control, parentId, cache, budget)) {
            if (k.container) {
                int s = seasonFromName(k.title);
                collectDlnaEpisodes(control, k.id, depth + 1, s > 0 ? s : parentSeason,
                        out, seasons, cache, budget);
            } else if (k.mediaUrl != null) {
                Matcher m = EPISODE.matcher(k.title);
                int season = parentSeason, episode = 0;
                if (m.find()) {
                    String s = m.group(1) != null ? m.group(1) : m.group(3);
                    String e = m.group(2) != null ? m.group(2) : m.group(4);
                    try {
                        season = Integer.parseInt(s);
                        episode = Integer.parseInt(e);
                    } catch (Exception ignored) { }
                }
                if (season <= 0) season = 1;
                seasons.add(season);
                try {
                    JSONObject o = new JSONObject();
                    o.put("name", k.title);
                    o.put("path", k.mediaUrl);
                    o.put("season", season);
                    o.put("episode", episode);
                    out.put(o);
                } catch (Exception ignored) { }
            }
        }
    }

    // --- Classement (miroir de app/js/library.js) ---

    private List<DocumentFile> children(DocumentFile dir) {
        List<DocumentFile> out = new ArrayList<>();
        DocumentFile[] kids = dir.listFiles();
        if (kids == null) return out;
        for (DocumentFile k : kids) {
            if (k != null && !isHiddenName(k.getName())) out.add(k);
        }
        return out;
    }

    private JSONObject entry(DocumentFile f) throws Exception {
        JSONObject o = new JSONObject();
        o.put("name", f.getName());
        o.put("path", f.getUri().toString());
        return o;
    }

    private boolean isVideo(String name) {
        if (name == null) return false;
        int dot = name.lastIndexOf('.');
        if (dot <= 0) return false;
        String ext = name.substring(dot + 1).toLowerCase();
        // « .ts » est un flux MPEG-TS, mais « .d.ts » est une déclaration
        // TypeScript : ne pas la faire passer pour un film.
        if (ext.equals("ts") && name.toLowerCase().endsWith(".d.ts")) return false;
        return VIDEO_EXTS.contains(ext);
    }

    private JSONObject classifyDir(DocumentFile dir, int depth) throws Exception {
        List<DocumentFile> kids = children(dir);
        boolean isSeries = false;
        for (DocumentFile k : kids) {
            if (k.isDirectory() && SEASON_DIR.matcher(k.getName() == null ? "" : k.getName()).matches()) isSeries = true;
            if (k.isFile() && EPISODE.matcher(k.getName() == null ? "" : k.getName()).find()) isSeries = true;
        }
        if (isSeries) {
            JSONObject node = new JSONObject();
            node.put("kind", "series");
            node.put("name", dir.getName());
            node.put("path", dir.getUri().toString());
            JSONArray eps = new JSONArray();
            Set<Integer> seasons = new TreeSet<>();
            collectEpisodes(dir, 1, 0, eps, seasons);
            node.put("episodes", eps);
            JSONArray sn = new JSONArray();
            for (int s : seasons) sn.put(s);
            node.put("seasons", sn);
            return node;
        }
        JSONObject node = new JSONObject();
        node.put("kind", "category");
        node.put("name", dir.getName());
        node.put("path", dir.getUri().toString());
        JSONArray movies = new JSONArray();
        JSONArray cats = new JSONArray();
        if (depth <= 3) {
            for (DocumentFile k : kids) {
                if (k.isFile() && isVideo(k.getName())) movies.put(entry(k));
                else if (k.isDirectory()) cats.put(classifyDir(k, depth + 1));
            }
        }
        node.put("movies", movies);
        node.put("children", cats);
        return node;
    }

    private void collectEpisodes(DocumentFile dir, int depth, int parentSeason,
                                 JSONArray out, Set<Integer> seasons) throws Exception {
        if (depth > 4) return;
        for (DocumentFile k : children(dir)) {
            if (k.isDirectory()) {
                int season = seasonFromName(k.getName());
                collectEpisodes(k, depth + 1, season > 0 ? season : parentSeason, out, seasons);
            } else if (k.isFile() && isVideo(k.getName())) {
                Matcher m = EPISODE.matcher(k.getName());
                int season = parentSeason, episode = 0;
                if (m.find()) {
                    String s = m.group(1) != null ? m.group(1) : m.group(3);
                    String e = m.group(2) != null ? m.group(2) : m.group(4);
                    try { season = Integer.parseInt(s); episode = Integer.parseInt(e); } catch (Exception ignored) {}
                }
                if (season <= 0) season = 1;
                seasons.add(season);
                JSONObject o = entry(k);
                o.put("season", season);
                o.put("episode", episode);
                out.put(o);
            }
        }
    }

    private int seasonFromName(String name) {
        if (name == null) return 0;
        Matcher m = Pattern.compile("(?i)(?:saison|season|s)\\s*(\\d+)").matcher(name);
        if (m.find()) { try { return Integer.parseInt(m.group(1)); } catch (Exception ignored) {} }
        return 0;
    }

    // ==================================================================
    // Lecteur INTÉGRÉ (le nôtre) : la WebView ne sait lire ni content://
    // (=sélecteur de dossier) ni smb://. On sert donc le fichier sur
    // 127.0.0.1 avec support des requêtes Range (indispensable pour seek),
    // et le lecteur HTML de l'app lit cette URL. Aucun ExoPlayer.
    // ==================================================================

    private static final java.util.Map<String, String> MEDIA_ROUTES =
            new java.util.concurrent.ConcurrentHashMap<>();
    // Flux servis À FFMPEG (et pas au lecteur). Les fermer dans cancel() rend
    // la main à FFmpeg immédiatement, même quand une lecture SMB est bloquée :
    // mesuré 5 s d'attente sur un 4K du partage, 0,5 s sur un fichier local.
    private static final java.util.Set<String> FFMPEG_TOKENS =
            java.util.concurrent.ConcurrentHashMap.newKeySet();
    private static final java.util.Set<java.net.Socket> FFMPEG_SOCKETS =
            java.util.concurrent.ConcurrentHashMap.newKeySet();
    // Taille des vidéos DLNA : sans ce cache, chaque requête Range refaisait
    // un HEAD vers le serveur DLNA (seek très lent).
    private static final java.util.Map<String, Long> REMOTE_SIZES =
            new java.util.concurrent.ConcurrentHashMap<>();
    // Type MIME annoncé par le serveur DLNA : une URL opaque (sans .mp4)
    // servie en application/octet-stream ne serait pas lue par la WebView.
    private static final java.util.Map<String, String> REMOTE_TYPES =
            new java.util.concurrent.ConcurrentHashMap<>();
    private static volatile int MEDIA_PORT = 0;

    private synchronized int ensureMediaServer() throws Exception {
        if (MEDIA_PORT != 0) return MEDIA_PORT;
        java.net.ServerSocket ss = new java.net.ServerSocket(
                0, 24, java.net.InetAddress.getByName("127.0.0.1"));
        MEDIA_PORT = ss.getLocalPort();
        Thread loop = new Thread(() -> {
            while (true) {
                try {
                    final java.net.Socket s = ss.accept();
                    Thread worker = new Thread(() -> handleMediaSocket(s));
                    worker.setDaemon(true);
                    worker.start();
                } catch (Exception e) {
                    break;
                }
            }
        });
        loop.setDaemon(true);
        loop.start();
        return MEDIA_PORT;
    }

    /** URL locale d'un média : content://, chemin absolu, « hôte/partage »
     *  SMB ou URL HTTP d'un serveur DLNA (relayée avec les Range). */
    private String servePath(String path) throws Exception {
        int port = ensureMediaServer();
        String token = java.util.UUID.randomUUID().toString().replace("-", "");
        MEDIA_ROUTES.put(token, path);
        return "http://127.0.0.1:" + port + "/m/" + token;
    }

    /** Comme servePath, mais le flux est retenu pour être coupé par cancel(). */
    private String serveFfmpegPath(String path) throws Exception {
        String url = servePath(path);
        FFMPEG_TOKENS.add(url.substring(url.lastIndexOf('/') + 1));
        return url;
    }

    private boolean isSmbPath(String p) {
        if (p == null || p.isEmpty()) return false;
        // Une URL HTTP (vidéo DLNA) n'est pas un partage SMB : sans cette
        // exclusion, openMedia() tentait un accès SMB sur l'URL et rejetait
        // TOUTE lecture DLNA avec « identifiants SMB requis ».
        if (isHttpUrl(p)) return false;
        if (p.startsWith("/") || p.startsWith("content://") || p.startsWith("mediastore:")
                || p.startsWith(DLNA_PREFIX)) return false;
        if (p.startsWith("smb://")) return true;
        // Un chemin relatif « hôte/partage/... » est un chemin SMB, même si
        // l'hôte est un nom NetBIOS sans point (NAS, DESKTOP-...).
        return p.contains("/");
    }

    private boolean isHttpUrl(String p) {
        return p != null && (p.startsWith("http://") || p.startsWith("https://"));
    }

    private long sizeOf(String path) {
        try {
            if (isHttpUrl(path)) {
                Long cached = REMOTE_SIZES.get(path);
                if (cached != null && cached > 0) return cached;
                long len = remoteSize(path);
                if (len > 0) REMOTE_SIZES.put(path, len);
                return len;
            }
            if (path.startsWith("content://")) {
                DocumentFile df = DocumentFile.fromSingleUri(getContext(), Uri.parse(path));
                return df != null ? df.length() : 0;
            }
            if (isSmbPath(path)) {
                SmbFile cached = SMB_FILES.get(path);
                if (cached != null) return cached.length();
                return new SmbFile("smb://" + path, smbContext(smbHostOf(path))).length();
            }
            return new File(path).length();
        } catch (Exception e) {
            return 0;
        }
    }

    private InputStream openStream(String path) {
        try {
            if (path.startsWith("content://")) {
                return getContext().getContentResolver().openInputStream(Uri.parse(path));
            }
            if (isSmbPath(path)) {
                SmbFile cached = SMB_FILES.get(path);
                return new jcifs.smb.SmbFileInputStream(
                        cached != null ? cached
                                : new SmbFile("smb://" + path, smbContext(smbHostOf(path))));
            }
            return new java.io.FileInputStream(path);
        } catch (Exception e) {
            return null;
        }
    }

    private String mimeOf(String path) {
        if (isHttpUrl(path)) {
            String remote = REMOTE_TYPES.get(path);
            if (remote != null && !remote.isEmpty()) return remote;
        }
        // Un content:// n'a pas d'extension : sans le type du ContentResolver,
        // le proxy annonçait application/octet-stream et la WebView refusait
        // parfois de lire la vidéo du sélecteur SAF.
        if (path.startsWith("content://")) {
            try {
                String type = getContext().getContentResolver().getType(Uri.parse(path));
                if (type != null && (type.startsWith("video/") || type.startsWith("audio/"))) return type;
            } catch (Exception ignored) { }
        }
        String p = path.toLowerCase();
        if (p.contains("?")) p = p.substring(0, p.indexOf('?'));
        if (p.endsWith(".m4a")) return "audio/mp4";
        if (p.endsWith(".mp3")) return "audio/mpeg";
        if (p.endsWith(".mp4") || p.endsWith(".m4v")) return "video/mp4";
        if (p.endsWith(".webm")) return "video/webm";
        if (p.endsWith(".mkv")) return "video/x-matroska";
        if (p.endsWith(".mov")) return "video/quicktime";
        if (p.endsWith(".ts") || p.endsWith(".m2ts") || p.endsWith(".mts")) return "video/mp2t";
        if (p.endsWith(".avi")) return "video/x-msvideo";
        if (p.endsWith(".wmv")) return "video/x-ms-wmv";
        if (p.endsWith(".asf")) return "video/x-ms-asf";
        if (p.endsWith(".flv")) return "video/x-flv";
        if (p.endsWith(".3gp")) return "video/3gpp";
        if (p.endsWith(".3g2")) return "video/3gpp2";
        if (p.endsWith(".mpg") || p.endsWith(".mpeg") || p.endsWith(".mpe") || p.endsWith(".vob")) return "video/mpeg";
        if (p.endsWith(".ogv")) return "video/ogg";
        if (p.endsWith(".rm") || p.endsWith(".rmvb")) return "application/vnd.rn-realmedia";
        if (p.endsWith(".vtt")) return "text/vtt";
        return "application/octet-stream";
    }

    /** Taille d'une vidéo DLNA : HEAD, puis GET Range 0-0 si HEAD est refusé. */
    private long remoteSize(String url) {
        HttpURLConnection conn = null;
        try {
            conn = (HttpURLConnection) new URL(url).openConnection();
            conn.setConnectTimeout(2500);
            conn.setReadTimeout(5000);
            conn.setInstanceFollowRedirects(true);
            conn.setRequestProperty("User-Agent", "Fileify/1.0");
            conn.setRequestMethod("HEAD");
            rememberRemoteType(url, conn.getContentType());
            long len = conn.getContentLengthLong();
            if (len > 0) return len;
        } catch (Exception ignored) {
        } finally {
            if (conn != null) conn.disconnect();
        }
        conn = null;
        try {
            conn = (HttpURLConnection) new URL(url).openConnection();
            conn.setConnectTimeout(2500);
            conn.setReadTimeout(5000);
            conn.setInstanceFollowRedirects(true);
            conn.setRequestProperty("User-Agent", "Fileify/1.0");
            conn.setRequestProperty("Range", "bytes=0-0");
            int code = conn.getResponseCode();
            if (code == 200 || code == 206) {
                rememberRemoteType(url, conn.getContentType());
                String contentRange = conn.getHeaderField("Content-Range");
                if (contentRange != null && contentRange.contains("/")) {
                    long total = parseLong(contentRange.substring(contentRange.lastIndexOf('/') + 1), 0);
                    if (total > 0) return total;
                }
                long len = conn.getContentLengthLong();
                if (len > 0) return len;
            }
        } catch (Exception ignored) {
        } finally {
            if (conn != null) conn.disconnect();
        }
        return 0;
    }

    private void rememberRemoteType(String url, String type) {
        if (type == null) return;
        String t = type.trim().toLowerCase(Locale.US);
        int semicolon = t.indexOf(';');
        if (semicolon >= 0) t = t.substring(0, semicolon).trim();
        if (t.startsWith("video/") || t.startsWith("audio/")) REMOTE_TYPES.put(url, t);
    }

    /** Relaie une plage d'une vidéo DLNA : le serveur DLNA ne renvoie pas
     *  de CORS, la WebView ne peut donc pas le lire directement. */
    private void streamRemote(java.io.OutputStream out, String url,
                              long start, long end) throws Exception {
        HttpURLConnection conn = (HttpURLConnection) new URL(url).openConnection();
        conn.setConnectTimeout(4000);
        conn.setReadTimeout(25000);
        conn.setInstanceFollowRedirects(true);
        conn.setRequestProperty("User-Agent", "Fileify/1.0");
        conn.setRequestProperty("Accept", "*/*");
        conn.setRequestProperty("Range", "bytes=" + start + "-" + end);
        // En-têtes DLNA standards : certains serveurs refusent le flux sinon.
        conn.setRequestProperty("transferMode.dlna.org", "Streaming");
        conn.setRequestProperty("getcontentFeatures.dlna.org", "1");
        try {
            int code = conn.getResponseCode();
            if (code != 200 && code != 206) return;
            InputStream in = conn.getInputStream();
            try {
                // Serveur qui ignore Range : on saute nous-mêmes les octets.
                if (code == 200 && start > 0) skipFully(in, start);
                byte[] buf = new byte[65536];
                long remaining = end - start + 1;
                while (remaining > 0) {
                    int n = in.read(buf, 0, (int) Math.min(buf.length, remaining));
                    if (n < 0) break;
                    out.write(buf, 0, n);
                    remaining -= n;
                }
                out.flush();
            } finally {
                try { in.close(); } catch (Exception ignored) { }
            }
        } finally {
            conn.disconnect();
        }
    }

    /** Sert une plage SMB. Chaque connexion HTTP emprunte son propre
     *  descripteur persistant : la WebView et le lecteur audio natif lisent
     *  le même fichier en parallèle sans s'attendre mutuellement. */
    private void serveSmbRange(java.io.OutputStream out, String path, long start, long len)
            throws Exception {
        jcifs.smb.SmbRandomAccessFile raf = null;
        byte[] buf = new byte[1048576];
        long pos = start;
        long remaining = len;
        try {
            raf = acquireSmbReader(path);
            while (remaining > 0) {
                int want = (int) Math.min(buf.length, remaining);
                raf.seek(pos);
                int n = raf.read(buf, 0, want);
                if (n <= 0) break;
                out.write(buf, 0, n);
                pos += n;
                remaining -= n;
            }
            out.flush();
        } catch (Exception e) {
            if (raf != null) {
                try { raf.close(); } catch (Exception ignored) { }
                raf = null;
            }
            throw e;
        } finally {
            releaseSmbReader(path, raf);
        }
    }

    private jcifs.smb.SmbRandomAccessFile acquireSmbReader(String path) throws Exception {
        java.util.concurrent.ConcurrentLinkedDeque<jcifs.smb.SmbRandomAccessFile> q =
                SMB_POOL.computeIfAbsent(path,
                        k -> new java.util.concurrent.ConcurrentLinkedDeque<>());
        jcifs.smb.SmbRandomAccessFile raf = q.pollFirst();
        if (raf != null) {
            SMB_READER_USE.put(path, System.currentTimeMillis());
            return raf;
        }
        if (SMB_POOL.size() > 16) {
            for (java.util.concurrent.ConcurrentLinkedDeque<jcifs.smb.SmbRandomAccessFile> other
                    : SMB_POOL.values()) {
                for (jcifs.smb.SmbRandomAccessFile r : other) {
                    try { r.close(); } catch (Exception ignored) { }
                }
                other.clear();
            }
        }
        SmbFile file = SMB_FILES.get(path);
        if (file == null) {
            file = new SmbFile("smb://" + path, smbContext(smbHostOf(path)));
            if (SMB_FILES.size() < 8000) SMB_FILES.put(path, file);
        }
        SMB_READER_USE.put(path, System.currentTimeMillis());
        return new jcifs.smb.SmbRandomAccessFile(file, "r");
    }

    private void releaseSmbReader(String path, jcifs.smb.SmbRandomAccessFile raf) {
        if (raf == null) return;
        java.util.concurrent.ConcurrentLinkedDeque<jcifs.smb.SmbRandomAccessFile> q =
                SMB_POOL.get(path);
        if (q != null && q.size() < SMB_POOL_MAX) {
            SMB_READER_USE.put(path, System.currentTimeMillis());
            q.addFirst(raf);
            return;
        }
        try { raf.close(); } catch (Exception ignored) { }
    }

    private String readHttpLine(InputStream in) throws Exception {
        StringBuilder sb = new StringBuilder();
        int c = -1;
        while ((c = in.read()) != -1) {
            if (c == '\n') return sb.toString();
            if (c != '\r') sb.append((char) c);
            if (sb.length() > 8192) break;
        }
        return c == -1 && sb.length() == 0 ? null : sb.toString();
    }

    private void skipFully(InputStream in, long n) throws Exception {
        byte[] tmp = new byte[16384];
        while (n > 0) {
            long skipped = in.skip(n);
            if (skipped > 0) { n -= skipped; continue; }
            int r = in.read(tmp, 0, (int) Math.min(tmp.length, n));
            if (r < 0) return;
            n -= r;
        }
    }

    private void writeHttpStatus(java.io.OutputStream out, String status) {
        try {
            out.write(("HTTP/1.1 " + status + "\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                    .getBytes(java.nio.charset.StandardCharsets.UTF_8));
            out.flush();
        } catch (Exception ignored) { }
    }

    private void handleMediaSocket(java.net.Socket socket) {
        try (java.net.Socket s = socket) {
            // Sans TCP_NODELAY, chaque écriture partielle attend un ACK : un
            // 4K perdait l'essentiel de son débit en micro-pauses.
            try { s.setTcpNoDelay(true); } catch (Exception ignored) { }
            InputStream in = new java.io.BufferedInputStream(s.getInputStream());
            String requestLine = readHttpLine(in);
            if (requestLine == null) return;
            String[] parts = requestLine.split(" ");
            if (parts.length < 2) return;
            String method = parts[0];
            String target = parts[1];
            long rangeStart = -1, rangeEnd = -1;
            String line;
            while ((line = readHttpLine(in)) != null && !line.isEmpty()) {
                if (line.toLowerCase().startsWith("range:")) {
                    Matcher m = Pattern.compile("bytes=(\\d*)-(\\d*)").matcher(line);
                    if (m.find()) {
                        if (!m.group(1).isEmpty()) rangeStart = Long.parseLong(m.group(1));
                        if (!m.group(2).isEmpty()) rangeEnd = Long.parseLong(m.group(2));
                    }
                }
            }
            String token = target.startsWith("/m/") ? target.substring(3) : "";
            int qm = token.indexOf('?');
            if (qm >= 0) token = token.substring(0, qm);
            String path = MEDIA_ROUTES.get(token);
            if (path == null) { writeHttpStatus(s.getOutputStream(), "404 Not Found"); return; }
            if (FFMPEG_TOKENS.contains(token)) FFMPEG_SOCKETS.add(s);
            long total = sizeOf(path);
            if (total <= 0) { writeHttpStatus(s.getOutputStream(), "404 Not Found"); return; }
            long start, end;
            if (rangeStart < 0 && rangeEnd >= 0) {
                // « bytes=-N » : les N derniers octets. Rare, mais valide — et
                // mal interprété, il renvoyait le début du fichier.
                start = Math.max(0, total - rangeEnd);
                end = total - 1;
            } else {
                start = Math.max(0, rangeStart);
                // rangeEnd == 0 est une plage valide (« bytes=0-0 ») : la
                // traiter comme « jusqu'à la fin » servait tout le film.
                end = rangeEnd >= 0 ? Math.min(rangeEnd, total - 1) : total - 1;
            }
            if (start > end || start >= total) { writeHttpStatus(s.getOutputStream(), "416 Range Not Satisfiable"); return; }
            long len = end - start + 1;
            // « bytes=-N » est aussi une requête Range : y répondre 200 sans
            // Content-Range faisait croire au lecteur que le fichier entier
            // faisait N octets (le moov en fin de MP4 n'était plus trouvé).
            boolean ranged = rangeStart >= 0 || rangeEnd >= 0;
            java.io.OutputStream out = s.getOutputStream();
            StringBuilder h = new StringBuilder();
            h.append(ranged ? "HTTP/1.1 206 Partial Content\r\n" : "HTTP/1.1 200 OK\r\n");
            h.append("Content-Type: ").append(mimeOf(path)).append("\r\n");
            h.append("Accept-Ranges: bytes\r\n");
            h.append("Content-Length: ").append(len).append("\r\n");
            if (ranged) {
                h.append("Content-Range: bytes ").append(start).append('-')
                        .append(end).append('/').append(total).append("\r\n");
            }
            // La balise <video crossorigin="anonymous"> exige CORS.
            h.append("Access-Control-Allow-Origin: *\r\n");
            h.append("Connection: close\r\n\r\n");
            out.write(h.toString().getBytes(java.nio.charset.StandardCharsets.UTF_8));
            if ("HEAD".equals(method)) { out.flush(); return; }
            if (isHttpUrl(path)) {
                streamRemote(out, path, start, end);
                return;
            }
            if (isSmbPath(path)) {
                serveSmbRange(out, path, start, len);
                return;
            }
            InputStream data = openStream(path);
            if (data == null) return;
            try {
                skipFully(data, start);
                // 1 Mo : sur SMB, des lectures de 64 Ko coûtaient ~60 ms chacune
                // (~1 Mo/s). Un gros tampon réduit les allers-retours et laisse
                // le flux 4K respirer, sans verrou partagé entre requêtes.
                java.io.OutputStream buffered = new java.io.BufferedOutputStream(out, 1048576);
                byte[] buf = new byte[1048576];
                long remaining = len;
                while (remaining > 0) {
                    int n = data.read(buf, 0, (int) Math.min(buf.length, remaining));
                    if (n < 0) break;
                    buffered.write(buf, 0, n);
                    remaining -= n;
                }
                buffered.flush();
            } finally {
                try { data.close(); } catch (Exception ignored) { }
            }
        } catch (Exception e) {
            android.util.Log.w("FileifyMedia", "proxy : " + e);
        } finally {
            FFMPEG_SOCKETS.remove(socket);
        }
    }

    /** Entrée ffmpeg : un content:// n'est pas lisible par ffmpeg, on passe
     *  par l'URL locale (déjà servie à la WebView). */
    private String inputForFfmpeg(String path) {
        try {
            if (path != null && (path.startsWith("content://") || isSmbPath(path))) {
                return serveFfmpegPath(path);
            }
        } catch (Exception ignored) { }
        return path;
    }

    /**
     * Ouvre un média dans le LECTEUR DE L'APP : renvoie l'URL locale à donner
     * à <video> et les pistes réellement présentes dans le fichier.
     */
    @PluginMethod
    public void openMedia(PluginCall call) {
        final String path = call.getString("path");
        if (path == null) { call.reject("path manquant"); return; }
        new Thread(() -> {
            try {
                // Un chemin SMB dont la taille est nulle = accès refusé
                // (identifiants) : message clair au lieu de « format
                // illisible » dans le lecteur.
                if (isSmbPath(path)) {
                    if (sizeOf(path) <= 0) {
                        call.reject("Identifiants SMB requis. Vérifiez l'utilisateur, le domaine, le mot de passe et l'accès au dossier.", "SMB_AUTH");
                        return;
                    }
                    // Les ACL Windows peuvent autoriser les métadonnées
                    // (taille) mais refuser la lecture du fichier : on teste
                    // un octet avant de lancer le lecteur.
                    InputStream probe = openStream(path);
                    boolean readable = false;
                    if (probe != null) {
                        try { readable = probe.read() >= 0; }
                        catch (Exception ignored) { }
                        finally { try { probe.close(); } catch (Exception ignored) { } }
                    }
                    if (!readable) {
                        call.reject("Identifiants SMB requis. Vérifiez l'utilisateur, le domaine, le mot de passe et l'accès au dossier.", "SMB_AUTH");
                        return;
                    }
                }
                String url = servePath(path);
                JSArray audio = new JSArray();
                JSArray subtitles = new JSArray();
                try {
                    MediaInformationSession probe = FFprobeKit.getMediaInformation(url);
                    MediaInformation info = probe != null ? probe.getMediaInformation() : null;
                    List<StreamInformation> streams = info != null ? info.getStreams() : null;
                    if (streams != null) {
                        int a = 0, sub = 0;
                        for (StreamInformation st : streams) {
                            if ("audio".equals(st.getType())) {
                                JSObject o = new JSObject();
                                JSONObject props = null;
                                try { props = st.getAllProperties(); } catch (Exception ignored) { }
                                String codec = st.getCodec();
                                boolean isDefault = false;
                                try {
                                    JSONObject disp = props != null ? props.optJSONObject("disposition") : null;
                                    isDefault = disp != null && disp.optInt("default", 0) == 1;
                                } catch (Exception ignored) { }
                                o.put("index", st.getIndex());
                                o.put("audioIndex", a);
                                o.put("label", streamLabel(st, "Piste audio " + (a + 1)));
                                // Le codec brut sert aux décisions (la WebView ne
                                // décode pas AC3/DTS) sans alourdir le libellé.
                                o.put("codec", codec == null ? "" : codec);
                                o.put("channels", props != null ? props.optInt("channels", 0) : 0);
                                JSONObject tags = props != null ? props.optJSONObject("tags") : null;
                                String language = tags != null ? tags.optString("language", "") : "";
                                if (language.isEmpty() && props != null) {
                                    language = props.optString("language", "");
                                }
                                o.put("language", language);
                                o.put("isDefault", isDefault);
                                audio.put(o);
                                a++;
                            } else if ("subtitle".equals(st.getType())) {
                                JSObject o = new JSObject();
                                o.put("index", st.getIndex());
                                o.put("subIndex", sub);
                                o.put("label", streamLabel(st, "Sous-titres " + (sub + 1)));
                                subtitles.put(o);
                                sub++;
                            }
                        }
                    }
                } catch (Exception ignored) { }
                JSObject tracks = new JSObject();
                tracks.put("audio", audio);
                tracks.put("subtitles", subtitles);
                JSObject out = new JSObject();
                out.put("url", url);
                out.put("tracks", tracks);
                call.resolve(out);
            } catch (Exception e) {
                call.reject("Lecture impossible : " + e.getMessage());
            }
        }).start();
    }

    /** Libellé lisible d'une piste : « Français (5.1) », « Anglais (7.1 Atmos) ». */
    private String streamLabel(StreamInformation st, String fallback) {
        StringBuilder b = new StringBuilder();
        try {
            JSONObject props = st.getAllProperties();
            // ffprobe range la langue et le titre dans « tags » ; certaines
            // versions les remontent aussi à plat. On lit les deux.
            JSONObject tags = props != null ? props.optJSONObject("tags") : null;
            String lang = tags != null ? tags.optString("language", "") : "";
            if (lang.isEmpty() && props != null) lang = props.optString("language", "");
            int channels = props != null ? props.optInt("channels", 0) : 0;
            String codec = st.getCodec();
            String longName = props != null ? props.optString("codec_long_name", "") : "";
            String title = tags != null ? tags.optString("title", "") : "";
            if (title.isEmpty() && props != null) title = props.optString("title", "");
            String all = ((codec == null ? "" : codec) + " " + longName + " " + title).toLowerCase(Locale.US);
            boolean atmos = all.contains("atmos");
            String name = languageName(lang);
            b.append(name.isEmpty() ? fallback : name);
            if (channels > 0) {
                b.append(" (").append(channelLabel(channels));
                if (atmos) b.append(" Atmos");
                b.append(')');
            } else if (atmos) {
                b.append(" (Atmos)");
            }
        } catch (Exception ignored) { }
        return b.length() > 0 ? b.toString() : fallback;
    }

    /** Nom français d'un code langue ISO 639 (2 ou 3 lettres). */
    private static String languageName(String code) {
        if (code == null) return "";
        String c = code.trim().toLowerCase(Locale.US);
        if (c.isEmpty() || "und".equals(c) || "unk".equals(c)) return "";
        switch (c) {
            case "fr": case "fra": case "fre": return "Français";
            case "en": case "eng": return "Anglais";
            case "de": case "deu": case "ger": return "Allemand";
            case "es": case "spa": return "Espagnol";
            case "it": case "ita": return "Italien";
            case "pt": case "por": return "Portugais";
            case "nl": case "nld": case "dut": return "Néerlandais";
            case "ja": case "jpn": return "Japonais";
            case "ko": case "kor": return "Coréen";
            case "zh": case "zho": case "chi": return "Chinois";
            case "ru": case "rus": return "Russe";
            case "ar": case "ara": return "Arabe";
            case "hi": case "hin": return "Hindi";
            case "sv": case "swe": return "Suédois";
            case "no": case "nor": return "Norvégien";
            case "da": case "dan": return "Danois";
            case "fi": case "fin": return "Finnois";
            case "pl": case "pol": return "Polonais";
            case "tr": case "tur": return "Turc";
            case "cs": case "ces": case "cze": return "Tchèque";
            case "hu": case "hun": return "Hongrois";
            case "el": case "ell": case "gre": return "Grec";
            case "he": case "heb": return "Hébreu";
            case "th": case "tha": return "Thaï";
            case "vi": case "vie": return "Vietnamien";
            case "uk": case "ukr": return "Ukrainien";
            case "ro": case "ron": case "rum": return "Roumain";
            case "ca": case "cat": return "Catalan";
            case "mul": return "Multilingue";
            default: return c.toUpperCase(Locale.US);
        }
    }

    /** « 2.0 », « 5.1 », « 7.1 »… à partir du nombre de canaux. */
    private static String channelLabel(int n) {
        switch (n) {
            case 1: return "1.0";
            case 2: return "2.0";
            case 3: return "2.1";
            case 4: return "4.0";
            case 5: return "5.0";
            case 6: return "5.1";
            case 7: return "6.1";
            case 8: return "7.1";
            default: return n + " canaux";
        }
    }

    /**
     * Change de piste audio sans quitter le lecteur : remux vidéo intacte
     * (-c:v copy), audio copié ou ré-encodé en AAC stéréo si le codec
     * d'origine (DTS/TrueHD…) n'est pas décodable par la WebView.
     * Le résultat est mis en cache 30 jours par (fichier source, piste, codec).
     */
    @PluginMethod
    public void remuxAudio(PluginCall call) {
        final String path = call.getString("path");
        final int audioIndex = call.getInt("audioIndex", 0);
        final boolean reencode = Boolean.TRUE.equals(call.getBoolean("reencode", false));
        if (path == null) { call.reject("path manquant"); return; }
        new Thread(() -> {
            try {
                cancelRequested.set(false);
                final String cacheName = audioCacheName(path, audioIndex, reencode, false, 2);

                // Déjà converti récemment (TV ou .temp du serveur) : aucun
                // octet à relire, retour immédiat.
                CacheEntry hit = cacheLookup(cacheName);
                if (cacheFresh(hit, AUDIO_CACHE_TTL_MS)) {
                    totalMs.set(1);
                    lastTimeMs.set(1);
                    JSObject out = new JSObject();
                    out.put("url", servePath(hit.path));
                    out.put("cached", true);
                    call.resolve(out);
                    return;
                }
                final File cached = new File(audioCacheDir(), cacheName);
                if (cached.exists()) cached.delete();

                final String input = inputForFfmpeg(path);
                final File part = new File(cached.getAbsolutePath() + "." + System.nanoTime() + ".part");
                prepareProgress(input);

                // -c:v copy : vidéo intacte. En copie audio, on muxe en MKV :
                // le MP4 n'accepte pas toujours DTS/TrueHD, alors que le MKV
                // conserve la piste d'origine sans la convertir en stéréo.
                String cmd = "-y -i " + q(input)
                        + " -map 0:v:0 -map 0:a:" + audioIndex
                        + " -c:v copy "
                        + (reencode ? "-c:a aac -ac 2 -b:a 160k" : "-c:a copy")
                        + " -threads 0 -f " + (reencode ? "mp4" : "matroska")
                        + " " + q(part.getAbsolutePath());

                FFmpegSession session = FFmpegKit.executeAsync(cmd,
                        completedSession -> {
                            sessionId.set(-1);
                            ReturnCode rc = completedSession.getReturnCode();
                            if (!ReturnCode.isSuccess(rc)) {
                                part.delete();
                                call.reject("Piste audio non convertie" + ffmpegDetail(completedSession));
                                return;
                            }
                            try {
                                if (!part.renameTo(cached)) {
                                    // Une autre conversion a pu créer le cache entre-temps.
                                    if (!cached.isFile() || cached.length() <= 0) {
                                        part.delete();
                                        call.reject("Cache audio inaccessible");
                                        return;
                                    }
                                    part.delete();
                                }
                                // Changement de piste demandé par le lecteur :
                                // reste local, la lecture doit démarrer tout de suite.
                                String published = publishCache(cached, cacheName, false);
                                JSObject out = new JSObject();
                                out.put("url", servePath(published));
                                out.put("cached", false);
                                call.resolve(out);
                            } catch (Exception e) {
                                part.delete();
                                call.reject("Cache audio inaccessible : " + e.getMessage());
                            }
                        },
                        log -> {
                    // « -c copy » ne décode aucune image : les statistiques de
                    // session restent bloquées près de 0 et la barre d'un
                    // remux complet ne bougeait jamais. Les lignes « time= »
                    // de FFmpeg avancent dans tous les modes.
                    String line = log != null && log.getMessage() != null ? log.getMessage() : "";
                    java.util.regex.Matcher t = FFMPEG_TIME.matcher(line);
                    if (t.find()) {
                        long ms = (Long.parseLong(t.group(1)) * 3600L
                                + Long.parseLong(t.group(2)) * 60L) * 1000L
                                + Math.round(Double.parseDouble(t.group(3)) * 1000);
                        if (ms > lastTimeMs.get()) lastTimeMs.set(ms);
                    }
                },
                        statistics -> {
                            if (statistics != null) lastTimeMs.set((long) statistics.getTime());
                        });
                sessionId.set(session.getSessionId());
            } catch (Exception e) {
                call.reject("Changement de piste impossible : " + e.getMessage());
            }
        }).start();
    }

    /**
     * Extrait UNIQUEMENT une piste audio, sans copier ni réencoder la vidéo.
     * Le fichier M4A/AAC obtenu est petit (environ 100 Mo pour 2 h) et se lit
     * dans une balise <audio> synchronisée avec la vidéo. C'est beaucoup plus
     * rapide et léger que l'ancien remux qui dupliquait tout le film.
     */
    /**
     * Extraction audio MATÉRIELLE : MediaExtractor lit la piste demandée, le
     * décodeur du SoC la décode (Dolby/DTS quand la TV les gère) et l'encodeur
     * AAC la réencode, sans passer par FFmpeg.
     *
     * C'est le chemin à privilégier sur une TV : 10 à 50× plus rapide que le
     * décodage logiciel de FFmpeg, et indépendant du binaire natif de l'APK
     * (dont le démarrage peut échouer sur certains appareils). Si le SoC n'a
     * pas le décodeur (DTS absent, 8 canaux…), on renvoie false et l'appelant
     * repasse par FFmpeg.
     *
     * @return true si le fichier .part contient une piste AAC exploitable.
     */
    private boolean extractAudioWithCodec(String input, int audioIndex, File part, long durationMs,
                                          int targetChannels) {
        MediaExtractor extractor = null;
        MediaCodec decoder = null, encoder = null;
        MediaMuxer muxer = null;
        boolean muxStarted = false;
        try {
            extractor = new MediaExtractor();
            if (isHttpUrl(input)) {
                extractor.setDataSource(input, new java.util.HashMap<String, String>());
            } else {
                extractor.setDataSource(input);
            }
            int track = -1, seen = 0;
            for (int i = 0; i < extractor.getTrackCount(); i++) {
                MediaFormat f = extractor.getTrackFormat(i);
                String m = f.getString(MediaFormat.KEY_MIME);
                if (m == null || !m.startsWith("audio/")) continue;
                if (seen++ == audioIndex) { track = i; break; }
            }
            if (track < 0) return false;
            MediaFormat source = extractor.getTrackFormat(track);
            String mime = source.getString(MediaFormat.KEY_MIME);
            // (Pas de contrôle sur le format de la piste : pour l'AC3, MediaExtractor
            // annonce 2 canaux alors que le décodeur en sort 6. Le nombre réel
            // n'est connu qu'à INFO_OUTPUT_FORMAT_CHANGED, plus bas.)
            extractor.selectTrack(track);

            decoder = MediaCodec.createDecoderByType(mime);
            decoder.configure(source, null, null, 0);
            decoder.start();

            MediaCodec.BufferInfo info = new MediaCodec.BufferInfo();
            boolean inputDone = false, encoderDone = false, encoderEos = false;
            long lastPts = 0;
            int idle = 0;
            final int TIMEOUT = 10000;
            while (!encoderDone) {
                if (cancelRequested.get()) return false;
                if (!inputDone) {
                    int inI = decoder.dequeueInputBuffer(TIMEOUT);
                    if (inI >= 0) {
                        ByteBuffer buf = decoder.getInputBuffer(inI);
                        int size = buf == null ? -1 : extractor.readSampleData(buf, 0);
                        if (size < 0) {
                            decoder.queueInputBuffer(inI, 0, 0, lastPts,
                                    MediaCodec.BUFFER_FLAG_END_OF_STREAM);
                            inputDone = true;
                        } else {
                            long pts = extractor.getSampleTime();
                            decoder.queueInputBuffer(inI, 0, size, pts, 0);
                            extractor.advance();
                            lastPts = pts;
                            if (durationMs > 0) {
                                long ms = Math.min(durationMs, Math.max(0, pts / 1000));
                                if (ms > lastTimeMs.get()) lastTimeMs.set(ms);
                            }
                        }
                    }
                }
                int outI = decoder.dequeueOutputBuffer(info, TIMEOUT);
                boolean progressed = outI >= 0;
                if (outI == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                    progressed = true;
                    MediaFormat of = decoder.getOutputFormat();
                    int rate = of.getInteger(MediaFormat.KEY_SAMPLE_RATE);
                    int chans = of.getInteger(MediaFormat.KEY_CHANNEL_COUNT);
                    // AAC LC plafonne à 6 canaux : un 7.1 exigerait un downmix
                    // que FFmpeg fait déjà très bien.
                    if (rate <= 0 || chans <= 0 || chans > 6) return false;
                    if (targetChannels > 0 && chans != targetChannels) return false;
                    int bitrate = chans >= 6 ? 384000 : (chans >= 3 ? 256000 : 192000);
                    MediaFormat ef = MediaFormat.createAudioFormat("audio/mp4a-latm", rate, chans);
                    ef.setInteger(MediaFormat.KEY_AAC_PROFILE,
                            android.media.MediaCodecInfo.CodecProfileLevel.AACObjectLC);
                    ef.setInteger(MediaFormat.KEY_BIT_RATE, bitrate);
                    ef.setInteger(MediaFormat.KEY_MAX_INPUT_SIZE, 65536);
                    encoder = MediaCodec.createEncoderByType("audio/mp4a-latm");
                    encoder.configure(ef, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE);
                    encoder.start();
                } else if (outI >= 0) {
                    ByteBuffer ob = decoder.getOutputBuffer(outI);
                    boolean eos = (info.flags & MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0;
                    if (encoder != null && info.size > 0
                            && (info.flags & MediaCodec.BUFFER_FLAG_CODEC_CONFIG) == 0) {
                        int ei = encoder.dequeueInputBuffer(TIMEOUT);
                        if (ei >= 0) {
                            ByteBuffer eb = encoder.getInputBuffer(ei);
                            if (eb != null && ob != null) {
                                ob.position(info.offset);
                                ob.limit(info.offset + info.size);
                                eb.clear();
                                eb.put(ob);
                                encoder.queueInputBuffer(ei, 0, info.size, info.presentationTimeUs, 0);
                            } else {
                                encoder.queueInputBuffer(ei, 0, 0, info.presentationTimeUs, 0);
                            }
                        }
                    }
                    decoder.releaseOutputBuffer(outI, false);
                    if (eos && encoder != null && !encoderEos) {
                        int ei = encoder.dequeueInputBuffer(TIMEOUT);
                        if (ei >= 0) {
                            encoder.queueInputBuffer(ei, 0, 0, lastPts,
                                    MediaCodec.BUFFER_FLAG_END_OF_STREAM);
                            encoderEos = true;
                        }
                    }
                }
                if (encoder != null) {
                    while (true) {
                        MediaCodec.BufferInfo bi = new MediaCodec.BufferInfo();
                        int idx = encoder.dequeueOutputBuffer(bi, 0);
                        if (idx == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                            progressed = true;
                            if (muxer == null) {
                                muxer = new MediaMuxer(part.getAbsolutePath(),
                                        MediaMuxer.OutputFormat.MUXER_OUTPUT_MPEG_4);
                                muxer.addTrack(encoder.getOutputFormat());
                                muxer.start();
                                muxStarted = true;
                            }
                        } else if (idx >= 0) {
                            progressed = true;
                            ByteBuffer eb = encoder.getOutputBuffer(idx);
                            if ((bi.flags & MediaCodec.BUFFER_FLAG_CODEC_CONFIG) != 0) bi.size = 0;
                            if (bi.size > 0 && eb != null && muxStarted) {
                                eb.position(bi.offset);
                                eb.limit(bi.offset + bi.size);
                                muxer.writeSampleData(0, eb, bi);
                            }
                            boolean done = (bi.flags & MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0;
                            encoder.releaseOutputBuffer(idx, false);
                            if (done) { encoderDone = true; break; }
                        } else break;
                    }
                }
                // Aucun progrès pendant 200 tours (2 s) : décodeur muet, on
                // laisse FFmpeg prendre le relais au lieu de tourner à vide.
                idle = progressed ? 0 : idle + 1;
                if (idle > 200) return false;
            }
            return muxStarted && part.isFile() && part.length() > 0;
        } catch (Throwable t) {
            return false;
        } finally {
            try { if (muxer != null) { if (muxStarted) muxer.stop(); muxer.release(); } } catch (Exception ignored) { }
            try { if (encoder != null) { encoder.stop(); encoder.release(); } } catch (Exception ignored) { }
            try { if (decoder != null) { decoder.stop(); decoder.release(); } } catch (Exception ignored) { }
            try { if (extractor != null) extractor.release(); } catch (Exception ignored) { }
        }
    }

    /** Range le .part à sa place finale et répond au JS. */
    private void finishExtractedAudio(PluginCall call, File part, File cached,
                                      String cacheName, boolean background, String engine) {
        try {
            if (!part.renameTo(cached)) {
                if (!cached.isFile() || cached.length() <= 0) {
                    part.delete();
                    call.reject("Cache audio inaccessible");
                    return;
                }
                part.delete();
            }
            long total = totalMs.get();
            if (total > 0) lastTimeMs.set(total);
            String published = publishCache(cached, cacheName, background);
            JSObject out = new JSObject();
            out.put("url", servePath(published));
            out.put("cached", false);
            // Moteur réellement utilisé (diagnostic : « codec » = matériel).
            out.put("engine", engine);
            call.resolve(out);
        } catch (Exception e) {
            part.delete();
            call.reject("Cache audio inaccessible : " + e.getMessage());
        }
    }

    /**
     * Extrait UN SEGMENT audio en AAC (début + durée) : permet de commencer
     * le film après 1–2 minutes de conversion, puis de préparer la suite par
     * blocs pendant la lecture au lieu d'attendre la piste entière.
     */
    @PluginMethod
    public void extractAudioSegment(PluginCall call) {
        final String path = call.getString("path");
        final int audioIndex = Math.max(0, call.getInt("audioIndex", 0));
        final long startMs = Math.max(0L, call.getLong("startMs", 0L));
        final long durationMs = Math.max(1000L, call.getLong("durationMs", 120000L));
        int requested = call.getInt("channels", 2);
        final int channels = requested <= 0 ? 2 : Math.max(2, Math.min(6, requested));
        if (path == null) { call.reject("path manquant"); return; }
        new Thread(() -> {
            try { android.os.Process.setThreadPriority(
                    android.os.Process.THREAD_PRIORITY_LESS_FAVORABLE); } catch (Throwable ignored) { }
            try {
                cancelRequested.set(false);
                final String cacheName = segmentCacheName(path, audioIndex, startMs, durationMs, channels);
                CacheEntry hit = cacheLookup(cacheName);
                if (cacheFresh(hit, AUDIO_CACHE_TTL_MS)) {
                    totalMs.set(1);
                    lastTimeMs.set(1);
                    JSObject out = new JSObject();
                    out.put("url", servePath(hit.path));
                    out.put("cached", true);
                    call.resolve(out);
                    return;
                }
                final File cached = new File(audioCacheDir(), cacheName);
                if (cached.exists()) cached.delete();
                final String input = inputForFfmpeg(path);
                final File part = new File(cached.getAbsolutePath() + "." + System.nanoTime() + ".part");
                totalMs.set(durationMs);
                lastTimeMs.set(0);
                // -ss AVANT -i : saut rapide dans le conteneur, sans relire
                // tout le 4K depuis le début. -t borne le bloc demandé.
                String cmd = "-y -ss " + String.format(Locale.US, "%.3f", startMs / 1000.0)
                        + " -i " + q(input)
                        + " -map 0:a:" + audioIndex
                        + " -t " + String.format(Locale.US, "%.3f", durationMs / 1000.0)
                        + " -map_chapters -1"
                        + " -vn -sn -dn -c:a aac"
                        + (channels >= 2 ? " -ac " + channels : "")
                        + " -ar 48000 -b:a " + (channels >= 6 ? "320k" : "192k")
                        + " -avoid_negative_ts make_zero -threads 0 -f mp4 "
                        + q(part.getAbsolutePath());
                FFmpegSession session = FFmpegKit.executeAsync(cmd,
                        completedSession -> {
                            sessionId.set(-1);
                            ReturnCode rc = completedSession.getReturnCode();
                            if (!ReturnCode.isSuccess(rc)) {
                                part.delete();
                                call.reject("Segment audio non extrait" + ffmpegDetail(completedSession));
                                return;
                            }
                            finishExtractedAudio(call, part, cached, cacheName, false, "segment");
                        },
                        log -> {
                            String line = log != null && log.getMessage() != null ? log.getMessage() : "";
                            java.util.regex.Matcher t = FFMPEG_TIME.matcher(line);
                            if (t.find()) {
                                long ms = (Long.parseLong(t.group(1)) * 3600L
                                        + Long.parseLong(t.group(2)) * 60L) * 1000L
                                        + Math.round(Double.parseDouble(t.group(3)) * 1000);
                                if (ms > lastTimeMs.get()) lastTimeMs.set(ms);
                            }
                        },
                        statistics -> {
                            if (statistics != null && (long) statistics.getTime() > lastTimeMs.get()) {
                                lastTimeMs.set((long) statistics.getTime());
                            }
                        });
                sessionId.set(session.getSessionId());
            } catch (Exception e) {
                call.reject("Extraction du segment impossible : " + e.getMessage());
            }
        }).start();
    }

    @PluginMethod
    public void extractAudio(PluginCall call) {
        final String path = call.getString("path");
        final int audioIndex = Math.max(0, call.getInt("audioIndex", 0));
        final long durationMs = Math.max(0L, call.getLong("durationMs", 0L));
        // 2 = downmix stéréo (TV à haut-parleurs) ; 0 = garder le 5.1/7.1
        // source quand la sortie le permet. AAC multicanal est décodé par la
        // WebView et transmis tel quel à l'ampli.
        int requested = call.getInt("channels", 2);
        final int channels = requested <= 0 ? 0 : Math.max(2, Math.min(6, requested));
        // true = piste préparée par l'adaptation de bibliothèque : elle peut
        // être rangée dans .temp sur le serveur au lieu de la TV.
        final boolean background = Boolean.TRUE.equals(call.getBoolean("background", false));
        if (path == null) { call.reject("path manquant"); return; }
        new Thread(() -> {
            // Priorité basse : l'extraction ne doit jamais affamer le décodeur
            // vidéo (un 4K saccadait pendant la préparation de l'audio).
            try { android.os.Process.setThreadPriority(
                    android.os.Process.THREAD_PRIORITY_LESS_FAVORABLE); } catch (Throwable ignored) { }
            try {
                cancelRequested.set(false);
                final String cacheName = audioCacheName(path, audioIndex, true, true, channels);

                CacheEntry hit = cacheLookup(cacheName);
                if (cacheFresh(hit, AUDIO_CACHE_TTL_MS)) {
                    totalMs.set(1);
                    lastTimeMs.set(1);
                    JSObject out = new JSObject();
                    out.put("url", servePath(hit.path));
                    out.put("cached", true);
                    call.resolve(out);
                    return;
                }
                final File cached = new File(audioCacheDir(), cacheName);
                if (cached.exists()) cached.delete();

                final String input = inputForFfmpeg(path);
                final File part = new File(cached.getAbsolutePath() + "." + System.nanoTime() + ".part");
                prepareProgress(input, durationMs);

                // 1) Décodeur MATÉRIEL de la TV d'abord : MediaCodec lit la
                // piste Dolby/DTS et l'encode en AAC avec le SoC. C'est le
                // chemin fiable et rapide sur un téléviseur ; FFmpeg (logiciel)
                // ne sert plus que de repli quand le codec manque ou échoue.
                boolean nativeDone = false;
                try {
                    nativeDone = extractAudioWithCodec(input, audioIndex, part, durationMs, channels);
                } catch (Throwable ignored) {
                    nativeDone = false;
                }
                if (nativeDone) {
                    finishExtractedAudio(call, part, cached, cacheName, background, "codec");
                    return;
                }
                if (cancelRequested.get()) {
                    part.delete();
                    call.reject("Extraction annulée");
                    return;
                }
                part.delete();

                // -vn : la vidéo n'est ni lue en sortie ni copiée. Seule la
                // piste audio est décodée puis encodée en AAC stéréo, le format
                // le plus universellement lisible par la WebView. Pas de
                // +faststart : inutile pour une lecture locale et il réécrit
                // tout le fichier à la fin.
                String cmd = "-y -i " + q(input)
                        + " -map 0:a:" + audioIndex
                        // Pas de chapitres : le muxeur MP4 les recopiait en
                        // piste « text » dont la durée (fin du dernier
                        // chapitre) devenait celle du M4A pour la WebView.
                        // Sur un extrait, elle atteignait plusieurs heures et
                        // cassait la synchronisation.
                        + " -map_chapters -1"
                        + " -vn -sn -dn -c:a aac"
                        + (channels >= 2 ? " -ac " + channels : "")
                        + " -ar 48000 -b:a " + (channels >= 6 ? "320k" : "192k")
                        + " -avoid_negative_ts make_zero -threads 0 -f mp4 "
                        + q(part.getAbsolutePath());

                FFmpegSession session = FFmpegKit.executeAsync(cmd,
                        completedSession -> {
                            sessionId.set(-1);
                            ReturnCode rc = completedSession.getReturnCode();
                            if (!ReturnCode.isSuccess(rc)) {
                                part.delete();
                                call.reject("Piste audio non extraite" + ffmpegDetail(completedSession));
                                return;
                            }
                            finishExtractedAudio(call, part, cached, cacheName, background, "ffmpeg");
                        },
                        // `-vn` : les statistiques de session n'exposent pas
                        // l'avancement (leur temps se calcule sur les images
                        // vidéo), la barre restait donc à 1 % pendant toute
                        // l'extraction. La sortie FFmpeg, elle, donne
                        // « time=HH:MM:SS.cc » à chaque bloc traité.
                        log -> {
                            String line = log != null && log.getMessage() != null ? log.getMessage() : "";
                            java.util.regex.Matcher t = FFMPEG_TIME.matcher(line);
                            if (t.find()) {
                                long ms = (Long.parseLong(t.group(1)) * 3600L
                                        + Long.parseLong(t.group(2)) * 60L) * 1000L
                                        + Math.round(Double.parseDouble(t.group(3)) * 1000);
                                if (ms > lastTimeMs.get()) lastTimeMs.set(ms);
                            }
                        },
                        statistics -> {
                            // Repli : ne jamais faire reculer la barre.
                            if (statistics != null && (long) statistics.getTime() > lastTimeMs.get()) {
                                lastTimeMs.set((long) statistics.getTime());
                            }
                        });
                sessionId.set(session.getSessionId());
            } catch (Exception e) {
                call.reject("Extraction audio impossible : " + e.getMessage());
            }
        }).start();
    }

    // ------------------------------------------------------------------
    // Lecture audio NATIVE — décoder au lieu de convertir.
    //
    // La WebView n'a pas de décodeur Dolby/DTS (pas de licence) : c'est ce
    // qui obligeait à ré-encoder la piste en AAC, soit ~8 minutes pour un
    // film de 1 h 40. La TV, elle, possède très souvent ce décodeur dans son
    // MediaCodec. On confie donc la piste d'origine au lecteur système
    // (MediaPlayer/NuPlayer) : il lit le fichier servi par le proxy local,
    // garde le 5.1 d'origine, et se cale sur l'image. Aucune conversion.
    // Si la plateforme n'a pas le décodeur, prepare() échoue et l'appelant
    // garde l'extraction AAC en repli.
    // ------------------------------------------------------------------
    private volatile androidx.media3.exoplayer.ExoPlayer nativeAudio;
    /** Vrai si ExoPlayer a échoué (souvent l'audio-track AC3 refusé après une
     *  pause) : l'appelant libère et rouvre une session neuve. */
    private volatile boolean nativeAudioFailed;
    private final AtomicLong nativeAudioGeneration = new AtomicLong(0);

    @PluginMethod
    public void openNativeAudio(PluginCall call) {
        final String url = call.getString("url");
        final int audioIndex = Math.max(0, call.getInt("audioIndex", 0));
        // Nombre de pistes audio du fichier (ffprobe). MediaPlayer n'énumère
        // que les pistes qu'il sait décoder : si le compte diffère, les index
        // sont décalés et il jouerait une AUTRE piste, en silence. On refuse
        // alors pour laisser extraire la piste réellement demandée.
        final int expectedTracks = Math.max(0, call.getInt("audioTrackCount", 0));
        final long positionMs = Math.max(0L, call.getLong("positionMs", 0L));
        Double vol = call.getDouble("volume", 1.0);
        final float volume = vol == null ? 1f : (float) Math.max(0.0, Math.min(1.0, vol));
        if (url == null || url.isEmpty()) { call.reject("url manquant"); return; }
        nativeAudioFailed = false;
        releaseNativeAudioInternal();
        final long generation = nativeAudioGeneration.get();
        final java.util.concurrent.atomic.AtomicBoolean settled =
                new java.util.concurrent.atomic.AtomicBoolean(false);
        // ExoPlayer démuxe lui-même AC3/EAC3/DTS dans MKV : plus besoin que le
        // MediaPlayer système sache lire ces pistes (il échoue sur beaucoup de
        // TV, ce qui forçait une extraction AAC de tout le film).
        new Thread(() -> {
            final android.os.Handler main = new android.os.Handler(android.os.Looper.getMainLooper());
            final java.util.concurrent.CountDownLatch done = new java.util.concurrent.CountDownLatch(1);
            final String[] failure = new String[1];
            final long[] info = new long[2]; // durée, nombre de pistes vues
            main.post(() -> {
                androidx.media3.exoplayer.ExoPlayer player = null;
                try {
                    player = new androidx.media3.exoplayer.ExoPlayer.Builder(getContext())
                            .setRenderersFactory(new androidx.media3.exoplayer.DefaultRenderersFactory(getContext()) {
                                @Override
                                protected androidx.media3.exoplayer.audio.AudioSink buildAudioSink(
                                        android.content.Context context, boolean enableFloatOutput,
                                        boolean enableAudioTrackPlaybackParams) {
                                    // Certaines TV (TCL) acceptent l'AC3 en passthrough
                                    // mais leur AudioTrack refuse de démarrer (start:
                                    // status -1), d'où un son haché. On ne déclare que
                                    // le PCM : ExoPlayer décode alors l'AC3 en PCM.
                                    return new androidx.media3.exoplayer.audio.DefaultAudioSink.Builder(context)
                                            .setAudioCapabilities(new androidx.media3.exoplayer.audio.AudioCapabilities(
                                                    new int[]{androidx.media3.common.C.ENCODING_PCM_16BIT,
                                                            androidx.media3.common.C.ENCODING_PCM_FLOAT}, 6))
                                            .setEnableFloatOutput(enableFloatOutput)
                                            .setEnableAudioTrackPlaybackParams(enableAudioTrackPlaybackParams)
                                            .build();
                                }
                            }.setEnableDecoderFallback(true))
                            .build();
                    // false : on ne prend pas le focus audio, sinon la vidéo
                    // de la WebView serait mise en pause par le système.
                    player.setAudioAttributes(new androidx.media3.common.AudioAttributes.Builder()
                            .setUsage(androidx.media3.common.C.USAGE_MEDIA)
                            .setContentType(androidx.media3.common.C.AUDIO_CONTENT_TYPE_MOVIE)
                            .build(), false);
                    player.setVolume(volume);
                    // La vidéo est déjà décodée par la WebView : on ne veut
                    // QUE l'audio ici, jamais un second décodage vidéo.
                    player.setTrackSelectionParameters(player.getTrackSelectionParameters().buildUpon()
                            .setTrackTypeDisabled(androidx.media3.common.C.TRACK_TYPE_VIDEO, true)
                            .build());
                    player.setMediaItem(androidx.media3.common.MediaItem.fromUri(url));
                    final androidx.media3.exoplayer.ExoPlayer p = player;
                    p.addListener(new androidx.media3.common.Player.Listener() {
                        @Override
                        public void onPlaybackStateChanged(int state) {
                            if (state != androidx.media3.common.Player.STATE_READY) return;
                            p.removeListener(this);
                            int seen = 0;
                            androidx.media3.common.TrackSelectionOverride chosen = null;
                            for (androidx.media3.common.Tracks.Group g : p.getCurrentTracks().getGroups()) {
                                if (g.getType() != androidx.media3.common.C.TRACK_TYPE_AUDIO) continue;
                                for (int i = 0; i < g.getMediaTrackGroup().length; i++) {
                                    if (seen == audioIndex) {
                                        chosen = new androidx.media3.common.TrackSelectionOverride(
                                                g.getMediaTrackGroup(), i);
                                    }
                                    seen++;
                                }
                            }
                            android.util.Log.i("FileifyExo", "READY audio tracks=" + seen + " target=" + audioIndex);
                            info[1] = seen;
                            if (seen == 0 || (expectedTracks > 0 && seen != expectedTracks)) {
                                failure[0] = "Piste audio non lisible par cet appareil";
                                try { p.release(); } catch (Exception ignored) { }
                                done.countDown();
                                return;
                            }
                            p.setTrackSelectionParameters(p.getTrackSelectionParameters().buildUpon()
                                    .clearOverrides().addOverride(chosen).build());
                            if (positionMs > 0) p.seekTo(positionMs);
                            p.play();
                            nativeAudio = p;
                            info[0] = p.getDuration();
                            android.util.Log.i("FileifyExo", "play() state=" + p.getPlaybackState()
                                    + " whenReady=" + p.getPlayWhenReady() + " dur=" + info[0]);
                            done.countDown();
                        }

                        @Override
                        public void onPlayerError(androidx.media3.common.PlaybackException error) {
                            android.util.Log.w("FileifyExo", "erreur " + error.getErrorCodeName()
                                    + " : " + error.getMessage());
                            p.removeListener(this);
                            nativeAudioFailed = true;
                            if (nativeAudio == p) nativeAudio = null;
                            failure[0] = "Piste non décodable par cet appareil";
                            try { p.release(); } catch (Exception ignored) { }
                            done.countDown();
                        }
                    });
                    p.prepare();
                } catch (Throwable t) {
                    failure[0] = "Piste non décodable par cet appareil";
                    if (player != null) { try { player.release(); } catch (Exception ignored) { } }
                    done.countDown();
                }
            });
            boolean finished;
            try {
                finished = done.await(12, java.util.concurrent.TimeUnit.SECONDS);
            } catch (InterruptedException e) {
                finished = false;
            }
            if (!finished) {
                main.post(() -> {
                    androidx.media3.exoplayer.ExoPlayer p = nativeAudio;
                    nativeAudio = null;
                    if (p != null) { try { p.release(); } catch (Exception ignored) { } }
                });
                if (generation == nativeAudioGeneration.get()) {
                    call.reject("Piste non décodable par cet appareil");
                }
                return;
            }
            if (generation != nativeAudioGeneration.get()) {
                main.post(() -> {
                    androidx.media3.exoplayer.ExoPlayer p = nativeAudio;
                    nativeAudio = null;
                    if (p != null) { try { p.release(); } catch (Exception ignored) { } }
                });
                call.reject("annulé");
                return;
            }
            if (failure[0] != null) {
                call.reject(failure[0]);
                return;
            }
            JSObject out = new JSObject();
            out.put("ok", true);
            out.put("durationMs", info[0]);
            out.put("audioTracks", (int) info[1]);
            call.resolve(out);
        }).start();
    }

    /** ExoPlayer n'accepte d'être piloté que depuis son thread (le principal). */
    private void nativeAudioOnMain(Runnable action) {
        new android.os.Handler(android.os.Looper.getMainLooper()).post(action);
    }

    @PluginMethod
    public void playNativeAudio(PluginCall call) {
        nativeAudioOnMain(() -> {
            try {
                androidx.media3.exoplayer.ExoPlayer mp = nativeAudio;
                if (mp != null) mp.play();
                call.resolve();
            } catch (Exception e) {
                call.reject("Lecture native impossible");
            }
        });
    }

    @PluginMethod
    public void pauseNativeAudio(PluginCall call) {
        nativeAudioOnMain(() -> {
            try {
                androidx.media3.exoplayer.ExoPlayer mp = nativeAudio;
                if (mp != null) mp.pause();
                call.resolve();
            } catch (Exception e) {
                call.reject("Pause native impossible");
            }
        });
    }

    @PluginMethod
    public void seekNativeAudio(PluginCall call) {
        final int positionMs = Math.max(0, call.getInt("positionMs", 0));
        nativeAudioOnMain(() -> {
            try {
                androidx.media3.exoplayer.ExoPlayer mp = nativeAudio;
                if (mp != null) mp.seekTo(positionMs);
                call.resolve();
            } catch (Exception e) {
                call.reject("Déplacement natif impossible");
            }
        });
    }

    @PluginMethod
    public void setNativeAudioVolume(PluginCall call) {
        Double v = call.getDouble("volume", 1.0);
        final float volume = v == null ? 1f : (float) Math.max(0.0, Math.min(1.0, v));
        nativeAudioOnMain(() -> {
            try {
                androidx.media3.exoplayer.ExoPlayer mp = nativeAudio;
                if (mp != null) mp.setVolume(volume);
                call.resolve();
            } catch (Exception e) {
                call.reject("Volume natif impossible");
            }
        });
    }

    @PluginMethod
    public void getNativeAudioPosition(PluginCall call) {
        nativeAudioOnMain(() -> {
            JSObject out = new JSObject();
            androidx.media3.exoplayer.ExoPlayer mp = nativeAudio;
            int position = 0;
            boolean playing = false;
            int state = -1;
            long buffered = 0;
            boolean ready = false;
            String error = null;
            if (mp != null) {
                try { position = (int) Math.max(0, mp.getCurrentPosition()); } catch (Exception e) {
                    android.util.Log.w("FileifyExo", "position : " + e);
                }
                try { playing = mp.isPlaying() || mp.getPlayWhenReady(); } catch (Exception ignored) { }
                try { state = mp.getPlaybackState(); } catch (Exception ignored) { }
                try { buffered = mp.getBufferedPosition(); } catch (Exception ignored) { }
                try { ready = mp.getPlayWhenReady(); } catch (Exception ignored) { }
                try {
                    androidx.media3.common.PlaybackException pe = mp.getPlayerError();
                    if (pe != null) error = pe.getErrorCodeName() + " : " + pe.getMessage();
                } catch (Exception ignored) { }
            }
            out.put("positionMs", position);
            out.put("playing", playing);
            out.put("state", state);
            out.put("bufferedMs", buffered);
            out.put("playWhenReady", ready);
            out.put("failed", nativeAudioFailed);
            float volume = 0f;
            if (mp != null) {
                try { volume = mp.getVolume(); } catch (Exception ignored) { }
            }
            out.put("volume", (double) volume);
            if (error != null) out.put("error", error);
            call.resolve(out);
        });
    }

    @PluginMethod
    public void releaseNativeAudio(PluginCall call) {
        releaseNativeAudioInternal();
        call.resolve();
    }

    private void releaseNativeAudioInternal() {
        nativeAudioGeneration.incrementAndGet();
        final androidx.media3.exoplayer.ExoPlayer mp = nativeAudio;
        nativeAudio = null;
        if (mp == null) return;
        new android.os.Handler(android.os.Looper.getMainLooper()).post(() -> {
            try { mp.stop(); } catch (Exception ignored) { }
            try { mp.release(); } catch (Exception ignored) { }
        });
    }

    /** Ferme l'application et rend la main au lanceur de la TV. */
    @PluginMethod
    public void quitApp(PluginCall call) {
        final Activity activity = getActivity();
        call.resolve();
        if (activity == null) return;
        activity.runOnUiThread(() -> {
            try { activity.finishAndRemoveTask(); } catch (Exception ignored) { }
            activity.finishAffinity();
        });
    }

    /** Redémarre l'application : l'activité est reconstruite à neuf, donc la
     *  WebView, le pont natif et la bibliothèque repartent de zéro. Passer par
     *  une alarme + killProcess ne fonctionne pas sur Android 12 : le système
     *  interdit le lancement d'une activité depuis l'arrière-plan. */
    @PluginMethod
    public void restartApp(PluginCall call) {
        final Activity activity = getActivity();
        call.resolve();
        if (activity == null) return;
        activity.runOnUiThread(() -> {
            try {
                activity.getIntent().addFlags(android.content.Intent.FLAG_ACTIVITY_CLEAR_TOP);
                activity.recreate();
            } catch (Exception e) {
                try { activity.finishAffinity(); } catch (Exception ignored) { }
            }
        });
    }

    /** Extrait une piste de sous-titres intégrée en WebVTT (texte). */
    @PluginMethod
    public void extractSubtitle(PluginCall call) {
        final String path = call.getString("path");
        final int subIndex = call.getInt("subIndex", 0);
        if (path == null) { call.reject("path manquant"); return; }
        new Thread(() -> {
            try {
                String output = outputFile("sub-" + System.currentTimeMillis(), ".vtt");
                String cmd = "-y -i " + q(inputForFfmpeg(path))
                        + " -map 0:s:" + subIndex + " -f webvtt " + q(output);
                com.arthenica.ffmpegkit.FFmpegSession session = FFmpegKit.execute(cmd);
                ReturnCode rc = session != null ? session.getReturnCode() : null;
                if (!ReturnCode.isSuccess(rc)) {
                    // Le fichier de sortie peut exister même après un échec
                    // partiel : ne pas laisser un .vtt orphelin par tentative.
                    new File(output).delete();
                    call.reject("Sous-titres non extractibles");
                    return;
                }
                // Lecture simple (java.nio.file.Files exige l'API 26, minSdk = 24).
                StringBuilder sb = new StringBuilder();
                try (InputStream fis = new java.io.FileInputStream(output);
                     java.io.ByteArrayOutputStream bos = new java.io.ByteArrayOutputStream()) {
                    byte[] buf = new byte[8192];
                    int n;
                    while ((n = fis.read(buf)) != -1) bos.write(buf, 0, n);
                    sb.append(new String(bos.toByteArray(), java.nio.charset.StandardCharsets.UTF_8));
                } finally {
                    // Sans ça, chaque sous-titre extrait restait dans le cache
                    // jusqu'à la prochaine purge de l'application.
                    new File(output).delete();
                }
                JSObject out = new JSObject();
                out.put("vtt", sb.toString());
                call.resolve(out);
            } catch (Exception e) {
                call.reject("Extraction des sous-titres impossible : " + e.getMessage());
            }
        }).start();
    }

    // ------------------------------------------------------------------

    private void prepareProgress(String input) {
        prepareProgress(input, 0L);
    }

    private void prepareProgress(String input, long fallbackDurationMs) {
        // Durée totale pour la progression (probe rapide, sans décodage).
        // FFprobeKit renvoie une SESSION dont on extrait les informations, et
        // getDuration() renvoie une chaîne (secondes décimales), pas un nombre.
        // La durée du lecteur sert de repli : sans elle, une source SMB/DLNA
        // dont le probe échoue affichait 0 % pendant toute la conversion.
        totalMs.set(Math.max(0L, fallbackDurationMs));
        lastTimeMs.set(0);
        uploadTotal.set(0);
        uploadDone.set(0);
        try {
            MediaInformationSession probe = FFprobeKit.getMediaInformation(input);
            MediaInformation info = probe != null ? probe.getMediaInformation() : null;
            String duration = info != null ? info.getDuration() : null;
            double seconds = duration != null ? Double.parseDouble(duration) : 0;
            if (seconds > 0) totalMs.set((long) (seconds * 1000));
        } catch (Exception ignored) { }
    }

    /** Dernières lignes FFmpeg : permet de diagnostiquer un codec/conteneur refusé. */
    private String ffmpegDetail(FFmpegSession session) {
        if (session == null) return "";
        String output = session.getOutput();
        if (output == null) return "";
        output = output.trim();
        if (output.isEmpty()) return "";
        int max = 700;
        if (output.length() > max) output = output.substring(output.length() - max);
        return " : " + output.replace('\n', ' ').replace('\r', ' ');
    }

    private void transcode(PluginCall call, String input, String output, String command) {
        cancelRequested.set(false);
        prepareProgress(input);

        FFmpegSession session = FFmpegKit.executeAsync(command,
                completedSession -> {
                    sessionId.set(-1);
                    ReturnCode rc = completedSession.getReturnCode();
                    if (ReturnCode.isSuccess(rc)) {
                        File f = new File(output);
                        JSObject ret = new JSObject();
                        ret.put("path", output);
                        ret.put("uri", Uri.fromFile(f).toString());
                        ret.put("returnCode", rc.getValue());
                        call.resolve(ret);
                    } else {
                        call.reject("Transcodage échoué (code " + rc.getValue() + ")" + ffmpegDetail(completedSession));
                    }
                },
                log -> {
                    // « -c copy » ne décode aucune image : les statistiques de
                    // session restent bloquées près de 0 et la barre d'un
                    // remux complet ne bougeait jamais. Les lignes « time= »
                    // de FFmpeg avancent dans tous les modes.
                    String line = log != null && log.getMessage() != null ? log.getMessage() : "";
                    java.util.regex.Matcher t = FFMPEG_TIME.matcher(line);
                    if (t.find()) {
                        long ms = (Long.parseLong(t.group(1)) * 3600L
                                + Long.parseLong(t.group(2)) * 60L) * 1000L
                                + Math.round(Double.parseDouble(t.group(3)) * 1000);
                        if (ms > lastTimeMs.get()) lastTimeMs.set(ms);
                    }
                },
                statistics -> {
                    if (statistics != null) lastTimeMs.set((long) statistics.getTime());
                });
        sessionId.set(session.getSessionId());
    }

    private File audioCacheDir() {
        // Dossier persistant de l'app (pas le cache système, qui peut être vidé
        // n'importe quand). Supprimé avec l'app, ou par nous après 30 jours.
        File dir = getContext().getExternalFilesDir("audio-cache");
        if (dir == null) dir = new File(getContext().getFilesDir(), "audio-cache");
        if (!dir.exists()) dir.mkdirs();
        return dir;
    }

    /** Nom de fichier (sans dossier) de la conversion audio mise en cache. */
    private String audioCacheName(String path, int audioIndex, boolean reencode, boolean audioOnly,
                                  int channels) {
        // La copie audio sans réencodage va en MKV (DTS/TrueHD/AC3 conservés) ;
        // seul le réencodage AAC reste en MP4.
        String ext = audioOnly ? ".m4a" : reencode ? ".mp4" : ".mkv";
        String prefix = audioOnly ? "audio-only-" : "audio-";
        return prefix + audioCacheKey(path, audioIndex, reencode, audioOnly, channels) + ext;
    }

    /** Nom de cache d'un bloc audio (début + durée inclus dans la clé). */
    private String segmentCacheName(String path, int audioIndex, long startMs, long durationMs,
                                    int channels) {
        String raw = "segment|" + path + "|" + audioIndex + "|" + startMs + "|" + durationMs
                + "|" + channels + "|" + sizeOf(path) + "|" + lastModifiedOf(path);
        return "segment-" + sha256(raw) + ".m4a";
    }

    private String audioCacheKey(String path, int audioIndex, boolean reencode, boolean audioOnly,
                                 int channels) {
        String raw = AUDIO_CACHE_VERSION + "|" + path + "|" + audioIndex + "|" + reencode
                + "|" + audioOnly + "|" + channels
                + "|" + sizeOf(path) + "|" + lastModifiedOf(path);
        return sha256(raw);
    }

    private static String sha256(String raw) {
        try {
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            byte[] hash = digest.digest(raw.getBytes(StandardCharsets.UTF_8));
            StringBuilder hex = new StringBuilder(hash.length * 2);
            for (byte b : hash) hex.append(String.format(Locale.US, "%02x", b));
            return hex.toString();
        } catch (Exception e) {
            return Integer.toHexString(raw.hashCode());
        }
    }

    private long lastModifiedOf(String path) {
        try {
            if (path.startsWith("content://")) {
                DocumentFile df = DocumentFile.fromSingleUri(getContext(), Uri.parse(path));
                return df != null ? df.lastModified() : 0;
            }
            if (isSmbPath(path)) {
                SmbFile cached = SMB_FILES.get(path);
                if (cached != null) return cached.lastModified();
                return new SmbFile("smb://" + path, smbContext(smbHostOf(path))).lastModified();
            }
            if (isHttpUrl(path)) return 0;
            return new File(path).lastModified();
        } catch (Exception e) {
            return 0;
        }
    }

    /** Supprime les conversions de plus de 30 jours (et les temporaires abandonnés). */
    private void cleanupAudioCache() {
        File[] files = audioCacheDir().listFiles();
        if (files == null) return;
        long now = System.currentTimeMillis();
        long cutoff = now - AUDIO_CACHE_TTL_MS;
        for (File f : files) {
            if (!f.isFile()) continue;
            if (f.getName().endsWith(".part")) {
                if (f.lastModified() < now - AUDIO_CACHE_PART_TTL_MS) f.delete();
            } else if ((f.getName().endsWith(".mp4") || f.getName().endsWith(".mkv"))
                    && f.lastModified() < cutoff) {
                // Remux vidéo + audio copié : même durée de vie que l'audio seul.
                f.delete();
            } else if (f.getName().endsWith(".m4a") && f.lastModified() < cutoff) {
                f.delete();
            }
        }
    }

    /**
     * Purge `.temp/fileify` sur le serveur : mêmes durées de vie que sur la
     * TV (7 jours pour les vidéos préparées, 30 jours pour l'audio) et même
     * plafond de 6 Go pour les vidéos, les plus anciennes partant d'abord.
     * Une erreur réseau est ignorée : la lecture retombe sur le cache local.
     */
    private void cleanupSmbCache() {
        String folder = conversionFolder();
        // Ancien dossier `.temp/fileify` : temporaire, purge par ancienneté.
        // `.fileify` contient des copies de bibliothèque : jamais purgées.
        boolean legacy = folder.contains("/.temp/");
        if (folder.isEmpty()) return;
        try {
            SmbFile dir = new SmbFile("smb://" + folder, smbContext(smbHostOf(folder)));
            if (!dir.exists()) return;
            SmbFile[] files = dir.listFiles();
            if (files == null) return;
            long now = System.currentTimeMillis();
            long audioCutoff = now - AUDIO_CACHE_TTL_MS;
            long videoCutoff = now - VIDEO_CACHE_TTL_MS;
            List<SmbCacheEntry> videos = new ArrayList<>();
            long total = 0;
            for (SmbFile f : files) {
                if (f == null || !f.isFile()) continue;
                String name = f.getName();
                long modified = f.lastModified();
                if (name.endsWith(".part")) {
                    if (modified < now - AUDIO_CACHE_PART_TTL_MS) f.delete();
                    continue;
                }
                boolean video = name.startsWith("video-") && name.endsWith(".mkv");
                if (video && !legacy) {
                    // Copie définitive : seule la sortie du film du catalogue
                    // la supprime (deleteConversion). Le plafond de taille non
                    // plus ne doit pas l'effacer.
                    continue;
                }
                if (modified < (video ? videoCutoff : audioCutoff)) {
                    f.delete();
                    continue;
                }
                if (video) {
                    videos.add(new SmbCacheEntry(f, modified));
                    total += f.length();
                }
            }
            if (!legacy || total <= VIDEO_CACHE_MAX_BYTES) return;
            videos.sort((a, b) -> Long.compare(a.lastModified, b.lastModified));
            for (SmbCacheEntry entry : videos) {
                if (total <= VIDEO_CACHE_MAX_BYTES) break;
                long len = entry.file.length();
                // SmbFile.delete() ne renvoie rien : on retire la taille
                // annoncée, l'échec éventuel sera retenté au prochain passage.
                entry.file.delete();
                total -= len;
            }
        } catch (Exception ignored) {
            // NAS éteint / hors ligne : rien à purger pour l'instant.
        }
    }

    /** Ancien dossier temporaire des versions précédentes : même purge. */
    private void cleanupOldTranscodeCache() {
        File dir = new File(getContext().getCacheDir(), "fileify-transcodes");
        File[] files = dir.listFiles();
        if (files == null) return;
        long cutoff = System.currentTimeMillis() - AUDIO_CACHE_TTL_MS;
        for (File f : files) {
            if (f.isFile() && (f.getName().endsWith(".mp4") || f.getName().endsWith(".mkv"))
                    && f.lastModified() < cutoff) {
                f.delete();
            }
        }
    }

    private String outputFile(String name, String ext) {
        File dir = new File(getContext().getCacheDir(), "fileify-transcodes");
        if (!dir.exists()) dir.mkdirs();
        String base = (name == null || name.isEmpty())
                ? "transcode-" + System.currentTimeMillis()
                : name.replaceAll("[^A-Za-z0-9._-]", "_");
        if (!base.endsWith(ext)) base += ext;
        return new File(dir, base).getAbsolutePath();
    }

    /** Entoure un chemin de guillemets (espaces dans les noms de fichiers NAS). */
    private static String q(String path) {
        return "'" + path.replace("'", "'\\''") + "'";
    }

    // ==================================================================
    // Nouveau moteur : FileifyPlayer (Media3, image + son)
    // ==================================================================
    // Remplace, pour le chemin de lecture, openMedia + openNativeAudio +
    // extractAudio. L'URL du proxy local sert indifféremment un fichier, un
    // content://, un partage SMB ou une URL DLNA, et répond aux requêtes
    // Range dont ExoPlayer a besoin pour se déplacer. Le proxy ne sert plus
    // qu'au transport : il n'y a plus deux pipelines, ni de recalage.

    /** Ouvre le film : un seul lecteur décode l'image et le son. */
    @PluginMethod
    public void playerOpen(PluginCall call) {
        final String path = call.getString("path");
        if (path == null || path.isEmpty()) { call.reject("path manquant"); return; }
        final long startMs = Math.max(0L, call.getLong("startPositionMs", 0L));
        final int audioIndex = Math.max(0, call.getInt("audioIndex", 0));
        // Titre affiché dans la barre haute du lecteur (habillage de l'ancien
        // lecteur maison).
        final String title = call.getString("title", "");
        Double vol = call.getDouble("volume", 1.0);
        final float volume = vol == null ? 1f : (float) Math.max(0.0, Math.min(1.0, vol));
        new Thread(() -> {
            try {
                if (isSmbPath(path) && sizeOf(path) <= 0) {
                    call.reject("Identifiants SMB requis. Vérifiez l'utilisateur, le domaine, le mot de passe et l'accès au dossier.", "SMB_AUTH");
                    return;
                }
                final String url = servePath(path);
                final Activity act = getActivity();
                if (act == null) { call.reject("Activité indisponible"); return; }
                act.runOnUiThread(() -> {
                    try {
                        nativePlayer.open(act, getBridge().getWebView(), url, startMs, audioIndex, volume, title);
                        JSObject out = new JSObject();
                        out.put("ok", nativePlayer.isOpen());
                        out.put("error", nativePlayer.error());
                        call.resolve(out);
                    } catch (Throwable t) {
                        call.reject("Lecture impossible : " + t.getMessage());
                    }
                });
            } catch (Exception e) {
                call.reject("Lecture impossible : " + e.getMessage());
            }
        }).start();
    }

    @PluginMethod
    public void playerPlay(PluginCall call) {
        onUiThread(() -> { nativePlayer.play(); call.resolve(); });
    }

    @PluginMethod
    public void playerPause(PluginCall call) {
        onUiThread(() -> { nativePlayer.pause(); call.resolve(); });
    }

    @PluginMethod
    public void playerSeek(PluginCall call) {
        final long ms = Math.max(0L, call.getLong("positionMs", 0L));
        onUiThread(() -> { nativePlayer.seekTo(ms); call.resolve(); });
    }

    @PluginMethod
    public void playerSelectAudio(PluginCall call) {
        final int index = Math.max(0, call.getInt("index", 0));
        onUiThread(() -> {
            nativePlayer.selectAudio(index);
            JSObject out = new JSObject();
            out.put("activeAudio", nativePlayer.activeAudioIndex());
            call.resolve(out);
        });
    }

    @PluginMethod
    public void playerSetVolume(PluginCall call) {
        Double v = call.getDouble("volume", 1.0);
        final float volume = v == null ? 1f : (float) Math.max(0.0, Math.min(1.0, v));
        onUiThread(() -> { nativePlayer.setVolume(volume); call.resolve(); });
    }

    @PluginMethod
    public void playerGetState(PluginCall call) {
        onUiThread(() -> {
            JSObject out = new JSObject();
            out.put("open", nativePlayer.isOpen());
            out.put("positionMs", nativePlayer.positionMs());
            out.put("durationMs", nativePlayer.durationMs());
            out.put("bufferedMs", nativePlayer.bufferedMs());
            out.put("playing", nativePlayer.isPlaying());
            // Résolution RÉELLEMENT décodée : la preuve du downscale (ou de
            // son absence), indépendamment du nom du fichier.
            out.put("decodedWidth", nativePlayer.videoWidth());
            out.put("decodedHeight", nativePlayer.videoHeight());
            out.put("audioTracks", nativePlayer.audioTrackCount());
            out.put("activeAudio", nativePlayer.activeAudioIndex());
            JSArray labels = new JSArray();
            for (String label : nativePlayer.audioLabels()) labels.put(label);
            out.put("audioLabels", labels);
            out.put("error", nativePlayer.error());
            call.resolve(out);
        });
    }

    @PluginMethod
    public void playerClose(PluginCall call) {
        onUiThread(() -> { nativePlayer.close(); call.resolve(); });
    }

    /**
     * Home Cinema : repère musical rendu dans UN seul canal de l'installation
     * (5.1 ou 7.1). Le son n'est pas un bip : chaque enceinte a sa phrase.
     * Renvoie le nombre de canaux réellement ouverts et un drapeau de repli
     * stéréo, pour que l'interface prévienne si la TV ne transmet pas le
     * multicanal.
     */
    @PluginMethod
    public void speakerTest(PluginCall call) {
        try {
            String speaker = call.getString("speaker", "fl");
            int channels = call.getInt("channels", 6);
            Double volume = call.getDouble("volume", 0.85);
            float level = (float) (volume == null ? 0.85 : volume);
            // 5.1/7.1 : on préfère le Dolby 5.1 en passthrough. Un PCM
            // multicanal serait mixé en stéréo par la TV avant l'ARC (cas
            // avéré sur les TCL), donc aucun test par enceinte possible.
            if (channels >= 6 && SpeakerCueAc3.play(getContext(), speaker, level, channels)) {
                JSObject dolby = new JSObject();
                dolby.put("channels", channels >= 8 ? 8 : 6);
                dolby.put("fallback", false);
                dolby.put("passthrough", true);
                dolby.put("durationMs", SpeakerCueAc3.durationMs());
                call.resolve(dolby);
                return;
            }
            boolean started = SpeakerCue.play(getContext(), speaker, level);
            JSObject out = new JSObject();
            // Pas de Dolby disponible : le repère reste audible en stéréo, mais
            // l'interface doit prévenir qu'il n'est plus adressé à un seul canal.
            out.put("channels", 2);
            out.put("fallback", !started || channels >= 6);
            out.put("passthrough", false);
            out.put("durationMs", SpeakerCue.durationMs());
            call.resolve(out);
        } catch (Throwable error) {
            call.reject("Test audio impossible : " + error.getMessage());
        }
    }

    @PluginMethod
    public void speakerStop(PluginCall call) {
        SpeakerCueAc3.stop();
        SpeakerCue.stop();
        call.resolve();
    }

    /** ExoPlayer ne se pilote que depuis le thread principal. */
    private void onUiThread(Runnable action) {
        Activity act = getActivity();
        if (act == null) { action.run(); return; }
        act.runOnUiThread(action);
    }
}
