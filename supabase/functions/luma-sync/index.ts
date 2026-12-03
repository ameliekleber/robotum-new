// supabase/functions/luma-sync/index.ts
//
// Copies the events of the roboTUM Luma calendar (public iCal feed) into
// public.events so the website's /events page, event detail pages and the
// homepage show them next to the events entered in /admin/events.
//
// Setup + deployment: see README.md in this folder. Needs migration 0012.
//
// Who owns which column of a synced row (luma_event_id is not null):
//   - Luma (overwritten on every sync): title, description, start_at, end_at,
//     registration_url, and location_name/location_url when Luma publishes an
//     address.
//   - Admins (set once on insert, then never touched by the sync): slug,
//     category, format, is_featured, summary, cover_url (filled from the Luma
//     page's og:image while empty).
// Events entered by hand (luma_event_id is null) are never touched.
// Future synced events that disappear from the feed or are cancelled on Luma
// are deleted; past ones are kept (feeds drop old events over time).
//
// Callers: the pg_cron job (header x-sync-secret = LUMA_SYNC_SECRET) or a
// signed-in user with write access to the events admin area ("Sync from Luma"
// button). Deploy with JWT verification OFF - the function checks auth itself.
// `?dry=1` returns what would be written without writing anything.

import { createClient, type SupabaseClient } from "npm:@supabase/supabase-js@2";
import {
  extractOgImage,
  isLumaUrl,
  isUrl,
  makeSummary,
  parseIcs,
  slugify,
  toLumaEvent,
  type LumaEvent,
} from "./ics.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
const LUMA_ICS_URL = Deno.env.get("LUMA_ICS_URL") ?? "";
const LUMA_SYNC_SECRET = Deno.env.get("LUMA_SYNC_SECRET") ?? "";
const LUMA_DEFAULT_CATEGORY = Deno.env.get("LUMA_DEFAULT_CATEGORY") ?? "";
const LUMA_TIMEZONE = Deno.env.get("LUMA_TIMEZONE") ?? "Europe/Berlin";

const USER_AGENT = "roboTUM-website-sync/1.0";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-sync-secret",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
  });
}

function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function isAuthorized(req: Request): Promise<boolean> {
  const secret = req.headers.get("x-sync-secret");
  if (LUMA_SYNC_SECRET && secret && safeEqual(secret, LUMA_SYNC_SECRET)) {
    return true;
  }

  const authHeader = req.headers.get("Authorization") ?? "";
  if (!authHeader.startsWith("Bearer ") || !ANON_KEY) return false;

  const userClient = createClient(SUPABASE_URL, ANON_KEY, {
    global: { headers: { Authorization: authHeader } },
    auth: { persistSession: false },
  });

  const { data, error } = await userClient.rpc("can_access", {
    p_area: "events",
    p_level: "write",
  });
  if (!error) return data === true;

  // Same fallback as the frontend when the access-control RPC is missing.
  const admin = await userClient.rpc("is_current_user_admin");
  return !admin.error && admin.data === true;
}

async function loadEnumValues(db: SupabaseClient) {
  const { data, error } = await db.rpc("get_enum_values");
  if (error) throw new Error(`get_enum_values failed: ${error.message}`);
  const byType = new Map<string, string[]>(
    (data ?? []).map((r: { enum_type: string; enum_values: string[] }) => [
      r.enum_type,
      r.enum_values ?? [],
    ]),
  );
  const categories = byType.get("event_category") ?? [];
  const formats = byType.get("event_format") ?? [];
  if (!categories.length || !formats.length) {
    throw new Error("event_category / event_format enums not found.");
  }

  const category = categories.includes(LUMA_DEFAULT_CATEGORY)
    ? LUMA_DEFAULT_CATEGORY
    : categories[0];
  const online = formats.find((f) => /online|virtual|remote/i.test(f));
  const offline = formats.find((f) =>
    /offline|in[-_ ]?person|on[-_ ]?site|physical/i.test(f),
  );

  return {
    category,
    defaultFormat: formats[0],
    onlineFormat: online ?? formats[0],
    offlineFormat: offline ?? formats[0],
  };
}

type Enums = Awaited<ReturnType<typeof loadEnumValues>>;

// Where the event happens, as the website shows it.
function locationFields(ev: LumaEvent, enums: Enums) {
  const loc = ev.location;
  const eventPage = ev.url;

  if (loc && !isUrl(loc)) {
    const query = ev.geo ? `${ev.geo.lat},${ev.geo.lon}` : loc;
    return {
      hasAddress: true,
      location_name: loc,
      location_url: `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(query)}`,
      format: enums.offlineFormat,
    };
  }

  if (loc && !isLumaUrl(loc)) {
    // A meeting link (Zoom, Meet, ...). Don't publish it; link the Luma page.
    return {
      hasAddress: false,
      location_name: "Online",
      location_url: eventPage,
      format: enums.onlineFormat,
    };
  }

  // No public location (Luma hides it until you register).
  return {
    hasAddress: false,
    location_name: "Details on Luma",
    location_url: eventPage,
    format: enums.defaultFormat,
  };
}

async function fetchCoverUrl(eventUrl: string | null): Promise<string | null> {
  if (!eventUrl) return null;
  try {
    const res = await fetch(eventUrl, {
      headers: { "User-Agent": USER_AGENT, Accept: "text/html" },
      redirect: "follow",
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;
    return extractOgImage(await res.text());
  } catch {
    return null;
  }
}

type ExistingRow = {
  id: string;
  slug: string;
  luma_event_id: string | null;
  cover_url: string | null;
  summary: string | null;
  start_at: string | null;
  title: string | null;
};

async function sync({ dryRun }: { dryRun: boolean }) {
  if (!LUMA_ICS_URL) throw new Error("LUMA_ICS_URL secret is not set.");

  const res = await fetch(LUMA_ICS_URL, {
    headers: { "User-Agent": USER_AGENT, Accept: "text/calendar" },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`Luma feed returned HTTP ${res.status}.`);
  const icsText = await res.text();
  if (!/BEGIN:VCALENDAR/i.test(icsText)) {
    throw new Error("Luma feed did not return an iCalendar document.");
  }

  const { calendarTz, events: rawEvents } = parseIcs(icsText);
  const tz = calendarTz || LUMA_TIMEZONE;
  const feed = rawEvents
    .map((e) => toLumaEvent(e, tz))
    .filter((e): e is LumaEvent => e !== null);

  const db = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, {
    auth: { persistSession: false },
  });
  const enums = await loadEnumValues(db);

  const { data: rows, error: rowsError } = await db
    .from("events")
    .select("id, slug, luma_event_id, cover_url, summary, start_at, title");
  if (rowsError) throw new Error(`Reading events failed: ${rowsError.message}`);

  const existing = (rows ?? []) as ExistingRow[];
  const byLumaId = new Map(
    existing.filter((r) => r.luma_event_id).map((r) => [r.luma_event_id!, r]),
  );
  const takenSlugs = new Set(existing.map((r) => r.slug));

  const result = {
    ok: true,
    dryRun,
    feedEvents: feed.length,
    inserted: [] as string[],
    updated: [] as string[],
    deleted: [] as string[],
    errors: [] as string[],
  };

  const seen = new Set<string>();
  const now = Date.now();

  for (const ev of feed) {
    if (ev.cancelled) continue; // handled by the delete pass below
    seen.add(ev.uid);
    const row = byLumaId.get(ev.uid);
    const loc = locationFields(ev, enums);

    const lumaOwned: Record<string, unknown> = {
      title: ev.title,
      description: ev.description,
      start_at: ev.startAt,
      end_at: ev.endAt,
      registration_url: ev.url ?? "",
    };

    try {
      if (row) {
        const patch: Record<string, unknown> = { ...lumaOwned };
        if (loc.hasAddress) {
          patch.location_name = loc.location_name;
          patch.location_url = loc.location_url;
        }
        if (!row.summary) patch.summary = makeSummary(ev.description);
        if (!row.cover_url) {
          const cover = await fetchCoverUrl(ev.url);
          if (cover) patch.cover_url = cover;
        }

        if (!dryRun) {
          const { error } = await db.from("events").update(patch).eq("id", row.id);
          if (error) throw error;
        }
        result.updated.push(ev.title);
        continue;
      }

      const base = slugify(ev.title) || "event";
      let slug = base;
      if (takenSlugs.has(slug)) {
        const suffix = ev.uid.replace(/@.*$/, "").replace(/[^a-z0-9]/gi, "").slice(-6).toLowerCase();
        slug = `${base}-${suffix || ev.startAt.slice(0, 10)}`;
      }
      for (let n = 2; takenSlugs.has(slug); n++) slug = `${base}-${n}`;
      takenSlugs.add(slug);

      const insert = {
        ...lumaOwned,
        luma_event_id: ev.uid,
        slug,
        category: enums.category,
        format: loc.format,
        is_featured: false,
        location_name: loc.location_name,
        location_url: loc.location_url,
        summary: makeSummary(ev.description),
        cover_url: await fetchCoverUrl(ev.url),
      };

      if (!dryRun) {
        const { error } = await db.from("events").insert(insert);
        if (error) throw error;
      }
      result.inserted.push(ev.title);
    } catch (err) {
      const msg = err instanceof Error ? err.message : JSON.stringify(err);
      result.errors.push(`${ev.title}: ${msg}`);
    }
  }

  // Delete synced events that were cancelled or removed on Luma - only future
  // ones, and never when the feed came back empty (could be a Luma hiccup).
  if (feed.length > 0) {
    const toDelete = existing.filter(
      (r) =>
        r.luma_event_id &&
        !seen.has(r.luma_event_id) &&
        r.start_at &&
        new Date(r.start_at).getTime() > now,
    );
    for (const r of toDelete) {
      if (!dryRun) {
        const { error } = await db.from("events").delete().eq("id", r.id);
        if (error) {
          result.errors.push(`delete ${r.title}: ${error.message}`);
          continue;
        }
      }
      result.deleted.push(r.title ?? r.slug);
    }
  }

  result.ok = result.errors.length === 0;
  return result;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS_HEADERS });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  try {
    if (!(await isAuthorized(req))) return json({ error: "Unauthorized" }, 401);
    const dryRun = new URL(req.url).searchParams.get("dry") === "1";
    return json(await sync({ dryRun }));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error("luma-sync failed:", message);
    return json({ ok: false, error: message }, 500);
  }
});
