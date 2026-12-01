package com.fileify.ffmpeg;

import android.content.Context;
import android.media.AudioAttributes;
import android.media.AudioFormat;
import android.media.AudioTrack;
import android.util.Log;

/**
 * Repères stéréo du test Home Cinema (configuration 2.1).
 *
 * Chaque enceinte reçoit une courte phrase musicale (cloche douce, trois
 * notes) : l'avant gauche part à gauche, l'avant droite à droite, la centrale
 * et le caisson sur les deux canaux. Un simple bip ne permettrait pas de
 * vérifier la spatialisation.
 *
 * Au-delà de deux canaux, les repères sont des fichiers Dolby 5.1 joués en
 * passthrough (voir {@link SpeakerCueAc3}) : c'est le seul multicanal que les
 * téléviseurs transmettent réellement. Ce rendu PCM ne sert donc plus qu'au
 * repli stéréo.
 */
public final class SpeakerCue {

    private static final String TAG = "FileifySpeakerCue";
    private static final int RATE = 48000;
    private static final double DURATION = 1.5;

    private static final double[] FL = {523.25, 659.25, 783.99};
    private static final double[] FR = {587.33, 739.99, 880.00};
    private static final double[] C = {659.25, 783.99, 987.77};
    private static final double[] BL = {349.23, 440.00, 523.25};
    private static final double[] BR = {392.00, 493.88, 587.33};

    private static AudioTrack track;
    private static Thread player;

    private SpeakerCue() { }

    /** Coupe immédiatement le repère en cours (changement d'enceinte, sortie). */
    public static synchronized void stop() {
        Thread running = player;
        player = null;
        if (running != null) {
            // Ne pas attendre le thread : join(120) bloquait l'appelant (le
            // thread de l'UI) à chaque clic. Le worker vérifie `player` et
            // relâche lui-même la piste s'il est encore en vie.
            running.interrupt();
        }
        release();
    }

    /** Joue le repère en stéréo ; renvoie false si la sortie refuse de démarrer. */
    public static synchronized boolean play(Context context, String speaker, float volume) {
        stop();
        String key = speaker == null || speaker.isEmpty() ? "fl" : speaker;
        boolean sub = "sw".equals(key);
        boolean both = "c".equals(key) || sub;
        boolean left = both || "fl".equals(key) || "bl".equals(key);
        boolean right = both || "fr".equals(key) || "br".equals(key);
        short[] pcm = render(phrase(key), sub, left, right, volume);
        try {
            start(pcm);
            return true;
        } catch (Throwable error) {
            Log.w(TAG, "Repère stéréo inaudible : " + error.getMessage());
            release();
            return false;
        }
    }

    public static int durationMs() {
        return (int) Math.round(DURATION * 1000);
    }

    private static double[] phrase(String speaker) {
        switch (speaker) {
            case "fr": return FR;
            case "c": return C;
            case "bl": return BL;
            case "br": return BR;
            default: return FL;
        }
    }

    /** Ouvre la sortie puis laisse un thread écrire le repère et relâcher la piste. */
    private static void start(short[] pcm) throws Exception {
        int mask = AudioFormat.CHANNEL_OUT_STEREO;
        int min = AudioTrack.getMinBufferSize(RATE, mask, AudioFormat.ENCODING_PCM_16BIT);
        if (min <= 0) {
            throw new IllegalStateException("sortie stéréo refusée (minBuffer=" + min + ")");
        }
        int buffer = Math.max(min, Math.min(pcm.length * 2, min * 4));
        AudioTrack created = new AudioTrack.Builder()
                .setAudioAttributes(new AudioAttributes.Builder()
                        .setUsage(AudioAttributes.USAGE_MEDIA)
                        .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
                        .build())
                .setAudioFormat(new AudioFormat.Builder()
                        .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                        .setSampleRate(RATE)
                        .setChannelMask(mask)
                        .build())
                .setTransferMode(AudioTrack.MODE_STREAM)
                .setBufferSizeInBytes(buffer)
                .build();
        if (created.getState() != AudioTrack.STATE_INITIALIZED) {
            created.release();
            throw new IllegalStateException("AudioTrack non initialisé (minBuffer=" + min + ")");
        }
        track = created;
        Thread worker = new Thread(() -> {
            AudioTrack mine = created;
            try {
                mine.play();
                int offset = 0;
                while (offset < pcm.length && player == Thread.currentThread()) {
                    int written = mine.write(pcm, offset, Math.min(2048, pcm.length - offset), AudioTrack.WRITE_BLOCKING);
                    if (written <= 0) break;
                    offset += written;
                }
                Thread.sleep(80);
            } catch (InterruptedException ignored) {
                // stop() a déjà relâché la piste.
            } catch (Throwable error) {
                Log.w(TAG, "Écriture du repère interrompue : " + error.getMessage());
            }
            synchronized (SpeakerCue.class) {
                if (player != Thread.currentThread()) return;
                release();
                player = null;
            }
        }, "fileify-speaker-cue");
        player = worker;
        worker.setDaemon(true);
        worker.start();
    }

    private static void release() {
        AudioTrack current = track;
        track = null;
        if (current == null) return;
        try { current.pause(); } catch (Throwable ignored) { }
        try { current.flush(); } catch (Throwable ignored) { }
        try { current.stop(); } catch (Throwable ignored) { }
        try { current.release(); } catch (Throwable ignored) { }
    }

    private static short[] render(double[] phrase, boolean sub, boolean left, boolean right, float volume) {
        int frames = (int) (RATE * DURATION);
        double[] cue = sub ? subCue(frames) : bellCue(frames, phrase);
        double gain = gain(cue, volume);
        short[] pcm = new short[frames * 2];
        for (int i = 0; i < frames; i++) {
            short value = (short) Math.round(cue[i] * gain * 32767.0);
            pcm[i * 2] = left ? value : 0;
            pcm[i * 2 + 1] = right ? value : 0;
        }
        return pcm;
    }

    private static double gain(double[] cue, float volume) {
        double peak = 1e-9;
        for (double value : cue) peak = Math.max(peak, Math.abs(value));
        return 0.72 * Math.max(0f, Math.min(1f, volume)) / peak;
    }

    /** Cloche : trois notes espacées, partiels harmoniques, décroissance douce. */
    private static double[] bellCue(int frames, double[] phrase) {
        double[] out = new double[frames];
        for (int note = 0; note < phrase.length; note++) {
            double freq = phrase[note];
            int start = (int) (RATE * 0.21 * note);
            int length = Math.min(frames - start, (int) (RATE * 1.0));
            for (int i = 0; i < length; i++) {
                double t = (double) i / RATE;
                double attack = Math.min(1.0, t / 0.006);
                double decay = Math.exp(-t / 0.40);
                double tone = Math.sin(2 * Math.PI * freq * t)
                        + 0.26 * Math.sin(2 * Math.PI * freq * 2.01 * t + 0.7)
                        + 0.10 * Math.sin(2 * Math.PI * freq * 3.03 * t + 1.3);
                out[start + i] += attack * decay * tone;
            }
        }
        smooth(out, frames);
        return out;
    }

    /** Caisson : balayage 120 → 50 Hz + harmonique, attaque puis extinction. */
    private static double[] subCue(int frames) {
        double[] out = new double[frames];
        double phase = 0;
        for (int i = 0; i < frames; i++) {
            double t = (double) i / RATE;
            double freq = 120 - 70 * Math.min(1.0, t / 1.15);
            phase += 2 * Math.PI * freq / RATE;
            double attack = Math.min(1.0, t / 0.05);
            double decay = Math.exp(-Math.max(0, t - 0.5) / 0.42);
            // L'harmonique rend le grave perceptible même sur les petites
            // enceintes qui ne reproduisent pas la fondamentale.
            out[i] = (Math.sin(phase) + 0.20 * Math.sin(2 * phase)) * attack * decay;
        }
        smooth(out, frames);
        return out;
    }

    /** Évite les clics de début et de fin de buffer. */
    private static void smooth(double[] samples, int frames) {
        int fadeIn = Math.min(frames, (int) (RATE * 0.004));
        int fadeOut = Math.min(frames, (int) (RATE * 0.09));
        for (int i = 0; i < fadeIn; i++) samples[i] *= (double) i / fadeIn;
        for (int i = 0; i < fadeOut; i++) samples[frames - 1 - i] *= (double) i / fadeOut;
    }
}
