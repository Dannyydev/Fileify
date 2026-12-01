package com.fileify.ffmpeg;

import android.content.Context;
import android.net.Uri;
import android.util.Log;

import androidx.media3.common.C;
import androidx.media3.common.MediaItem;
import androidx.media3.exoplayer.DefaultRenderersFactory;
import androidx.media3.exoplayer.ExoPlayer;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;

/**
 * Repères Home Cinema en Dolby Digital 5.1 (AC3), joués en passthrough.
 *
 * Pourquoi pas du PCM ? Les téléviseurs (dont les TCL) n'ont qu'un mélangeur
 * stéréo : un AudioTrack 7.1 y est réduit en 2.0 avant l'ARC, donc aucun test
 * par enceinte possible. Le seul chemin multicanal réellement transmis est le
 * bitstream Dolby : ExoPlayer ouvre une sortie « offload » AC3 5.1 que le TV
 * envoie telle quelle à la barre, qui décode et adresse chaque canal.
 *
 * Les six fichiers (avant G/D, centrale, caisson, arrière G/D) contiennent la
 * phrase musicale dans UN seul canal, silence sur les autres.
 */
public final class SpeakerCueAc3 {

    private static final String TAG = "FileifySpeakerCue";
    private static final int DURATION_MS = 1500;

    private static ExoPlayer player;

    private SpeakerCueAc3() { }

    /** Un seul lecteur pour tous les repères : arrêté et rechargé à chaque fois. */
    private static ExoPlayer player(Context context) {
        if (player != null) return player;
        Context app = context.getApplicationContext();
        ExoPlayer created = new ExoPlayer.Builder(app, renderers(app)).build();
        created.setAudioAttributes(new androidx.media3.common.AudioAttributes.Builder()
                .setUsage(C.USAGE_MEDIA)
                .setContentType(C.AUDIO_CONTENT_TYPE_MUSIC)
                .build(), true);
        player = created;
        return created;
    }

    public static synchronized void stop() {
        if (player == null) return;
        try { player.stop(); } catch (Throwable ignored) { }
        try { player.clearMediaItems(); } catch (Throwable ignored) { }
    }

    public static synchronized boolean play(Context context, String speaker, float volume, int layout) {
        int resource = resource(speaker, layout);
        if (resource == 0) return false;
        try {
            File file = cueFile(context, speaker, resource, layout);
            ExoPlayer p = player(context);
            p.stop();
            p.clearMediaItems();
            p.setVolume(volume);
            p.setMediaItem(MediaItem.fromUri(Uri.fromFile(file)));
            p.prepare();
            p.play();
            return true;
        } catch (Throwable error) {
            Log.w(TAG, "Dolby 5.1 indisponible pour " + speaker + " : " + error.getMessage());
            stop();
            return false;
        }
    }

    public static int durationMs() {
        return DURATION_MS;
    }

    /** Même fabrique que le lecteur de films : décodeurs de la TV d'abord. */
    private static DefaultRenderersFactory renderers(Context context) {
        return new DefaultRenderersFactory(context) {
            @Override
            protected androidx.media3.exoplayer.audio.AudioSink buildAudioSink(
                    Context ctx, boolean enableFloatOutput, boolean enableAudioTrackPlaybackParams) {
                return new androidx.media3.exoplayer.audio.DefaultAudioSink.Builder(ctx)
                        .setAudioCapabilities(new androidx.media3.exoplayer.audio.AudioCapabilities(
                                new int[]{C.ENCODING_PCM_16BIT, C.ENCODING_PCM_FLOAT}, 6))
                        .setEnableFloatOutput(enableFloatOutput)
                        .setEnableAudioTrackPlaybackParams(enableAudioTrackPlaybackParams)
                        .build();
            }
        }
                .setEnableDecoderFallback(true)
                .setExtensionRendererMode(DefaultRenderersFactory.EXTENSION_RENDERER_MODE_ON);
    }

    private static File cueFile(Context context, String speaker, int resource, int layout) throws IOException {
        // Le nom inclut la date d'installation : sans ça, un repère régénéré
        // dans une nouvelle APK restait masqué par l'ancien fichier en cache
        // (c'est ce qui rendait le caisson muet après sa correction).
        String version = "0";
        try {
            version = String.valueOf(context.getPackageManager()
                    .getPackageInfo(context.getPackageName(), 0).lastUpdateTime);
        } catch (Exception ignored) { }
        File file = new File(context.getCacheDir(),
                "speaker_cue_" + version + "_" + (layout >= 8 ? "71_" : "") + speaker + ".eac3");
        if (file.length() > 0) return file;
        try (InputStream in = context.getResources().openRawResource(resource);
             OutputStream out = new FileOutputStream(file)) {
            byte[] buffer = new byte[8192];
            int read;
            while ((read = in.read(buffer)) > 0) out.write(buffer, 0, read);
        }
        return file;
    }

    private static int resource(String speaker, int layout) {
        if (layout >= 8) {
            switch (speaker) {
                case "fl": return R.raw.cue71_fl;
                case "fr": return R.raw.cue71_fr;
                case "c": return R.raw.cue71_c;
                case "sw": return R.raw.cue71_sw;
                case "bl": return R.raw.cue71_bl;
                case "br": return R.raw.cue71_br;
                case "sl": return R.raw.cue71_sl;
                case "sr": return R.raw.cue71_sr;
                default: return 0;
            }
        }
        switch (speaker) {
            case "fl": return R.raw.cue_fl;
            case "fr": return R.raw.cue_fr;
            case "c": return R.raw.cue_c;
            case "sw": return R.raw.cue_sw;
            case "bl": return R.raw.cue_bl;
            case "br": return R.raw.cue_br;
            default: return 0;
        }
    }
}
