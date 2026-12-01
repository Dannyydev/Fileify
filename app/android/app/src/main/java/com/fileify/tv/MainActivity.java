package com.fileify.tv;

import android.content.SharedPreferences;
import android.os.Bundle;

import com.getcapacitor.BridgeActivity;

import java.io.File;

public class MainActivity extends BridgeActivity {

    @Override
    public void onCreate(Bundle savedInstanceState) {
        // Les fichiers web sont servis sous une URL fixe (https://localhost).
        // Après une mise à jour de l'APK, la WebView peut donc réutiliser
        // l'ancien JavaScript en cache. On purge uniquement le cache HTTP et
        // le cache de code quand le versionCode change : la configuration
        // (localStorage) et les identifiants ne sont pas touchés.
        int version = 0;
        try {
            version = getPackageManager().getPackageInfo(getPackageName(), 0).versionCode;
        } catch (Exception ignored) {
        }
        SharedPreferences prefs = getSharedPreferences("fileify_cache", MODE_PRIVATE);
        if (prefs.getInt("version", -1) != version) {
            deleteTree(new File(getCacheDir(), "WebView"));
            File webview = getDir("webview", MODE_PRIVATE);
            deleteTree(new File(webview, "Default/HTTP Cache"));
            deleteTree(new File(webview, "Default/Code Cache"));
            prefs.edit().putInt("version", version).commit();
        }
        super.onCreate(savedInstanceState);
        // Variante de test (com.fileify.tv.test) : WebView inspectable via ADB
        // (CDP) pour les tests automatisés. Après super.onCreate, car Capacitor
        // applique sa propre valeur (désactivée en release) à l'init du Bridge.
        // Jamais activé dans l'application publiée.
        if (getPackageName().endsWith(".test")) {
            android.webkit.WebView.setWebContentsDebuggingEnabled(true);
        }
        // Le lecteur reçoit les vidéos par le proxy local en HTTP
        // (http://127.0.0.1), alors que la page est servie en https://localhost.
        // Sans cela, la WebView peut bloquer le flux comme « mixed content ».
        if (getBridge() != null && getBridge().getWebView() != null) {
            getBridge().getWebView().getSettings().setMixedContentMode(
                    android.webkit.WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
            // Sur une TV on se déplace au focus : aucune barre de défilement ne
            // doit apparaître sur le bord, même quand Android peint ses barres
            // natives par-dessus la page.
            getBridge().getWebView().setVerticalScrollBarEnabled(false);
            getBridge().getWebView().setHorizontalScrollBarEnabled(false);
            getBridge().getWebView().setOverScrollMode(android.view.View.OVER_SCROLL_NEVER);
        }
    }

    /**
     * Le bouton Retour de la télécommande ne doit jamais rendre la main au
     * lanceur Google TV : on le transmet à l'application, qui revient à son
     * propre accueil.
     */
    @Override
    public void onBackPressed() {
        if (getBridge() == null || getBridge().getWebView() == null) return;
        getBridge().getWebView().evaluateJavascript(
                "window.dispatchEvent(new Event('fileify:back'));", null);
    }

    private static void deleteTree(File file) {
        if (file == null || !file.exists()) return;
        File[] children = file.listFiles();
        if (children != null) {
            for (File child : children) deleteTree(child);
        }
        //noinspection ResultOfMethodCallIgnored
        file.delete();
    }
}
