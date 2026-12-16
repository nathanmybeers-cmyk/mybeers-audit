-- Sauvegarde permanente des boosts Meta + historique de la note Google
-- À exécuter dans Supabase : Dashboard → SQL Editor → New query → coller → Run
-- Ré-exécutable sans erreur (idempotent).
--
-- Principe :
--   • un boost TERMINÉ est enregistré une fois pour toutes (totaux du boost entier) ;
--   • un boost EN COURS n'est jamais enregistré : il est redemandé à Meta à chaque fois ;
--   • ads_sync.pending_from = début du plus ancien boost encore en cours (point d'arrêt de la sauvegarde) ;
--     ads_sync.synced_until = curseur de lecture → on ne redemande à Meta que la suite + les boosts en cours.
-- Seule l'Edge Function « ads-sync » écrit (clé service_role, qui ignore RLS).
-- La clé anon (publique, visible dans index.html) peut seulement LIRE.


-- ── Boosts terminés ─────────────────────────────────────────────────────────
create table if not exists public.ads_boosts (
  pdv_id      text not null,         -- etablissements.id (ex. pdv_1776862312471)
  campaign_id text not null,
  date_start  date,
  date_stop   date,
  data        jsonb not null,        -- ligne complète, même format que l'app (spend, reach, actions, _adsets…)
  saved_at    timestamptz default now(),
  primary key (pdv_id, campaign_id)
);
create index if not exists ads_boosts_pdv_start_idx on public.ads_boosts (pdv_id, date_start desc);

alter table public.ads_boosts enable row level security;
drop policy if exists "anon select ads_boosts" on public.ads_boosts;
create policy "anon select ads_boosts" on public.ads_boosts for select using (true);


-- ── Repère de sauvegarde par établissement ──────────────────────────────────
create table if not exists public.ads_sync (
  pdv_id        text primary key,
  covered_from  date,                -- début de l'historique chargé (Meta : 36 mois max)
  synced_until  date,                -- curseur : tout boost démarré avant cette date a été lu
  pending_from  date,                -- début du plus ancien boost encore en cours (« point d'arrêt » de la sauvegarde)
  pending_ids   text[],              -- boosts encore en cours, redemandés à Meta à chaque passage
  history_complete boolean default false, -- premier remplissage (36 mois) terminé
  last_run      timestamptz,
  last_error    text,
  stored_count  int default 0
);
alter table public.ads_sync add column if not exists pending_from date;
alter table public.ads_sync add column if not exists pending_ids text[];
alter table public.ads_sync add column if not exists history_complete boolean default false;  -- 36 mois entièrement lus
alter table public.ads_sync enable row level security;
drop policy if exists "anon select ads_sync" on public.ads_sync;
create policy "anon select ads_sync" on public.ads_sync for select using (true);


-- ── Historique mensuel de la note Google (calculé depuis gmb_reviews) ───────
-- avg_cumul : moyenne de tous les avis publiés jusqu'à la fin du mois (≈ note Google)
-- avg_month : moyenne des avis publiés dans le mois
create table if not exists public.gmb_rating_history (
  place_id    text not null,
  month       date not null,         -- 1er jour du mois
  avg_cumul   numeric(3,2),
  count_cumul int,
  avg_month   numeric(3,2),
  count_month int,
  computed_at timestamptz default now(),
  primary key (place_id, month)
);
alter table public.gmb_rating_history enable row level security;
drop policy if exists "anon select gmb_rating_history" on public.gmb_rating_history;
create policy "anon select gmb_rating_history" on public.gmb_rating_history for select using (true);


-- ── Passage nocturne (pg_cron + pg_net) ─────────────────────────────────────
-- Toutes les 5 min entre 1 h et 5 h (heure de Paris, hiver ; cron est en UTC),
-- la fonction traite les 2 établissements dont la sauvegarde est la plus ancienne.
-- 48 passages × 2 = 96 établissements par nuit : largement assez pour 45.
create extension if not exists pg_cron;
create extension if not exists pg_net;

select cron.unschedule('ads-sync-nightly') where exists (select 1 from cron.job where jobname = 'ads-sync-nightly');
select cron.schedule(
  'ads-sync-nightly',
  '*/5 0-3 * * *',
  $$ select net.http_get(
       url := 'https://kndaguwcpypcmjpkxpbw.supabase.co/functions/v1/bright-handler?cron=1&batch=2',
       timeout_milliseconds := 300000
     ) $$
);
