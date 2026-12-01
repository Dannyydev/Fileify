# Consignes agents — Fileify

## Le dépôt n'est pas le code source

Fileify n'est **pas open source** : c'est une application distribuée, qu'on
télécharge. Le code (`app/`, `builds/`, `docs/`, `ARCHITECTURE.md`) reste sur la
machine de développement et n'est **pas** versionné.

Le dépôt public (`Dannyydev/Fileify`) sert uniquement à :

- présenter l'application (`README.md`) ;
- héberger les APK des releases, téléchargeables par tout le monde.

Règles :

- ne jamais re-committer `app/`, `builds/`, `docs/`, `ARCHITECTURE.md` ni un
  quelconque fichier de code source ;
- ne jamais joindre de source, d'archive de projet ou de fichier de build à une
  release : uniquement l'APK signé ;
- le dépôt ne doit contenir que `README.md`, `AGENTS.md` et `.gitignore`.

## Commits

- **Le moins de fichiers possible.** Une modification de code ne se commit
  pas : elle se construit et se publie en release. Seuls `README.md`,
  `AGENTS.md` et `.gitignore` changent dans le dépôt.
- Avant de committer : `git status --short`. Rien d'autre que ces fichiers ne
  doit apparaître.
- Jamais de secret : `.env`, `*.keystore`, `keystore.properties`, jetons
  GitHub/TMDB, fichiers de configuration personnelle.
- Jamais d'artefact : `.temp/`, `preview-shots/`, `builds/*.apk`, captures.
- Message en français, une ou deux phrases sur le **pourquoi** du changement,
  pas sur le détail technique. Corps court si nécessaire.
- Fin du message :

  ```
  🤖 Generated with Codebuff
  Co-Authored-By: Codebuff <noreply@codebuff.com>
  ```
- Ne pas pousser sans que la publication soit demandée.

## Collaborateurs et accès

- **Ne jamais ajouter Codebuff, l'équipe Codebuff, un bot ou un tiers en
  collaborateur** du dépôt, ni envoyer d'invitation.
- Ne pas modifier les accès, la visibilité du dépôt, les secrets Actions ou les
  paramètres du compte sans demande explicite de l'utilisateur.
- L'utilisateur gère seul les personnes qui ont accès au dépôt.

## Versions

Une release = un numéro de version, incrémenté de 0.0.1 (ex. 1.1.10 → 1.1.11).
À mettre à jour ensemble :

| Fichier | Champ |
|---|---|
| `app/js/config.js` | `APP_VERSION` |
| `app/package.json` | `version` |
| `app/package-lock.json` | `version` (2 occurrences) |
| `app/android/app/build.gradle` | `versionName` et `versionCode` (+1) |

## Construire et publier une release

Le workflow GitHub ne construit plus rien : la publication se fait depuis la
machine, avec la clé de signature de production.

1. **Vérifier** : `cd app && npm test` et `node --check` sur les fichiers
   modifiés.
2. **Construire** (JDK 17 obligatoire, Gradle 8.2.1 refuse le JDK 25) :

   ```bash
   JAVA_HOME="C:/Program Files/Java/jdk-17" GITHUB_REF_NAME=X.Y.Z \
     bash builds/scripts/build-android.sh
   # → builds/fileify-X.Y.Z.apk
   ```

3. **Contrôler l'APK** avant publication :

   ```bash
   "…/build-tools/36.0.0/aapt.exe" dump badging builds/fileify-X.Y.Z.apk | head -1
   # versionCode attendu : précédent + 1, versionName = X.Y.Z
   java -jar "…/build-tools/36.0.0/lib/apksigner.jar" verify --print-certs \
     builds/fileify-X.Y.Z.apk | grep "SHA-256"
   # empreinte de production :
   # 2e405fe0fb45081de6811266baeeda02285e2508a2c83fcdac4f9bab1f23ae1a
   ```

   Une signature différente casse les mises à jour (Android refuse de poser un
   APK d'une autre clé par-dessus l'ancien).

4. **Tester sur les TV** quand elles sont disponibles (`adb connect`, install
   `-r`, accueil, affiches, lecture), ou sur l'émulateur
   (`builds/scripts/emulator-tv.sh`).
5. **Commit + tag** (le dépôt ne contient que la doc, le tag suffit) :

   ```bash
   git add README.md AGENTS.md .gitignore
   git commit -m "…"
   git tag -a vX.Y.Z -m "Fileify X.Y.Z"
   git push origin main && git push origin vX.Y.Z
   ```

6. **Créer la release** via l'API (pas de `gh` installé ; le jeton vient de Git
   Credential Manager, scopes `repo`) :

   ```bash
   TOKEN=$(printf "protocol=https\nhost=github.com\n\n" | git credential fill \
     | sed -n 's/^password=//p')
   ```

   - `POST https://api.github.com/repos/Dannyydev/Fileify/releases` avec
     `tag_name`, `name`, `body`, `draft:false`, `prerelease:false` ;
   - `POST https://uploads.github.com/repos/Dannyydev/Fileify/releases/<id>/assets?name=fileify-vX.Y.Z.apk`
     avec `Content-Type: application/vnd.android.package-archive`.
7. **Vérifier** : la release est publiée, `releases/latest` renvoie bien le
   nouveau tag, l'asset `fileify-vX.Y.Z.apk` est présent et téléchargeable.

Une release ne contient **qu'un seul** APK : l'application prend le premier
asset `.apk` pour se mettre à jour.

## Notes de release (style obligatoire)

Format attendu, court et simple :

```markdown
### Titre simple de la mise à jour

Une ou deux phrases : ce que ça change concrètement pour la personne devant sa TV.

### Ce qui s'améliore

- **Point concret** : explication en une phrase.
- **Point concret** : explication en une phrase.
- **Le rendu ne change pas** : mêmes couleurs, mêmes effets, même présentation.

Phrase de recommandation (pour qui / pourquoi installer cette version).
```

Règles :

- français simple, pas de jargon ni de termes techniques (pas de « cache »,
  « ffprobe », « thread », « API ») ;
- 4 à 6 puces maximum, une phrase par puce ;
- dire la vérité : ne jamais inventer un gain ou une mesure ;
- pas de « Full Changelog », pas de lien de comparaison, pas de liste de
  commits, pas de signature ;
- le titre de la release reprend le thème (« Mise à jour des performances »),
  le tag porte le numéro (`v1.1.10`).

Exemple de référence :

> ### Mise à jour de l'interface
>
> C'est la mise à jour de la fluidité. En parcourant vos films à la télécommande,
> l'application répond maintenant sans saccades : les affiches se déplacent en
> douceur et la sélection suit la main.
>
> ### Ce qui s'améliore
>
> - **Navigation environ 5 fois plus fluide**, y compris sur les téléviseurs les
>   plus modestes (mesuré sur nos appareils de test).
> - **Plus d'attente en passant d'une affiche à l'autre** : l'image reste nette
>   et l'anneau de sélection apparaît immédiatement.
> - **Ouverture d'un film et page des réglages** : tout se parcourt sans à-coups.
> - **Le rendu ne change pas** : mêmes couleurs, mêmes effets, même présentation.
>
> Mise à jour recommandée pour toutes les TV, en particulier les modèles un peu
> anciens.
