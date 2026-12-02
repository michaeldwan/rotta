import { assert, describe, it } from "@effect/vitest";
import { nextTheme, parseTheme } from "#domain/Theme";
import { backupLine, devPill, syncLine } from "./footer.ts";

const now = Date.parse("2026-12-02T12:00:00Z");

describe("footer", () => {
  it("says how the page hears of changes", () => {
    assert.strictEqual(syncLine(undefined, now).text, "Connecting…");
    assert.strictEqual(
      syncLine({ version: 4, connection: "live", syncedAt: now }, now).text,
      "Live",
    );
    const lost = syncLine(
      { version: 4, connection: "lost", syncedAt: now - 5 * 60_000, error: "refused" },
      now,
    );
    assert.deepStrictEqual(
      [lost.text, lost.title, lost.warn],
      ["Offline · synced 5m ago", "refused", true],
    );
  });

  it("says how old the backup is, and warns when it is stale or failing", () => {
    assert.isUndefined(backupLine(undefined, now));
    const fresh = backupLine(
      { project: "things", stale: false, newest_backup_at: "2026-12-02T10:00:00Z" },
      now,
    );
    assert.deepStrictEqual([fresh?.text, fresh?.warn], ["Backed up 2h ago", undefined]);
    assert.deepStrictEqual(
      backupLine({ project: "things", stale: true }, now)?.text,
      "Backup stale",
    );
    const failing = backupLine({ project: "things", stale: false, error: "disk full" }, now);
    assert.deepStrictEqual([failing?.text, failing?.warn], ["Backup failing", true]);
  });

  it("shows the data pill in a dev build only, from the store", () => {
    assert.isUndefined(devPill(false, { path: "/x", live: true }));
    assert.deepStrictEqual(devPill(true, { path: "/live", live: true }), {
      text: "dev ui · REAL DATA",
      live: true,
      title: "/live",
    });
    assert.strictEqual(devPill(true, { path: "/dev", live: false })?.text, "dev ui · dev data");
    assert.strictEqual(devPill(true, undefined)?.text, "dev ui · data?");
  });
});

describe("theme", () => {
  it("cycles system, light, dark, and reads anything else stored as the system's", () => {
    assert.deepStrictEqual(
      [nextTheme("system"), nextTheme("light"), nextTheme("dark")],
      ["light", "dark", "system"],
    );
    assert.deepStrictEqual(
      [parseTheme("dark"), parseTheme("light"), parseTheme(null), parseTheme("blue")],
      ["dark", "light", "system", "system"],
    );
  });
});
