import { describe, it, expect } from "vitest";
import { daysSince, formatEpochMS, formatTime } from "./time";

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

describe("formatEpochMS", () => {
  const now = new Date("2026-06-19T12:00:00.000Z");

  it("formats an epoch-ms value the same way formatTime does", () => {
    const ms = Date.parse("2026-06-19T11:30:00.000Z");
    expect(formatEpochMS(ms, now)).toBe(formatTime("2026-06-19T11:30:00.000Z", now));
  });

  it("renders 0 as empty rather than as 1970", () => {
    // 0 is the fold value for a missing or unparseable timestamp.
    expect(formatEpochMS(0, now)).toBe("");
  });
});

describe("daysSince", () => {
  const now = new Date("2026-06-19T12:00:00.000Z");

  it("floors the elapsed days", () => {
    expect(daysSince("2026-05-29T12:00:00.000Z", now)).toBe(21);
    expect(daysSince("2026-05-29T00:00:00.000Z", now)).toBe(21);
  });

  it("never goes negative on a future timestamp", () => {
    expect(daysSince("2026-07-01T00:00:00.000Z", now)).toBe(0);
  });

  it("reads an unparseable timestamp as 0", () => {
    expect(daysSince("", now)).toBe(0);
  });
});
