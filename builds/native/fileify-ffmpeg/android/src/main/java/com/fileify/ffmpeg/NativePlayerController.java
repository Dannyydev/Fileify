package com.fileify.ffmpeg;

import android.app.Activity;
import android.graphics.Color;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.text.SpannableString;
import android.text.Spanned;
import android.text.style.ForegroundColorSpan;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.WebView;
import android.widget.TextView;

import androidx.activity.OnBackPressedCallback;
import androidx.media3.common.AudioAttributes;
import androidx.media3.common.C;
import androidx.media3.common.Format;
import androidx.media3.common.MediaItem;
import androidx.media3.common.PlaybackException;
import androidx.media3.common.Player;
import androidx.media3.common.TrackSelectionOverride;
import androidx.media3.common.Tracks;
import androidx.media3.exoplayer.DefaultRenderersFactory;
import androidx.media3.exoplayer.ExoPlayer;
import androidx.media3.exoplayer.audio.AudioCapabilities;
import androidx.media3.exoplayer.audio.DefaultAudioSink;
import androidx.media3.ui.PlayerView;

import java.util.ArrayList;
import java.util.List;
import java.util.Locale;

/**
 * Moteur de lecture natif — un seul lecteur pour l'image ET le son.
 *
 * <p>Pourquoi il existe : le moteur historique fait décoder l'image par la
 * WebView (Chromium) et le son par un second lecteur, recollés en JS toutes les
 * 250 ms. Deux pipelines = deux horloges = décalages, silences et blocages.
 * Ici, un unique ExoPlayer décode les deux pistes du même fichier : le renderer
 * audio est l'horloge, Media3 cale l'image dessus. Il n'y a plus rien à
 * resynchroniser.</p>
 *
 * <p>L'écran de lecture est un {@link PlayerView} natif posé au-dessus de la
 * WebView : il apporte les contrôles télécommande (lecture/pause, ±10 s,
 * progression), le rendu HDR, l'échelle par le décodeur et le choix de piste
 * sans une ligne de JS. La WebView reste l'interface de la bibliothèque.</p>
 *
 * <p>L'URL reçue est celle du proxy local du plugin : elle sert indifféremment
 * un fichier, un content:// SAF, un partage SMB ou une URL DLNA, avec les
 * requêtes Range dont ExoPlayer a besoin pour se déplacer.</p>
 */
@SuppressWarnings({"UnstableApiUsage", "deprecation"})
public final class NativePlayerController {

    private static final String TAG = "FileifyPlayer";

    private ExoPlayer player;
    private PlayerView view;
    private WebView webView;
    private Activity activity;
    private OnBackPressedCallback back;

    // Habillage : titre et méta de la barre haute (layout surchargé côté
    // application). Le haut est un enfant du contrôleur Media3 : il apparaît
    // et disparaît avec lui, sans synchronisation supplémentaire.
    private TextView titleView;
    private TextView metaView;
    private TextView timeView;

    // Temps affiché au centre : l'ancien lecteur écrivait « 0:01 / 0:06 » ;
    // Media3 écrit « 00:01 ». On tient donc le texte nous-mêmes, à la même
    // cadence que la barre de progression.
    private final Handler ui = new Handler(Looper.getMainLooper());
    private final Runnable timeTick = new Runnable() {
        @Override
        public void run() {
            updateTime();
            if (player != null) ui.postDelayed(this, 500);
        }
    };

    private volatile String lastError = "";

    // Chien de garde : un média qui ne démarre jamais (partage SMB muet,
    // fichier illisible) laissait la TV tourner indéfiniment sur l'indicateur
    // de chargement. Sans le moindre octet lu pendant 25 s, on publie une
    // erreur : la WebView la voit et relance le film avec l'ancien moteur.
    private final Handler watchdog = new Handler(Looper.getMainLooper());
    private long bufferingSince = 0;
    private final Runnable watchdogTick = new Runnable() {
        @Override
        public void run() {
            ExoPlayer p = player;
            if (p != null && bufferingSince > 0
                    && p.getPlaybackState() == Player.STATE_BUFFERING
                    && SystemClock.elapsedRealtime() - bufferingSince > 25000
                    && p.getBufferedPosition() - p.getCurrentPosition() < 1000
                    && lastError.isEmpty()) {
                lastError = "Le média ne se charge pas (réseau lent ou fichier illisible)";
                android.util.Log.w(TAG, "démarrage bloqué : " + lastError);
            }
            if (player != null) {
                updateCenterPlay();
                watchdog.postDelayed(this, 5000);
            }
        }
    };
    private int audioCount = 0;
    private int activeAudio = 0;
    private int wantedAudio = 0;

    /** Ouvre le fichier et démarre la lecture sur la surface native. */
    public void open(Activity act, WebView web, String url, long startMs, int audioIndex, float volume, String title) {
        close();
        this.activity = act;
        this.webView = web;
        this.lastError = "";
        this.wantedAudio = Math.max(0, audioIndex);
        this.activeAudio = this.wantedAudio;
        this.audioCount = 0;

        if (act == null) {
            lastError = "Activité indisponible";
            return;
        }
        ViewGroup root = act.findViewById(android.R.id.content);
        if (root == null) {
            lastError = "Surface indisponible";
            return;
        }

        PlayerView pv = new PlayerView(act);
        pv.setLayoutParams(new ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        pv.setBackgroundColor(Color.BLACK);
        pv.setShutterBackgroundColor(Color.BLACK);
        pv.setUseController(true);
        pv.setControllerShowTimeoutMs(5000);
        pv.setShowBuffering(PlayerView.SHOW_BUFFERING_WHEN_PLAYING);
        pv.setKeepContentOnPlayerReset(true);
        root.addView(pv);
        // La WebView de la bibliothèque reste dessous : on la masque et on lui
        // retire le focus. Elle ne dessine plus (CPU/GPU rendus inutiles) et
        // surtout elle ne peut plus recevoir la télécommande — c'était la
        // cause des actions fantômes sur la grille pendant un film.
        if (web != null) {
            web.clearFocus();
            web.setFocusable(false);
            web.setFocusableInTouchMode(false);
            web.setVisibility(View.INVISIBLE);
        }
        pv.setFocusable(true);
        pv.setFocusableInTouchMode(true);
        pv.requestFocus();
        this.view = pv;
        // Barre de titre : remplie ici. Le module natif ne connaît pas la classe
        // R de l'application (le layout est surchargé côté app), d'où la
        // recherche par nom de ressource.
        this.titleView = findText(pv, "fileify_title");
        this.metaView = findText(pv, "fileify_meta");
        this.timeView = findText(pv, "fileify_time");
        if (titleView != null && title != null && !title.isEmpty()) titleView.setText(title);
        updateMeta();

        ExoPlayer p = new ExoPlayer.Builder(act)
                .setRenderersFactory(renderers(act))
                .build();
        p.setAudioAttributes(new AudioAttributes.Builder()
                .setUsage(C.USAGE_MEDIA)
                .setContentType(C.AUDIO_CONTENT_TYPE_MOVIE)
                .build(), true);
        p.setHandleAudioBecomingNoisy(true);
        p.setVolume(volume);
        // Les sous-titres restent gérés par la WebView (VTT posés à côté) :
        // Media3 exigerait une SubtitleView, inutile pour cette étape.
        p.setTrackSelectionParameters(p.getTrackSelectionParameters().buildUpon()
                .setTrackTypeDisabled(C.TRACK_TYPE_TEXT, true)
                .build());
        p.addListener(new Player.Listener() {
            @Override
            public void onPlaybackStateChanged(int state) {
                if (state == Player.STATE_BUFFERING) {
                    if (bufferingSince == 0) bufferingSince = SystemClock.elapsedRealtime();
                } else {
                    bufferingSince = 0;
                }
                if (state == Player.STATE_READY) {
                    applyAudioSelection();
                    updateMeta();
                }
            }

            @Override
            public void onTracksChanged(Tracks tracks) {
                countAudio(tracks);
                applyAudioSelection();
                updateMeta();
            }

            @Override
            public void onIsPlayingChanged(boolean isPlaying) {
                updateCenterPlay();
            }

            @Override
            public void onPlayerError(PlaybackException error) {
                lastError = error.getErrorCodeName() + " : " + error.getMessage();
                android.util.Log.w(TAG, "erreur " + lastError);
                // Pas de Toast ici : une erreur de décodage n'est pas une fin en
                // soi. La couche JS la reçoit (lastError) et relance aussitôt
                // l'ancien moteur, qui prépare le fichier (4K → 1080p). Un
                // « Lecture impossible » clignotait donc juste avant que le
                // film démarre. Les échecs réels sont annoncés par le lecteur
                // de l'application, qui sait s'il y a un repli ou non.
            }
        });
        p.setMediaItem(MediaItem.fromUri(url));
        p.setPlayWhenReady(true);
        p.prepare();
        // Le chrono part à l'ouverture : si Media3 n'annonce même pas l'état
        // « chargement », le chien de garde doit quand même pouvoir conclure.
        bufferingSince = SystemClock.elapsedRealtime();
        watchdog.removeCallbacks(watchdogTick);
        watchdog.postDelayed(watchdogTick, 5000);
        if (startMs > 0) p.seekTo(startMs);
        this.player = p;
        pv.setPlayer(p);
        ui.removeCallbacks(timeTick);
        ui.post(timeTick);
        // Grosse pastille centrale : lecture/pause, comme l'ancien lecteur.
        View center = findView(pv, "fileify_center_play");
        if (center != null) {
            center.setOnClickListener(v -> {
                ExoPlayer pl = player;
                if (pl == null) return;
                if (pl.isPlaying()) pl.pause(); else pl.play();
            });
        }
        View audioBtn = findView(pv, "fileify_audio_btn");
        if (audioBtn != null) audioBtn.setOnClickListener(v -> openAudioPicker());
        // ±10 s comme l'ancien lecteur (Media3 utilise 5 s par défaut, ce qui
        // ne correspondait plus aux libellés des boutons).
        View rew = findView(pv, "exo_rew");
        if (rew != null) rew.setOnClickListener(v -> seekBy(-10000));
        View ffwd = findView(pv, "exo_ffwd");
        if (ffwd != null) ffwd.setOnClickListener(v -> seekBy(10000));
        updateCenterPlay();

        OnBackPressedCallback cb = new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                close();
            }
        };
        this.back = cb;
        // getActivity() est typé Activity : seul un ComponentActivity porte le
        // dispatcher (c'est le cas de l'activité Capacitor).
        if (act instanceof androidx.activity.ComponentActivity) {
            androidx.activity.ComponentActivity ca = (androidx.activity.ComponentActivity) act;
            ca.getOnBackPressedDispatcher().addCallback(ca, cb);
        }
    }

    /** Fabrique de renderers : décodeurs de la TV, repli logiciel si codé. */
    private DefaultRenderersFactory renderers(Activity act) {
        return new DefaultRenderersFactory(act) {
            @Override
            protected androidx.media3.exoplayer.audio.AudioSink buildAudioSink(
                    android.content.Context context, boolean enableFloatOutput,
                    boolean enableAudioTrackPlaybackParams) {
                // Même précaution que le lecteur audio historique : certaines TV
                // (TCL) acceptent l'AC3 en passthrough mais leur AudioTrack refuse
                // de démarrer (status -1), d'où un son haché. On ne déclare que le
                // PCM : ExoPlayer décode alors l'AC3 en PCM, ce qui s'entend
                // toujours. Le passthrough Dolby reste à activer explicitement.
                return new DefaultAudioSink.Builder(context)
                        .setAudioCapabilities(new AudioCapabilities(
                                new int[]{C.ENCODING_PCM_16BIT, C.ENCODING_PCM_FLOAT}, 6))
                        .setEnableFloatOutput(enableFloatOutput)
                        .setEnableAudioTrackPlaybackParams(enableAudioTrackPlaybackParams)
                        .build();
            }
        }
                .setEnableDecoderFallback(true)
                // SANS ce mode, Media3 n'essaie JAMAIS le décodeur FFmpeg :
                // l'AC3/DTS part au MediaCodecAudioRenderer, qui échoue en
                // NO_UNSUPPORTED_TYPE et coupe la lecture. ON = matériel
                // d'abord, logiciel seulement si la TV ne sait pas décoder.
                .setExtensionRendererMode(DefaultRenderersFactory.EXTENSION_RENDERER_MODE_ON);
    }

    /** « 0:06 » / « 1:02:03 », exactement comme l'ancien lecteur. */
    private static String fmt(long ms) {
        long t = Math.max(0, ms / 1000);
        long h = t / 3600, m = (t % 3600) / 60, s = t % 60;
        return h > 0
                ? String.format(Locale.US, "%d:%02d:%02d", h, m, s)
                : String.format(Locale.US, "%d:%02d", m, s);
    }

    private void updateTime() {
        TextView t = timeView;
        ExoPlayer p = player;
        if (t == null) return;
        long pos = p == null ? 0 : Math.max(0, p.getCurrentPosition());
        long dur = p == null ? 0 : p.getDuration();
        if (dur == C.TIME_UNSET || dur < 0) dur = 0;
        String text = fmt(pos) + " / " + fmt(dur);
        SpannableString s = new SpannableString(text);
        int sep = text.indexOf(" / ");
        s.setSpan(new ForegroundColorSpan(0x73FFFFFF), sep, sep + 3,
                Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
        t.setText(s);
    }

    private void seekBy(long deltaMs) {
        ExoPlayer p = player;
        if (p == null) return;
        long target = p.getCurrentPosition() + deltaMs;
        long duration = p.getDuration();
        if (duration == C.TIME_UNSET) duration = Long.MAX_VALUE;
        p.seekTo(Math.max(0, Math.min(target, duration)));
    }

    /** Pastille centrale : visible uniquement quand la lecture est en pause. */
    private void updateCenterPlay() {
        View center = findView(view, "fileify_center_play");
        if (center == null) return;
        ExoPlayer p = player;
        boolean paused = p != null && !p.isPlaying()
                && p.getPlaybackState() != Player.STATE_IDLE;
        center.setVisibility(paused ? View.VISIBLE : View.GONE);
    }

    /** Sélecteur de piste audio natif (la feuille « Audio » d'avant). */
    private void openAudioPicker() {
        ExoPlayer p = player;
        Activity act = activity;
        if (p == null || act == null) return;
        try {
            new androidx.media3.ui.TrackSelectionDialogBuilder(act, "Piste audio", p, C.TRACK_TYPE_AUDIO)
                    .build()
                    .show();
        } catch (Exception e) {
            android.util.Log.w(TAG, "pistes audio : " + e);
        }
    }

    /** Vue de l'habillage trouvée par son nom (le plugin ne connaît pas le R de l'app). */
    private View findView(PlayerView pv, String name) {
        if (pv == null) return null;
        int id = pv.getResources().getIdentifier(name, "id", pv.getContext().getPackageName());
        return id == 0 ? null : pv.findViewById(id);
    }

    private TextView findText(PlayerView pv, String name) {
        View v = findView(pv, name);
        return v instanceof TextView ? (TextView) v : null;
    }

    /** Méta sous le titre : définition réellement décodée et pistes audio. */
    private void updateMeta() {
        TextView m = metaView;
        if (m == null) return;
        StringBuilder b = new StringBuilder();
        int w = videoWidth(), h = videoHeight();
        if (w > 0 && h > 0) b.append(w).append("×").append(h);
        if (audioCount > 0) {
            if (b.length() > 0) b.append(" · ");
            b.append(audioCount).append(audioCount > 1 ? " pistes audio" : " piste audio");
        }
        m.setText(b.toString());
    }

    private void countAudio(Tracks tracks) {
        int n = 0;
        for (Tracks.Group g : tracks.getGroups()) {
            if (g.getType() != C.TRACK_TYPE_AUDIO) continue;
            n += g.getMediaTrackGroup().length;
        }
        audioCount = n;
    }

    /** Applique la piste audio demandée (index à plat, comme l'ancien lecteur). */
    private void applyAudioSelection() {
        ExoPlayer p = player;
        if (p == null) return;
        int seen = 0;
        TrackSelectionOverride chosen = null;
        for (Tracks.Group g : p.getCurrentTracks().getGroups()) {
            if (g.getType() != C.TRACK_TYPE_AUDIO) continue;
            for (int i = 0; i < g.getMediaTrackGroup().length; i++) {
                if (seen == wantedAudio) {
                    chosen = new TrackSelectionOverride(g.getMediaTrackGroup(), i);
                }
                seen++;
            }
        }
        audioCount = Math.max(audioCount, seen);
        if (chosen == null) return;
        try {
            p.setTrackSelectionParameters(p.getTrackSelectionParameters().buildUpon()
                    .clearOverrides()
                    .addOverride(chosen)
                    .build());
            activeAudio = wantedAudio;
        } catch (Exception e) {
            lastError = "Piste audio : " + e.getMessage();
        }
    }

    public void selectAudio(int index) {
        wantedAudio = Math.max(0, index);
        applyAudioSelection();
    }

    public void play() { if (player != null) player.play(); }

    public void pause() { if (player != null) player.pause(); }

    public void seekTo(long ms) {
        if (player != null) player.seekTo(Math.max(0, ms));
    }

    public void setVolume(float v) {
        if (player != null) player.setVolume(Math.max(0f, Math.min(1f, v)));
    }

    public void close() {
        Activity act = activity;
        if (act != null && back != null) {
            try { back.remove(); } catch (Exception ignored) { }
        }
        back = null;
        PlayerView pv = view;
        view = null;
        ExoPlayer p = player;
        player = null;
        if (pv != null) {
            try { pv.setPlayer(null); } catch (Throwable ignored) { }
            if (pv.getParent() instanceof ViewGroup) {
                ((ViewGroup) pv.getParent()).removeView(pv);
            }
        }
        if (p != null) {
            try { p.stop(); } catch (Throwable ignored) { }
            try { p.release(); } catch (Throwable ignored) { }
        }
        if (webView != null) {
            try {
                // La bibliothèque reprend la main : de nouveau visible, focusable
                // et au premier plan pour la télécommande.
                webView.setVisibility(View.VISIBLE);
                webView.setFocusable(true);
                webView.setFocusableInTouchMode(true);
                webView.requestFocus();
            } catch (Exception ignored) { }
        }
        webView = null;
        activity = null;
        watchdog.removeCallbacks(watchdogTick);
        ui.removeCallbacks(timeTick);
        bufferingSince = 0;
        titleView = null;
        metaView = null;
        timeView = null;
        audioCount = 0;
        activeAudio = 0;
        wantedAudio = 0;
    }

    /* ---------- État (lu par la WebView pour ses propres indicateurs) ---------- */

    public boolean isOpen() { return player != null; }

    public long positionMs() { return player == null ? 0 : player.getCurrentPosition(); }

    public long durationMs() {
        if (player == null) return 0;
        long d = player.getDuration();
        return d == C.TIME_UNSET ? 0 : d;
    }

    public long bufferedMs() { return player == null ? 0 : player.getBufferedPosition(); }

    public boolean isPlaying() {
        return player != null && player.isPlaying();
    }

    public int videoWidth() {
        Format f = player == null ? null : player.getVideoFormat();
        return f == null || f.width < 0 ? 0 : f.width;
    }

    public int videoHeight() {
        Format f = player == null ? null : player.getVideoFormat();
        return f == null || f.height < 0 ? 0 : f.height;
    }

    public int audioTrackCount() { return audioCount; }

    public int activeAudioIndex() { return activeAudio; }

    public String error() { return lastError == null ? "" : lastError; }

    public List<String> audioLabels() {
        List<String> out = new ArrayList<>();
        ExoPlayer p = player;
        if (p == null) return out;
        for (Tracks.Group g : p.getCurrentTracks().getGroups()) {
            if (g.getType() != C.TRACK_TYPE_AUDIO) continue;
            for (int i = 0; i < g.getMediaTrackGroup().length; i++) {
                Format f = g.getMediaTrackGroup().getFormat(i);
                StringBuilder b = new StringBuilder();
                if (f.label != null) b.append(f.label);
                if (f.language != null && !"und".equals(f.language)) {
                    if (b.length() > 0) b.append(" · ");
                    b.append(f.language);
                }
                if (f.channelCount > 0) {
                    if (b.length() > 0) b.append(" · ");
                    b.append(f.channelCount).append(" canaux");
                }
                out.add(b.length() > 0 ? b.toString() : "Piste audio " + (out.size() + 1));
            }
        }
        return out;
    }
}
