# luma-sync - Luma calendar → website events

Every 30 minutes this Edge Function reads the **public iCal feed** of the roboTUM
Luma calendar and copies its events (upcoming and past ones still in the feed)
into `public.events`. The public `/events` page, `/events/:slug` and the
homepage then show them like any other event. Doesn't need Luma Plus or an API key.

| Column | Who owns it on a synced row |
| --- | --- |
| title, description, start_at, end_at, registration_url | **Luma** - overwritten on every sync |
| location_name / location_url | **Luma** when Luma shows a public address, otherwise as first imported |
| slug, category, format, is_featured, summary, cover_url | **Admin** - set once on import, then edit freely in `/admin/events` |

- Events entered by hand (`luma_event_id` is null) are never touched.
- A **future** synced event that is cancelled or removed on Luma is deleted from
  the website. Past ones are kept.
- Cover = the Luma page's `og:image`. If that fails the site shows a default image.
- New events get the first `event_category` value (or `LUMA_DEFAULT_CATEGORY`)
  and a format guessed from the location. Fix them in the admin if needed.

## One-time setup

1. **iCal link** - on luma.com open the roboTUM calendar → *Subscribe / Add to
   calendar* → *iCal*; copy the URL. It looks like
   `https://api.lu.ma/ics/get?entity=calendar&id=cal-…`
   (if it starts with `webcal://`, replace that with `https://`).
2. **Deploy the function** (`index.ts` + `ics.ts`, not the test):
   - CLI: `supabase functions deploy luma-sync --no-verify-jwt`
   - or Dashboard → Edge Functions → *Deploy a new function* → name `luma-sync`,
     add both files, then in its settings turn **"Verify JWT" off** (the
     function checks the caller itself).
3. **Function secrets** (Dashboard → Edge Functions → Secrets):
   - `LUMA_ICS_URL` - the link from step 1
   - `LUMA_SYNC_SECRET` - a long random string (e.g. `openssl rand -hex 32`)
   - optional `LUMA_DEFAULT_CATEGORY` - an `event_category` value for new events
   - optional `LUMA_TIMEZONE` - default `Europe/Berlin`
4. **Vault secrets** for the cron job (SQL editor, once):
   ```sql
   select vault.create_secret('https://<project-ref>.supabase.co', 'project_url');
   select vault.create_secret('<same LUMA_SYNC_SECRET>', 'luma_sync_secret');
   ```
5. Run **`supabase/migrations/0012_luma_events_sync.sql`** in the SQL editor
   (adds `events.luma_event_id`, schedules the job).
6. Test: `/admin/events` → **Sync from Luma now**, or
   `curl -X POST "https://<project-ref>.supabase.co/functions/v1/luma-sync?dry=1" -H "x-sync-secret: <secret>"`
   (`dry=1` only reports what it would do).

Cron runs: `select * from cron.job_run_details order by start_time desc limit 10;`
and the function's response: `select * from net._http_response order by created desc limit 5;`.
