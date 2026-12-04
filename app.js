/* ============================================================================
 * KLASS — app.js
 * ----------------------------------------------------------------------------
 * Branchement de l'app KLASS (React, export Meta AI — index.html INTACT)
 * sur Supabase (données) et LiveKit (vidéo).
 *
 * Ce fichier est un script CLASSIQUE (pas de module, pas de bundler).
 * Il est chargé par UNE seule ligne <script> dans index.html.
 *
 * Ce qu'il fait, sans toucher au bundle ni au visuel :
 *  1. Intercepte SYNCHRONEMENT window.fetch : seuls les POST vers "actions"
 *     (le helper B() de l'app) sont redirigés vers Supabase. Tout le reste
 *     passe par le fetch d'origine (déjà enveloppé par les scripts Meta AI).
 *  2. Remplace window.BroadcastChannel par une classe adossée à Supabase
 *     Realtime (broadcast) — UNIQUEMENT comme transport de signalisation
 *     vidéo {join, offer, answer, ice, leave}. Le média ne passe pas par là.
 *  3. Remplace window.RTCPeerConnection par une fausse classe adossée à
 *     LiveKit : UNE seule Room LiveKit par salon vidéo, les pistes locales
 *     (getUserMedia de l'app) y sont publiées, les pistes distantes sont
 *     renvoyées à l'app via ontrack, exactement comme le mesh le faisait.
 *  4. Secours caméra/micro (section 2b) : si getUserMedia échoue (pas de
 *     caméra, autorisation refusée), des pistes factices (vidéo noire +
 *     audio silencieux) sont fournies pour que l'appel parte quand même
 *     et que l'autre soit prévenu — sinon l'appel mourait en silence.
 *  5. Appel entrant (section 8) : l'app n'a aucun signal d'appel entrant,
 *     donc un appel ne sonnait jamais chez l'autre. Des canaux d'écoute
 *     ("ombre") surveillent les salons vidéo des conversations et affichent
 *     une bannière + une sonnerie quand quelqu'un appelle.
 *
 * Secrets : seule la clé ANON Supabase (publique) est utilisée, lue depuis
 * la config. Le token LiveKit est créé CÔTÉ SERVEUR (/api/livekit-token),
 * jamais dans le navigateur.
 * ========================================================================== */
(function () {
  'use strict';

  // Fetch d'origine, capturé AVANT tout shim : c'est le fetch déjà enveloppé
  // par les scripts Meta AI de la page. Il sert pour /api/config,
  // /api/livekit-token et pour toutes les requêtes hors "actions".
  var origFetch = window.fetch.bind(window);

  /* ------------------------------------------------------------------ */
  /* 0. Constantes                                                       */
  /* ------------------------------------------------------------------ */

  var URL_SUPABASE_CDN = 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/dist/umd/supabase.min.js';
  var URL_LIVEKIT_CDN = 'https://cdn.jsdelivr.net/npm/livekit-client@2/dist/livekit-client.umd.min.js';
  var DELAI_CHARGEMENT_SCRIPT_MS = 20000;
  var DELAI_OPERATION_MS = 20000;

  /* ------------------------------------------------------------------ */
  /* 1. Utilitaires                                                      */
  /* ------------------------------------------------------------------ */

  // Erreur porteuse d'un statut HTTP (400 par défaut, 409 = conflit).
  function KlassError(message, status) {
    var err = new Error(message);
    err.name = 'KlassError';
    err.status = status || 400;
    return err;
  }

  // Réponse JSON (objet Response natif : l'app fait await t.json()).
  function reponseJson(obj, status) {
    return new Response(JSON.stringify(obj), {
      status: status,
      headers: { 'content-type': 'application/json' },
    });
  }

  // Promesse avec délai maximum (évite qu'un appel bloqué fige la file).
  function avecDelai(promise, ms, message) {
    return new Promise(function (resolve, reject) {
      var timer = setTimeout(function () {
        reject(KlassError(message, 400));
      }, ms);
      promise.then(
        function (v) { clearTimeout(timer); resolve(v); },
        function (e) { clearTimeout(timer); reject(e); }
      );
    });
  }

  // Charge un script UMD par balise <script>. Résout quand le global existe.
  function chargerScript(src, nomGlobal) {
    if (nomGlobal && window[nomGlobal]) return Promise.resolve();
    return new Promise(function (resolve, reject) {
      var s = document.createElement('script');
      s.src = src;
      s.async = true;
      var timer = setTimeout(function () {
        nettoyer();
        reject(new Error('Délai dépassé pour charger ' + src));
      }, DELAI_CHARGEMENT_SCRIPT_MS);
      function nettoyer() {
        clearTimeout(timer);
        s.onload = null;
        s.onerror = null;
      }
      s.onload = function () { nettoyer(); resolve(); };
      s.onerror = function () {
        nettoyer();
        reject(new Error('Impossible de charger le script : ' + src));
      };
      (document.head || document.documentElement).appendChild(s);
    });
  }

  /* ------------------------------------------------------------------ */
  /* 2. Configuration + clients (Supabase, LiveKit)                     */
  /* ------------------------------------------------------------------ */

  // Config attendue : { SUPABASE_URL, SUPABASE_ANON_KEY, LIVEKIT_URL? }.
  // Source 1 : GET /api/config (fonction serveur). Source 2 : window.KLASS_CONFIG.
  var klassConfig = null;

  function chargerConfig() {
    return origFetch('/api/config')
      .then(function (res) {
        if (res && res.ok) return res.json().catch(function () { return null; });
        return null;
      })
      .catch(function () { return null; })
      .then(function (cfg) {
        if (cfg && typeof cfg === 'object' && (cfg.SUPABASE_URL || cfg.SUPABASE_ANON_KEY)) {
          klassConfig = cfg;
          return cfg;
        }
        if (window.KLASS_CONFIG && typeof window.KLASS_CONFIG === 'object') {
          klassConfig = window.KLASS_CONFIG;
          return window.KLASS_CONFIG;
        }
        return null;
      });
  }

  var configPromise = chargerConfig();

  // Promesse du client Supabase (rejette en français si pas de config / CDN mort).
  var supabasePromise = configPromise.then(function (cfg) {
    if (!cfg || !cfg.SUPABASE_URL || !cfg.SUPABASE_ANON_KEY) {
      throw KlassError(
        'Configuration Supabase manquante. Ajoute SUPABASE_URL et SUPABASE_ANON_KEY à /api/config ou à window.KLASS_CONFIG.',
        400
      );
    }
    return chargerScript(URL_SUPABASE_CDN, 'supabase')
      .catch(function () {
        throw KlassError(
          'Impossible de charger le client Supabase (CDN jsdelivr injoignable). Vérifie ta connexion puis réessaie.',
          400
        );
      })
      .then(function () {
        if (!window.supabase || !window.supabase.createClient) {
          throw KlassError('Client Supabase introuvable après chargement du CDN.', 400);
        }
        return window.supabase.createClient(cfg.SUPABASE_URL, cfg.SUPABASE_ANON_KEY);
      });
  });

  // Promesse du client LiveKit (bibliothèque UMD seule — pas besoin de config).
  var livekitPromise = chargerScript(URL_LIVEKIT_CDN, 'LivekitClient')
    .then(function () {
      if (!window.LivekitClient || !window.LivekitClient.Room) {
        throw new Error('Client LiveKit introuvable après chargement du CDN.');
      }
      return window.LivekitClient;
    })
    .catch(function (e) {
      var err = new Error(
        'Impossible de charger le moteur vidéo LiveKit (CDN jsdelivr injoignable). Vérifie ta connexion puis réessaie.'
      );
      window.KLASS_LIVEKIT_ERROR = err.message;
      console.error('[KLASS vidéo]', err.message, e);
      throw err;
    });
  // Marquer le rejet comme "lu" : l'erreur réelle est levée quand la vidéo
  // en a besoin (setLocalDescription), pas au chargement de la page.
  livekitPromise.catch(function () {});

  /* ------------------------------------------------------------------ */
  /* 2b. Secours caméra/micro : pistes factices si getUserMedia échoue   */
  /* ------------------------------------------------------------------ */
  // L'app poste le message "join" (celui qui prévient l'autre) UNIQUEMENT
  // après un getUserMedia réussi. Sur un appareil sans caméra/micro (ou
  // autorisation refusée), l'appel mourait donc en silence, sans jamais
  // prévenir l'autre. Si la vraie capture échoue, on fournit des pistes
  // factices (vidéo noire + audio silencieux) : l'appel part quand même,
  // l'autre voit le participant arriver, et les toggles micro/caméra de
  // l'app continuent de marcher. Dès qu'une vraie caméra est disponible,
  // ce sont les vraies pistes qui sont utilisées (le secours ne se
  // déclenche que sur échec).
  function creerFluxFactice() {
    var pistes = [];
    try {
      var canvas = document.createElement('canvas');
      canvas.width = 640;
      canvas.height = 480;
      var ctx = canvas.getContext('2d');
      if (ctx) {
        ctx.fillStyle = '#000000';
        ctx.fillRect(0, 0, 640, 480);
      }
      if (typeof canvas.captureStream === 'function') {
        var fluxVideo = canvas.captureStream(1);
        fluxVideo.getVideoTracks().forEach(function (t) { pistes.push(t); });
      }
    } catch (e) {}
    try {
      var AC = window.AudioContext || window.webkitAudioContext;
      if (AC) {
        var actx = new AC();
        var dest = actx.createMediaStreamDestination();
        dest.stream.getAudioTracks().forEach(function (t) { pistes.push(t); });
      }
    } catch (e) {}
    return new MediaStream(pistes);
  }

  function installerSecoursMedia() {
    try {
      if (navigator.mediaDevices && navigator.mediaDevices.getUserMedia) {
        var vraiGetUserMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
        navigator.mediaDevices.getUserMedia = function (contraintes) {
          return vraiGetUserMedia(contraintes).catch(function (e) {
            console.warn(
              '[KLASS vidéo] Caméra/micro indisponible (' +
                (e && e.name ? e.name : 'erreur') +
                ') : pistes factices utilisées, l’appel part quand même.'
            );
            return creerFluxFactice();
          });
        };
      }
    } catch (e) {
      console.error('[KLASS vidéo] Impossible d’installer le secours média :', e);
    }
  }
  installerSecoursMedia();

  /* ------------------------------------------------------------------ */
  /* 3. Shim window.fetch (installé SYNCHRONEMENT, en top-level)        */
  /* ------------------------------------------------------------------ */
  // Seuls les POST dont l'URL résout vers "actions" sont interceptés :
  // c'est exactement ce que fait le helper B() de l'app. Tout le reste
  // (y compris les appels des scripts Meta AI) passe au fetch d'origine.

  function estUrlActions(url) {
    try {
      var u = new URL(url, location.href);
      return u.pathname === '/actions' || u.pathname.slice(-8) === '/actions';
    } catch (e) {
      return false;
    }
  }

  function lireArgsFetch(input, init) {
    var url = '';
    var method = 'GET';
    var body;
    var aBody = false;
    if (typeof input === 'string') url = input;
    else if (typeof URL !== 'undefined' && input instanceof URL) url = input.toString();
    else if (input && typeof input === 'object') {
      if (typeof input.url === 'string') url = input.url;
      if (typeof input.method === 'string') method = input.method;
    }
    if (init) {
      if (typeof init.method === 'string') method = init.method;
      if ('body' in init && init.body !== undefined) {
        body = init.body;
        aBody = true;
      }
    }
    return { url: url, method: method, body: body, aBody: aBody, input: input };
  }

  // Point d'entrée des appels "actions" : parse le JSON, route l'action,
  // et renvoie toujours une Response JSON ({data} ou {error}).
  // L'app (B) lève une erreur si !t.ok ou si r.error est présent.
  function gererAppelActions(args) {
    var promesseCorps;
    if (args.aBody) {
      promesseCorps = Promise.resolve(
        typeof args.body === 'string' ? args.body : String(args.body || '')
      );
    } else if (args.input && typeof args.input.clone === 'function') {
      promesseCorps = args.input.clone().text().catch(function () { return ''; });
    } else {
      promesseCorps = Promise.resolve('');
    }
    return promesseCorps.then(function (brut) {
      var parsed;
      try {
        parsed = JSON.parse(brut);
      } catch (e) {
        return reponseJson({ error: 'Requête invalide.' }, 400);
      }
      var action = parsed && parsed.action;
      var actionArgs = (parsed && parsed.args) || {};
      return routerAction(action, actionArgs).then(
        function (data) { return reponseJson({ data: data }, 200); },
        function (e) {
          var status = (e && e.status) || 400;
          var message = (e && e.message) || 'Erreur inconnue.';
          return reponseJson({ error: message }, status);
        }
      );
    });
  }

  window.fetch = function (input, init) {
    var args = lireArgsFetch(input, init);
    var estPost = args.method && args.method.toUpperCase() === 'POST';
    if (estPost && estUrlActions(args.url)) {
      return gererAppelActions(args);
    }
    return origFetch(input, init);
  };

  /* ------------------------------------------------------------------ */
  /* 4. Routeur records.* → Supabase (file d'attente + mapping)         */
  /* ------------------------------------------------------------------ */

  // Collections de l'app (préfixe klass_) → tables Supabase.
  var TABLE_PAR_COLLECTION = {
    klass_profiles: 'profiles',
    klass_posts: 'posts',
    klass_comments: 'comments',
    klass_likes: 'likes',
    klass_follows: 'follows',
    klass_requests: 'follow_requests',
    klass_messages: 'messages',
    klass_groups: 'groups',
    klass_group_messages: 'group_messages',
    klass_typing: 'typing',
  };

  // Champs app (camelCase) → colonnes SQL (snake_case). Les champs absents
  // de cette table gardent leur nom tel quel.
  var CHAMPS_PAR_TABLE = {
    profiles: { createdAt: 'created_at_ms' },
    comments: { postId: 'post_id' },
    likes: { postId: 'post_id' },
    follow_requests: { from: 'from_pseudo', to: 'to_pseudo', fromNumber: 'from_number', toNumber: 'to_number' },
    messages: { from: 'from_pseudo', to: 'to_pseudo' },
    typing: { from: 'from_pseudo', to: 'to_pseudo' },
    group_messages: { groupId: 'group_id' },
    posts: {},
    follows: {},
    groups: {},
  };

  // Ligne SQL → valeur app (colonnes techniques exclues : id, clé
  // d'idempotence et created_at d'audit ne sont jamais exposés dans value).
  function versLigne(table, value) {
    var map = CHAMPS_PAR_TABLE[table] || {};
    var ligne = {};
    var cles = Object.keys(value || {});
    for (var i = 0; i < cles.length; i++) {
      var cle = cles[i];
      ligne[map[cle] || cle] = value[cle];
    }
    return ligne;
  }

  function versValeur(table, ligne) {
    var map = CHAMPS_PAR_TABLE[table] || {};
    var inverse = {};
    var cles = Object.keys(map);
    for (var i = 0; i < cles.length; i++) inverse[map[cles[i]]] = cles[i];
    var valeur = {};
    var cols = Object.keys(ligne || {});
    for (var j = 0; j < cols.length; j++) {
      var col = cols[j];
      if (col === 'id' || col === 'idempotency_key' || col === 'created_at') continue;
      valeur[inverse[col] || col] = ligne[col];
    }
    return valeur;
  }

  // Traduit une erreur Supabase en message clair en français.
  function erreurSupabase(err) {
    if (!err) return KlassError('Erreur de base de données.', 400);
    if (err.code === '23505') return KlassError('Cette donnée existe déjà.', 409);
    if (err.code === '42501' || err.code === 'PGRST301') {
      return KlassError('Accès refusé par la base de données.', 400);
    }
    var msg = err.message || 'Erreur de base de données.';
    return KlassError('Erreur de base de données : ' + msg, 400);
  }

  // --- File d'attente ---------------------------------------------------
  // Les appels records.* arrivés avant que le client Supabase soit prêt
  // sont mis en file et exécutés DANS L'ORDRE une fois le client prêt.
  // Si la config / le CDN échoue, ils sont tous rejetés avec l'erreur claire.
  var etatSupabase = 'en-attente'; // 'en-attente' | 'pret' | 'echec'
  var clientSupabase = null;
  var erreurSupabaseInit = null;
  var fileRecords = [];

  function installerSupabasePret(client) {
    etatSupabase = 'pret';
    clientSupabase = client;
    viderFileRecords();
  }

  function installerSupabaseEchec(err) {
    etatSupabase = 'echec';
    erreurSupabaseInit = err;
    var file = fileRecords.splice(0);
    for (var i = 0; i < file.length; i++) file[i].reject(err);
  }

  function viderFileRecords() {
    // Exécution séquentielle, dans l'ordre d'arrivée.
    var suivant = function () {
      if (fileRecords.length === 0) return;
      var item = fileRecords.shift();
      avecDelai(
        executerRecords(clientSupabase, item.op, item.table, item.args),
        DELAI_OPERATION_MS,
        'Délai dépassé pour l’opération.'
      ).then(item.resolve, item.reject).then(suivant);
    };
    suivant();
  }

  function routerAction(action, args) {
    args = args || {};
    if (typeof action === 'string' && action.indexOf('records.') === 0) {
      return routerRecords(action.slice(8), args);
    }
    return Promise.reject(KlassError('Action inconnue', 400));
  }

  function routerRecords(op, args) {
    var table = TABLE_PAR_COLLECTION[args.collection];
    if (!table) return Promise.reject(KlassError('Collection inconnue', 400));
    if (op !== 'list' && op !== 'create' && op !== 'replace' && op !== 'delete') {
      return Promise.reject(KlassError('Action inconnue', 400));
    }
    if (etatSupabase === 'pret') {
      return executerRecords(clientSupabase, op, table, args);
    }
    if (etatSupabase === 'echec') {
      return Promise.reject(erreurSupabaseInit);
    }
    return new Promise(function (resolve, reject) {
      fileRecords.push({ op: op, table: table, args: args, resolve: resolve, reject: reject });
    });
  }

  function executerRecords(sb, op, table, args) {
    var p;
    if (op === 'list') p = listerRecords(sb, table, args);
    else if (op === 'create') p = creerRecord(sb, table, args);
    else if (op === 'replace') p = remplacerRecord(sb, table, args);
    else p = supprimerRecord(sb, table, args);
    if (table !== 'profiles') return p;
    // §10 : mémoriser les profils vus + sauver la session à la création
    // (ou à la modification du profil courant).
    return p.then(function (res) {
      try {
        if (op === 'list' && res && Array.isArray(res.records)) {
          profilsCharges = true;
          listeProfilsComplete = res.records.length < 100;
          for (var i = 0; i < res.records.length; i++) {
            var rec = res.records[i];
            if (rec && rec.value && rec.value.pseudo) memoriserProfil(rec.value, rec.id);
          }
        }
        if (op === 'create' && args.value && args.value.pseudo) {
          memoriserProfil(args.value, res && res.id);
          sauverSession(args.value, res && res.id);
        }
        if (op === 'replace' && args.value && args.value.pseudo) {
          memoriserProfil(args.value, args.id);
          var s = lireSession();
          if (s && s.id && s.id === args.id) sauverSession(args.value, args.id);
        }
      } catch (e) {}
      return res;
    });
  }

  // --- Opérations -------------------------------------------------------

  function listerRecords(sb, table, args) {
    var limite = parseInt(args.limit, 10);
    if (!limite || limite < 1) limite = 100;
    if (limite > 1000) limite = 1000;
    return sb
      .from(table)
      .select('*')
      .order('created_at', { ascending: true })
      .limit(limite)
      .then(function (res) {
        if (res.error) throw erreurSupabase(res.error);
        var lignes = res.data || [];
        return {
          records: lignes.map(function (ligne) {
            return { id: ligne.id, value: versValeur(table, ligne) };
          }),
        };
      });
  }

  // Échappe les jokers LIKE (%, _, \) pour une comparaison exacte.
  function echapperLike(texte) {
    return String(texte).replace(/[%_\\]/g, function (c) { return '\\' + c; });
  }

  // Unicité du numéro de profil, insensible à la casse (saufId = soi-même).
  function verifierNumeroLibre(sb, numero, saufId) {
    var q = sb
      .from('profiles')
      .select('id')
      .ilike('number', echapperLike(numero))
      .limit(1);
    if (saufId) q = q.neq('id', saufId);
    return q.then(function (res) {
      if (res.data && res.data.length > 0) {
        throw KlassError('Numéro déjà pris, réessaie.', 409);
      }
    });
  }

  function creerRecord(sb, table, args) {
    var valeur = args.value || {};
    var cleIdem = args.idempotency_key || null;
    var ligne = versLigne(table, valeur);
    var idExistant = null;

    // Idempotence : si la clé existe déjà, renvoyer l'id existant.
    var etape = Promise.resolve();
    if (cleIdem) {
      etape = sb
        .from(table)
        .select('id')
        .eq('idempotency_key', cleIdem)
        .maybeSingle()
        .then(function (res) {
          if (res.data && res.data.id) idExistant = res.data.id;
        });
    }
    return etape.then(function () {
      if (idExistant) {
        if (table === 'profiles' && valeur.pseudo) apprendrePseudoLocal(valeur.pseudo);
        return { id: idExistant };
      }
      var suite = Promise.resolve();
      if (table === 'profiles' && ligne.number) {
        suite = verifierNumeroLibre(sb, ligne.number, null);
      }
      return suite
        .then(function () {
          return sb
            .from(table)
            .insert(Object.assign({}, ligne, { idempotency_key: cleIdem }))
            .select('id')
            .single();
        })
        .then(function (res) {
          if (res.error) {
            if (res.error.code === '23505') {
              if (table === 'profiles') {
                throw KlassError('Numéro déjà pris, réessaie.', 409);
              }
              if (cleIdem) {
                // Conflit sur la clé d'idempotence : re-sélectionner l'existant.
                return sb
                  .from(table)
                  .select('id')
                  .eq('idempotency_key', cleIdem)
                  .maybeSingle()
                  .then(function (r2) {
                    if (r2.data && r2.data.id) return { id: r2.data.id };
                    throw erreurSupabase(res.error);
                  });
              }
            }
            throw erreurSupabase(res.error);
          }
          var id = res.data.id;
          if (table === 'profiles' && valeur.pseudo) apprendrePseudoLocal(valeur.pseudo);
          if (table === 'groups') {
            var membres = Array.isArray(valeur.members) ? valeur.members : [];
            return synchroniserMembresGroupe(sb, id, membres, false).then(function () {
              return { id: id };
            });
          }
          return { id: id };
        });
    });
  }

  function remplacerRecord(sb, table, args) {
    var valeur = args.value || {};
    var ligne = versLigne(table, valeur);
    var suite = Promise.resolve();
    if (table === 'profiles' && ligne.number) {
      suite = verifierNumeroLibre(sb, ligne.number, args.id);
    }
    return suite
      .then(function () {
        return sb.from(table).update(ligne).eq('id', args.id);
      })
      .then(function (res) {
        if (res.error) {
          if (res.error.code === '23505' && table === 'profiles') {
            throw KlassError('Numéro déjà pris, réessaie.', 409);
          }
          throw erreurSupabase(res.error);
        }
        if (table === 'groups') {
          var membres = Array.isArray(valeur.members) ? valeur.members : [];
          return synchroniserMembresGroupe(sb, args.id, membres, true);
        }
        if (table === 'profiles' && valeur.pseudo) apprendrePseudoLocal(valeur.pseudo);
      })
      .then(function () { return {}; });
  }

  function supprimerRecord(sb, table, args) {
    var suppression = sb.from(table).delete().eq('id', args.id);
    return suppression.then(function (res) {
      if (res.error) throw erreurSupabase(res.error);
      if (table === 'groups') {
        // Nettoyage défensif (la FK devrait déjà le faire en cascade).
        return sb
          .from('group_members')
          .delete()
          .eq('group_id', args.id)
          .then(function () { return {}; });
      }
      return {};
    });
  }

  // Table group_members (group_id, member) : miroir de groups.members (JSONB).
  // Upsert avec conflit (group_id, member) ignoré.
  function synchroniserMembresGroupe(sb, groupId, membres, remplacer) {
    var propres = [];
    var vus = {};
    (membres || []).forEach(function (m) {
      var nom = String(m || '').trim();
      if (nom && !vus[nom]) {
        vus[nom] = true;
        propres.push(nom);
      }
    });
    var etape = Promise.resolve();
    if (remplacer) {
      etape = sb
        .from('group_members')
        .delete()
        .eq('group_id', groupId)
        .then(function (res) {
          if (res.error) throw erreurSupabase(res.error);
        });
    }
    return etape.then(function () {
      if (propres.length === 0) return;
      var lignes = propres.map(function (m) {
        return { group_id: groupId, member: m };
      });
      return sb
        .from('group_members')
        .upsert(lignes, { onConflict: 'group_id,member', ignoreDuplicates: true })
        .then(function (res) {
          if (res.error) throw erreurSupabase(res.error);
        });
    });
  }

  /* ------------------------------------------------------------------ */
  /* 5. BroadcastChannel → Supabase Realtime (SIGNALISATION seulement)   */
  /* ------------------------------------------------------------------ */
  // L'app ne crée des BroadcastChannel que pour la vidéo (fonction l0) :
  // les messages {join, offer, answer, ice, leave} continuent de circuler
  // exactement comme avant — c'est eux qui déclenchent la création des
  // connexions côté app. Le média, lui, passe par LiveKit (section 6).
  //
  // Remplacement installé APRÈS l'init Supabase (l'app crée ses channels
  // paresseusement, au moment de l'appel vidéo ; et on ne peut pas se
  // connecter sans Supabase puisque l'onboarding lui-même passe par
  // records.*). Si Supabase n'est pas configuré, le BroadcastChannel
  // natif reste en place.
  //
  // Repli : si l'abonnement Realtime échoue, le transport bascule sur le
  // BroadcastChannel natif (même navigateur seulement) — la signalisation
  // continue de fonctionner entre onglets.

  var NativeBroadcastChannel = window.BroadcastChannel;
  var clientRealtime = null; // client Supabase (pour les channels Realtime)

  // État de diagnostic vidéo (lu par le panneau ?debug=1 et KLASS_DEBUG).
  var diagVideo = {
    transport: null,
    statutSubscribe: null,
    dernierEnvoi: null,
    dernierRecu: null,
    room: null,
    roomConnectee: false,
    pistesRecues: 0,
    erreur: null,
    onmessageAssigne: false,
    onmessageAppels: 0,
    dernierOnmessage: null,
    erreurHandler: null,
    pcCrees: 0,
    testPc: null,
    liveKitEtape: null,
    appels: null,
    erreurAppel: null,
  };

  // Registre des canaux (pour la sonde de test du panneau ?debug=1).
  var instancesCanaux = [];

  // Contexte vidéo partagé, appris en observant la signalisation :
  // - nomRoom : nom passé au BroadcastChannel (ex. klass-video-group-<id>)
  // - identiteLocale : le peer id de l'app (rn.current = Zy() = Date.now()-random)
  // - pseudoLocal : le pseudo envoyé dans le message "join"
  var contexteVideo = { nomRoom: null, identiteLocale: null, pseudoLocal: null };

  // Peer distant du PROCHAIN message join/offer livré à l'app. C'est lui
  // que la fausse RTCPeerConnection construite juste après représente
  // (l'app appelle t0/r0 synchronement dans son handler onmessage).
  var pairEnAttente = null;

  function apprendreDeSortant(nomRoom, data) {
    if (!data || typeof data !== 'object') return;
    if (data.type === 'join' && typeof data.from === 'string') {
      contexteVideo.nomRoom = nomRoom;
      contexteVideo.identiteLocale = data.from;
      if (typeof data.pseudo === 'string') contexteVideo.pseudoLocal = data.pseudo;
    }
    // Association secondaire : la SDP envoyée est celle produite par une
    // fausse PC (retrouvée par WeakMap) → on connaît son peer distant.
    if ((data.type === 'offer' || data.type === 'answer') && data.sdp && typeof data.to === 'string') {
      var pc = pcParDescription.get(data.sdp);
      if (pc) associerPcPair(pc, data.to, null);
    }
  }

  function apprendreDEntrant(data) {
    if (!data || typeof data !== 'object') return;
    if ((data.type === 'join' || data.type === 'offer') && typeof data.from === 'string') {
      pairEnAttente = {
        id: data.from,
        pseudo: typeof data.pseudo === 'string' ? data.pseudo : 'Ami',
      };
    }
  }

  function installerBroadcastChannel(client) {
    if (window.BroadcastChannel === KlassBroadcastChannel) return;
    clientRealtime = client;
    window.BroadcastChannel = KlassBroadcastChannel;
    console.info('[KLASS] Signalisation vidéo : BroadcastChannel → Supabase Realtime.');
  }

  // Registre des canaux Realtime PARTAGÉS (un seul abonnement Supabase
  // par salon) : sans lui, le canal vidéo de l'app et le canal d'écoute
  // (« ombre ») du même salon s'abonnaient chacun de leur côté et le
  // second abonnement revenait CLOSED — l'app basculait alors sur le
  // natif pendant que l'ombre restait sur Realtime, et l'appel entrant
  // n'arrivait jamais chez l'autre.
  var canauxRealtimePartages = {};

  // estOmbre : canal d'écoute d'appels entrants (section 8) — écoute
  // seule, ne touche jamais au contexte vidéo ni à l'association peer.
  function KlassBroadcastChannel(name, estOmbre) {
    this.name = String(name);
    this._ombre = !!estOmbre;
    this._ferme = false;
    this._onmessage = null;
    this._auditeurs = new Set();
    this._fileSortie = []; // messages envoyés avant SUBSCRIBED
    this._abonne = false;
    this._transport = null; // 'realtime' | 'native'
    this._chaineRealtime = null;
    this._chaineNative = null;
    this._entreePartagee = null; // entrée du registre partagé (si Realtime)
    this._livraison = Promise.resolve(); // sérialise la livraison entrante
    if (!this._ombre && this.name.indexOf('klass-video-') === 0) {
      contexteVideo.nomRoom = this.name;
    }
    instancesCanaux.push(this);
    this._demarrer();
  }

  KlassBroadcastChannel.prototype = {
    get onmessage() {
      return this._onmessage;
    },
    // Le handler de l'app est enveloppé pour le diagnostic : on compte les
    // appels et on note les rejets (l'app avale ses erreurs en silence
    // avec catch{}, donc sans ça on ne verrait jamais où ça casse).
    set onmessage(fn) {
      if (typeof fn === 'function') {
        diagVideo.onmessageAssigne = true;
        var original = fn;
        this._onmessage = function (evenement) {
          diagVideo.onmessageAppels = (diagVideo.onmessageAppels || 0) + 1;
          try {
            var d = evenement && evenement.data;
            diagVideo.dernierOnmessage =
              d && typeof d === 'object'
                ? { type: d.type, from: d.from || null, to: d.to || null }
                : { type: typeof d };
          } catch (e) {}
          var resultat;
          try {
            resultat = original(evenement);
          } catch (e) {
            diagVideo.erreurHandler = String((e && e.message) || e);
            throw e;
          }
          if (resultat && typeof resultat.catch === 'function') {
            resultat.catch(function (e) {
              diagVideo.erreurHandler = String((e && e.message) || e);
              console.error('[KLASS] Handler onmessage de l’app rejeté :', e);
            });
          }
          return resultat;
        };
      } else {
        this._onmessage = null;
      }
    },
    addEventListener: function (type, fn) {
      if (type === 'message' && typeof fn === 'function') this._auditeurs.add(fn);
    },
    removeEventListener: function (type, fn) {
      if (type === 'message') this._auditeurs.delete(fn);
    },
    postMessage: function (data) {
      if (this._ferme || this._ombre) return; // écoute seule : jamais d'envoi
      apprendreDeSortant(this.name, data);
      try {
        if (data && typeof data === 'object') {
          diagVideo.dernierEnvoi = { type: data.type, from: data.from || null, to: data.to || null, ts: Date.now() };
        }
      } catch (e) {}
      if (this._transport === 'realtime' && this._abonne && this._entreePartagee && this._entreePartagee.canal) {
        this._entreePartagee.canal
          .send({ type: 'broadcast', event: 'message', payload: data })
          .catch(function (e) {
            console.error('[KLASS] Envoi de la signalisation impossible :', e);
          });
      } else if (this._transport === 'native' && this._chaineNative) {
        try {
          this._chaineNative.postMessage(data);
        } catch (e) {
          console.error('[KLASS] Envoi de la signalisation impossible :', e);
        }
      } else {
        this._fileSortie.push(data);
      }
    },
    close: function () {
      if (this._ferme) return;
      this._ferme = true;
      this._fileSortie = [];
      var idx = instancesCanaux.indexOf(this);
      if (idx !== -1) instancesCanaux.splice(idx, 1);
      this._detacherPartage();
      if (this._chaineNative) {
        try {
          this._chaineNative.close();
        } catch (e) {}
        this._chaineNative = null;
      }
      this._auditeurs.clear();
    },
    _demarrer: function () {
      var self = this;
      if (!clientRealtime) {
        this._basculerNatif();
        return;
      }
      try {
        var nomCanal = 'klass-bc-' + encodeURIComponent(this.name);
        var entree = canauxRealtimePartages[nomCanal];
        if (!entree) {
          entree = { nom: nomCanal, canal: null, abonnes: [], statut: 'attente' };
          canauxRealtimePartages[nomCanal] = entree;
          var canal = clientRealtime.channel(nomCanal, {
            config: { broadcast: { self: false } }, // ne pas se renvoyer ses messages
          });
          entree.canal = canal;
          canal.on('broadcast', { event: 'message' }, function (msg) {
            var payload = msg && msg.payload;
            entree.abonnes.slice().forEach(function (inst) {
              inst._livrer(payload);
            });
          });
          canal.subscribe(function (statut) {
            diagVideo.statutSubscribe = statut;
            if (statut === 'SUBSCRIBED') {
              entree.statut = 'abonne';
              entree.abonnes.slice().forEach(function (inst) {
                if (inst._ferme) return;
                inst._abonne = true;
                inst._viderFileSortie();
              });
            } else if (statut === 'CHANNEL_ERROR' || statut === 'TIMED_OUT' || statut === 'CLOSED') {
              console.error(
                '[KLASS] Signalisation Realtime indisponible (' + statut + ') : repli sur BroadcastChannel natif (même navigateur).'
              );
              entree.statut = 'natif';
              entree.abonnes.slice().forEach(function (inst) {
                if (!inst._ferme) inst._basculerNatif();
              });
            }
          });
          // Sécurité : si l'abonnement ne répond jamais (ni SUBSCRIBED ni
          // erreur), ne pas laisser les messages en file indéfiniment : au
          // bout de 8 s, basculer sur le natif (même navigateur) pour que
          // l'appel parte quand même.
          setTimeout(function () {
            if (entree.statut === 'attente') {
              console.error('[KLASS] Signalisation Realtime : abonnement sans réponse après 8 s : repli sur BroadcastChannel natif (même navigateur).');
              entree.statut = 'natif';
              entree.abonnes.slice().forEach(function (inst) {
                if (!inst._ferme) inst._basculerNatif();
              });
            }
          }, 8000);
        }
        this._entreePartagee = entree;
        if (entree.abonnes.indexOf(this) === -1) entree.abonnes.push(this);
        this._transport = 'realtime';
        diagVideo.transport = 'realtime';
        if (entree.statut === 'abonne') {
          this._abonne = true;
          this._viderFileSortie();
        } else if (entree.statut === 'natif') {
          this._basculerNatif();
        }
        // statut 'attente' : les messages partent en file jusqu'à SUBSCRIBED.
      } catch (e) {
        console.error('[KLASS] Signalisation Realtime impossible :', e);
        this._basculerNatif();
      }
    },
    _detacherPartage: function () {
      var entree = this._entreePartagee;
      if (!entree) return;
      this._entreePartagee = null;
      var idx = entree.abonnes.indexOf(this);
      if (idx !== -1) entree.abonnes.splice(idx, 1);
      if (entree.abonnes.length === 0) {
        delete canauxRealtimePartages[entree.nom];
        if (entree.canal) {
          try {
            clientRealtime.removeChannel(entree.canal);
          } catch (e) {}
          entree.canal = null;
        }
      }
    },
    _basculerNatif: function () {
      if (this._transport === 'native') return;
      this._transport = 'native';
      this._abonne = true;
      diagVideo.transport = 'native';
      diagVideo.statutSubscribe = 'NATIVE';
      this._detacherPartage();
      try {
        var natif = new NativeBroadcastChannel(this.name);
        this._chaineNative = natif;
        var self = this;
        natif.onmessage = function (ev) {
          self._livrer(ev && ev.data);
        };
      } catch (e) {
        console.error('[KLASS] BroadcastChannel natif indisponible :', e);
      }
      this._viderFileSortie();
    },
    _viderFileSortie: function () {
      var file = this._fileSortie.splice(0);
      for (var i = 0; i < file.length; i++) this.postMessage(file[i]);
    },
    _livrer: function (payload) {
      var self = this;
      // Livraison SÉRIALISÉE : le handler onmessage de l'app est attendu
      // avant le message suivant. C'est ce qui rend l'association
      // peer → fausse PC exacte (voir pairEnAttente) et évite que deux
      // messages de signalisation soient traités en concurrence.
      this._livraison = this._livraison
        .then(function () {
          if (self._ferme || payload === undefined) return;
          if (self._ombre) {
            gererSignalEntrantOmbre(self.name, payload);
            return;
          }
          apprendreDEntrant(payload);
          try {
            if (payload && typeof payload === 'object') {
              diagVideo.dernierRecu = { type: payload.type, from: payload.from || null, ts: Date.now() };
            }
          } catch (e) {}
          var evenement = { data: payload, type: 'message', target: self };
          var suite = Promise.resolve();
          if (self._onmessage) suite = suite.then(function () { return self._onmessage(evenement); });
          Array.from(self._auditeurs).forEach(function (fn) {
            suite = suite.then(function () { return fn(evenement); });
          });
          return suite;
        })
        .catch(function (e) {
          console.error('[KLASS] Erreur de livraison de la signalisation :', e);
        });
    },
  };

  /* ------------------------------------------------------------------ */
  /* 6. Fausse RTCPeerConnection adossée à LiveKit (média)               */
  /* ------------------------------------------------------------------ */
  // Ce que l'app utilise EXACTEMENT (lu dans index.html, fonctions
  // vi/Tf/t0/r0/n0/rr et tuile xy) :
  //   - new RTCPeerConnection({iceServers:[{urls:"stun:..."}]})
  //   - addTrack(track, stream)
  //   - onicecandidate = fn   (lit event.candidate puis candidate.toJSON())
  //   - ontrack = fn          (lit event.streams[0])
  //   - createOffer() / createAnswer()
  //   - setLocalDescription(desc), puis lecture de .localDescription
  //   - setRemoteDescription(new RTCSessionDescription(sdp))
  //   - addIceCandidate(new RTCIceCandidate(candidate))
  //   - close()
  // L'app n'utilise JAMAIS : connectionState, iceConnectionState,
  // signalingState, onconnectionstatechange, getSenders, getStats,
  // restartIce, createDataChannel, remoteDescription, addEventListener.
  // (connectionState / iceConnectionState / onconnectionstatechange sont
  // quand même tenus à jour, par fidélité à l'API réelle.)
  //
  // Principe : UNE seule Room LiveKit par salon vidéo (nom de room = nom
  // du BroadcastChannel, ex. klass-video-group-<id>). Chaque fausse PC
  // correspond à UN participant distant. À setLocalDescription, la fausse
  // PC rejoint la Room (si ce n'est pas déjà fait) et publie les pistes
  // locales — les MÊMES MediaStreamTracks du getUserMedia de l'app, donc
  // les toggles micro/caméra (track.enabled) continuent de marcher.
  // setRemoteDescription / addIceCandidate sont des no-op qui résolvent :
  // LiveKit gère la négociation et ICE côté serveur. Quand LiveKit
  // signale les pistes d'un participant distant (trackSubscribed),
  // ontrack est déclenché sur la fausse PC associée (mapping par
  // identity = peer id de l'app). close() quitte la Room quand c'est la
  // dernière fausse PC du salon.
  //
  // Pas de fallback mesh : si LiveKit est indisponible, setLocalDescription
  // rejette avec une erreur claire en français (t0/r0 l'avalent comme
  // elles avalaient les échecs mesh, et l'erreur est journalisée + visible
  // dans window.KLASS_LIVEKIT_ERROR).

  if (window.KLASS_LIVEKIT_ERROR === undefined) window.KLASS_LIVEKIT_ERROR = null;

  // Registres des fausses PC.
  var pcParDescription = new WeakMap(); // localDescription (objet) -> fausse PC
  var pcsVivantes = new Set(); // fausses PC non fermées
  var pcParPair = new Map(); // peer id distant -> fausse PC

  function associerPcPair(pc, peerId, pseudo) {
    if (!peerId) return;
    var ancien = pcParPair.get(peerId);
    if (ancien && ancien !== pc && !ancien._ferme) {
      // L'app a recréé une PC pour le même pair (cas "glare" : un join et
      // une offer quasi simultanés créent deux PC, la seconde écrase la
      // première dans kn.current). L'ancienne, abandonnée par l'app, est
      // fermée proprement.
      ancien.close();
    }
    pcParPair.set(peerId, pc);
    pc._pairId = peerId;
    if (pseudo) pc._pairPseudo = pseudo;
  }

  function prendrePairEnAttente() {
    var p = pairEnAttente;
    pairEnAttente = null;
    return p;
  }

  // Stubs pass-through : la SDP est factice ("livekit"), le constructeur
  // natif n'a rien à valider — ces classes ne font que stocker le dict.
  function FausseRTCSessionDescription(init) {
    init = init || {};
    this.type = typeof init.type === 'string' ? init.type : '';
    this.sdp = typeof init.sdp === 'string' ? init.sdp : '';
  }
  FausseRTCSessionDescription.prototype.toJSON = function () {
    return { type: this.type, sdp: this.sdp };
  };

  function FausseRTCIceCandidate(init) {
    init = init || {};
    this.candidate = typeof init.candidate === 'string' ? init.candidate : '';
    this.sdpMid = init.sdpMid !== undefined ? init.sdpMid : null;
    this.sdpMLineIndex = init.sdpMLineIndex !== undefined ? init.sdpMLineIndex : null;
    this.usernameFragment = init.usernameFragment !== undefined ? init.usernameFragment : null;
  }
  FausseRTCIceCandidate.prototype.toJSON = function () {
    return {
      candidate: this.candidate,
      sdpMid: this.sdpMid,
      sdpMLineIndex: this.sdpMLineIndex,
      usernameFragment: this.usernameFragment,
    };
  };

  // Définit une propriété d'état EN PROPRE sur l'instance. La chaîne de
  // prototypes contient un accesseur en lecture seule « connectionState »
  // (hérité de la classe native) qui fait échouer l'affectation directe
  // `this.connectionState = ...` en mode strict (« Cannot set property
  // connectionState of #<Object> which has only a getter ») — c'est ce
  // qui tuait silencieusement chaque `new RTCPeerConnection` dans t0().
  // defineProperty crée une propriété propre inscriptible qui masque
  // l'accesseur du prototype ; les affectations ultérieures écrivent
  // ensuite dessus sans erreur.
  function definirProprietePropre(obj, nom, valeur) {
    Object.defineProperty(obj, nom, {
      value: valeur,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }

  function FausseRTCPeerConnection(config) {
    this._config = config || {};
    this._pistesLocales = []; // MediaStreamTracks ajoutés via addTrack
    this._fluxDistant = new MediaStream(); // flux combiné du participant distant
    this._ferme = false;
    this._descriptionLocale = null;
    this._descriptionLocaleEnAttente = null;
    this._descriptionDistante = null;
    this._pairId = null;
    this._pairPseudo = 'Ami';
    // ATTENTION : onicecandidate / ontrack / onconnectionstatechange
    // DOIVENT être des propriétés propres (defineProperty), pas des
    // affectations simples. La chaîne de prototypes contient les
    // accesseurs natifs de RTCPeerConnection : une affectation simple
    // appelle le setter natif, qui accepte `null` mais lève
    // « Cannot read properties of undefined (reading 'apply') » dès
    // qu'on lui donne une fonction — c'est exactement ce qui tuait Tf()
    // (donc l'offre) sans aucune erreur visible.
    definirProprietePropre(this, 'onicecandidate', null);
    definirProprietePropre(this, 'ontrack', null);
    definirProprietePropre(this, 'onconnectionstatechange', null);
    definirProprietePropre(this, 'connectionState', 'new');
    definirProprietePropre(this, 'iceConnectionState', 'new');
    definirProprietePropre(this, 'localDescription', null);
    // D'abord s'enregistrer (pour que la fermeture de l'ancienne PC du
    // même pair ne quitte pas la Room alors que celle-ci vient de naître),
    // puis associer le peer distant appris via la signalisation.
    pcsVivantes.add(this);
    diagVideo.pcCrees = (diagVideo.pcCrees || 0) + 1;
    var pair = prendrePairEnAttente();
    if (pair) associerPcPair(this, pair.id, pair.pseudo);
  }

  FausseRTCPeerConnection.prototype = {
    addTrack: function (piste) {
      this._verifierOuverte();
      if (piste && this._pistesLocales.indexOf(piste) === -1) {
        this._pistesLocales.push(piste);
      }
      return { track: piste || null };
    },
    createOffer: function () {
      this._verifierOuverte();
      var offre = { type: 'offer', sdp: 'livekit' };
      this._descriptionLocaleEnAttente = offre;
      return Promise.resolve(offre);
    },
    createAnswer: function () {
      this._verifierOuverte();
      var reponse = { type: 'answer', sdp: 'livekit' };
      this._descriptionLocaleEnAttente = reponse;
      return Promise.resolve(reponse);
    },
    setLocalDescription: function (description) {
      var self = this;
      diagVideo.liveKitEtape = 'setLocalDescription';
      this._verifierOuverte();
      var d = description || this._descriptionLocaleEnAttente || null;
      this._descriptionLocale = d ? { type: d.type || '', sdp: d.sdp || '' } : null;
      this.localDescription = this._descriptionLocale;
      if (this._descriptionLocale) pcParDescription.set(this._descriptionLocale, this);
      // Rejoindre la Room LiveKit + publier les pistes locales. C'est ici
      // que tout le travail réseau a lieu ; onicecandidate ne déclenche
      // rien (LiveKit gère ICE) et aucune SDP réelle n'est échangée.
      return rejoindreLiveKit(this).then(function () {
        if (self._ferme) throw new Error('Connexion fermée.');
        self._definirEtat('connected');
      });
    },
    setRemoteDescription: function (description) {
      this._verifierOuverte();
      this._descriptionDistante = description
        ? { type: description.type || '', sdp: description.sdp || '' }
        : null;
      return Promise.resolve();
    },
    addIceCandidate: function () {
      this._verifierOuverte();
      return Promise.resolve();
    },
    close: function () {
      if (this._ferme) return;
      this._ferme = true;
      this._definirEtat('closed');
      pcsVivantes.delete(this);
      if (this._pairId && pcParPair.get(this._pairId) === this) {
        pcParPair.delete(this._pairId);
      }
      quitterLiveKitSiSeule();
    },
    _verifierOuverte: function () {
      if (this._ferme) throw new Error('Connexion fermée.');
    },
    _definirEtat: function (etat) {
      this.connectionState = etat;
      this.iceConnectionState =
        etat === 'connected' ? 'connected' : etat === 'closed' ? 'closed' : 'new';
      if (typeof this.onconnectionstatechange === 'function') {
        try {
          this.onconnectionstatechange({ type: 'connectionstatechange', target: this });
        } catch (e) {
          console.error('[KLASS vidéo]', e);
        }
      }
    },
  };

  // Compteurs d'appels des méthodes de la fausse PC (diagnostic) : disent
  // exactement jusqu'où l'app est allée (createOffer ? setLocalDescription ?)
  // et quelle méthode a levé une erreur — l'app avale ces erreurs en silence.
  // Méthodes d'origine, sauvées AVANT tout habillage : le SDK LiveKit,
  // chargé en arrière-plan, peut écraser certaines méthodes du prototype
  // (setLocalDescription) à son chargement — on les réinstalle après
  // (voir §7, habillerMethodesFausses rappelé quand le SDK arrive).
  var methodesFaussesOrigine = {};
  ['createOffer', 'createAnswer', 'setLocalDescription', 'setRemoteDescription', 'addIceCandidate', 'addTrack', 'close'].forEach(function (nom) {
    methodesFaussesOrigine[nom] = FausseRTCPeerConnection.prototype[nom];
  });
  function habillerMethodesFausses() {
    Object.keys(methodesFaussesOrigine).forEach(function (nom) {
      var original = methodesFaussesOrigine[nom];
      if (typeof original !== 'function') return;
      FausseRTCPeerConnection.prototype[nom] = function () {
        try {
          diagVideo.appels = diagVideo.appels || {};
          diagVideo.appels[nom] = (diagVideo.appels[nom] || 0) + 1;
        } catch (e) {}
        var resultat;
        try {
          resultat = original.apply(this, arguments);
        } catch (e) {
          try {
            diagVideo.erreurAppel = nom + ': ' + String((e && e.message) || e);
          } catch (e2) {}
          throw e;
        }
        if (resultat && typeof resultat.then === 'function') {
          resultat.catch(function (e) {
            try {
              diagVideo.erreurAppel = nom + ' (async): ' + String((e && e.message) || e);
            } catch (e2) {}
          });
        }
        return resultat;
      };
    });
  }
  habillerMethodesFausses();

  /* --- Session LiveKit (une seule Room partagée par salon) --- */

  var sessionLiveKit = {
    room: null,
    nomRoom: null,
    promesseConnexion: null,
    pistesPubliees: new Set(), // MediaStreamTracks locaux déjà publiés
  };
  var promesseCreationSession = null;

  function fabriquerIdentiteSecours() {
    return 'klass-' + Date.now() + '-' + Math.random().toString(36).slice(2, 10);
  }

  // Token créé CÔTÉ SERVEUR. La fonction doit renvoyer { token, url }
  // (url = URL wss LiveKit ; repli : LIVEKIT_URL de la config).
  function recupererTokenLiveKit(nomRoom, identite, nom) {
    var res;
    try {
      res = origFetch('/api/livekit-token', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ room: nomRoom, identity: identite, name: nom }),
      });
    } catch (e) {
      return Promise.reject(
        new Error('Impossible de contacter /api/livekit-token (fonction serveur injoignable).')
      );
    }
    return Promise.resolve(res)
      .then(function (r) {
        res = r;
        if (!r || !r.ok) {
          throw new Error(
            'Impossible d’obtenir le token vidéo (la fonction /api/livekit-token a répondu ' +
              (r ? r.status : 'sans réponse') +
              '). Vérifie qu’elle est déployée.'
          );
        }
        return r.json().catch(function () { return {}; });
      })
      .then(function (data) {
        var token = data && (data.token || data.accessToken);
        var url =
          (data && (data.url || data.wsUrl || data.livekitUrl)) ||
          (klassConfig && klassConfig.LIVEKIT_URL) ||
          (window.KLASS_CONFIG && window.KLASS_CONFIG.LIVEKIT_URL);
        if (!token || !url) {
          throw new Error('Token vidéo incomplet : il manque le token ou l’URL LiveKit.');
        }
        return { token: token, url: url };
      });
  }

  // Bascule temporaire vers les classes WebRTC NATIVES : le SDK LiveKit
  // crée sa PC de transport via window.RTCPeerConnection et lui parle
  // en natif (addEventListener, vraie négociation SDP) — la fausse PC
  // n'a ni l'un ni l'autre, le SDK planterait dessus (« Cannot read
  // properties of undefined (reading 'apply') » dans son setLocalDescription).
  // On bascule le global le temps de la connexion à la Room, puis on
  // remet la fausse (l'app ne crée ses PC que hors de cette fenêtre :
  // l'offre ne part qu'après setLocalDescription, donc après la fin de
  // la connexion). Compteur (et non booléen) : deux connexions
  // simultanées ne doivent pas se remettre mutuellement la fausse trop tôt.
  var basculesNativesEnCours = 0;
  function basculerClassesWebRTCNatives(actif) {
    try {
      if (actif) {
        basculesNativesEnCours++;
        if (basculesNativesEnCours === 1) {
          window.RTCPeerConnection = NativeRTCPeerConnection;
          window.RTCSessionDescription = NativeRTCSessionDescription;
          window.RTCIceCandidate = NativeRTCIceCandidate;
        }
      } else {
        basculesNativesEnCours = Math.max(0, basculesNativesEnCours - 1);
        if (basculesNativesEnCours === 0) {
          window.RTCPeerConnection = FausseRTCPeerConnection;
          window.RTCSessionDescription = FausseRTCSessionDescription;
          window.RTCIceCandidate = FausseRTCIceCandidate;
        }
      }
    } catch (e) {}
  }

  function creerSessionLiveKit(lk, nomRoom, identite, nom) {
    var quitterDabord = sessionLiveKit.room
      ? quitterSessionLiveKit()
      : Promise.resolve();
    return quitterDabord
      .then(function () { diagVideo.liveKitEtape = 'token…'; return recupererTokenLiveKit(nomRoom, identite, nom); })
      .then(function (infos) {
        diagVideo.liveKitEtape = 'token ok, connect…';
        // Bascule vers les classes natives le temps de la connexion :
        // la PC de transport du SDK est créée pendant connect().
        basculerClassesWebRTCNatives(true);
        var room;
        try {
          room = new lk.Room({ adaptiveStream: true, dynacast: true });
        } catch (e) {
          basculerClassesWebRTCNatives(false);
          throw e;
        }
        room.on(lk.RoomEvent.TrackSubscribed, pisteSouscrite);
        room.on(lk.RoomEvent.TrackUnsubscribed, pisteDesouscrite);
        room.on(lk.RoomEvent.ParticipantDisconnected, function (participant) {
          console.info(
            '[KLASS vidéo] Participant parti :',
            participant && participant.identity
          );
        });
        room.on(lk.RoomEvent.Disconnected, function () {
          sessionLiveKit.room = null;
          sessionLiveKit.nomRoom = null;
          sessionLiveKit.promesseConnexion = null;
          sessionLiveKit.pistesPubliees.clear();
          diagVideo.room = null;
          diagVideo.roomConnectee = false;
        });
        sessionLiveKit.room = room;
        sessionLiveKit.nomRoom = nomRoom;
        // Délai maximum : sans lui, un WebSocket bloqué (proxy, réseau)
        // laisse room.connect() pendre indéfiniment et l'appel ne part
        // jamais, sans aucune erreur visible.
        var connexion;
        try {
          connexion = room.connect(infos.url, infos.token);
        } catch (e) {
          basculerClassesWebRTCNatives(false);
          throw e;
        }
        var promesseConnexion = Promise.race([
          connexion,
          new Promise(function (resolve, reject) {
            setTimeout(function () {
              reject(new Error('Connexion vidéo trop lente : LiveKit injoignable depuis ce navigateur.'));
            }, 15000);
          }),
        ]);
        // Remettre la fausse dès que la connexion aboutit ou échoue
        // (y compris par le délai de 15 s) : la PC de transport du SDK
        // est créée pendant connect(), donc couverte.
        promesseConnexion.then(
          function () { basculerClassesWebRTCNatives(false); },
          function () { basculerClassesWebRTCNatives(false); }
        );
        sessionLiveKit.promesseConnexion = promesseConnexion;
        return sessionLiveKit.promesseConnexion.then(function () {
          diagVideo.room = nomRoom;
          diagVideo.roomConnectee = true;
          diagVideo.liveKitEtape = 'connect ok';
          return room;
        });
      })
      .catch(function (e) {
        sessionLiveKit.room = null;
        sessionLiveKit.nomRoom = null;
        sessionLiveKit.promesseConnexion = null;
        var message =
          e && e.message && (e.message.toLowerCase().indexOf('token') !== -1 || e.message.indexOf('LiveKit') !== -1)
            ? e.message
            : 'Impossible de rejoindre la vidéo LiveKit. Vérifie ta connexion puis réessaie.';
        var err = new Error(message);
        window.KLASS_LIVEKIT_ERROR = message;
        diagVideo.erreur = message;
        diagVideo.liveKitEtape = 'ERREUR: ' + message;
        console.error('[KLASS vidéo]', message, e);
        throw err;
      });
  }

  // Une seule création de session à la fois (deux PC créées en "glare"
  // appellent setLocalDescription quasi simultanément).
  function assurerSessionLiveKit(lk, nomRoom, identite, nom) {
    if (
      sessionLiveKit.room &&
      sessionLiveKit.nomRoom === nomRoom &&
      sessionLiveKit.promesseConnexion
    ) {
      return sessionLiveKit.promesseConnexion.then(function () {
        return sessionLiveKit.room;
      });
    }
    if (!promesseCreationSession) {
      promesseCreationSession = creerSessionLiveKit(lk, nomRoom, identite, nom);
      promesseCreationSession.then(
        function () { promesseCreationSession = null; },
        function () { promesseCreationSession = null; }
      );
    }
    return promesseCreationSession;
  }

  function quitterSessionLiveKit() {
    var room = sessionLiveKit.room;
    sessionLiveKit.room = null;
    sessionLiveKit.nomRoom = null;
    sessionLiveKit.promesseConnexion = null;
    sessionLiveKit.pistesPubliees.clear();
    if (!room) return Promise.resolve();
    try {
      var p = room.disconnect();
      return p && p.catch ? p.catch(function () {}) : Promise.resolve();
    } catch (e) {
      return Promise.resolve();
    }
  }

  function quitterLiveKitSiSeule() {
    if (pcsVivantes.size === 0 && sessionLiveKit.room) {
      quitterSessionLiveKit().catch(function () {});
    }
  }

  // Rejoint la Room du salon (si besoin) puis publie les pistes locales
  // de cette fausse PC — dédupliquées, car l'app ajoute les MÊMES
  // MediaStreamTracks à chaque PC du salon.
  function rejoindreLiveKit(pc) {
    diagVideo.liveKitEtape = 'rejoindreLiveKit';
    return livekitPromise.then(function (lk) {
      diagVideo.liveKitEtape = 'sdk ok';
      var nomRoom = contexteVideo.nomRoom || 'klass-video';
      var identite = contexteVideo.identiteLocale || fabriquerIdentiteSecours();
      var nom = contexteVideo.pseudoLocal || 'Ami';
      if (!contexteVideo.identiteLocale) {
        console.warn(
          '[KLASS vidéo] Identité locale inconnue (message "join" non vu) : identité de secours utilisée, la vidéo distante risque de ne pas s’afficher.'
        );
      }
      return assurerSessionLiveKit(lk, nomRoom, identite, nom).then(function () {
        if (pc._ferme) throw new Error('Connexion fermée.');
        var room = sessionLiveKit.room;
        if (!room) throw new Error('Session vidéo perdue.');
        var publications = pc._pistesLocales.slice().map(function (piste) {
          if (!piste || sessionLiveKit.pistesPubliees.has(piste)) {
            return Promise.resolve();
          }
          sessionLiveKit.pistesPubliees.add(piste);
          var source =
            piste.kind === 'video' ? lk.Track.Source.Camera : lk.Track.Source.Microphone;
          return room.localParticipant
            .publishTrack(piste, { source: source })
            .catch(function (e) {
              sessionLiveKit.pistesPubliees.delete(piste);
              console.error('[KLASS vidéo] Publication impossible :', e);
              throw new Error('Impossible de publier ta caméra / ton micro.');
            });
        });
        return Promise.all(publications);
      });
    });
  }

  // --- Routage des pistes distantes vers la bonne fausse PC ---

  function trouverPcPourPair(identite) {
    if (identite) {
      var pc = pcParPair.get(identite);
      if (pc && !pc._ferme) return pc;
    }
    // Secours (appel 1:1, association manquée) : une seule PC vivante.
    var vivantes = Array.from(pcsVivantes).filter(function (p) { return !p._ferme; });
    if (vivantes.length === 1) return vivantes[0];
    return null;
  }

  function pisteSouscrite(piste, publication, participant) {
    var identite = participant && participant.identity;
    var pc = trouverPcPourPair(identite);
    if (!pc || pc._ferme) {
      console.warn(
        '[KLASS vidéo] Piste reçue pour un participant sans PC associée :',
        identite
      );
      return;
    }
    var msPiste = piste && piste.mediaStreamTrack;
    if (!msPiste) return;
    diagVideo.pistesRecues++;
    try {
      // UN SEUL MediaStream combiné par PC : l'app lit streams[0] dans
      // ontrack et la tuile garde le même objet (les pistes ajoutées
      // ensuite y apparaissent automatiquement).
      if (!pc._fluxDistant.getTrackById(msPiste.id)) {
        pc._fluxDistant.addTrack(msPiste);
      }
    } catch (e) {
      console.error('[KLASS vidéo] Ajout de piste impossible :', e);
      return;
    }
    if (typeof pc.ontrack === 'function') {
      try {
        pc.ontrack({
          track: msPiste,
          streams: [pc._fluxDistant],
          receiver: null,
          target: pc,
        });
      } catch (e) {
        console.error('[KLASS vidéo] Erreur dans ontrack :', e);
      }
    }
  }

  function pisteDesouscrite(piste, publication, participant) {
    var identite = participant && participant.identity;
    var pc = trouverPcPourPair(identite);
    var msPiste = piste && piste.mediaStreamTrack;
    if (!pc || !msPiste) return;
    try {
      var existante = pc._fluxDistant.getTrackById(msPiste.id);
      if (existante) pc._fluxDistant.removeTrack(existante);
    } catch (e) {}
    // Le retrait de la tuile reste piloté par l'app (message "leave" → n0).
  }

  /* ------------------------------------------------------------------ */
  /* 7. Installation synchrone + démarrage                              */
  /* ------------------------------------------------------------------ */

  // Remplacement SYNCHRONE des classes WebRTC : l'app les lit paresseusement
  // (à l'appel vidéo), mais le remplacement doit être en place avant le
  // premier new RTCPeerConnection. Pas de fallback mesh.
  var NativeRTCPeerConnection = window.RTCPeerConnection;
  var NativeRTCSessionDescription = window.RTCSessionDescription;
  var NativeRTCIceCandidate = window.RTCIceCandidate;
  window.RTCPeerConnection = FausseRTCPeerConnection;
  window.RTCSessionDescription = FausseRTCSessionDescription;
  window.RTCIceCandidate = FausseRTCIceCandidate;

  // Le SDK LiveKit charge en arrière-plan et peut écraser les méthodes
  // de la fausse PC au chargement : on les réinstalle dès qu'il arrive.
  if (typeof livekitPromise !== 'undefined' && livekitPromise && livekitPromise.then) {
    livekitPromise.then(
      function () { habillerMethodesFausses(); },
      function () {}
    );
  }

  // Diagnostic : si l'app a capturé la classe RTCPeerConnection NATIVE
  // avant ce remplacement (son bundle se charge avant app.js), les PC que
  // l'app crée sont natives et contournent la fausse classe — on compte
  // alors les appels de leurs méthodes (le panneau ?debug=1 les affiche).
  // Les enveloppes ne font que compter et délèguent à l'original.
  (function sonderPcNative() {
    try {
      var proto = NativeRTCPeerConnection && NativeRTCPeerConnection.prototype;
      if (!proto) return;
      ['createOffer', 'createAnswer', 'setLocalDescription', 'setRemoteDescription', 'addTrack', 'close'].forEach(function (nom) {
        var original = proto[nom];
        if (typeof original !== 'function') return;
        proto[nom] = function () {
          try {
            diagVideo['pcNatif_' + nom] = (diagVideo['pcNatif_' + nom] || 0) + 1;
          } catch (e) {}
          return original.apply(this, arguments);
        };
      });
    } catch (e) {}
  })();

  // L'init Supabase (config + CDN) tourne en arrière-plan : quand elle
  // aboutit, on installe le BroadcastChannel Realtime et on vide la file
  // des appels records.* ; sinon tout est rejeté avec l'erreur claire.
  supabasePromise.then(
    function (client) {
      installerBroadcastChannel(client);
      installerSupabasePret(client);
      demarrerVeilleAppels(client);
    },
    function (err) {
      console.error('[KLASS]', err && err.message ? err.message : err);
      installerSupabaseEchec(err);
    }
  );

  // Poignée de débogage (console) : état sans exposer de secret.
  window.KLASS_DEBUG = {
    supabasePret: function () {
      return etatSupabase === 'pret';
    },
    video: function () {
      return {
        room: sessionLiveKit.nomRoom,
        roomConnectee: !!sessionLiveKit.room,
        pcs: pcsVivantes.size,
        identiteLocale: contexteVideo.identiteLocale,
        derniereErreur: window.KLASS_LIVEKIT_ERROR || null,
        appelEntrant: veilleAppelsEtat(),
        diag: diagEtat(),
      };
    },
    natif: {
      RTCPeerConnection: NativeRTCPeerConnection,
      BroadcastChannel: NativeBroadcastChannel,
    },
  };

  /* ------------------------------------------------------------------ */
  /* 8. Appel entrant : veille + sonnerie + bannière                    */
  /* ------------------------------------------------------------------ */
  // L'app n'a AUCUN signal d'appel entrant : le canal vidéo n'est créé
  // que quand l'utilisateur ouvre lui-même le panneau vidéo, donc un
  // appel ne "sonne" jamais chez l'autre. Cette section comble ce vide
  // sans toucher au HTML : elle écoute en tâche de fond les salons vidéo
  // des conversations de l'utilisateur (canaux "ombre", écoute seule) et
  // affiche une bannière d'appel entrant + une sonnerie quand quelqu'un
  // rejoint un de ces salons. Accepter la bannière ouvre la conversation
  // puis la vidéo (clics dans l'interface de l'app).
  //
  // Tout est défensif (try/catch partout) : si la veille échoue, l'app
  // continue de marcher exactement comme avant.

  var veilleAppels = {
    client: null,
    pseudoLocal: null,
    numeroLocal: null,
    nomsGroupes: {}, // group_id -> nom
    canaux: {}, // nomRoom -> { canal, pseudo, estGroupe, nomAffiche }
    banniereParSalon: {}, // nomRoom -> { element, pseudo }
    minuteurBalayage: null,
    minuteurDecouverte: null,
    sonnerie: null,
    observeurToast: null,
  };

  // --- Apprendre qui est l'utilisateur ("moi") -------------------------
  function apprendrePseudoLocal(pseudo, numero) {
    try {
      if (typeof pseudo === 'string' && pseudo.trim()) {
        var p = pseudo.trim();
        if (veilleAppels.pseudoLocal !== p) {
          veilleAppels.pseudoLocal = p;
          if (numero) veilleAppels.numeroLocal = numero;
          console.info('[KLASS] Appel entrant : veille activée pour ' + p + '.');
          rafraichirVeille();
        } else if (numero && !veilleAppels.numeroLocal) {
          veilleAppels.numeroLocal = numero;
        }
      }
    } catch (e) {}
  }

  // Toast "Bienvenue, {pseudo}. Ton numéro : O..." affiché à chaque connexion.
  function observerToastsBienvenue() {
    if (veilleAppels.observeurToast || typeof MutationObserver === 'undefined') return;
    try {
      veilleAppels.observeurToast = new MutationObserver(function (mutations) {
        try {
          for (var i = 0; i < mutations.length; i++) {
            var ajoutes = mutations[i].addedNodes || [];
            for (var j = 0; j < ajoutes.length; j++) {
              var noeud = ajoutes[j];
              var texte = (noeud && noeud.textContent) || '';
              var m = texte.match(/Bienvenue,\s*([^.]+?)\.\s*Ton numéro\s*:\s*(O6\d{5})/);
              if (m) apprendrePseudoLocal(m[1], m[2]);
            }
          }
        } catch (e) {}
      });
      veilleAppels.observeurToast.observe(document.body, { childList: true, subtree: true });
    } catch (e) {}
  }

  // Balayage du DOM : la page Profil affiche "Ton numéro" suivi du numéro O.
  function balayerNumeroDansDom() {
    if (veilleAppels.pseudoLocal || !veilleAppels.client) return;
    try {
      var texte = (document.body && document.body.innerText) || '';
      var idx = texte.indexOf('Ton numéro');
      if (idx === -1) return;
      var apres = texte.slice(idx, idx + 200);
      var m = apres.match(/(O6\d{5})/);
      if (!m) return;
      var numero = m[1];
      veilleAppels.client
        .from('profiles')
        .select('pseudo')
        .eq('number', numero)
        .maybeSingle()
        .then(function (res) {
          if (res.data && res.data.pseudo) apprendrePseudoLocal(res.data.pseudo, numero);
        })
        .catch(function () {});
    } catch (e) {}
  }

  // --- Découverte des salons à surveiller ------------------------------
  // Même formule que l'app : pseudos triés, joints par un tiret long.
  function nomSalonDM(moi, autre) {
    return 'klass-video-' + [moi, autre].sort().join('—');
  }

  function rafraichirVeille() {
    var client = veilleAppels.client;
    var moi = veilleAppels.pseudoLocal;
    if (!client || !moi) return;
    try {
      var partenaires = {};
      var groupes = {};
      client
        .from('follows')
        .select('follower,following')
        .then(function (res) {
          var lignes = (res && res.data) || [];
          lignes.forEach(function (l) {
            if (l.follower === moi && l.following) partenaires[l.following] = true;
            if (l.following === moi && l.follower) partenaires[l.follower] = true;
          });
          return client.from('group_members').select('group_id').eq('member', moi);
        })
        .then(function (res) {
          var lignes = (res && res.data) || [];
          lignes.forEach(function (l) { if (l.group_id) groupes[l.group_id] = true; });
          return client.from('groups').select('id,name').eq('creator', moi);
        })
        .then(function (res) {
          var lignes = (res && res.data) || [];
          lignes.forEach(function (g) {
            if (g.id) {
              groupes[g.id] = true;
              if (g.name) veilleAppels.nomsGroupes[g.id] = g.name;
            }
          });
          Object.keys(partenaires).forEach(function (autre) {
            if (autre === moi) return;
            var nomRoom = nomSalonDM(moi, autre);
            if (!veilleAppels.canaux[nomRoom]) {
              veilleAppels.canaux[nomRoom] = {
                canal: new KlassBroadcastChannel(nomRoom, true),
                pseudo: autre,
                estGroupe: false,
                nomAffiche: autre,
              };
            }
          });
          Object.keys(groupes).forEach(function (gid) {
            var nomRoom = 'klass-video-group-' + gid;
            if (!veilleAppels.canaux[nomRoom]) {
              veilleAppels.canaux[nomRoom] = {
                canal: new KlassBroadcastChannel(nomRoom, true),
                pseudo: null,
                estGroupe: true,
                nomAffiche: veilleAppels.nomsGroupes[gid] || 'Groupe',
              };
            }
          });
        })
        .catch(function (e) {
          console.error('[KLASS] Veille appels : découverte impossible :', e);
        });
    } catch (e) {}
  }

  // --- Signal entrant sur un canal d'écoute ----------------------------
  function gererSignalEntrantOmbre(nomRoom, data) {
    try {
      if (!data || typeof data !== 'object') return;
      var info = veilleAppels.canaux[nomRoom];
      if (!info) return;
      if (data.type === 'leave') {
        cacherBanniere(nomRoom);
        return;
      }
      if (data.type !== 'join' && data.type !== 'offer') return;
      // Déjà dans ce salon : pas de bannière.
      if (sessionLiveKit.nomRoom === nomRoom) return;
      if (veilleAppels.banniereParSalon[nomRoom]) return;
      var appelant = (typeof data.pseudo === 'string' && data.pseudo) || info.pseudo || 'Un ami';
      if (appelant === veilleAppels.pseudoLocal) return;
      afficherBanniere(nomRoom, appelant, info);
    } catch (e) {}
  }

  // --- Bannière + sonnerie ----------------------------------------------
  function echapperHtml(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function afficherBanniere(nomRoom, appelant, info) {
    try {
      cacherBanniere(nomRoom);
      var b = document.createElement('div');
      b.setAttribute('data-klass-appel', nomRoom);
      b.style.cssText = 'position:fixed;top:12px;left:50%;transform:translateX(-50%);z-index:99999;max-width:92vw;background:linear-gradient(135deg,#7c3aed,#4f46e5);color:#fff;border-radius:16px;padding:12px 14px;box-shadow:0 10px 30px rgba(0,0,0,.35);font-family:system-ui,sans-serif;display:flex;align-items:center;gap:12px;';
      var titre = info.estGroupe
        ? 'Appel vidéo de groupe · ' + (info.nomAffiche || 'Groupe')
        : 'Appel vidéo de ' + appelant;
      var sousTitre = info.estGroupe
        ? 'Quelqu’un a rejoint la vidéo du groupe.'
        : 'Veut te parler en vidéo.';
      b.innerHTML =
        '<div style="flex:1;min-width:0"><div style="font-weight:800;font-size:15px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">📞 ' + echapperHtml(titre) + '</div>' +
        '<div style="font-size:12px;opacity:.85">' + echapperHtml(sousTitre) + '</div></div>' +
        '<button data-act="rejoindre" style="background:#22c55e;color:#fff;border:0;border-radius:999px;padding:9px 14px;font-weight:800;cursor:pointer">Rejoindre</button>' +
        '<button data-act="refuser" style="background:rgba(255,255,255,.2);color:#fff;border:0;border-radius:999px;padding:9px 12px;font-weight:700;cursor:pointer">Refuser</button>';
      b.addEventListener('click', function (ev) {
        var t = ev.target && ev.target.getAttribute && ev.target.getAttribute('data-act');
        if (t === 'rejoindre') rejoindreAppelDepuisBanniere(nomRoom, appelant, info);
        else if (t === 'refuser') cacherBanniere(nomRoom);
      });
      (document.body || document.documentElement).appendChild(b);
      veilleAppels.banniereParSalon[nomRoom] = { element: b, pseudo: appelant };
      demarrerSonnerie();
      try {
        if (navigator.vibrate) navigator.vibrate([200, 100, 200, 100, 200]);
      } catch (e) {}
      setTimeout(function () { cacherBanniere(nomRoom); }, 45000);
    } catch (e) {}
  }

  function cacherBanniere(nomRoom) {
    try {
      var entree = veilleAppels.banniereParSalon[nomRoom];
      if (entree && entree.element && entree.element.parentNode) {
        entree.element.parentNode.removeChild(entree.element);
      }
      delete veilleAppels.banniereParSalon[nomRoom];
      if (Object.keys(veilleAppels.banniereParSalon).length === 0) arreterSonnerie();
    } catch (e) {}
  }

  function demarrerSonnerie() {
    try {
      if (veilleAppels.sonnerie) return;
      var AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      var ctx = new AC();
      var gain = ctx.createGain();
      gain.gain.value = 0.06;
      gain.connect(ctx.destination);
      var haut = true;
      var osc = null;
      var battement = setInterval(function () {
        try {
          if (osc) { try { osc.stop(); } catch (e) {} }
          osc = ctx.createOscillator();
          osc.type = 'sine';
          osc.frequency.value = haut ? 880 : 659;
          haut = !haut;
          osc.connect(gain);
          osc.start();
        } catch (e) {}
      }, 400);
      veilleAppels.sonnerie = {
        ctx: ctx,
        battement: battement,
        osc: function () { return osc; },
      };
    } catch (e) {}
  }

  function arreterSonnerie() {
    try {
      var s = veilleAppels.sonnerie;
      veilleAppels.sonnerie = null;
      if (!s) return;
      clearInterval(s.battement);
      try {
        var o = s.osc();
        if (o) o.stop();
      } catch (e) {}
      try { s.ctx.close(); } catch (e) {}
    } catch (e) {}
  }

  // --- Rejoindre depuis la bannière : navigue dans l'app par clics -------
  function cliquerBoutonParTexte(textes, delaiMaxMs) {
    var debut = Date.now();
    var delai = delaiMaxMs || 3000;
    return new Promise(function (resolve) {
      function correspond(el) {
        try {
          var txt = (el.textContent || '').trim();
          var titre = el.getAttribute('title') || '';
          var aria = el.getAttribute('aria-label') || '';
          for (var j = 0; j < textes.length; j++) {
            var t = textes[j];
            if ((txt && txt.indexOf(t) !== -1) || (titre && titre.indexOf(t) !== -1) || (aria && aria.indexOf(t) !== -1)) return true;
          }
        } catch (e) {}
        return false;
      }
      function essayer() {
        try {
          // Passe 1 : vrais boutons / liens.
          var boutons = document.querySelectorAll('button, a, [role="button"]');
          for (var i = 0; i < boutons.length; i++) {
            if (correspond(boutons[i])) {
              boutons[i].click();
              resolve(true);
              return;
            }
          }
          // Passe 2 : élément le plus profond dont le texte exact correspond
          // (lignes de conversation rendues en div par React).
          var tous = document.querySelectorAll('body *');
          var meilleur = null;
          var meilleureProfondeur = -1;
          for (var k = 0; k < tous.length; k++) {
            var el = tous[k];
            var txt = (el.textContent || '').trim();
            var ok = false;
            for (var j = 0; j < textes.length; j++) {
              if (txt === textes[j]) { ok = true; break; }
            }
            if (!ok) continue;
            var prof = 0;
            var p = el;
            while (p.parentNode) { prof++; p = p.parentNode; }
            if (prof > meilleureProfondeur) { meilleureProfondeur = prof; meilleur = el; }
          }
          if (meilleur) {
            meilleur.click();
            resolve(true);
            return;
          }
        } catch (e) {}
        if (Date.now() - debut < delai) setTimeout(essayer, 300);
        else resolve(false);
      }
      essayer();
    });
  }

  function afficherMiniToast(message) {
    try {
      var t = document.createElement('div');
      t.style.cssText = 'position:fixed;bottom:20px;left:50%;transform:translateX(-50%);z-index:99999;background:#111827;color:#fff;border-radius:999px;padding:10px 16px;font-family:system-ui,sans-serif;font-size:13px;box-shadow:0 6px 20px rgba(0,0,0,.3)';
      t.textContent = message;
      (document.body || document.documentElement).appendChild(t);
      setTimeout(function () {
        try {
          if (t.parentNode) t.parentNode.removeChild(t);
        } catch (e) {}
      }, 5000);
    } catch (e) {}
  }

  function rejoindreAppelDepuisBanniere(nomRoom, appelant, info) {
    cacherBanniere(nomRoom);
    var cible = info.estGroupe ? (info.nomAffiche || 'Groupe') : appelant;
    var page = info.estGroupe ? 'Groupes' : 'Messages';
    cliquerBoutonParTexte([page], 3000)
      .then(function () {
        return new Promise(function (r) { setTimeout(r, 600); });
      })
      .then(function () { return cliquerBoutonParTexte([cible], 4000); })
      .then(function (trouve) {
        if (!trouve) {
          afficherMiniToast('Ouvre la conversation avec ' + cible + ' puis appuie sur la vidéo.');
          return false;
        }
        return new Promise(function (r) { setTimeout(r, 600); });
      })
      .then(function (ok) {
        if (ok === false) return;
        return cliquerBoutonParTexte(['Appel vidéo sécurisée', 'Appel vidéo'], 4000);
      })
      .then(function (trouve) {
        if (trouve === false) {
          afficherMiniToast('Ouvre la vidéo avec le bouton caméra en haut de la conversation.');
        }
      })
      .catch(function () {});
  }

  // --- Démarrage ---------------------------------------------------------
  function demarrerVeilleAppels(client) {
    try {
      veilleAppels.client = client;
      observerToastsBienvenue();
      // Balayage DOM toutes les 3 s jusqu'à connaître "moi".
      veilleAppels.minuteurDecouverte = setInterval(function () {
        if (!veilleAppels.pseudoLocal) balayerNumeroDansDom();
      }, 3000);
      // Rafraîchir la liste des salons toutes les 30 s (nouveaux amis/groupes).
      veilleAppels.minuteurBalayage = setInterval(function () { rafraichirVeille(); }, 30000);
      rafraichirVeille();
    } catch (e) {}
  }

  function veilleAppelsEtat() {
    try {
      return {
        moi: veilleAppels.pseudoLocal,
        salons: Object.keys(veilleAppels.canaux),
        banniere: Object.keys(veilleAppels.banniereParSalon),
      };
    } catch (e) {
      return { moi: null, salons: [], banniere: [] };
    }
  }

  /* ------------------------------------------------------------------ */
  /* 9. Panneau de diagnostic ?debug=1 (visible, pour les tests)        */
  /* ------------------------------------------------------------------ */
  // Affiche un petit panneau en bas à gauche avec l'état vidéo en direct
  // (transport, abonnement, dernier signal envoyé/reçu, Room LiveKit,
  // pistes reçues, erreurs, veille d'appels). Activé UNIQUEMENT si l'URL
  // contient debug=1 : invisible pour les amis en usage normal.
  function diagEtat() {
    try {
      return {
        transport: diagVideo.transport,
        subscribe: diagVideo.statutSubscribe,
        envoi: diagVideo.dernierEnvoi,
        recu: diagVideo.dernierRecu,
        room: diagVideo.room,
        roomOK: diagVideo.roomConnectee,
        pcs: pcsVivantes.size,
        pistes: diagVideo.pistesRecues,
        erreur: window.KLASS_LIVEKIT_ERROR || diagVideo.erreur,
        veilleMoi: veilleAppels.pseudoLocal,
        veilleSalons: Object.keys(veilleAppels.canaux).length,
        banniere: Object.keys(veilleAppels.banniereParSalon),
        onmsgSet: diagVideo.onmessageAssigne,
        onmsg: diagVideo.onmessageAppels,
        dernierOnmsg: diagVideo.dernierOnmessage,
        errH: diagVideo.erreurHandler,
        pcCrees: diagVideo.pcCrees,
        testPc: diagVideo.testPc,
        liveKit: diagVideo.liveKitEtape,
        appels: diagVideo.appels,
        errAppel: diagVideo.erreurAppel,
        session: sessionDiag.sauvee || 'aucune',
        restauration: sessionDiag.restauration || restaurationEtat,
        rtcNom: (window.RTCPeerConnection && window.RTCPeerConnection.name) || '?',
        rtcEstFausse: window.RTCPeerConnection === FausseRTCPeerConnection,
        pcNatif: {
          createOffer: diagVideo.pcNatif_createOffer || 0,
          setLocalDescription: diagVideo.pcNatif_setLocalDescription || 0,
          setRemoteDescription: diagVideo.pcNatif_setRemoteDescription || 0,
          addTrack: diagVideo.pcNatif_addTrack || 0,
          close: diagVideo.pcNatif_close || 0,
        },
      };
    } catch (e) {
      return { erreur: 'diag impossible' };
    }
  }

  function installerPanneauDiag() {
    try {
      if (location.search.indexOf('debug=1') === -1) return;
      var d = document.createElement('div');
      d.id = 'klass-debug-panel';
      d.style.cssText = 'position:fixed;left:8px;bottom:8px;z-index:99997;max-width:48vw;background:rgba(0,0,0,.82);color:#4ade80;font-family:monospace;font-size:10px;line-height:1.5;padding:8px 10px;border-radius:8px;pointer-events:none;white-space:pre-wrap;word-break:break-word;';
      d.textContent = 'KLASS DEBUG…';
      (document.body || document.documentElement).appendChild(d);
      // Bouton de sonde : envoie un faux "join" d'un pair inventé DIRECTEMENT
      // au canal vidéo de l'app, pour vérifier si son handler crée bien une PC.
      var btn = document.createElement('button');
      btn.id = 'klass-debug-test-join';
      btn.textContent = 'TEST JOIN';
      btn.style.cssText = 'position:fixed;right:8px;bottom:8px;z-index:99997;background:#7c3aed;color:#fff;border:0;border-radius:999px;padding:10px 16px;font-weight:800;font-family:system-ui,sans-serif;cursor:pointer;';
      btn.addEventListener('click', function () {
        try {
          var cible = null;
          for (var i = 0; i < instancesCanaux.length; i++) {
            var inst = instancesCanaux[i];
            if (!inst._ombre && !inst._ferme && inst.name.indexOf('klass-video-') === 0) {
              cible = inst;
              break;
            }
          }
          if (!cible) {
            diagVideo.erreurHandler = 'sonde : aucun canal vidéo de l’app';
            return;
          }
          diagVideo.erreurHandler = null;
          cible._livrer({ type: 'join', from: 'sonde-' + Date.now(), pseudo: 'Sonde' });
        } catch (e) {
          diagVideo.erreurHandler = 'sonde : ' + String((e && e.message) || e);
        }
      });
      (document.body || document.documentElement).appendChild(btn);
      // Bouton de sonde nº2 : construit directement un MediaStream et une
      // (fausse) RTCPeerConnection pour vérifier si le constructeur marche
      // dans ce navigateur.
      var btnPc = document.createElement('button');
      btnPc.id = 'klass-debug-test-pc';
      btnPc.textContent = 'TEST PC';
      btnPc.style.cssText = 'position:fixed;right:8px;bottom:64px;z-index:99997;background:#0f766e;color:#fff;border:0;border-radius:999px;padding:10px 16px;font-weight:800;font-family:system-ui,sans-serif;cursor:pointer;';
      btnPc.addEventListener('click', function () {
        try {
          var r = {};
          try {
            var ms = new MediaStream();
            r.mediaStream = 'OK';
          } catch (e) {
            r.mediaStream = 'ERREUR: ' + String((e && e.message) || e);
          }
          try {
            var pc = new RTCPeerConnection({});
            r.pc = 'OK pcCrees=' + diagVideo.pcCrees + ' nom=' + (pc && pc.constructor && pc.constructor.name);
            try { pc.close(); } catch (e) {}
          } catch (e) {
            r.pc = 'ERREUR: ' + String((e && e.message) || e);
          }
          try {
            var chaine = [];
            var proto = FausseRTCPeerConnection.prototype;
            while (proto) {
              var d = Object.getOwnPropertyDescriptor(proto, 'connectionState');
              chaine.push(
                (proto.constructor && proto.constructor.name ? proto.constructor.name : '?') +
                  ':' +
                  (d ? (d.get ? 'getter' : 'data') : '-')
              );
              proto = Object.getPrototypeOf(proto);
            }
            r.chaineConnectionState = chaine.join(' > ');
          } catch (e) {
            r.chaineConnectionState = 'ERREUR: ' + String((e && e.message) || e);
          }
          diagVideo.testPc = JSON.stringify(r);
          // Sonde Tf : refait exactement les étapes de Tf() après le
          // constructeur (onicecandidate, ontrack, createOffer) — c'est là
          // que l'app s'arrête sans erreur visible.
          try {
            var pcTf = new RTCPeerConnection({ iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] });
            r.tf_new = 'OK';
            try {
              pcTf.onicecandidate = function () {};
              r.tf_onice = 'OK';
            } catch (e) {
              r.tf_onice = 'ERREUR: ' + String((e && e.message) || e);
            }
            try {
              pcTf.ontrack = function () {};
              r.tf_ontrack = 'OK';
            } catch (e) {
              r.tf_ontrack = 'ERREUR: ' + String((e && e.message) || e);
            }
            try {
              var pOffre = pcTf.createOffer();
              r.tf_createOffer = 'appelé';
              diagVideo.testPc = JSON.stringify(r);
              pOffre.then(function () {
                r.tf_createOffer = 'OK';
                diagVideo.testPc = JSON.stringify(r);
                try { pcTf.close(); } catch (e) {}
              }).catch(function (e) {
                r.tf_createOffer = 'ERREUR ASYNC: ' + String((e && e.message) || e);
                diagVideo.testPc = JSON.stringify(r);
                try { pcTf.close(); } catch (e) {}
              });
            } catch (e) {
              r.tf_createOffer = 'ERREUR SYNC: ' + String((e && e.message) || e);
              diagVideo.testPc = JSON.stringify(r);
            }
          } catch (e) {
            r.tf_new = 'ERREUR: ' + String((e && e.message) || e);
            diagVideo.testPc = JSON.stringify(r);
          }
          // Sonde prototype : décrit exactement ce qui se trouve sur le
          // prototype de la fausse PC (donnée ou accesseur, et quoi).
          try {
            var protoInfo = {};
            ['createOffer', 'setLocalDescription', 'setRemoteDescription', 'addTrack', 'onicecandidate', 'ontrack', 'connectionState'].forEach(function (nom) {
              var d = Object.getOwnPropertyDescriptor(FausseRTCPeerConnection.prototype, nom);
              protoInfo[nom] = d
                ? ((d.get || d.set) ? ('accesseur get=' + (d.get ? 'oui' : 'non') + ' set=' + (d.set ? 'oui' : 'non')) : ('data ' + typeof d.value))
                : 'absent';
            });
            r.proto = JSON.stringify(protoInfo);
          } catch (e) {
            r.proto = 'ERREUR: ' + String((e && e.message) || e);
          }
          diagVideo.testPc = JSON.stringify(r);
          // Sonde t0 : refait exactement la séquence de t0 (createOffer
          // puis setLocalDescription) en avant-plan — pour savoir si
          // l'await de t0 reprend ou reste bloqué.
          try {
            var pcT0 = new RTCPeerConnection({ iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] });
            pcT0.onicecandidate = function () {};
            pcT0.ontrack = function () {};
            r.t0_new = 'OK';
            pcT0.createOffer().then(function (offreT0) {
              r.t0_createOffer = 'OK';
              diagVideo.testPc = JSON.stringify(r);
              return pcT0.setLocalDescription(offreT0);
            }).then(function () {
              r.t0_setLocal = 'OK liveKit=' + diagVideo.liveKitEtape;
              diagVideo.testPc = JSON.stringify(r);
              try { pcT0.close(); } catch (e) {}
            }).catch(function (e) {
              r.t0_setLocal = 'ERREUR: ' + String((e && e.message) || e) + ' stack=' + String((e && e.stack) || '').slice(0, 400) + ' liveKit=' + diagVideo.liveKitEtape;
              diagVideo.testPc = JSON.stringify(r);
              try { pcT0.close(); } catch (e) {}
            });
          } catch (e) {
            r.t0_new = 'ERREUR: ' + String((e && e.message) || e);
            diagVideo.testPc = JSON.stringify(r);
          }
          // Sonde réseau LiveKit : token + WebSocket (asynchrone, le
          // panneau se rafraîchit chaque seconde).
          try {
            r.token = 'en cours…';
            r.wss = 'en attente du token…';
            diagVideo.testPc = JSON.stringify(r);
            origFetch('/api/livekit-token', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ room: 'sonde', identity: 'sonde-test', name: 'Sonde' }),
            }).then(function (res) {
              r.token = 'HTTP ' + (res && res.status) + (res && res.ok ? '' : ' (échec)');
              diagVideo.testPc = JSON.stringify(r);
              if (!res || !res.ok) return null;
              return res.json().catch(function () { return null; });
            }).then(function (data) {
              var url = data && (data.url || data.wsUrl || data.livekitUrl);
              var token = data && (data.token || data.accessToken);
              r.token = 'OK token=' + (token ? 'oui' : 'NON') + ' url=' + (url || 'manquante');
              diagVideo.testPc = JSON.stringify(r);
              if (!url) {
                r.wss = 'pas d’URL';
                diagVideo.testPc = JSON.stringify(r);
                return;
              }
              r.wss = 'connexion…';
              diagVideo.testPc = JSON.stringify(r);
              var ws;
              var fini = false;
              var timer = setTimeout(function () {
                if (fini) return;
                fini = true;
                r.wss = 'DÉLAI 10 s (wss bloqué ?)';
                diagVideo.testPc = JSON.stringify(r);
                try { ws.close(); } catch (e) {}
              }, 10000);
              try {
                ws = new WebSocket(url);
                ws.onopen = function () {
                  if (fini) return;
                  fini = true;
                  clearTimeout(timer);
                  r.wss = 'OUVERT (wss OK)';
                  diagVideo.testPc = JSON.stringify(r);
                  try { ws.close(); } catch (e) {}
                };
                ws.onerror = function () {
                  if (fini) return;
                  fini = true;
                  clearTimeout(timer);
                  r.wss = 'ERREUR (wss refusé/bloqué)';
                  diagVideo.testPc = JSON.stringify(r);
                };
              } catch (e) {
                if (!fini) {
                  fini = true;
                  clearTimeout(timer);
                  r.wss = 'ERREUR: ' + String((e && e.message) || e);
                  diagVideo.testPc = JSON.stringify(r);
                }
              }
            }).catch(function (e) {
              r.token = 'ERREUR: ' + String((e && e.message) || e);
              diagVideo.testPc = JSON.stringify(r);
            });
          } catch (e) {
            r.token = 'ERREUR SONDE: ' + String((e && e.message) || e);
            diagVideo.testPc = JSON.stringify(r);
          }
        } catch (e) {
          diagVideo.testPc = 'ERREUR SONDE: ' + String((e && e.message) || e);
        }
      });
      (document.body || document.documentElement).appendChild(btnPc);
      setInterval(function () {
        try {
          var e = diagEtat();
          d.textContent =
            'transport=' + (e.transport || '?') + ' sub=' + (e.subscribe || '?') +
            '\nenvoi=' + JSON.stringify(e.envoi) + '\nrecu=' + JSON.stringify(e.recu) +
            '\nroom=' + (e.room || '?') + ' roomOK=' + e.roomOK + ' pcs=' + e.pcs + ' pistes=' + e.pistes +
            '\nerreur=' + (e.erreur || 'aucune') +
            '\nveilleMoi=' + (e.veilleMoi || '?') + ' salons=' + e.veilleSalons + ' banniere=' + JSON.stringify(e.banniere) +
            '\nonmsgSet=' + e.onmsgSet + ' onmsg=' + e.onmsg + ' pcCrees=' + e.pcCrees + ' errH=' + (e.errH || 'aucune') +
            '\ndernierOnmsg=' + JSON.stringify(e.dernierOnmsg) +
            '\nrtc=' + e.rtcNom + ' rtcFausse=' + e.rtcEstFausse + ' pcNatif=' + JSON.stringify(e.pcNatif) +
            '\ntestPc=' + (e.testPc || '?') +
            '\nliveKit=' + (e.liveKit || '?') +
            '\nappels=' + JSON.stringify(e.appels || {}) + ' errAppel=' + (e.errAppel || 'aucune') +
            '\nsession=' + (e.session || '?') + ' restauration=' + (e.restauration || '?');
        } catch (err) {}
      }, 1000);
    } catch (e) {}
  }
  /* ------------------------------------------------------------------ */
  /* 10. Reconnexion automatique (session locale)                        */
  /* ------------------------------------------------------------------ */
  // Le HTML de KLASS ne sauvegarde pas la session : à chaque retour sur
  // le site, l'appli repart sur l'onboarding et l'utilisateur doit
  // retaper son pseudo. Ce module mémorise le profil connecté dans le
  // localStorage de CE navigateur et rejoue l'onboarding à sa place au
  // retour : source → thème → pseudo → « Commencer ». L'appli retrouve
  // alors le profil existant (même pseudo, même numéro) et reconnecte,
  // sans rien créer. Rien n'est envoyé au serveur : la session reste
  // locale, un autre navigateur ou téléphone n'est pas reconnecté.
  // Sécurité : avant de rejouer, on vérifie que le profil existe
  // toujours dans la base avec le MÊME numéro ; sinon on efface la
  // session et on laisse l'utilisateur faire l'onboarding à la main
  // (jamais de création automatique d'un nouveau profil).
  var CLE_SESSION = 'klass-session-v1';
  var THEMES_NOMS = { violet: 'Violet Rose', ciel: 'Bleu Ciel', menthe: 'Vert Menthe', sunset: 'Orange Sunset', bonbon: 'Rose Bonbon', noir: 'Noir Premium' };
  var profilsConnus = {}; // pseudo minuscule -> {pseudo, number, source, theme, lang, id}
  var profilsCharges = false;
  var listeProfilsComplete = true;
  var sessionDiag = { sauvee: null, restauration: 'en attente' };
  var restaurationEtat = 'en attente';
  var restaurationDemarree = false;

  function lireSession() {
    try {
      var brut = window.localStorage.getItem(CLE_SESSION);
      if (!brut) return null;
      var s = JSON.parse(brut);
      if (!s || !s.pseudo || !s.number) return null;
      return s;
    } catch (e) { return null; }
  }

  function sauverSession(profil, id) {
    try {
      if (!profil || !profil.pseudo || !profil.number) return;
      window.localStorage.setItem(CLE_SESSION, JSON.stringify({
        pseudo: profil.pseudo, number: profil.number,
        source: profil.source || null, theme: profil.theme || null,
        lang: profil.lang || null, id: id || null, sauveLe: Date.now(),
      }));
      sessionDiag.sauvee = profil.pseudo + ' ' + profil.number;
    } catch (e) {}
  }

  function effacerSession() {
    try { window.localStorage.removeItem(CLE_SESSION); } catch (e) {}
    sessionDiag.sauvee = null;
  }

  function memoriserProfil(profil, id) {
    try {
      if (!profil || !profil.pseudo) return;
      profilsConnus[String(profil.pseudo).toLowerCase()] = {
        pseudo: profil.pseudo, number: profil.number || null,
        source: profil.source || null, theme: profil.theme || null,
        lang: profil.lang || null, id: id || null,
      };
    } catch (e) {}
  }

  // Le toast « Bienvenue, … Ton numéro : … » est le seul signal fiable
  // d'une connexion à un profil EXISTANT (pas de create dans ce cas).
  var MOTIF_BIENVENUE = /Bienvenue(?: sur KLASS)?,?\s+([^.,]+?)\s*\.\s*Ton num[eé]ro\s*(?::|est)\s*(O\d+)/i;
  function surToastBienvenue(pseudo, numero) {
    // La liste des profils se rafraîchit toutes les 3 s : attendre un peu
    // que le cache contienne le profil complet (source, thème, langue).
    var essais = 0;
    var verifier = function () {
      essais++;
      var p = profilsConnus[String(pseudo).toLowerCase()];
      if (p && p.number === numero) { sauverSession(p, p.id); return; }
      if (essais < 20) { setTimeout(verifier, 500); return; }
      sauverSession({ pseudo: pseudo, number: numero }, null);
    };
    verifier();
  }

  function installerObservateurToasts() {
    try {
      if (!('MutationObserver' in window) || !document.body) return;
      var obs = new MutationObserver(function (mutations) {
        for (var i = 0; i < mutations.length; i++) {
          var noeuds = mutations[i].addedNodes;
          for (var j = 0; j < noeuds.length; j++) {
            var n = noeuds[j];
            if (!n || n.nodeType !== 1) continue;
            var texte = n.textContent || '';
            if (texte.indexOf('Bienvenue') === -1) continue;
            var m = MOTIF_BIENVENUE.exec(texte);
            if (m) surToastBienvenue(m[1].trim(), m[2].toUpperCase());
          }
        }
      });
      obs.observe(document.body, { childList: true, subtree: true });
    } catch (e) {}
  }
  installerObservateurToasts();

  // --- Restauration automatique -------------------------------------------
  function texteNormalise(s) { return String(s || '').trim().toLowerCase(); }

  function boutonsVisibles() {
    var tous = Array.prototype.slice.call(document.querySelectorAll('button'));
    return tous.filter(function (b) { return b.offsetParent !== null; });
  }

  function boutonParTexte(textes) {
    var boutons = boutonsVisibles();
    for (var i = 0; i < boutons.length; i++) {
      var t = texteNormalise(boutons[i].textContent);
      for (var j = 0; j < textes.length; j++) {
        if (t.indexOf(texteNormalise(textes[j])) !== -1) return boutons[i];
      }
    }
    return null;
  }

  function trouverTitre(texte) {
    var titres = document.querySelectorAll('h1, h2');
    for (var i = 0; i < titres.length; i++) {
      if (titres[i].offsetParent !== null && (titres[i].textContent || '').indexOf(texte) !== -1) return titres[i];
    }
    return null;
  }

  function entreePseudo() {
    var entrees = document.querySelectorAll('input');
    for (var i = 0; i < entrees.length; i++) {
      if (entrees[i].offsetParent !== null) return entrees[i];
    }
    return null;
  }

  function etapeOnboarding() {
    if (trouverTitre('Où as-tu entendu parler de KLASS')) return 1;
    if (trouverTitre('Choisis ton thème')) return 2;
    if (entreePseudo()) return 3;
    return 0;
  }

  function dejaConnecte() {
    // La barre de navigation principale n'existe que quand on est connecté.
    return !!boutonParTexte(['Messages', 'Groupes', 'Profil']);
  }

  function premierBoutonSource() {
    var sources = ['Un ami', 'En classe', 'TikTok', 'Instagram', 'Snapchat', 'Autre', 'A friend', 'At school', 'Other'];
    return boutonParTexte(sources);
  }

  function remplirEntreeReact(entree, valeur) {
    try {
      var setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(entree, valeur);
      entree.dispatchEvent(new Event('input', { bubbles: true }));
    } catch (e) {}
  }

  function restaurerSession() {
    if (restaurationDemarree) return;
    restaurationDemarree = true;
    var session = lireSession();
    if (!session) { restaurationEtat = 'pas de session'; sessionDiag.restauration = restaurationEtat; return; }
    restaurationEtat = 'en cours';
    sessionDiag.restauration = restaurationEtat;
    var debut = Date.now();
    var etapeFaite = { 1: false, 2: false, 3: false };
    var attenteFinEtape3 = 0;
    var timer = setInterval(function () {
      try {
        if (dejaConnecte()) { terminer('ok'); return; }
        if (Date.now() - debut > 45000) { terminer('abandonnee'); return; }
        // Vérifier que le profil sauvé existe toujours, avec le même numéro.
        if (!profilsCharges) return; // la liste des profils charge encore
        var p = profilsConnus[String(session.pseudo).toLowerCase()];
        if (listeProfilsComplete && (!p || p.number !== session.number)) {
          effacerSession();
          terminer('abandonnee');
          return;
        }
        var etape = etapeOnboarding();
        if (etape === 0) return; // l'appli charge encore
        if (etape === 1 && !etapeFaite[1]) {
          var cont = boutonParTexte(['Continuer', 'Continue']);
          if (cont && !cont.disabled) { terminer('abandonnee'); return; } // l'utilisateur a déjà choisi
          var btnSource = session.source ? boutonParTexte([session.source]) : null;
          if (!btnSource) btnSource = premierBoutonSource();
          if (!btnSource) return;
          btnSource.click();
          etapeFaite[1] = true;
          setTimeout(function () {
            var c = boutonParTexte(['Continuer', 'Continue']);
            if (c && !c.disabled) c.click();
          }, 400);
          return;
        }
        if (etape === 2 && !etapeFaite[2]) {
          var nomTheme = session.theme ? (THEMES_NOMS[session.theme] || session.theme) : null;
          if (nomTheme) { var bt = boutonParTexte([nomTheme]); if (bt) bt.click(); }
          etapeFaite[2] = true;
          setTimeout(function () {
            var c = boutonParTexte(['Continuer', 'Continue']);
            if (c && !c.disabled) c.click();
          }, 400);
          return;
        }
        if (etape === 3 && !etapeFaite[3]) {
          var entree = entreePseudo();
          if (!entree) return;
          if (entree.value && entree.value.trim() !== '') { terminer('abandonnee'); return; } // l'utilisateur tape déjà
          remplirEntreeReact(entree, session.pseudo);
          if (entree.value !== session.pseudo) { terminer('abandonnee'); return; }
          etapeFaite[3] = true;
          attenteFinEtape3 = Date.now();
          setTimeout(function () {
            var c = boutonParTexte(['Commencer', 'Start']);
            if (c && !c.disabled) c.click();
          }, 400);
          return;
        }
        if (etape === 3 && etapeFaite[3]) {
          if (Date.now() - attenteFinEtape3 > 12000) terminer('abandonnee');
          return;
        }
      } catch (e) { terminer('abandonnee'); }
      function terminer(etat) {
        clearInterval(timer);
        restaurationEtat = etat;
        sessionDiag.restauration = etat;
      }
    }, 500);
  }
  setTimeout(restaurerSession, 1500);

  installerPanneauDiag();
})();
