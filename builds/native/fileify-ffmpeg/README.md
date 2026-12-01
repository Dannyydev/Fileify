# fileify-ffmpeg — FFmpeg natif embarqué dans l'APK

Binaire embarqué : **FFmpeg via FFmpegKit (AAR Maven Central)**, aucun
téléchargement au runtime. C'est lui qui garantit, sur la TV :

- la **conversion audio** (Dolby/DTS → AAC stéréo, vidéo copiée) quand la TV
  ne décode pas la piste d'origine ;
- le **downscale vidéo** 4K → 1080p (H.264/AAC, `scale=-2:min(h,ih)`) quand
  l'écran est 1080p et qu'aucune version 1080p n'existe déjà.

## Dépendance

```gradle
implementation 'com.arthenica:ffmpeg-kit-full-gpl:6.0'
```

C'est l'FFmpegKit **d'origine** (`com.arthenica:*`), retiré de Maven Central
le mois d'avril 2025 mais conservé par les miroirs Aliyun / Huawei / Google
(déclarés dans `app/android/build.gradle`). On ne prend PAS le fork
`dev.ffmpegkit-maintained` : il ne publie plus que `arm64-v8a` + `x86_64`,
or beaucoup de Google TV (dont des TCL récentes) tournent en **armeabi-v7a
32 bits** et refusent d'installer un APK sans bibliothèque 32 bits
(« incompatible avec votre téléphone »). L'original 6.0 livre les 4
architectures : `arm64-v8a`, `armeabi-v7a`, `x86`, `x86_64` — même API.

**Licence : GPL-3.0** (variante `full-gpl`, pour libx264/libx265). Si la
distribution de l'APK doit rester non-GPL, basculer sur
`ffmpeg-kit-full` (encodeur MPEG-4 natif, qualité moindre) dans
`android/build.gradle`.

`minSdkVersion` : le plugin demande 24 par défaut ; si le projet app est en
22, monter `minSdkVersion` à 24 dans `builds/android/app/build.gradle`.

## Intégration

Le plugin est installé au build par `builds/scripts/build-android.sh`
(`npm install file:../native/fileify-ffmpeg` puis `cap sync android`).
Côté web, `app/js/transcode.js` l'appelle via
`window.Capacitor.Plugins.FileifyFfmpeg` quand il est présent ; sinon
repli sur ffmpeg.wasm embarqué (audio uniquement).
