-- ============================================================================
-- KLASS — Schéma Supabase
-- ============================================================================
-- À exécuter dans l'éditeur SQL du projet Supabase (SQL Editor > New query).
-- Script idempotent autant que possible : il peut être relancé sans casser
-- les données existantes (CREATE TABLE IF NOT EXISTS, DROP POLICY IF EXISTS…).
--
-- CONTRAT DE COLONNES : ces noms (snake_case) sont le contrat exact avec
-- app.js, le shim qui route les actions records.* de l'app React vers
-- Supabase. Ne pas renommer une colonne sans mettre à jour app.js en même
-- temps. Côté app les champs sont en camelCase (ex. createdAt, postId,
-- from_pseudo = from), le shim fait la conversion.
--
-- Correspondance collections (app) → tables (Supabase) :
--   klass_profiles       → profiles
--   klass_posts          → posts
--   klass_comments       → comments
--   klass_likes          → likes
--   klass_follows        → follows
--   klass_requests       → follow_requests
--   klass_messages       → messages
--   klass_groups         → groups (+ table group_members, voir plus bas)
--   klass_group_messages → group_messages
--   klass_typing         → typing
--   (photos : table technique, pas une collection de l'app)
--
-- Conventions communes à toutes les tables de données :
--   id               uuid PRIMARY KEY DEFAULT gen_random_uuid()
--   idempotency_key  text UNIQUE — clé d'idempotence posée par app.js
--                    (évite les doublons quand une action est rejouée)
--   created_at       timestamptz DEFAULT now() — audit côté base
-- Les horodatages métier de l'app (ts, createdAt) sont en millisecondes
-- (Date.now()) et vivent dans des colonnes bigint dédiées (ts, created_at_ms).
-- ============================================================================

-- Extension pour gen_random_uuid() (déjà activée par défaut sur Supabase,
-- la ligne est sans effet si c'est le cas).
CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ============================================================================
-- 1. TABLES
-- ============================================================================

-- Profils : un profil = un numéro O6... (number UNIQUE NOT NULL).
CREATE TABLE IF NOT EXISTS public.profiles (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  idempotency_key  text UNIQUE,
  created_at       timestamptz DEFAULT now(),
  pseudo           text,
  bio              text,
  emoji            text,
  color            text,
  number           text UNIQUE NOT NULL,
  created_at_ms    bigint,   -- champ app : createdAt (millisecondes)
  source           text,
  theme            text,
  lang             text
);

-- Posts (publications du fil).
CREATE TABLE IF NOT EXISTS public.posts (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  idempotency_key  text UNIQUE,
  created_at       timestamptz DEFAULT now(),
  text             text,
  ts               bigint      -- millisecondes (Date.now())
);

-- Commentaires sur un post.
CREATE TABLE IF NOT EXISTS public.comments (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  idempotency_key  text UNIQUE,
  created_at       timestamptz DEFAULT now(),
  post_id          uuid,      -- champ app : postId
  author           text,
  emoji            text,
  color            text,
  text             text,
  ts               bigint
);

-- Likes sur un post.
CREATE TABLE IF NOT EXISTS public.likes (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  idempotency_key  text UNIQUE,
  created_at       timestamptz DEFAULT now(),
  post_id          uuid,      -- champ app : postId
  pseudo           text,
  ts               bigint
);

-- Abonnements (follows).
CREATE TABLE IF NOT EXISTS public.follows (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  idempotency_key  text UNIQUE,
  created_at       timestamptz DEFAULT now(),
  follower         text,
  following        text,
  ts               bigint
);

-- Demandes d'abonnement (follow requests).
CREATE TABLE IF NOT EXISTS public.follow_requests (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  idempotency_key  text UNIQUE,
  created_at       timestamptz DEFAULT now(),
  from_pseudo      text,      -- champ app : from
  to_pseudo        text,      -- champ app : to
  from_number      text,      -- champ app : fromNumber
  to_number        text,      -- champ app : toNumber
  ts               bigint
);

-- Messages privés (1 à 1).
CREATE TABLE IF NOT EXISTS public.messages (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  idempotency_key  text UNIQUE,
  created_at       timestamptz DEFAULT now(),
  from_pseudo      text,      -- champ app : from
  to_pseudo        text,      -- champ app : to
  text             text,
  ts               bigint
);

-- Groupes. members est le tableau JSON de l'app (champ app : members[]),
-- conservé tel quel pour que le shim reste une simple conversion.
-- La table group_members ci-dessous est la version normalisée (requêtes
-- « dans quels groupes est ce membre ? ») ; les deux sont maintenues par
-- app.js, la base ne les synchronise pas toute seule.
CREATE TABLE IF NOT EXISTS public.groups (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  idempotency_key  text UNIQUE,
  created_at       timestamptz DEFAULT now(),
  name             text,
  members          jsonb DEFAULT '[]'::jsonb,
  creator          text,
  emoji            text,
  color            text,
  ts               bigint
);

-- Membres d'un groupe (forme normalisée de groups.members).
CREATE TABLE IF NOT EXISTS public.group_members (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at       timestamptz DEFAULT now(),
  group_id         uuid,      -- champ app : groupId
  member           text,
  UNIQUE (group_id, member)
);

-- Messages de groupe.
CREATE TABLE IF NOT EXISTS public.group_messages (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  idempotency_key  text UNIQUE,
  created_at       timestamptz DEFAULT now(),
  group_id         uuid,      -- champ app : groupId
  from_pseudo      text,      -- champ app : from
  text             text,
  ts               bigint
);

-- Indicateurs « en train d'écrire ».
CREATE TABLE IF NOT EXISTS public.typing (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  idempotency_key  text UNIQUE,
  created_at       timestamptz DEFAULT now(),
  from_pseudo      text,      -- champ app : from
  to_pseudo        text,      -- champ app : to
  ts               bigint
);

-- Photos éphémères (table technique, pas une collection de l'app).
-- owner = pseudo ou numéro du propriétaire, path = chemin de l'objet
-- dans le bucket Storage « photos », expires_at = fin de vie de la photo.
CREATE TABLE IF NOT EXISTS public.photos (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  idempotency_key  text UNIQUE,
  created_at       timestamptz DEFAULT now(),
  owner            text,
  path             text,
  expires_at       timestamptz
);

-- ============================================================================
-- 2. INDEX UTILES (requêtes fréquentes de l'app)
-- ============================================================================
CREATE INDEX IF NOT EXISTS idx_profiles_number        ON public.profiles (number);
CREATE INDEX IF NOT EXISTS idx_posts_ts               ON public.posts (ts DESC);
CREATE INDEX IF NOT EXISTS idx_comments_post_id       ON public.comments (post_id);
CREATE INDEX IF NOT EXISTS idx_likes_post_id          ON public.likes (post_id);
CREATE INDEX IF NOT EXISTS idx_follows_follower      ON public.follows (follower);
CREATE INDEX IF NOT EXISTS idx_follows_following     ON public.follows (following);
CREATE INDEX IF NOT EXISTS idx_follow_requests_to    ON public.follow_requests (to_pseudo);
CREATE INDEX IF NOT EXISTS idx_messages_to            ON public.messages (to_pseudo, ts DESC);
CREATE INDEX IF NOT EXISTS idx_messages_from          ON public.messages (from_pseudo, ts DESC);
CREATE INDEX IF NOT EXISTS idx_group_messages_gid     ON public.group_messages (group_id, ts DESC);
CREATE INDEX IF NOT EXISTS idx_group_members_member   ON public.group_members (member);
CREATE INDEX IF NOT EXISTS idx_typing_to              ON public.typing (to_pseudo);
CREATE INDEX IF NOT EXISTS idx_photos_expires_at      ON public.photos (expires_at);

-- ============================================================================
-- 3. ROW LEVEL SECURITY (RLS)
-- ============================================================================
-- IMPORTANT — CHOIX DÉLIBÉRÉ : l'app KLASS n'a PAS d'authentification par
-- design. L'accès se fait uniquement par numéro O6... (pas de comptes avec
-- mot de passe, pas de session Supabase Auth). Il n'y a donc pas d'identité
-- authentifiée à vérifier côté base : les politiques ci-dessous autorisent
-- le rôle anon à tout faire (SELECT, INSERT, UPDATE, DELETE) sur toutes
-- les tables. C'est permissif et assumé pour cette phase.
-- SI une authentification est ajoutée un jour (Supabase Auth, JWT), ces
-- politiques DEVRONT être durcies : restreindre chaque table à son
-- propriétaire (ex. messages visibles seulement par from_pseudo /
-- to_pseudo = auth.jwt() ->> '...') et retirer l'accès anon en écriture.
-- ============================================================================

ALTER TABLE public.profiles        ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.posts           ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.comments        ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.likes           ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.follows         ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.follow_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.messages        ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.groups          ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.group_members   ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.group_messages  ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.typing          ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.photos          ENABLE ROW LEVEL SECURITY;

-- Une politique permissive par table et par opération, pour le rôle anon.
-- (DROP POLICY IF EXISTS + CREATE POLICY = relançable sans erreur.)
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'profiles', 'posts', 'comments', 'likes', 'follows',
    'follow_requests', 'messages', 'groups', 'group_members',
    'group_messages', 'typing', 'photos'
  ] LOOP
    EXECUTE format('DROP POLICY IF EXISTS anon_all ON public.%I;', t);
    EXECUTE format(
      'CREATE POLICY anon_all ON public.%I FOR ALL TO anon USING (true) WITH CHECK (true);',
      t
    );
  END LOOP;
END $$;

-- ============================================================================
-- 3b. PRIVILÈGES DE BASE (GRANT) — INDISPENSABLE
-- ============================================================================
-- Les politiques RLS seules NE SUFFISENT PAS : sans GRANT, Postgres refuse
-- l'accès à la table avant même d'évaluer les politiques (erreur 42501
-- « permission denied for table profiles », indice : GRANT SELECT, INSERT
-- ON public.profiles TO anon). Les tables créées en SQL brut n'accordent
-- rien à anon/authenticated par défaut — il faut ces GRANTs.
-- Vérifié le 2026-12-03 : sans eux, même un SELECT anon échoue en 401.
GRANT USAGE ON SCHEMA public TO anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO anon, authenticated;
-- Storage : l'API Storage évalue les politiques RLS sur storage.objects /
-- storage.buckets avec le rôle appelant ; sans ces GRANTs, l'upload échoue
-- de la même façon.
GRANT SELECT, INSERT, UPDATE, DELETE ON storage.objects TO anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON storage.buckets TO anon, authenticated;

-- ============================================================================
-- 4. REALTIME
-- ============================================================================
-- Seuls les messages privés et les demandes d'abonnement passent par
-- Supabase Realtime (INSERT écoutés par l'app).
-- Les messages de groupe, comme tout le reste de l'app, passent par le
-- polling toutes les 3 secondes : ils ne sont PAS ajoutés à la publication
-- Realtime, c'est un choix volontaire, pas un oubli.
-- (Le bloc DO rend l'ajout idempotent : relancer le script ne plante pas
-- si la table est déjà dans la publication.)
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime' AND tablename = 'messages'
  ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.messages;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime' AND tablename = 'follow_requests'
  ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.follow_requests;
  END IF;
END $$;

-- ============================================================================
-- 5. STORAGE — bucket public « photos »
-- ============================================================================
-- Bucket public : les photos sont lisibles par URL publique (l'app n'a pas
-- d'auth, donc pas de URLs signées). Les politiques ci-dessous autorisent
-- anon à lire, uploader, mettre à jour et supprimer dans ce bucket.
-- Comme pour les tables : à durcir si une authentification arrive un jour.
INSERT INTO storage.buckets (id, name, public)
VALUES ('photos', 'photos', true)
ON CONFLICT (id) DO NOTHING;

DROP POLICY IF EXISTS anon_read_photos   ON storage.objects;
DROP POLICY IF EXISTS anon_insert_photos ON storage.objects;
DROP POLICY IF EXISTS anon_update_photos ON storage.objects;
DROP POLICY IF EXISTS anon_delete_photos ON storage.objects;

CREATE POLICY anon_read_photos ON storage.objects
  FOR SELECT TO anon USING (bucket_id = 'photos');
CREATE POLICY anon_insert_photos ON storage.objects
  FOR INSERT TO anon WITH CHECK (bucket_id = 'photos');
CREATE POLICY anon_update_photos ON storage.objects
  FOR UPDATE TO anon USING (bucket_id = 'photos') WITH CHECK (bucket_id = 'photos');
CREATE POLICY anon_delete_photos ON storage.objects
  FOR DELETE TO anon USING (bucket_id = 'photos');

-- ============================================================================
-- 6. NETTOYAGE AUTOMATIQUE (photos expirées + indicateurs typing)
-- ============================================================================
-- Fonction de nettoyage :
--   (a) supprime les lignes de photos dont expires_at < now() ET les objets
--       Storage correspondants (jointure sur storage.objects, bucket
--       « photos », name = photos.path) ;
--   (b) purge les lignes de typing de plus d'1 heure (indicateurs
--       « en train d'écrire » périmés).
-- Ordre important : on efface d'abord les objets Storage, puis les lignes,
-- pour ne pas laisser d'objets orphelins si la suppression des lignes
-- échouait.
CREATE OR REPLACE FUNCTION public.cleanup_klass()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
BEGIN
  -- (a) Objets Storage des photos expirées.
  DELETE FROM storage.objects o
  USING public.photos p
  WHERE o.bucket_id = 'photos'
    AND o.name = p.path
    AND p.expires_at IS NOT NULL
    AND p.expires_at < now();

  -- (a) Lignes des photos expirées.
  DELETE FROM public.photos
  WHERE expires_at IS NOT NULL
    AND expires_at < now();

  -- (b) Indicateurs typing de plus d'1 heure.
  DELETE FROM public.typing
  WHERE ts IS NOT NULL
    AND to_timestamp(ts / 1000.0) < now() - interval '1 hour';
END;
$$;

-- Job horaire via pg_cron.
-- ATTENTION : si pg_cron n'est pas disponible sur le projet Supabase
-- (extension non activée / plan ne la proposant pas), le bloc DO ci-dessous
-- ne plantera pas : il affichera simplement un NOTICE dans les logs.
-- Dans ce cas, deux solutions de repli :
--   1. appeler la fonction à la main de temps en temps :
--        SELECT public.cleanup_klass();
--   2. ou appeler cette même fonction depuis un cron Vercel (route /api
--      dédiée) toutes les heures.
-- Sans ce job (ni repli), les photos expirées NE s'effacent PAS toutes
-- seules : elles restent dans Storage et dans la table photos.
DO $$
BEGIN
  PERFORM cron.unschedule('klass-cleanup-hourly');
  PERFORM cron.schedule('klass-cleanup-hourly', '0 * * * *', 'SELECT public.cleanup_klass();');
  RAISE NOTICE 'pg_cron : job klass-cleanup-hourly planifié (toutes les heures).';
EXCEPTION
  WHEN undefined_function THEN
    RAISE NOTICE 'pg_cron indisponible : job klass-cleanup-hourly NON créé. Appeler SELECT public.cleanup_klass(); à la main ou via un cron Vercel.';
  WHEN OTHERS THEN
    RAISE NOTICE 'pg_cron : impossible de planifier klass-cleanup-hourly (%). Appeler SELECT public.cleanup_klass(); à la main ou via un cron Vercel.', SQLERRM;
END $$;

-- ============================================================================
-- FIN DU SCRIPT
-- Vérifications rapides après exécution (à lancer à la main) :
--   SELECT tablename FROM pg_tables WHERE schemaname = 'public'
--     AND tablename LIKE 'klass%' OR tablename IN
--     ('profiles','posts','comments','likes','follows','follow_requests',
--      'messages','groups','group_members','group_messages','typing','photos');
--   SELECT * FROM storage.buckets WHERE id = 'photos';
--   SELECT jobname, schedule FROM cron.job WHERE jobname = 'klass-cleanup-hourly';
-- ============================================================================
