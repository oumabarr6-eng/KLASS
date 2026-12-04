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
    if (op === 'list') return listerRecords(sb, table, args);
    if (op === 'create') return creerRecord(sb, table, args);
    if (op === 'replace') return remplacerRecord(sb, table, args);
    return supprimerRecord(sb, table, args);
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
      if (idExistant) return { id: idExistant };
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

  function KlassBroadcastChannel(name) {
    this.name = String(name);
    this._ferme = false;
    this._onmessage = null;
    this._auditeurs = new Set();
    this._fileSortie = []; // messages envoyés avant SUBSCRIBED
    this._abonne = false;
    this._transport = null; // 'realtime' | 'native'
    this._chaineRealtime = null;
    this._chaineNative = null;
    this._livraison = Promise.resolve(); // sérialise la livraison entrante
    if (this.name.indexOf('klass-video-') === 0) {
      contexteVideo.nomRoom = this.name;
    }
    this._demarrer();
  }

  KlassBroadcastChannel.prototype = {
    get onmessage() {
      return this._onmessage;
    },
    set onmessage(fn) {
      this._onmessage = typeof fn === 'function' ? fn : null;
    },
    addEventListener: function (type, fn) {
      if (type === 'message' && typeof fn === 'function') this._auditeurs.add(fn);
    },
    removeEventListener: function (type, fn) {
      if (type === 'message') this._auditeurs.delete(fn);
    },
    postMessage: function (data) {
      if (this._ferme) return;
      apprendreDeSortant(this.name, data);
      if (this._transport === 'realtime' && this._abonne && this._chaineRealtime) {
        this._chaineRealtime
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
      if (this._chaineRealtime) {
        try {
          clientRealtime.removeChannel(this._chaineRealtime);
        } catch (e) {}
        this._chaineRealtime = null;
      }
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
        var canal = clientRealtime.channel(nomCanal, {
          config: { broadcast: { self: false } }, // ne pas se renvoyer ses messages
        });
        this._chaineRealtime = canal;
        this._transport = 'realtime';
        canal.on('broadcast', { event: 'message' }, function (msg) {
          self._livrer(msg && msg.payload);
        });
        canal.subscribe(function (statut) {
          if (self._ferme) return;
          if (statut === 'SUBSCRIBED') {
            self._abonne = true;
            self._viderFileSortie();
          } else if (statut === 'CHANNEL_ERROR' || statut === 'TIMED_OUT') {
            console.error(
              '[KLASS] Signalisation Realtime indisponible (' + statut + ') : repli sur BroadcastChannel natif (même navigateur).'
            );
            self._basculerNatif();
          }
        });
      } catch (e) {
        console.error('[KLASS] Signalisation Realtime impossible :', e);
        this._basculerNatif();
      }
    },
    _basculerNatif: function () {
      if (this._transport === 'native') return;
      this._transport = 'native';
      this._abonne = true;
      if (this._chaineRealtime) {
        try {
          clientRealtime.removeChannel(this._chaineRealtime);
        } catch (e) {}
        this._chaineRealtime = null;
      }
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
          apprendreDEntrant(payload);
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
    this.onicecandidate = null;
    this.ontrack = null;
    this.onconnectionstatechange = null;
    this.connectionState = 'new';
    this.iceConnectionState = 'new';
    this.localDescription = null;
    // D'abord s'enregistrer (pour que la fermeture de l'ancienne PC du
    // même pair ne quitte pas la Room alors que celle-ci vient de naître),
    // puis associer le peer distant appris via la signalisation.
    pcsVivantes.add(this);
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

  function creerSessionLiveKit(lk, nomRoom, identite, nom) {
    var quitterDabord = sessionLiveKit.room
      ? quitterSessionLiveKit()
      : Promise.resolve();
    return quitterDabord
      .then(function () { return recupererTokenLiveKit(nomRoom, identite, nom); })
      .then(function (infos) {
        var room = new lk.Room({ adaptiveStream: true, dynacast: true });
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
        });
        sessionLiveKit.room = room;
        sessionLiveKit.nomRoom = nomRoom;
        sessionLiveKit.promesseConnexion = room.connect(infos.url, infos.token);
        return sessionLiveKit.promesseConnexion.then(function () {
          return room;
        });
      })
      .catch(function (e) {
        sessionLiveKit.room = null;
        sessionLiveKit.nomRoom = null;
        sessionLiveKit.promesseConnexion = null;
        var message =
          e && e.message && e.message.toLowerCase().indexOf('token') !== -1
            ? e.message
            : 'Impossible de rejoindre la vidéo LiveKit. Vérifie ta connexion puis réessaie.';
        var err = new Error(message);
        window.KLASS_LIVEKIT_ERROR = message;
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
    return livekitPromise.then(function (lk) {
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
  window.RTCPeerConnection = FausseRTCPeerConnection;
  window.RTCSessionDescription = FausseRTCSessionDescription;
  window.RTCIceCandidate = FausseRTCIceCandidate;

  // L'init Supabase (config + CDN) tourne en arrière-plan : quand elle
  // aboutit, on installe le BroadcastChannel Realtime et on vide la file
  // des appels records.* ; sinon tout est rejeté avec l'erreur claire.
  supabasePromise.then(
    function (client) {
      installerBroadcastChannel(client);
      installerSupabasePret(client);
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
      };
    },
    natif: {
      RTCPeerConnection: NativeRTCPeerConnection,
      BroadcastChannel: NativeBroadcastChannel,
    },
  };
})();
