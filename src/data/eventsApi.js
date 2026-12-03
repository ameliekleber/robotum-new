// src/data/eventsApi.js
import { supabase } from "@lib/supabaseClient";
import { logger } from "@utils/logger";
import { eventImg } from "@assets";
import { pageRange } from "./pagination";
import {
  deletePublicImageByUrl,
  getAdminImageUploadTarget,
  uploadPublicImage,
} from "./storageApi";

// Category/format options are NOT defined here - they come from the Supabase
// event_category / event_format enums via `useEnumOptions`.
// See src/data/enumsApi.js.

// helper to convert ISO (or timestamptz string) -> datetime-local value
export function toLocalInputValue(value) {
  if (!value) return "";
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return "";

  // YYYY-MM-DDTHH:mm in *browser local* time. `datetime-local` inputs are
  // read back as local time (adminUpsertEvent does `new Date(...).toISOString()`),
  // so formatting with toISOString() here would shift the event by the UTC
  // offset on every edit-and-save round trip.
  const pad = (n) => String(n).padStart(2, "0");
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` +
    `T${pad(d.getHours())}:${pad(d.getMinutes())}`
  );
}

const EVENT_FIELDS = `
  id,
  created_at,
  title,
  slug,
  location_name,
  location_url,
  category,
  is_featured,
  cover_url,
  description,
  summary,
  registration_url,
  start_at,
  end_at,
  format,
  luma_event_id
`;

// Events synced from Luma may have no cover (og:image lookup failed).
function withCoverFallback(event) {
  if (!event) return event;
  return { ...event, cover_url: event.cover_url || eventImg };
}

// ---------- PUBLIC HELPERS ----------

// List all events (for Events page)
export async function fetchEvents() {
  const { data, error } = await supabase
    .from("events")
    .select(EVENT_FIELDS)
    .order("start_at", { ascending: true });

  if (error) {
    logger.error("Error loading events:", error);
    throw error;
  }

  return (data ?? []).map(withCoverFallback);
}
// ✅ used on homepage
export async function fetchEventsForHomepage() {
  const nowIso = new Date().toISOString();

  const { data, error } = await supabase
    .from("events")
    .select(EVENT_FIELDS)
    .gte("end_at", nowIso) // upcoming / ongoing
    .order("start_at", { ascending: true })
    .limit(3);

  if (error) {
    logger.error("Error loading homepage events:", error);
    throw error;
  }

  return (data ?? []).map(withCoverFallback);
}

// Single event by slug (for EventDetail page)
export async function fetchEventBySlug(slug) {
  const { data, error } = await supabase
    .from("events")
    .select(EVENT_FIELDS)
    .eq("slug", slug)
    .maybeSingle();

  if (error) {
    logger.error("Error loading event by slug:", error);
    throw error;
  }

  return withCoverFallback(data); // can be null
}

// ---------- ADMIN HELPERS ----------

// Admin: list all events (no filtering)
export async function adminFetchEvents() {
  const { data, error } = await supabase
    .from("events")
    .select(EVENT_FIELDS)
    .order("start_at", { ascending: false });

  if (error) {
    logger.error("Error loading events (admin):", error);
    throw error;
  }

  return data ?? [];
}

export async function adminFetchEventsPage({ page = 1, pageSize = 10 } = {}) {
  const [from, to] = pageRange(page, pageSize);

  const { data, error, count } = await supabase
    .from("events")
    .select(EVENT_FIELDS, { count: "exact" })
    .order("start_at", { ascending: false })
    .range(from, to);

  if (error) {
    logger.error("Error loading events page (admin):", error);
    throw error;
  }

  return {
    items: data ?? [],
    total: count ?? 0,
  };
}

// Admin: create or update event
export async function adminUpsertEvent(event) {
  // Normalize / generate slug
  let slug = (event.slug || "").trim();
  if (!slug && event.title) {
    slug = event.title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "");
  }

  // Handle datetime-local values from the form
  // (if you pass strings like "2025-03-10T18:30", Postgres will parse them)
  const start_at = event.start_at
    ? new Date(event.start_at).toISOString()
    : null;
  const end_at = event.end_at ? new Date(event.end_at).toISOString() : null;

  let finalCoverUrl = event.cover_url?.trim() || null;
  let uploadedStoragePath = null;
  if (event.imageFile) {
    const uploadTarget = getAdminImageUploadTarget("events");
    const { publicUrl, storagePath } = await uploadPublicImage({
      file: event.imageFile,
      folderPath: uploadTarget.folderPath,
      slug,
    });
    finalCoverUrl = publicUrl;
    uploadedStoragePath = storagePath;
  }

  const previousCoverUrl = event.previous_cover_url?.trim() || null;

  const payload = {
    title: event.title?.trim(),
    slug,
    location_name: event.location_name?.trim(),
    location_url: event.location_url?.trim() || null,
    category: event.category, // must match event_category enum
    is_featured: !!event.is_featured,
    cover_url: finalCoverUrl,
    description: event.description?.trim() || "",
    summary: event.summary?.trim() || "",
    registration_url: event.registration_url?.trim() || "",
    start_at,
    end_at,
    format: event.format, // must match event_format enum
  };

  if (!payload.title) throw new Error("Title is required.");
  if (!payload.slug) throw new Error("Slug is required.");
  if (!payload.category) throw new Error("Category is required.");
  if (!payload.format) throw new Error("Format is required.");
  if (!payload.start_at) throw new Error("Start date/time is required.");
  if (!payload.end_at) throw new Error("End date/time is required.");
  if (!payload.location_name) throw new Error("Location name is required.");
  if (!payload.registration_url)
    throw new Error("Registration URL is required.");
  if (!payload.cover_url) throw new Error("Cover image is required.");

  if (event.id) {
    const { error } = await supabase
      .from("events")
      .update(payload)
      .eq("id", event.id);

    if (error) {
      logger.error("Error updating event:", error);
      throw error;
    }

    if (
      event.imageFile &&
      previousCoverUrl &&
      previousCoverUrl !== finalCoverUrl
    ) {
      await deletePublicImageByUrl({
        publicUrl: previousCoverUrl,
        exceptStoragePath: uploadedStoragePath,
      });
    }
  } else {
    const { error } = await supabase.from("events").insert(payload);
    if (error) {
      logger.error("Error inserting event:", error);
      throw error;
    }
  }
}

// Admin: pull the Luma calendar into the events table right now (the same
// Edge Function also runs every 30 min via pg_cron - migration 0012).
export async function adminSyncLumaEvents() {
  const { data, error } = await supabase.functions.invoke("luma-sync", {
    method: "POST",
  });

  if (error) {
    logger.error("Error syncing Luma events:", error);
    throw new Error(
      "Luma sync failed. Is the luma-sync Edge Function deployed?",
    );
  }
  if (data && data.ok === false && data.error) {
    throw new Error(`Luma sync failed: ${data.error}`);
  }

  return {
    inserted: data?.inserted?.length ?? 0,
    updated: data?.updated?.length ?? 0,
    deleted: data?.deleted?.length ?? 0,
    errors: data?.errors ?? [],
  };
}

// Admin: delete event
export async function adminDeleteEvent(id) {
  const { error } = await supabase.from("events").delete().eq("id", id);
  if (error) {
    logger.error("Error deleting event:", error);
    throw error;
  }
}
