# KLASS

Application web sociale : 4 pages (Visite, Messages, Groupes, Profil), onboarding en 3 étapes, 4 langues (Français / English / Español / العربية), 6 thèmes, numéros uniques `O` + 6 chiffres commençant par 6 (ex. `O612345`), messages, groupes et appels vidéo.

Le fichier `index.html` est le HTML d'origine, **intouché** (ni design ni code modifié). Tout le branchement réel vit dans `app.js`, qui se contente de connecter l'app aux services — il ne recrée rien.

## Comment ça marche

- **Données** : l'app parlait à l'origine à une API `records.*` (Meta AI) via `POST actions`. `app.js` intercepte ces appels et les route vers **Supabase** (tables `profiles`, `messages`, `groups`, `group_members`, `follow_requests`, `group_messages`, `typing`, `photos`…). Les réponses gardent exactement la forme attendue par l'app.
- **Signalisation vidéo** : `window.BroadcastChannel` est remplacé par une classe adossée à **Supabase Realtime broadcast** (un channel par salon). Les messages `{join, offer, answer, ice, leave}` circulent comme avant.
- **Vidéo** : `window.RTCPeerConnection` est remplacée par une fausse classe adossée à **LiveKit** (10 à 25 personnes). Une seule Room LiveKit par salon vidéo (nom = nom du salon, ex. `klass-video-group-<id>`). Les pistes locales sont celles du `getUserMedia` de l'app : les boutons micro/caméra continuent de marcher. Le token est créé **côté serveur** par `/api/livekit-token` — jamais dans le navigateur.

## Structure des fichiers

| Fichier | Rôle |
|---|---|
| `index.html` | L'app (HTML d'origine, intouché sauf une ligne `<script src="app.js">` avant `</body>`) |
| `app.js` | Shim : fetch `actions` → Supabase, BroadcastChannel → Realtime, fausse RTCPeerConnection → LiveKit |
| `supabase.sql` | Schéma complet : tables, RLS, Realtime, bucket Storage `photos`, nettoyage auto (photos > 24 h, typing > 1 h) |
| `vercel.json` | Config minimale (site statique + fonctions `api/`) |
| `api/config.js` | Fonction serverless : renvoie `{SUPABASE_URL, SUPABASE_ANON_KEY, LIVEKIT_URL}` (valeurs publiques uniquement) |
| `api/livekit-token.js` | Fonction serverless : crée un token LiveKit (POST `{room, identity, name}` → `{token, url}`) |
| `package.json` | Dépendance `livekit-server-sdk` (pour `api/livekit-token.js`) |
| `.env.example` | Modèle des variables d'environnement (sans vraies valeurs) |
| `.gitignore` | Ignore `.env.local`, `config.js` local et `node_modules/` |

## Installation

### 1. Supabase

1. Crée un projet sur [supabase.com](https://supabase.com) (compte gratuit).
2. Dans l'éditeur SQL du projet, colle et exécute tout le contenu de `supabase.sql`.
3. Vérifie : les 12 tables existent, le bucket `photos` est créé, et la publication Realtime contient `messages` et `follow_requests`.
4. Si `pg_cron` est activé sur le projet, vérifie `SELECT jobname FROM cron.job;` → `klass-cleanup-hourly` doit apparaître. Sinon, le nettoyage des photos ne se fait pas tout seul (voir le commentaire dans `supabase.sql` : appel manuel ou cron Vercel).
5. Note l'URL du projet (`https://xyzcompany.supabase.co`) et la clé **anon** (publique) dans Settings → API. Ne prends jamais la clé `service_role`.

### 2. LiveKit (obligatoire pour la vidéo)

1. Crée un compte gratuit sur [LiveKit Cloud](https://cloud.livekit.io) (vérification email).
2. Crée un projet et note `LIVEKIT_URL` (ex. `wss://klass-xxxx.livekit.cloud`), la clé API et le secret.
3. Ces 3 valeurs iront **uniquement** dans les variables d'environnement Vercel, jamais dans le code.

### 3. Déploiement (GitHub + Vercel)

1. Crée un repo GitHub nommé `KLASS` et pousse tous les fichiers de ce dossier (sauf `.env.local` et `config.js`, ignorés par `.gitignore`).
2. Sur [vercel.com](https://vercel.com), importe le repo. Vercel détecte le site statique + les fonctions `api/`.
3. Dans Settings → Environment Variables du projet Vercel, ajoute :
   - `SUPABASE_URL`
   - `SUPABASE_ANON_KEY`
   - `LIVEKIT_URL`
   - `LIVEKIT_API_KEY`
   - `LIVEKIT_API_SECRET`
4. Redéploie. L'URL Vercel est l'adresse du site.

### 4. Lancer en local (sans Vercel)

```bash
# Servir le dossier en statique (n'importe quel serveur statique convient) :
npx serve .
# ou : python3 -m http.server 8080
```

En local, `/api/config` n'existe pas : crée un fichier `config.js` **à la racine, à côté de `index.html`** (il est gitignoré, ne le committe jamais) :

```html
<script>
  window.KLASS_CONFIG = {
    SUPABASE_URL: "https://xyzcompany.supabase.co",
    SUPABASE_ANON_KEY: "ta-clé-anon",
    LIVEKIT_URL: "wss://klass-xxxx.livekit.cloud"
  };
</script>
```

⚠️ **Ce `config.js` local ne remplace pas `/api/livekit-token`** : en local, les appels vidéo ne marcheront pas sans la fonction serverless (il faut Vercel, ou `vercel dev`).

## Comment tester

1. **Créer 2 profils** : ouvre le site dans deux navigateurs (ou un navigateur + un téléphone), passe l'onboarding avec deux pseudos différents. Vérifie que chaque profil reçoit un numéro `O6...` différent, et que les deux lignes apparaissent dans la table `profiles` de Supabase.
2. **Numéro unique** : le numéro est vérifié avant insertion ; en cas de doublon, l'app affiche « Numéro déjà pris, réessaie. » (la colonne `profiles.number` est `UNIQUE`).
3. **Envoyer un message** : depuis le profil 1, ajoute le profil 2 comme ami avec son numéro `O...`, le profil 2 accepte la demande dans son Profil, puis envoie un message. Il doit arriver chez l'autre (délai max ~3 s, voir limites).
4. **Créer un groupe** : depuis Groupes, crée un groupe avec les deux profils, envoie un message dedans. Vérifie les lignes dans `groups`, `group_members` et `group_messages`.
5. **Appel vidéo (2 appareils)** : depuis un groupe (ou une conversation), clique sur « Appel vidéo » sur les deux appareils. Les deux flux doivent apparaître dans la grille, micro coupé par défaut à l'entrée. Pour tester 10 à 25 personnes, ouvre le même salon sur plusieurs appareils/navigateurs.

## Variables d'environnement (Vercel)

| Variable | Obligatoire | Rôle |
|---|---|---|
| `SUPABASE_URL` | Oui | URL du projet Supabase |
| `SUPABASE_ANON_KEY` | Oui | Clé anon (publique) Supabase |
| `LIVEKIT_URL` | Oui (vidéo) | URL wss du projet LiveKit Cloud |
| `LIVEKIT_API_KEY` | Oui (vidéo) | Clé API LiveKit (serveur uniquement) |
| `LIVEKIT_API_SECRET` | Oui (vidéo) | Secret LiveKit (serveur uniquement, jamais exposé) |

Sans les variables Supabase, l'app affiche une erreur claire (« Configuration Supabase manquante »). Sans les variables LiveKit, `/api/livekit-token` renvoie une erreur 500 et les appels vidéo ne démarrent pas (le reste du site continue de marcher).

## Limites connues (honnêtes)

- **Pas de session** : l'app d'origine ne garde rien entre deux visites (zéro localStorage). Fermer l'onglet = retour à l'onboarding, il faut recréer un profil (avec un nouveau numéro). C'est le comportement du HTML d'origine, pas un bug du branchement.
- **Pas de photo, pas de création de post** : le HTML ne contient aucun bouton d'upload de photo ni de création de post (`klass_posts` est seulement listé). Le bucket `photos` et la table `photos` sont prêts dans `supabase.sql`, mais l'interface pour les utiliser n'existe pas dans le HTML — il ne fallait rien inventer.
- **Messages : délai max ~3 s** : l'app rafraîchit ses listes par polling toutes les 3 s (pas de WebSocket côté app). Realtime Supabase n'est utilisé que pour la signalisation vidéo. Un message envoyé arrive donc chez l'autre en 3 s maximum, pas instantanément.
- **Vidéo : LiveKit, pas de mesh** : le WebRTC mesh d'origine (même navigateur seulement via BroadcastChannel) est remplacé par LiveKit, qui tient 10 à 25 personnes. Il faut un compte LiveKit Cloud gratuit et les 3 variables d'environnement. Les appels ne marchent pas en local sans `vercel dev` (pas de `/api/livekit-token`).
- **Sécurité : RLS permissive par design** : l'app n'a pas d'authentification (accès par numéro `O...`, pas de mot de passe), donc les politiques RLS autorisent le rôle `anon` en lecture/écriture sur toutes les tables. Conséquence : n'importe qui connaissant l'URL Supabase peut lire/écrire les données, et n'importe qui peut obtenir un token LiveKit pour n'importe quelle salle via `/api/livekit-token`. C'est assumé pour cette phase ; à durcir dès qu'une authentification sera ajoutée.
- **Photos : 24 h** : les photos (quand l'upload existera) s'effacent après 24 h via le job `pg_cron` — seulement si `pg_cron` est activé sur le projet Supabase.
- **Non testé en conditions réelles** : le branchement a été vérifié par relecture et par tests simulés (Node), mais pas encore contre une vraie base Supabase ni un vrai compte LiveKit. Premier déploiement = premier test réel (voir « Comment tester »).
