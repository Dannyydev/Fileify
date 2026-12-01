# Architecture Fileify

## 1. Arborescence

| Dossier | Rôle | Git |
|---|---|---|
| `app/` | **Seul code source** : HTML/CSS/JS vanilla, aucune dépendance obligatoire | versionné |
| `builds/android/` | Projet Android généré par Capacitor (`npx cap add android`) + APK signée | ignoré (régénérable) |
| `builds/web/` | Copie statique de `app/` pour hébergement web | ignoré |
| `builds/windows/` | Futur : Tauri/Electron pointant sur `app/` | ignoré |
| `builds/scripts/` | Scripts de build par plateforme | versionné |
| `.github/workflows/` | Build APK + Release GitHub | versionné |

Règle d'or : on ne modifie **jamais** un fichier dans `builds/` à la main ;
on modifie `app/` puis on reconstruit.

## 2. Pourquoi Capacitor (et pas juste un APK WebView maison)

HTML/CSS/JS seul ne peut pas : lire un dossier SMB/NAS, lancer un lecteur vidéo
natif, ni télécharger/installer un APK. **Capacitor** (web → natif) conserve
100 % du code `app/` et ajoute la couche native. Alternative plus simple à
court terme : une WebView Android native, mais Capacitor évite d'écrire du
Kotlin pour chaque fonctionnalité.

**Contrainte NAS importante :** les navigateurs/WebView ne peuvent pas lister
`smb://…`. Il faudra un plugin natif :
- option A (simple, Android TV) : **SAF (Storage Access Framework)** — l'utilisateur
  autorise un dossier partagé/local une fois ;
- option B (vrai SMB sur NAS) : plugin Capacitor custom en Kotlin avec une
  bibliothèque SMB (ex. jcifs-ng), qui liste le dossier et renvoie les fichiers
  à JS via `storage.js` (interface déjà prête, implémentation démo/mock incluse).

La lecture vidéo se fera via **ExoPlayer** (plugin natif) ou intent vers le
lecteur par défaut.

### Médiathèque : films, séries et catégories — `app/js/library.js`
Le dossier choisi n'est pas une simple liste de fichiers : il est classé.

| Dossier | Reconnu comme | Critère |
|---|---|---|
| fichiers vidéo à la racine **et ceux rangés dans une catégorie** | **Films** | jamais un épisode de série |
| dossier avec `Saison 1`, `Season 2`, `S01` ou des fichiers `…S01E02…` | **Série** | saisons + épisodes numérotés |
| tout autre dossier | **Catégorie** | collection (« Austin Power ») ou regroupement (« Sketchs > Jarry ») |

Les films rangés dans une catégorie apparaissent donc **deux fois** : dans
« Films » (liste complète, triée par titre) et dans leur catégorie. Les
**épisodes**, eux, ne sortent jamais de leur série : ni dans « Films », ni dans
les suggestions « Contenu similaire ».

Une catégorie peut contenir des sous-catégories et/ou des séries : la
navigation reste récursive (écran « catégorie »). Les dossiers vides sont
masqués. L'affiche d'une catégorie est celle de son premier film direct ;
un simple regroupement garde une tuile neutre.

Les séries sont cherchées sur TMDB (`/search/tv`) avec les mêmes règles de
score que les films, plus une reprise **mot à mot** quand le dossier porte un
sous-titre (« X-Files Aux frontières du mal » → « X-Files : Aux frontières du
réel »). Les titres d'épisodes viennent de `/tv/{id}/season/{n}`.

### Métadonnées internes du fichier — `app/js/metadata.js`
Quand un film est renommé sur le NAS (« Le Nouveau Stagiaire.mkv »), le nom de
fichier perd le nom d'origine ; le champ **Titre** des propriétés du fichier
le garde (« Le Nouveau Stagiaire (2015) [1080p] MULTI … (The Intern) »).
Lecture sans dépendance : EBML → Segment → Info → `Title` + `Duration` ×
`TimestampScale` (MKV/WebM) et `moov/udta/meta/ilst/©nam` + `mvhd` (MP4/MOV),
sur les 4 premiers Mo. Le titre sert de **second essai** TMDB si le nom de
fichier ne donne rien. Sur l'APK, le pont natif (`readMetadata`) fournit la
même information (`title` + `durationSec`).

### Binaires embarqués (transcodage) — `app/js/transcode.js`
Deux binaires FFmpeg, aucun téléchargement au runtime :

| Où | Quoi | Rôle |
|---|---|---|
| `app/vendor/ffmpeg/` | **ffmpeg.wasm** (~32 Mo, récupéré au build par `builds/scripts/vendor-ffmpeg.sh`) | conversion audio dans le navigateur, hors-ligne |
| `builds/native/fileify-ffmpeg/` | **FFmpegKit AAR** (`com.arthenica:ffmpeg-kit-full-gpl:6.0`, 4 architectures) | conversion audio **et** downscale vidéo dans l'APK |

`transcode.js` choisit tout seul : plugin natif s'il existe
(`window.Capacitor.Plugins.FileifyFfmpeg`), sinon wasm embarqué.

**Règle d'or sur TV 1080p** : jamais de 4K décodée. Avant lecture native,
`storage.js` compare la hauteur du fichier à `device.maxHeight` et, si elle
dépasse, transcode en H.264/AAC à 1080p (`scale=-2:min(h,ih)`, jamais
d'upscale) puis lit le résultat. Même logique pour une piste audio que la TV
ne décode pas (Dolby/DTS → AAC stéréo, **vidéo copiée**, donc rapide).

On utilise l'FFmpegKit **d'origine** (`com.arthenica:6.0`, via les miroirs
Aliyun/Huawei/Google — retiré de Maven Central en avril 2025) et **pas** le
fork `dev.ffmpegkit-maintained` : celui-ci ne publie plus que `arm64-v8a` +
`x86_64`, alors que beaucoup de Google TV (dont des TCL récentes) tournent
**armeabi-v7a 32 bits** et refusent l'installation (« incompatible avec votre
téléphone »). L'original livre `arm64-v8a`, `armeabi-v7a`, `x86`, `x86_64`.
Variante `full-gpl` = libx264/x265, donc **GPL-3.0** ; `ffmpeg-kit-full` si
l'APK doit rester non-GPL (encodeur MPEG-4, qualité moindre). `minSdk` : 24.

Manifeste TV (`app/android/app/src/main/AndroidManifest.xml`) : `leanback`
**non requis** (exemple officiel Google — certaines Google TV ne déclarent
pas la feature), tactile non requis, catégorie `LEANBACK_LAUNCHER` +
bannière. Sans ça, Google TV et le Play Store TV filtrent l'APK.

Vérifié : conversion AC3 5.1 → AAC stéréo depuis le vendor local en **914 ms**
(audio décodé, 2 canaux, aucun appel réseau) ; décision de transcodage testée
sur 4K/AC3, 1080p/AAC et 1080p/AC3.

### Fiabilisation du matching par la durée — `app/js/tmdb.js`
Le champ `runtime` TMDB n'est pas dans `/search/movie` : les 5 meilleurs
candidats (titre + année + popularité) sont vérifiés via `/movie/{id}`.
Bonus/malus (`runtimeScore`) selon l'écart fichier ↔ TMDB : ≤3 min **+25**,
≤6 **+18**, ≤10 **+10**, ≤15 **+4**, ≤25 **−5**, ≤40 **−25**, au-delà **−60**.
Exemple : fichier de 75 min → « Un monde merveilleux » (78 min, +25) bat
« Un monde fragile et merveilleux » (110 min, −25).
Si le meilleur candidat reste à plus de 12 min du fichier, le bon film
n'était peut-être pas dans les résultats : on relance des recherches par
**fenêtres de 2–3 mots** du titre (« monde merveilleux » → le film de 78 min,
alors que « Un monde fragile et merveilleux » ne renvoie que celui de 110).
Le cache passe en `v5` et une entrée non vérifiée par la durée est refaite
quand la durée du fichier est connue.

### Noms abrégés (« DBS Broly ») — développement des sigles
`/search/movie` ne fait pas de recherche floue : « DBS Broly » renvoie **0
résultat** alors que le film existe (vérifié sur l'API réelle). Deux mécanismes
s'ajoutent, dans `app/js/match.js` (pur, testé) et `app/js/tmdb.js` :

- **Sigles** : un jeton de 2–5 capitales (`DBS`, `DBZ`) est compté comme un mot
trouvé quand les initiales d'une suite de mots du titre TMDB le développent —
`DBS` + *Dragon Ball Super* ✓, `DBS` + *Dragon Ball Z* ✗. Une correspondance
sur « broly » seul voit ainsi `Dragon Ball Super - Broly` passer devant
`Dragon Ball Z: Bio-Broly`.
- **Repli par jeton** : si le nom complet ne renvoie rien **et** qu'il contient
un sigle, on interroge les mots les plus longs un par un (« Broly », « Fusions »)
 jusqu'à dépasser le seuil de confiance. Sans sigle, aucun repli : chercher
« Criminel » seul pour « Esprit Criminel » ne ramènerait qu'un homonyme.

Mesuré sur la bibliothèque réelle : « DBS Broly.mkv » → *Dragon Ball Super -
Broly* (2018), « DBZ Fusions.mkv » → *Dragon Ball Z - Fusions* (1995) — les
deux renvoyaient « aucune correspondance » avant. `I, Robot`, `Coraline`,
`Vivarium`, *Les Trois Frères*… inchangés.

### Contexte du dossier parent — `folderContext()`
Un nom de fichier seul peut être trompeur : `Boys Boys Boys.mkv` rangé dans
`Florence Foresti/` n'est pas « Good Boys » mais le spectacle *Florence
Foresti : Boys Boys Boys*. La recherche exploite donc le **dossier parent**.

- `folderContext(path)` extrait le dossier parent et ignore ceux qui
  n'apportent rien : racine de la médiathèque, `Saison N`, année seule, et les
  noms génériques (`Films`, `Animation`, `Comédie`…).
- La recherche sur le **titre seul passe toujours en premier** : c'est le
  signal le plus fiable. Si son meilleur score reste sous 95, on ajoute
  `« dossier + titre »` (puis `« titre + dossier »` si c'est encore vague).
- Les candidats trouvés ainsi sont **notés contre le nom du film** ; un mot
  du dossier qui réapparaît dans le titre TMDB vaut **+25** (« Florence
  Foresti : Épilogue » bat « Epilogue » de 1994). Le dossier ne peut donc pas
  imposer un film qui ne correspond pas au titre.
- Correspondance en **multiset** des mots : un mot du titre ne peut satisfaire
  qu'un seul mot de la requête (« boys boys boys » ne peut plus valoir 100 %
  pour « Good Boys », qui n'a qu'un seul « boys »).

Vérifié sur l'API réelle : `Boys Boys Boys` → *Florence Foresti : Boys Boys
Boys* (2024, 80 min), `Épilogue` → *Florence Foresti : Épilogue* (87 min),
`Mother Fucker` → *2010* (95 min), `L'autre c'est moi` → *Gad Elmaleh* (2005,
120 min) — et sans régression sur *Un monde merveilleux*, *Inception*,
*Le Roi Lion*, *Les Trois Frères*.

### Builds et publication
`builds/scripts/build-android.sh` construit `app/android` **sur place** :
Capacitor y écrit des chemins relatifs qui ne survivent pas à un déplacement du
projet. L'APK sort dans `builds/fileify-<tag>.apk`.

Signature : `app/android/app/build.gradle` lit
`builds/keystore/keystore.properties` (ignoré par git). Sans ce fichier, l'APK
est signé avec la clé de debug — installable, mais **aucune mise à jour ne
pourra se poser par-dessus** (signature différente). La clé doit donc être
stable d'un build à l'autre.

Mise à jour : `updater.js` interroge
`https://api.github.com/repos/Dannyydev/Fileify/releases/latest`, compare
`tag_name` à `APP_VERSION` (`app/js/config.js`) et prend le premier asset
`.apk`. Une release ne doit donc contenir qu'**un seul** APK, signé avec la
clé de production — c'est pourquoi le workflow CI ne publie rien quand
`KEYSTORE_BASE64` n'est pas configuré.

### Écran de synchronisation — `#screen-sync`
Plein écran noir, une seule phrase blanche, une barre de progression rouge et
le pourcentage. Rien d'autre. Il s'affiche à chaque `loadCatalogue()` : premier
lancement comme changement de dossier dans les réglages.

`startSync()` crée l'objet de progression ; `loadCatalogue` le met dans un
`try/finally` — l'écran se ferme donc même si le scan échoue. La progression
est **réelle** : scan 0→6 %, films 6→84 % (films traités / total), séries
84→89 %, catégories 89→100 %.

Deux détails qui comptent :
- on attend une frame (avec un délai de secours de 120 ms) après l'affichage,
sinon le navigateur ne peint l'écran qu'une fois le scan terminé ;
- `requestAnimationFrame` seul bloquerait dans un onglet en arrière-plan.

### Lancement : cache d'abord, comparaison légère ensuite
Au démarrage, la bibliothèque est restaurée depuis le snapshot IndexedDB
(`getCatalogueSnapshot`) : aucun scan, aucun ffprobe, aucun appel TMDB. Elle
est utilisable immédiatement.

1,5 s plus tard, `checkLibraryChanges()` relit **seulement la liste** du
dossier (`scanMediaLibrary`, sans analyser un seul fichier) et la compare au
catalogue enregistré lors de la dernière synchro (`getCatalog`, une liste de
chemins) :
- liste identique → rien ne se passe, aucune requête supplémentaire ;
- fichier ajouté ou retiré → `loadCatalogueInner(..., { incremental: true })`.
  `builtByPath` est conservé : les fiches connues ne sont **ni sondées ni
  re-cherchées sur TMDB**, seuls les nouveaux chemins sont analysés et les
  disparus sortent de la bibliothèque. Le snapshot est réécrit ensuite.

La vérification est abandonnée si un film, un dialogue ou un autre écran est
ouvert, si une synchro manuelle tourne (`catalogueLoading`), ou si le dossier
a changé pendant le listage (`catalogueToken`). « Synchroniser » dans Réglages
reste la synchro complète (reconstruction de toutes les fiches).

### Adaptation de la bibliothèque — `app/js/optimize.js`, `transcode.js`
À la fin d'une **vraie** synchronisation (jamais au démarrage depuis le
cache), un dialogue propose de préparer les films que cette TV ne sait pas
lire. Rien n'est lancé sans accord, et tout reste consultable depuis
Réglages → « Adapter les vidéos à la TV ».

`analyzeLibrary()` construit la liste **minimale** :

| Tâche | Condition | Résultat |
|---|---|---|
| remux | conteneur absent de `CONTAINERS.direct` (AVI, TS, MPG, VOB…) | MKV `-c copy`, sans perte |
| réencodage | codec vidéo **lu dans le fichier** (ffprobe) et absent des décodeurs déclarés | H.264 borné à `device.maxHeight`, audio copié |
| downscale | source plus haute que la dalle (4K sur 1080p) **et** aucune variante adaptée dans la bibliothèque | H.264 à `device.maxHeight`, audio copié |
| audio | codec absent de la liste que la WebView décode (`aac, mp3, opus, vorbis, flac, pcm`) | piste AAC seule (5.1 si la sortie le permet, sinon stéréo) |

Le HDR est lu dans le fichier (ffprobe : transfert, primaires, Dolby Vision,
HDR10+), jamais déduit du nom. Un HDR réencodé (downscale 4K → 1080p, ou repli
après un échec de décodage) passe par le filtre `colorspace` (BT.2020/PQ vers
BT.709) : sans lui, l'image sortait grise et délavée. `zscale`/`tonemap` n'est
pas utilisé — cette chaîne fait planter ffmpeg-kit (SIGSEGV natif). La hauteur
cible est calculée en Java : `scale=...:min(largeur,hauteur)` contenait une
virgule que le parseur de ffmpeg-kit transformait en séparateur de filtres,
ce qui faisait échouer **toutes** les commandes d'encodage.

Aucune déduction si `videoCodecs`/`audioCodecs` est inconnu, et aucune tâche
audio n'est créée pour une piste que la WebView décode : on ne convertit jamais
« au cas où ». La définition n'est un motif que
dans un sens : une source plus haute que la dalle est réduite (4K → 1080p),
et une variante déjà adaptée dans la bibliothèque supprime la tâche.

### Lecture directe d'abord, adaptation seulement en cas d'échec
`storage.js:playMovie()` ne prépare plus un fichier sur une simple
présomption de codec. Seul un conteneur que la WebView ne demuxe pas (AVI,
TS, MPG…) passe par un remux `-c copy` avant l'ouverture, parce qu'il est
immédiat et sans perte.

Seule exception : une définition **supérieure à la dalle** (4K sur un écran
1080p) n'est pas une supposition mais un fait — elle est ramenée à la dalle
avant lecture, par une variante existante ou un downscale H.264 (voir
« 4K » ci-dessous).

Tout le reste est **essayé en direct**, comme VLC :
- à l'ouverture, `openPlayer()` reçoit un callback `recover()` ;
- si le décodeur vidéo refuse réellement la piste — événement `error`
  (`MEDIA_ERR_DECODE`/`SRC_NOT_SUPPORTED`) ou `videoWidth` toujours à 0 après
  8 s alors que le conteneur est ouvert — le lecteur prépare une version
  H.264 depuis le fichier **d'origine** et reprend à la même position, sans
  fermer l'interface ;
- une seule tentative, et seulement sur échec : jamais de conversion
  préventive. Si la préparation échoue, l'erreur d'origine est affichée.

L'audio suit la même logique : piste lue en direct si son codec est dans la
liste WebView, sinon seule la piste fautive est extraite en AAC
(`extractAudio`) — jamais un remux du film entier.

La file (`runAdaptationJobs`) passe **une conversion native à la fois** (le
plugin ne suit qu'une session FFmpeg), se met en pause tant que le lecteur
est ouvert, et affiche sa progression dans un panneau non bloquant
(`#optimize-panel`). Le bouton Annuler appelle `cancel()`.

**Stockage hors de la TV** : si la bibliothèque est un partage SMB
(`hôte/partage/…`), le dialogue propose `.temp/fileify` à la racine du
partage. Le choix est mémorisé côté natif (`setConversionStorage`) :

- la conversion est écrite sur la TV (FFmpeg ne sait pas écrire en SMB),
  puis copiée en `.part` sur le serveur, vérifiée et renommée ;
- la copie locale n'est supprimée qu'après succès — un NAS éteint laisse la
  conversion sur la TV et la lecture continue de fonctionner ;
- `cacheLookup()` cherche d'abord `.temp`, puis la TV : une préparation
  faite hier soir est retrouvée après redémarrage ;
- seules les tâches d'**arrière-plan** sont publiées : une préparation
déclenchée par la lecture reste locale pour démarrer sans attendre l'upload ;
- la purge (`cleanupSmbCache`) applique les mêmes durées de vie (7 j vidéo,
  30 j audio) et le même plafond de 6 Go, sur un thread séparé au démarrage.

Les dossiers dont le nom commence par un point sont ignorés par tous les
scans (local, SAF, SMB, JS) : `.temp` ne peut donc pas apparaître comme une
catégorie ni ses fichiers comme des films.

### Chargement de la médiathèque — `app/js/app.js`, `cache.js`, `metadata.js`
Le lancement relisait **4 Mo par film** pour retrouver le même titre et la même
durée, et enchaînait les films **un par un** (disque puis TMDB). Trois
changements :

1. **Métadonnées mises en cache** (`meta` d'IndexedDB, clé
   `chemin|taille|date`) : au lancement suivant, zéro octet relu. Un fichier
   remplacé (autre taille/date) est relu automatiquement.
2. **Lecture réduite** : le bloc Info (titre + durée) est en tête de fichier,
   512 Ko suffisent — au lieu de 4 Mo. Les pistes audio/sous-titres gardent
   leurs 4 Mo (`readMediaTracks`), mais uniquement à la lecture d'un film.
3. **6 films en parallèle** et **affichage progressif** : la grille se remplit
   pendant le chargement (reconstruction limitée à une fois toutes les 400 ms,
   et jamais sous le focus pour ne pas perdre la position télécommande).
Un film déjà construit n'est jamais reconstruit (`builtByPath`) : la vignette
d'une catégorie réutilise l'élément de la grille « Films ».

Mesuré sur 40 films de 8 Mo : premier chargement **20 Mo lus / 121 ms**,
rechargement **0 Mo / 33 ms** (et 0 Mo après rechargement complet de la page) ;
60 tâches de 30 ms : **1832 ms** en séquentiel contre **305 ms** à 6.

### 4K : vraie résolution, aucun downscale gratuit — `app/js/device.js`
La résolution de l'écran est mesurée en **pixels physiques** :
`screen.height × devicePixelRatio`. C'est indispensable : un WebView Android TV
sur un panneau 4K annonce souvent `1080` en pixels CSS avec un DPR de 2.
Lire `screen.height` brut faisait donc croire à un écran 1080p, et l'app
**transcodait la 4K en 1080p** au lieu de la lire.

Règles :
- la hauteur retenue est arrondie **au-dessus** au format standard le plus proche
  (mesuré 1050 → 1080p) : on préfère laisser passer que brider ;
- `maxHeight ≥ 2160` → toutes les sources 4K passent en `direct`, aucune
  conversion, et la variante 4K est choisie même si un 1080p existe à côté ;
- une source plus haute que la dalle n'est **jamais** lue telle quelle : on
  prend la variante du même film qui tient dans l'écran (4K → 1080p existant,
  zéro conversion), sinon `prepareVideo({ downscale: true })` produit un H.264
  à `device.maxHeight` (mis en cache comme toute préparation) ;
- sans écart de définition, la taille ne déclenche aucun encodage.

Choix pur dans `app/js/screen-fit.js` (`pickScreenVariant`,
`needsDownscale`) : la hauteur est comparée à `device.maxHeight`, et la
variante retenue est la plus haute qui tient (1080p plutôt que 720p).

Le lecteur affiche la résolution **réellement décodée** (`videoWidth ×
videoHeight`), ex. `4K · 3840×2160` : c'est la preuve visible qu'on lit de la
vraie 4K, indépendamment du nom du fichier.

Cas vérifiés (fonction pure `computeDisplay`) : TV 4K en 1080 CSS px + DPR 2 →
2160 px, 4K direct ; TV 4K native 3840×2160 → 2160 px, 4K direct ; TV 1080p →
1080 px, 4K downscalée ; bridge natif `getDisplayInfo()` → prioritaire. Contrôle
réel dans Chromium : un MKV 3840×2160 est décodé en 3840×2160 par le lecteur.

### Pistes audio & sous-titres du fichier — `app/js/player.js`
Le lecteur n'utilise **que ce qui est dans le fichier** : aucune piste
ajoutée à la main, aucun sous-titre venu d'ailleurs.

Les pistes sont lues dans le conteneur (`app/js/metadata.js`, bloc `Tracks`
Matroska) : type, codec, langue, canaux, nom, drapeau par défaut.
Les pistes sans langue sont numérotées (`Piste 1`, `Piste 2`) pour rester
discernables. Les sous-titres image (PGS/VobSub) ne sont pas listés : ils ne
peuvent pas devenir du WebVTT.

**Changer de piste audio** : un `<video>` ne sait pas choisir une piste dans un
conteneur. La piste choisie est donc extraite seule en AAC (`extractAudio`,
sans toucher à la vidéo) et jouée en parallèle de l'image, recalée sur elle
(position, pause, sauts) ; le résultat est en cache 30 jours par film et par
piste. Aucun remux du film entier : c'était lui qui laissait « Changement de
piste audio… » affiché sans jamais aboutir. Limite mémoire wasm :
`MAX_REMUX_BYTES` (1,2 Go).

Les libellés de la feuille Audio viennent du plugin (`streamLabel`) :
« Français (5.1) », « Anglais (7.1 Atmos) », la langue en clair et le nombre de
canaux entre parenthèses, jamais un codec brut.

**Préparer une piste non décodable** (Dolby/DTS sur la TV) : seule la piste
est extraite en AAC (`-vn -c:a aac`, 192 kbit/s stéréo), la vidéo d'origine
reste en place et le M4A est mis en cache 30 jours. La progression se lit
dans la sortie FFmpeg (`time=HH:MM:SS.cc`) : avec `-vn`, les statistiques de
session n'avancent pas et la barre restait à 1 % pendant toute l'extraction.
Mesuré sur l'émulateur Google TV (x86) : environ 12,5× la durée du film
(1 h 40 → 8 min 12 s ; épisode de 22 min → 1 min 33 s), puis attachement
immédiat ; une seconde lecture du même film part du cache (7 s du clic à
l'image et au son, sonde audio comprise).

**Prise en charge sans conversion** : quand la TV déclare le codec (Dolby,
DTS…), la piste d'origine est confiée au lecteur système (`MediaPlayer` du
plugin, piste audio seule via `selectTrack`, fichier servi par le proxy
local). `openNativeAudio / play / pause / seek / release` sont pilotés par
`player.js`, calés sur l'horloge de l'image (recalage au-delà de 0,4 s,
position relue toutes les 1,5 s). Aucun octet n'est converti : la lecture
démarre immédiatement et le 5.1 d'origine est conservé. Si l'extracteur ne
trouve aucune piste audio exploitable (codec absent de la plateforme, log
`A_AC3 is not supported`), l'appel rejette en moins de 7 s (chien de garde)
et l'extraction AAC reprend la main. Diagnostic :
`localStorage['fileify.audio.native']='1'` force la tentative native.

**Sous-titres** : pistes texte intégrées (extraites à la demande en WebVTT) +
`.srt`/`.vtt` posés à côté du film.

### Lecteur vidéo maison — `app/js/player.js`
En web, on n'utilise plus les contrôles natifs de Chrome : interface plein
écran maison (titre, badges, barre de progression, temps, son, fermer),
pilotable à la télécommande (Entrée = pause, ←/→ ±10 s, ↑/↓ volume,
Retour = fermer), contrôles masqués après 4 s.

**Audio silencieux (cause réelle)** : Chrome ne décode pas AC3, E-AC3,
DTS, DTS-HD, TrueHD, Atmos → la vidéo se lance **sans son**. Vérifié en
conditions réelles : `isAudioPlayable()` renvoie *true* pour AAC/MP3/Opus/FLAC
et *false* pour AC3/DD+/DTS/DTS-HD/Atmos/TrueHD.
Parades : `pickPlayableVariant()` bascule automatiquement sur une autre
version du même film dont l'audio est décodable (ex. 1080p AAC) et qui tient
l'écran ; sinon un message clair s'affiche (image seule, utiliser l'APK).
Sur l'APK, ExoPlayer décode/passthrough tout : aucun problème.

**Conversion audio à la volée — `app/js/audio-rescue.js`**
FFmpeg compilé en WebAssembly (ffmpeg.wasm) ré-encode **uniquement l'audio**
(Dolby Digital 5.1, E-AC3, DTS… → **AAC stéréo**) et **copie la vidéo telle
quelle** (aucune perte, pas de ré-encodage vidéo). Le lecteur propose
« Convertir le son en stéréo » quand la piste n'est pas décodable.
Limite : le fichier est chargé en mémoire wasm (≈2 Go max) ; au-delà, utiliser
l'APK (ExoPlayer décode Dolby/DTS nativement) ou un transcodage serveur.
Mesuré : fichier AC3 5.1 de test converti et **audio décodé par Chrome**
(`audioBytesDecoded` > 0), ~14× temps réel sur un court extrait.

**Sous-échantillonnage** : la version ≤ résolution de l'écran est choisie
avant lecture (media.js). Un navigateur ne peut pas réduire la résolution au
décodage ; pour du 4K/8K sur une TV 1080p qui ne sait pas décoder, le vrai
downscale passe par un transcodage serveur (Jellyfin/FFmpeg sur le NAS).

## 3. TMDB

- Auth : `Authorization: Bearer <API Read Access Token>` (https://developer.themoviedb.org/docs/authentication-application)
- Recherche : `GET /3/search/movie?query=…&language=fr-FR` (https://developer.themoviedb.org/docs/search-and-query-for-details)
- Images : `https://image.tmdb.org/t/p/w500<poster_path>` (https://developer.themoviedb.org/docs/images)
- Pipeline : nom de fichier → nettoyage (extension, `1080p`, `BluRay`…) →
  extraction éventuelle de l'année → `search/movie` → meilleur résultat
  (titre + année) → affiche/synopsis/note. Cache en `localStorage` pour ne
  pas refaire les requêtes.

## 4. Auto-update via GitHub (le point clé)

Principe : l'app interroge `GET https://api.github.com/repos/<owner>/<repo>/releases/latest`,
compare `tag_name` à `APP_VERSION`, et si plus récent, télécharge l'asset
`.apk` de la release. Voir `app/js/updater.js`.

**Limite Android (impossible à contourner) :** Android interdit l'installation
silencieuse d'un APK par une autre app. Le flux réel sera donc :
1. téléchargement en arrière-plan pendant l'utilisation ;
2. à la fin, notification / invitation « Installer la mise à jour » ;
3. ouverture de l'installeur système via `FileProvider` (`ACTION_VIEW`) —
   l'utilisateur confirme en 1 clic.

C'est le comportement standard des apps sideloadées (F-Droid, etc.).
Google Play, lui, se met à jour tout seul — mais il faut passer par le Play Store.

**CI :** au push d'un tag `v*.*.*`, GitHub Actions construit l'APK
(`builds/scripts/build-android.sh`), l'attache à une GitHub Release, et les
clients la voient au prochain lancement. Le `versionCode` Android doit
augmenter à chaque release (géré dans le script de build).

## 5. Formats vidéo / audio & adaptation à l'écran

### Résolutions prises en compte
`4320p/8K`, `3240p/6K`, `2160p/4K/UHD`, `1080p`, `720p`, `480p`
(codecs : AV1, HEVC/H.265, H.264).

**Source unique : les propriétés du fichier** (ffprobe via le plugin natif).
`app/js/media.js:parseMedia()` ne lit plus le nom que pour l'extension
(conteneur) : une release « 1080p » contenant du 4K, ou « x264 » contenant du
HEVC, affichait une qualité fausse. Sans métadonnées, la qualité reste
inconnue et `ensureMovieMedia()` relit le fichier à l'ouverture de la fiche.
Chaque objet `media` porte `fromFile: true` quand ses valeurs viennent du
fichier ; toute décision (badge, variante, downscale) l'exige. Les snapshots
antérieurs (`SNAPSHOT_VERSION < 3`) sont ignorés pour purger les qualités
déduites du titre. Les métadonnées natives sont mises en cache dans IndexedDB
sous la clé `chemin|taille|date` (`FileifyNative.stat`) : une synchro ne
relance ffprobe que sur un fichier réellement modifié.
Les badges HDR sont suspendus : le probe natif n'expose pas encore la
transfert de couleur. Mieux vaut aucun badge qu'un HDR supposé.

### Conteneurs & codecs — `app/js/formats.js`
Compatibilité classée par ce que la WebView de la TV sait réellement faire :
- **direct** : conteneurs `MP4, M4V, MOV, MKV, WebM, TS, M2TS, MTS, 3GP`.
- **remux** (conteneur inconnu de Chromium, codecs OK) : `AVI, DIVX, MPG,
  MPEG, VOB, ASF, OGM` → MKV en `-c copy`, sans perte, quelques secondes.
- **transcode** (conteneur non demuxable ; les codecs sont essayés en direct) :
  `WMV, FLV, RM/RMVB, OGV`. Vidéo MPEG-2, MPEG-4/DivX, VC-1, Theora, H.263 :
  lues directement si la TV expose un décodeur (même logiciel), sinon
  réencodées — et seulement après un échec constaté à la lecture.

L'audio n'entre **jamais** dans ce niveau : une piste WMA, DTS ou TrueHD
n'oblige pas à réencoder la vidéo, le lecteur l'extrait en AAC si besoin.

`assessFormat()` produit le badge (ex. `MKV · HEVC/H.265 · TrueHD`), un
message adapté et `needsRepair` (remux ou transcodage). Seuls les fichiers à
extension connue sont listés (`isVideoFile`).

### Préparation vidéo native — `transcodeVideo` (`builds/native/fileify-ffmpeg`)
Le plugin est l'arbitre : il sonde le fichier (FFprobe), compare le codec
vidéo à `MediaCodecList` (`getVideoCapabilities`) et choisit le **minimum** :
1. conteneur + décodeur OK et source ≤ écran → `mode: "direct"`, rien n'est copié ;
2. conteneur non demuxable → `mode: "remux"`, MKV `-c copy` (vidéo, audio,
   sous-titres) ;
3. codec absent des décodeurs (HEVC sur vieux modèle, MPEG-2, VC-1, DivX…),
   `force` (repli après un échec de lecture), ou `downscale` demandé pour une
   source plus haute que la dalle → `mode: "encode"`, borné à la hauteur de
   l'écran, **audio copié**. L'encodeur matériel `h264_mediacodec` est essayé
   d'abord (10 à 20× plus rapide, débit adapté à la hauteur) ; si le SoC le
   refuse, `libx264 -preset veryfast -crf 22` prend le relais sans échec
   visible. Sans `downscale`, la définition n'est jamais un motif d'encodage.
Chaque étape a des variantes de repli (sans sous-titres, puis AAC si l'audio
n'est pas muxable dans MKV). Le résultat est mis en cache 7 jours / 6 Go
(`video-*.mkv`) : une deuxième lecture ne réencode rien.
`storage.js:playMovie()` lit les propriétés du fichier quand elles n'ont pas
encore été relevées (`media.fromFile`), puis appelle cette préparation
uniquement si nécessaire.

### Audio — aucun réglage, la TV décide
Dolby Atmos (TrueHD Atmos, DD+ Atmos), Dolby TrueHD, DTS:X, DTS-HD MA,
DTS, Dolby Digital Plus (E-AC3), Dolby Digital (AC3), FLAC, AAC, Opus.
**Aucun sélecteur audio dans l'UI.** `device.js:detectAudioCapabilities()`
interroge l'appareil (natif : `FileifyNative.getAudioCapabilities()` —
AudioManager / MediaCodecList / passthrough Dolby) et l'app transmet
toujours la **meilleure piste** en passthrough : TV en Atmos → Atmos,
TV en Dolby → Dolby, TV en stéréo → la TV downmixe. On ne bloque jamais
une piste « trop riche ».

### Audio — la seule liste qui compte est celle de la WebView
`MediaCodecList` décrit ce que la **TV** décode, pas ce que Chromium sait lire :
une TV qui déclare AC3/E-AC3/DTS laissait donc la balise `<video>` muette, sans
que rien ne le détecte (`webkitAudioDecodedByteCount` n'existe pas dans la
WebView Android). `player.js` se base désormais sur une règle déterministe :
la WebView ne décode que `aac, mp3, opus, vorbis, flac, pcm`.
- piste dans cette liste → lecture directe par la vidéo, aucune conversion ;
- sinon → extraction de cette seule piste en AAC (5.1 conservé si
  `device.audioChannels ≥ 6`, sinon stéréo), avec progression puis reprise à
  la position courante.
Aucune option « passthrough / ne jamais convertir » : elle n'avait aucun effet
sur le son sorti de la WebView.

### Navigation télécommande (10-foot UI)
UI minimaliste : aucun paragraphe, que titre + badges + bouton ▶.
`app.js` : navigation **spatiale** réelle (voisin le plus proche selon les
positions des éléments, pas un nombre de colonnes), Entrée/Espace pour
valider, Retour (Backspace/Échap) pour revenir, focus toujours restauré
après chaque changement d'écran, cibles larges et anneau de focus épais.

Le défilement est **animé** comme sur Netflix : le focus se pose sans faire
sauter la page (`preventScroll`), puis `revealFocus()` amène doucement chaque
conteneur scrollable (page, rail de suggestions, épisodes, liste de dossiers)
avec une courbe `easeOutQuint` de 170 à 520 ms selon la distance. Une nouvelle
flèche repart de la position courante au lieu d'empiler les animations, et un
`scroll-padding` réserve la place de la barre d'onglets collante. Au retour
d'un écran, le focus mémorisé est recadré instantanément (pas de glissement
d'ouverture). La barre d'onglets et l'engrenage n'utilisent plus de
`backdrop-filter` : flou recalculé à chaque frame, il rendait le D-pad saccadé.
Dans une catégorie, chaque film sans visuel reçoit sa propre affiche de secours
(titre + dégradé) au lieu de reprendre l'affiche du dossier.

### Détection de l'écran & downscale — `app/js/device.js`
Au lancement, la résolution réelle est lue (`window.screen`, ou pont natif
`FileifyNative.getDisplayInfo()` plus tard) : `1920×1080 → 1080p`, etc.
Le badge en haut à droite l'affiche (ex. « Écran 1080p · Ampli Atmos »).

Règle de sélection (`media.js:groupAndPick`) :
1. regrouper toutes les versions du même film (même titre+année) ;
2. garder celles ≤ résolution de l'écran, prendre la plus grande, départager
   par la piste audio préférée puis le HDR ;
3. si **aucune** version ≤ écran (ex. seule version 4K sur TV 1080p) :
   plan `downscale` — ExoPlayer affiche la source réduite à la hauteur de
   l'écran (1080p). Ça marche si le décodeur de la TV gère la source 4K/8K.
   Si le décodeur ne gère pas la source (cas fréquent en 8K/6K sur TV 1080p),
   le FFmpeg embarqué réencode en H.264 à la hauteur du panneau : c'est le
   mode `transcode` de `playbackPlan()`, exécuté par le plugin natif.

L'UI affiche les badges (4K, Atmos, HDR10+…) et un avertissement
« ⚠ 4K → 1080p » quand un downscale est nécessaire, plus la liste des
versions dans la fiche détail.

## 6. Configuration : en dur vs par appareil

**En dur (identique pour tous)** — `app/js/config.js` : `TMDB_TOKEN` et
`GITHUB_REPO`. C'est le seul fichier à toucher pour la clé / le dépôt
(néanmoins : une clé en dur dans un APK se retrouve facilement par
rétro-ingénierie ; acceptable pour une clé TMDB gratuite à quota, à savoir).

**Par appareil (localStorage uniquement)** : le dossier choisi + la sortie
audio. L'utilisateur ne tape plus ni IP ni clé : écran d'installation avec
deux onglets — « Cet appareil » (stockage interne/USB) et « Réseau (NAS) »
(scan des appareils du réseau local, puis partages). Navigation par flèches
télécommande, fil d'Ariane, bouton « Dossier parent », « Utiliser ce dossier ».
Voir `app/js/browser.js` (démo web ; pont natif `FileifyNative.scanNetwork()`
/ `listDirectory()` en Capacitor).

## 7. Évolutions prévues (hors MVP actuel)

- [ ] Plugin SMB natif (option B ci-dessus)
- [ ] Lecture vidéo ExoPlayer + reprise de lecture (avec `setVideoScaling` pour le downscale)
- [x] Transcodage local (FFmpeg embarqué) quand le décodeur TV ne gère pas la source, avec remux sans perte quand seul le conteneur bloque
- [ ] Séries TV (endpoint `/3/search/tv`) — actuellement films uniquement
- [ ] Build Windows (`builds/windows/`) via Tauri pointant sur `app/`

## 8. Décisions de la 1.1.1

### Correspondance TMDB corrigée à la main — `app/js/match.js`, `app/js/app.js`

Le matching automatique ne peut pas deviner qu'un fichier est l'homonyme d'un
autre film. Un **appui long** sur une vignette (OK maintenu plus d'une seconde
sur la télécommande, ou doigt) ouvre un **sélecteur d'affiches** : jusqu'à 20
propositions TMDB pour ce fichier, affiche + titre + année, dans l'ordre du
score. Les flèches ← → parcourent le carrousel (il défile horizontalement, la
vignette visée reste centrée), OK applique, Retour referme.
Le choix met à jour la vignette et la fiche sans re-trier la grille ; un appui
court ouvre la fiche comme avant.

Le style de ce panneau (dégradé sombre, liseré fin, ombre profonde, titre
précédé d'un filet rouge et séparé par un filet) est devenu le style commun des
surfaces superposées : identifiants SMB, boîte « Adapter les vidéos », écran
Réglages, feuilles Audio / Sous-titres du lecteur, panneau de suivi et toast
(`app/css/styles.css`).

Le choix est enregistré **par fichier** (`cache.js: getRematchIds /
setRematchIds`, store `meta`) sous forme de liste d'identifiants écartés (tout
ce qui précède la position choisie) : la correction survit aux redémarrages et
aux resynchronisations. La liste est demandée au réseau sans passer par le
cache TMDB, qui contient justement la correspondance à écarter, et ignore le
seuil de confiance automatique (35) : l'utilisateur juge sur l'affiche.

### 4K : décision par capacités du décodeur, plus par résolution

`FileifyNative.canDecodeVideo({codec, width, height})` interroge
`MediaCodecInfo.VideoCapabilities.isSizeSupported()` et répond
`{known, supported, hardware}`. `screen-fit.js:needsDownscale(height, max,
decodable)` ne réduit plus une source plus haute que la dalle que si le
décodeur **refuse** cette définition ; s'il l'accepte, le fichier est lu tel
quel et le scaler de la TV réduit (aucun réencodage de deux heures, aucun
doublon de 8 Go). Sans réponse du natif, l'ancienne règle prudente s'applique.
`device.js:primeDecodeCache()` interroge le natif une fois par définition de
la bibliothèque ; `optimize.js:analyzeItem()` utilise ce cache pour ne plus
programmer de réduction inutile.

### Taille de l'APK

Deux causes de poids, corrigées dans `app/android/app/build.gradle` :

- `abiFilters 'arm64-v8a', 'armeabi-v7a'` — les variantes x86/x86_64 (34 + 29 Mo)
  ne servaient qu'aux émulateurs : l'APK passe de 134 Mo à ~40 Mo ;
- `ignoreAssetsPattern … !vendor` — `app/vendor/ffmpeg/ffmpeg-core.wasm`
  (32 Mo) ne sert qu'au navigateur ; sur la TV c'est le FFmpeg natif qui
  travaille. Il n'est plus embarqué dans l'APK.

### Tests

`cd app && npm test` (Node 22+) exécute `app/tests/` : choix de la
correspondance (rematch, seuil, épuisement) et décision d'affichage
(variante, réduction selon le décodeur). Modules purs, aucun DOM.

### Tests sur émulateur (la TV physique ne sert plus)

`builds/scripts/emulator-tv.sh` gère un émulateur Android TV local, seul
support des vérifications de bout en bout :

```
builds/scripts/emulator-tv.sh start      # crée l'AVD au besoin, démarre
builds/scripts/emulator-tv.sh build      # APK qa avec les ABI x86
builds/scripts/emulator-tv.sh install
builds/scripts/emulator-tv.sh cdp        # DevTools sur 127.0.0.1:9222
builds/scripts/emulator-tv.sh shot .temp/capture.png
builds/scripts/emulator-tv.sh stop
```

L'AVD reprend la TV TCL : Android TV (API 31 = Android 12 quand l'image est
installée, sinon API 33), **dalle 3840×2160 mais interface rendue en 1920×1080
à 320 dpi** (dpr 2, 960×540 dp : la grille réelle de l'app), 4 cœurs, 2 Go,
D-pad de télécommande. C'est exactement le fonctionnement de la TCL : l'UI
reste en 1080p, seule la vidéo utilise la définition 4K. Le NAS reste joignable
en TCP depuis le NAT ; seule la découverte SMB/DLNA (broadcast) ne traverse
pas le NAT, d'où le shim `scanNetwork` utilisé dans les scripts de test pour
injecter `192.168.1.14` dans la liste.

Ne pas remettre l'interface en 3840×2160 : la WebView rendait alors tout le
texte et les cartes en 4K, ce qui coûtait ~15 % des images au 4K (compositing,
pas décodage) et faussait les mesures. Avec l'UI en 1080p, le même clip 4K
H.264/AAC tient 24 fps sans une seule image perdue.

Limites : aucun décodeur matériel HEVC/VP9 dans l'image (le H.264 4K est décodé
en logiciel ; `canDecodeVideo` répond `supported:false` pour le HEVC 4K) ; pas
de décodeur AC3/DTS, donc pas de passthrough Dolby (le chemin natif échoue
volontairement et l'on vérifie le repli extraction) ; WebView d'émulateur plus
récente que celle de la TV. Les tests de lecture réelle se font avec de petits
clips poussés dans `/sdcard/Movies` (1080p et 4K H.264, 4K AC3, 4K HEVC), et
les positions se lisent via CDP + `FileifyExo`.

Le test du 30/11 a ainsi validé sur émulateur : bibliothèque SMB (scan du
partage `media/Films`), lecture AAC WebView avec pause/reprise, repli
extraction AC3 → AAC avec son externe calé au dixième (pause, reprise, saut +
10 s), panneau Quitter/Redémarrer au Retour, et le nouveau verrou qui empêche
une lecture muette quand ExoPlayer annonce READY puis échoue à ouvrir le
décodeur.

En 4K, avec l'UI en 1080p : clip 4K H.264/AAC lu en 3840×2160 à 24 fps sans
image perdue (badge « 4K », pause/reprise, saut) ; 4K AC3 via extraction, son
externe aligné sur l'image à ±20 ms après pause et reprise ; 4K HEVC (codec des
films du NAS) non décodable → repli réencodé en 1080p (2516×1080), fluide, sans
crash. Ce repli est plafonné à 1080p : réencoder du 4K en 4K sur un appareil
sans décodeur HEVC coûtait des heures et a provoqué un SIGSEGV dans
`libavcodec` (build x86).
