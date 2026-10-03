import { describe, it, expect } from "vitest";
import { formatAge, formatTime } from "./time";

describe("formatTime", () => {
  const now = new Date("2026-06-19T12:00:00.000Z");

  it("renders sub-minute as just now", () => {
    expect(formatTime("2026-06-19T11:59:30.000Z", now)).toBe("just now");
  });

  it("renders minutes and hours within the 6h window", () => {
    expect(formatTime("2026-06-19T11:45:00.000Z", now)).toBe("15m ago");
    expect(formatTime("2026-06-19T09:00:00.000Z", now)).toBe("3h ago");
  });

  it("pins the relative boundaries (60s, 60m, 6h)", () => {
    // Relative labels are TZ-independent (they're elapsed-time deltas).
    // Exactly 60s → "1m ago" (not "just now"); exactly 60m → "1h ago".
    expect(formatTime("2026-06-19T11:59:00.000Z", now)).toBe("1m ago");
    expect(formatTime("2026-06-19T11:00:00.000Z", now)).toBe("1h ago");
    // Just under 6h is still relative; at/over 6h crosses out of the window.
    expect(formatTime("2026-06-19T06:01:00.000Z", now)).toBe("5h ago");
    expect(formatTime("2026-06-19T06:00:00.000Z", now)).not.toContain("ago");
  });

  it("renders same-day older-than-6h as today HH:MM", () => {
    const local = new Date("2026-06-19T01:00:00");
    const localNow = new Date("2026-06-19T12:00:00");
    expect(formatTime(local.toISOString(), localNow)).toBe("today 01:00");
  });

  it("renders an older timestamp as an absolute date", () => {
    const local = new Date("2026-06-10T08:30:00");
    const localNow = new Date("2026-06-19T12:00:00");
    expect(formatTime(local.toISOString(), localNow)).toBe("2026-06-10 08:30");
  });

  it("returns empty or unparseable input verbatim", () => {
    expect(formatTime("", now)).toBe("");
    expect(formatTime("not-a-date", now)).toBe("not-a-date");
  });

  it("does not label a future time as relative", () => {
    const result = formatTime("2026-06-19T13:00:00.000Z", now);
    expect(result).not.toContain("ago");
  });
});

describe("formatAge", () => {
  const now = new Date("2026-06-19T12:00:00.000Z");
  const at = (iso: string) => formatAge(Date.parse(iso), now);

  it("degrades the unit as the row gets colder", () => {
    expect(at("2026-06-19T11:59:30.000Z")).toBe("now");
    expect(at("2026-06-19T11:35:00.000Z")).toBe("25m");
    expect(at("2026-06-19T05:00:00.000Z")).toBe("7h");
    expect(at("2026-06-01T12:00:00.000Z")).toBe("18d");
  });

  it("names the date once counting days stops meaning anything", () => {
    // The list's whole point in changing this: at 30 days the old formatter had
    // been printing a minute-precise datetime for four weeks already.
    expect(at("2026-05-21T12:00:00.000Z")).toBe("29d");
    expect(at("2026-05-20T12:00:00.000Z")).toBe("20 May");
  });

  it("prints the year only when it isn't this one", () => {
    expect(at("2025-11-03T12:00:00.000Z")).toBe("3 Nov 25");
  });

  it("reads a future timestamp as new and no timestamp as empty", () => {
    expect(at("2026-07-01T12:00:00.000Z")).toBe("now");
    expect(formatAge(0, now)).toBe("");
  });
});
