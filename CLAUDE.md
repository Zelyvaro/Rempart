# Rempart (ex-Vigil)

Bot Discord multi-serveurs + application de gestion (Windows / Android / web). Successeur de ZelyRP Control (`01-Applications/ZelyRP-Control`, ne plus le modifier : référence en lecture seule). Dépôt Zelyvaro/Rempart, appId `com.primesyntax.vigil`.

## Nom
- Renommée **Rempart** en 1.0.3 (2026-12-13) : Discord prenait `Vigil.exe` pour le jeu Steam « Vigil » et l'affichait comme jeu en cours. Avant de choisir un nom, vérifier qu'il n'est pas dans `https://discord.com/api/v9/applications/detectable` (noms et exécutables) ni sur Steam.
- Restent en « vigil » (interne, ne pas changer) : dépôt Rempart (renommé le 2026-12-25), dossier du projet, appId `com.primesyntax.vigil` (Android : sinon pas de mise à jour), variables `VIGIL_*`, payload `VIGILPK1`, clé `signing/vigil.p12`.
- Migration : l'installateur supprime l'ancienne installation (`Engine.RemoveLegacy`), l'app reprend `%APPDATA%\Vigil` (`migrateLegacyData` dans main.js). La release 1.0.3 publie aussi `Vigil-Setup-1.0.3.exe` pour les apps 1.0.2 (étape conditionnelle dans release.yml, inutile ensuite).
- Logo : `scripts/make_mark.py` (R + lumière de guet) puis `scripts/make_brand.py`.

## Architecture
- `electron/main.js` : fenêtre, barre des tâches, démarrage auto forcé (`--hidden`), mises à jour depuis les releases (`Rempart-Setup-*.exe --update --pid`), notifications.
- `electron/bot/` : bot discord.js (un module par fonction ; `defaults.js` = config par défaut d'un serveur). `electron/store.js` = SQLite (`node:sqlite`) dans userData. Token chiffré (safeStorage) dans `token.bin`.
- `electron/hub.js` + `api.js` : HTTP + WebSocket sur 0.0.0.0:47900, sert `app/`, appairage code 6 chiffres / QR, appels RPC `{t:'rpc', m, a}`.
- `app/` : interface (core.js = utilitaires et formulaires, pages-*.js = pages, app.js = routeur, connect.js = connexion mobile, demo.js = données fictives).
- `electron/bot/structure.js` : salons, rôles, permissions et réglages Discord (`channel.*`, `role.*`, `guild.audit`, `guild.edit`). Administrator toujours refusé, suppression avec `confirm` = nom exact.
- `mcp/` : serveur MCP stdio sans dépendance (`serveur.js`, `outils.js`, `client.js`), hors du paquet Electron. Appairage : `node mcp/appairer.js` ; jeton et sauvegardes dans `%USERPROFILE%\.rempart-mcp` (jamais dans le dépôt). Essai direct : `node mcp/serveur.js --appel rempart_serveurs [args.json]`.
- `installer/` : installateur WPF net48 (payload zip + "VIGILPK1"), clé Run HKCU « Rempart ».
- `android/` : Capacitor (http + cleartext), plugin `VigilNativePlugin`.

## Convive (son d'une appli ou radio dans un salon vocal, depuis la 1.1.0)
- Choix de l'utilisateur (2026-12-30) : une fonction de Rempart, pas un bot séparé. C'est donc Rempart qui apparaît dans le vocal.
- `engine/` = `RempartAudio.exe` (C# net48, `npm run engine`, embarqué dans `resources/engine`) : liste des applis, capture d'un seul processus et de ses enfants (process loopback), mixage stéréo, limiteur. Trames binaires sur stdout, commandes JSON sur stdin, s'arrête quand stdin se ferme.
- `electron/convive.js` = Opus (opusscript) + `@discordjs/voice` (DAVE via `@snazzah/davey`, obligatoire en vocal). Paquets envoyés au rythme de la capture avec `playOpusPacket`, sans AudioPlayer : pas de tampon qui prend du retard. Page `app/js/page-convive.js`, méthodes `convive.*`.
- Le volume Windows d'une appli agit sur la capture, et la couper dans le mixeur coupe l'envoi. « Entendre chez moi » désactivé = volume Windows à 0,0001, compensé à l'envoi. L'ancien volume est noté dans `convive.json` (`owed`) avant d'être baissé, puis rendu, même après un plantage ou une réouverture de l'appli.
- Sortie 7.1 (casque G432) : demander la capture en stéréo perd 14 dB, donc on capture au format de la sortie et on mixe nous-mêmes.
- Jamais proposés : Discord, le bureau (explorer, Nacre), Rempart, et toute appli dont un processus enfant est Discord (écho).
- `engine/Media.cs` = titre, pochette et télécommande par les sessions média de Windows, seulement pour l'appli diffusée (jamais les touches média globales).
- `electron/convive-spotify.js` = `spotify_cli.exe`, l'outil officiel livré avec Spotify (vérifié en 1.314) : recherche, file, lecture, sans clé ni compte développeur. `/jouer` passe par la file puis « suivant », pour que la playlist reprenne après le titre ; sinon lecture directe.
- `electron/convive-chat.js` = panneau (`panel` dans `convive.json`, supprimé à la sortie ou au démarrage suivant) et commandes. Il faut être dans le salon du bot. Discord refuse l'épinglage dans la discussion d'un vocal (« This message cannot be pinned in this channel », constaté le 2026-12-30).
- `electron/convive-profile.js` = nom (« Zelytify » par défaut) et logo portés sur le serveur pendant la diffusion (`editMe`). L'ancien profil est noté dans `worn` et rendu à la sortie. Discord peut refuser des changements de photo trop fréquents : nouvel essai 10 min plus tard.
- **Radios** (1.2.0) : `electron/convive-radios.js` = une ligne par radio (nom, flux officiel, vignette). Clé `radio:xxx` à la place du nom de l'exécutable partout (`app`, `convive.app`, `convive.join`). `engine/Radio.cs` lit le flux MP3 (décodeur ACM de Windows, passage en 48 kHz, réserve, reprise après coupure) et sort par le même `Mix.cs` que la capture : jamais de son sur le PC. Les titres ICY sont calés sur le son envoyé.
- Volume : `volumes.app` (retenu) et `volumes.radio`, remis à 5 % à chaque lancement d'une radio (demande de l'utilisateur, 2026-12-30 : trop fort dans Discord sinon). Il part avec la commande `start` / `radio`, jamais avant, pour ne pas faire hurler l'ancienne source.
- NRJ n'envoie que des codes (« 5572 - 5572 ») : le vrai titre vient de `players.nrjaudio.fm/wr_api` (champ `sg`), rien ne s'affiche s'il se tait. Une pub passe à chaque connexion à NRJ, elle vient du flux. Le site nrj.fr est derrière Cloudflare, ne pas l'utiliser.
- Pendant une radio, précédent / suivant changent de station, et le menu du panneau (`vg:cv:src`) ou `/radio` choisit la source ; la dernière appli (`last`) y reste proposée.
- Discussion du vocal (demande du 2026-12-30) : **seul le panneau reste visible**. Aucune confirmation publique ; réponses aux commandes cachées puis supprimées (`silent`), refus et erreurs cachés, effacés après 8 s (`tell`). À la pose du panneau, `tidy` retire les confirmations laissées par la 1.2.0 et avant.
- Tester sans Discord : `Convive` avec un faux bot, `target`, `blocked` et `connect` remplacés ; source sonore à amplitude 65 à 200 sur 32767 (inaudible).

## Journaux (1.3.0)
- `electron/bot/logs.js` : arrivées, départs, entrées / sorties / changements de vocal, avec nom en toutes lettres (auteur de l'embed), salon, date et heure (`<t:…:D>` à `<t:…:T>`). `voice.join|leave|move` vont aussi dans le journal de l'app, seulement si `logs.events.voice` est actif. Le bot lui-même n'est jamais noté.
- Heure d'entrée gardée en mémoire seulement (`entered`), vidée à chaque nouvelle session Discord (`ShardReady`) : mieux vaut aucune durée qu'une fausse (PC en veille, bot relancé).

## Règles
- Chaque mise à jour = release GitHub : `release-notes/vX.Y.Z.md` puis `python scripts/release.py X.Y.Z`.
- Clé Android `signing/vigil.p12` (alias vigil, mot de passe dans `signing/password.txt`) : ne jamais la régénérer ni la committer.
- Tester avec une instance isolée : `VIGIL_DATA` (dossier temporaire), `VIGIL_PORT`, `VIGIL_NOBOT=1`, `VIGIL_SNAPSHOT=<png>` (+ `VIGIL_QUERY=#demo:0:tickets`, `VIGIL_EVAL=<js>`, `VIGIL_SIZE=1440x900`). Ne jamais lancer l'app installée.
- La démo (`app/js/demo.js`) doit suivre toutes les méthodes de `electron/api.js`.
- Après un changement de `electron/bot/defaults.js` : `npm run version:sync` (régénère `app/js/defaults.js`).

## Bot sur le téléphone (1.4.0, pas encore publié)
- But : le téléphone Android fait tourner le bot quand le PC est éteint. Jamais deux bots à la fois.
- `electron/relay.js` : témoin (« lease ») écrit dans un fil privé Discord « relais-rempart » (salon de logs du serveur choisi), renouvelé chaque minute, pris par l'autre après 3 minutes de silence ou tout de suite si l'appareil le rend (fermeture, veille, arrêt de Windows). Le PC est prioritaire. Arrêt à la main = `off`, personne ne relance. Mise à jour = témoin gardé. Base + transcriptions envoyées dans le même fil, chiffrées (AES-256-GCM).
- `electron/relay-discord.js` : lecture / écriture du fil en REST. `main.js` : `relayHost` (enable, accept, disable), fichier `relay.bin` chiffré. Le token part au téléphone chiffré par ECDH P-256, jamais dans le fil.
- Android : `BotService` (service permanent) lance `libnode.so` avec `mobile/hote.js` ; configuration chiffrée par le Keystore et passée par stdin. `hote.zip` est fabriqué par `npm run android:host` (compris dans `android:sync`).
- Moteur : `mobile/moteur-arm64.tar.xz`, tiré des paquets Termux par `scripts/moteur_android.py`, déballé dans `jniLibs` (ignoré par git). APK en arm64 seulement. Sans `--use-bundled-ca`, pas de HTTPS.
- Pas de Convive ni de radios sur le téléphone (`mobile/convive-absent.js`).
- Dans l'interface, `bot.start` / `bot.stop` passent par `userStart` / `userStop`, sinon l'autre appareil relance le bot.
