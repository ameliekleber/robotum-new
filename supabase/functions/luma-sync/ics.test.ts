// Runs under the website's vitest (`npm test`); the parser has no Deno deps.
import { describe, expect, it } from "vitest";
import {
  extractOgImage,
  isLumaUrl,
  isUrl,
  makeSummary,
  parseIcs,
  slugify,
  toLumaEvent,
} from "./ics.ts";

const FEED = [
  "BEGIN:VCALENDAR",
  "VERSION:2.0",
  "BEGIN:VEVENT",
  "UID:evt-AbC123xyz@events.lu.ma",
  "DTSTART:20261210T170000Z",
  "DTEND:20261210T190000Z",
  "SUMMARY:Robotics Night\\, Winter Edition",
  "DESCRIPTION:Get up-to-date information at: https://lu.ma/robonight\\n\\nJoin us for de",
  " mos\\; talks and drinks.\\n\\nSecond paragraph.",
  "LOCATION:Arcisstraße 21\\, 80333 München",
  "GEO:48.1497;11.5679",
  "BEGIN:VALARM",
  "DESCRIPTION:Reminder",
  "END:VALARM",
  "END:VEVENT",
  "BEGIN:VEVENT",
  "UID:evt-online1@events.lu.ma",
  "DTSTART;TZID=Europe/Berlin:20260715T180000",
  "DTEND;TZID=Europe/Berlin:20260715T190000",
  "SUMMARY:Online Info Session",
  "LOCATION:https://luma.com/info-session",
  "END:VEVENT",
  "BEGIN:VEVENT",
  "UID:evt-cancel@events.lu.ma",
  "DTSTART;VALUE=DATE:20261231",
  "SUMMARY:Cancelled thing",
  "STATUS:CANCELLED",
  "END:VEVENT",
  "END:VCALENDAR",
].join("\r\n");

describe("luma-sync iCal parser", () => {
  const { events } = parseIcs(FEED);
  const [inPerson, online, cancelled] = events.map((e) =>
    toLumaEvent(e, "Europe/Berlin"),
  );

  it("reads every VEVENT and ignores nested components", () => {
    expect(events).toHaveLength(3);
    expect(inPerson?.description).not.toContain("Reminder");
  });

  it("unfolds lines, unescapes text and strips Luma's boilerplate", () => {
    expect(inPerson?.title).toBe("Robotics Night, Winter Edition");
    expect(inPerson?.description).toBe(
      "Join us for demos; talks and drinks.\n\nSecond paragraph.",
    );
    expect(inPerson?.url).toBe("https://lu.ma/robonight");
    expect(inPerson?.location).toBe("Arcisstraße 21, 80333 München");
    expect(inPerson?.geo).toEqual({ lat: 48.1497, lon: 11.5679 });
  });

  it("converts UTC, TZID (summer time) and all-day dates", () => {
    expect(inPerson?.startAt).toBe("2026-12-10T17:00:00.000Z");
    expect(online?.startAt).toBe("2026-07-15T16:00:00.000Z");
    expect(online?.endAt).toBe("2026-07-15T17:00:00.000Z");
    expect(cancelled?.startAt).toBe("2026-12-30T23:00:00.000Z");
    expect(cancelled?.endAt).toBe("2026-12-31T00:00:00.000Z");
  });

  it("flags cancelled events and Luma-only locations", () => {
    expect(cancelled?.cancelled).toBe(true);
    expect(inPerson?.cancelled).toBe(false);
    expect(isUrl(online?.location ?? "")).toBe(true);
    expect(isLumaUrl(online?.location ?? "")).toBe(true);
    expect(isUrl(inPerson?.location ?? "")).toBe(false);
  });

  it("builds summaries, slugs and cover URLs", () => {
    expect(makeSummary(inPerson?.description ?? "")).toBe(
      "Join us for demos; talks and drinks.",
    );
    expect(makeSummary("word ".repeat(100)).length).toBeLessThanOrEqual(181);
    expect(slugify("Robotics Night, Winter Edition")).toBe(
      "robotics-night-winter-edition",
    );
    expect(slugify("Straße zur Zukunft")).toBe("strasse-zur-zukunft");
    expect(
      extractOgImage(
        '<meta content="https://images.lumacdn.com/a.png?x=1&amp;y=2" property="og:image" />',
      ),
    ).toBe("https://images.lumacdn.com/a.png?x=1&y=2");
  });
});
