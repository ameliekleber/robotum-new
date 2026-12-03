// supabase/functions/luma-sync/ics.ts
// Minimal iCalendar (RFC 5545) reader for Luma's public calendar feed.
// Pure functions only (no Deno / Supabase APIs) so it can be tested with Node.

export type IcsProp = { value: string; params: Record<string, string> };
export type IcsEvent = Record<string, IcsProp>;

export type LumaEvent = {
  uid: string;
  cancelled: boolean;
  title: string;
  description: string;
  startAt: string; // ISO (UTC)
  endAt: string; // ISO (UTC)
  url: string | null; // public Luma event page
  location: string; // raw LOCATION text ("" if none)
  geo: { lat: number; lon: number } | null;
};

const LUMA_URL_RE = /https?:\/\/(?:www\.)?(?:lu\.ma|luma\.com)\/[^\s<>"')\]]+/i;
const ANY_URL_RE = /^https?:\/\/\S+$/i;

// RFC 5545 §3.1: long lines are folded with CRLF + one space/tab.
function unfold(text: string): string {
  return text.replace(/\r\n?/g, "\n").replace(/\n[ \t]/g, "");
}

// TEXT values escape \n \, \; \\ (RFC 5545 §3.3.11).
export function unescapeText(value: string): string {
  return value.replace(/\\([nN,;\\])/g, (_m, c: string) =>
    c === "n" || c === "N" ? "\n" : c,
  );
}

// "NAME;P1=a;P2="x:y":value" -> { name, params, value }
function parseLine(line: string) {
  let inQuotes = false;
  let colon = -1;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') inQuotes = !inQuotes;
    else if (ch === ":" && !inQuotes) {
      colon = i;
      break;
    }
  }
  if (colon === -1) return null;

  const [rawName, ...rawParams] = line.slice(0, colon).split(";");
  const params: Record<string, string> = {};
  for (const p of rawParams) {
    const eq = p.indexOf("=");
    if (eq === -1) continue;
    params[p.slice(0, eq).toUpperCase()] = p.slice(eq + 1).replace(/^"|"$/g, "");
  }
  return { name: rawName.toUpperCase(), params, value: line.slice(colon + 1) };
}

export function parseIcs(text: string): {
  calendarTz: string | null;
  events: IcsEvent[];
} {
  const events: IcsEvent[] = [];
  let calendarTz: string | null = null;
  let current: IcsEvent | null = null;
  let nested = 0; // skip VALARM etc. inside a VEVENT

  for (const line of unfold(text).split("\n")) {
    if (!line.trim()) continue;
    const parsed = parseLine(line);
    if (!parsed) continue;
    const { name, params, value } = parsed;

    if (name === "BEGIN") {
      if (value.toUpperCase() === "VEVENT" && !current) current = {};
      else if (current) nested++;
      continue;
    }
    if (name === "END") {
      if (current && nested > 0) nested--;
      else if (current && value.toUpperCase() === "VEVENT") {
        events.push(current);
        current = null;
      }
      continue;
    }

    if (current && nested === 0) {
      // Keep the first occurrence of a property.
      if (!current[name]) current[name] = { value, params };
    } else if (!current && name === "X-WR-TIMEZONE") {
      calendarTz = value.trim() || null;
    }
  }

  return { calendarTz, events };
}

// Milliseconds that `timeZone` is ahead of UTC at instant `ms`.
function tzOffsetMs(ms: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(new Date(ms));
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  const asUtc = Date.UTC(
    get("year"),
    get("month") - 1,
    get("day"),
    get("hour"),
    get("minute"),
    get("second"),
  );
  return asUtc - Math.floor(ms / 1000) * 1000;
}

// Wall-clock time in `timeZone` -> UTC milliseconds.
function zonedToUtc(
  wall: [number, number, number, number, number, number],
  timeZone: string,
): number {
  const [y, mo, d, h, mi, s] = wall;
  const guess = Date.UTC(y, mo - 1, d, h, mi, s);
  let utc = guess - tzOffsetMs(guess, timeZone);
  // Second pass fixes the guess when it straddles a DST switch.
  utc = guess - tzOffsetMs(utc, timeZone);
  return utc;
}

function isValidTz(tz: string | undefined | null): tz is string {
  if (!tz) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

// DATE-TIME (UTC "Z", TZID-local or floating) or DATE -> ISO string.
export function parseIcsDate(
  prop: IcsProp | undefined,
  fallbackTz: string,
): string | null {
  if (!prop) return null;
  const v = prop.value.trim();
  const tz = isValidTz(prop.params.TZID) ? prop.params.TZID : fallbackTz;

  const dt = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/.exec(v);
  if (dt) {
    const wall = dt.slice(1, 7).map(Number) as [
      number,
      number,
      number,
      number,
      number,
      number,
    ];
    const ms = dt[7]
      ? Date.UTC(wall[0], wall[1] - 1, wall[2], wall[3], wall[4], wall[5])
      : zonedToUtc(wall, tz);
    return new Date(ms).toISOString();
  }

  const date = /^(\d{4})(\d{2})(\d{2})$/.exec(v);
  if (date) {
    const [y, m, d] = date.slice(1, 4).map(Number);
    return new Date(zonedToUtc([y, m, d, 0, 0, 0], tz)).toISOString();
  }

  return null;
}

// Luma prepends "Get up-to-date information at: <url>" to every description.
export function cleanDescription(text: string): string {
  return text
    .split("\n")
    .filter((line) => !/^\s*get up-to-date information at:/i.test(line))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function toLumaEvent(
  ev: IcsEvent,
  fallbackTz: string,
): LumaEvent | null {
  const uid = ev.UID?.value.trim();
  const title = unescapeText(ev.SUMMARY?.value ?? "").trim();
  const startAt = parseIcsDate(ev.DTSTART, fallbackTz);
  if (!uid || !title || !startAt) return null;

  // DTEND is optional; DURATION is rare in Luma feeds, so default to +1h.
  const endAt =
    parseIcsDate(ev.DTEND, fallbackTz) ??
    new Date(new Date(startAt).getTime() + 60 * 60 * 1000).toISOString();

  const rawDescription = unescapeText(ev.DESCRIPTION?.value ?? "");
  const location = unescapeText(ev.LOCATION?.value ?? "").trim();
  const explicitUrl = ev.URL?.value.trim();
  const url =
    (explicitUrl && LUMA_URL_RE.test(explicitUrl) ? explicitUrl : null) ??
    rawDescription.match(LUMA_URL_RE)?.[0] ??
    location.match(LUMA_URL_RE)?.[0] ??
    (explicitUrl || null);

  let geo: LumaEvent["geo"] = null;
  const geoMatch = /^(-?\d+(?:\.\d+)?)[;,](-?\d+(?:\.\d+)?)$/.exec(
    ev.GEO?.value.trim() ?? "",
  );
  if (geoMatch) geo = { lat: Number(geoMatch[1]), lon: Number(geoMatch[2]) };

  return {
    uid,
    cancelled: ev.STATUS?.value.trim().toUpperCase() === "CANCELLED",
    title,
    description: cleanDescription(rawDescription),
    startAt,
    endAt,
    url,
    location,
    geo,
  };
}

export function isUrl(text: string): boolean {
  return ANY_URL_RE.test(text.trim());
}

export function isLumaUrl(text: string): boolean {
  return LUMA_URL_RE.test(text.trim());
}

// First paragraph, cut at a word boundary.
export function makeSummary(description: string, max = 180): string {
  const first = description.split(/\n\s*\n/)[0]?.replace(/\s+/g, " ").trim();
  if (!first) return "";
  if (first.length <= max) return first;
  const cut = first.slice(0, max);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(" "), max - 30)).trim()}…`;
}

export function slugify(text: string): string {
  return text
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/ß/g, "ss")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

// <meta property="og:image" content="..."> in either attribute order.
export function extractOgImage(html: string): string | null {
  const re =
    /<meta\s+[^>]*(?:property|name)=["']og:image(?::url)?["'][^>]*>/gi;
  for (const tag of html.match(re) ?? []) {
    const content = /content=["']([^"']+)["']/i.exec(tag)?.[1];
    if (content) return content.replace(/&amp;/g, "&").trim();
  }
  return null;
}
