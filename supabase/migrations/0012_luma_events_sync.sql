-- 0012_luma_events_sync.sql
-- Luma -> website event sync (Edge Function `luma-sync`, see
-- supabase/functions/luma-sync/README.md for the full setup).
--
-- Run after: the existing `events` table. No other migration required.
-- Safe to re-run.
--
-- BEFORE running part 2 (the cron job), store two Vault secrets once in the
-- SQL editor (values are NOT committed to the repo):
--   select vault.create_secret('https://<project-ref>.supabase.co', 'project_url');
--   select vault.create_secret('<same value as the LUMA_SYNC_SECRET function secret>', 'luma_sync_secret');
-- and enable the pg_cron + pg_net extensions (Database -> Extensions), if
-- the create extension lines below are not allowed for your role.

-- ---------------------------------------------------------------------------
-- 1. Schema
-- ---------------------------------------------------------------------------

-- Luma iCal UID of a synced event; null = entered by hand in /admin/events.
alter table public.events
  add column if not exists luma_event_id text;

create unique index if not exists events_luma_event_id_key
  on public.events (luma_event_id);

comment on column public.events.luma_event_id is
  'UID from the Luma calendar feed. Set = row is managed by the luma-sync Edge Function (title/description/times/registration link are overwritten on every sync). Null = manual event.';

-- Synced events get their cover from the Luma page; if that fails the row is
-- still inserted without one (the website shows a fallback image).
alter table public.events
  alter column cover_url drop not null;

notify pgrst, 'reload schema';

-- ---------------------------------------------------------------------------
-- 2. Schedule: call the Edge Function every 30 minutes
-- ---------------------------------------------------------------------------

create extension if not exists pg_cron;
create extension if not exists pg_net;

do $$
begin
  if exists (select 1 from cron.job where jobname = 'luma-sync') then
    perform cron.unschedule('luma-sync');
  end if;
end
$$;

select cron.schedule(
  'luma-sync',
  '*/30 * * * *',
  $job$
  select net.http_post(
    url := (select decrypted_secret from vault.decrypted_secrets where name = 'project_url')
           || '/functions/v1/luma-sync',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-sync-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'luma_sync_secret')
    ),
    body := '{}'::jsonb,
    timeout_milliseconds := 60000
  );
  $job$
);
