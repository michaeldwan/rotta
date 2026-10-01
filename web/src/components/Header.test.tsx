import { cleanup, fireEvent, render } from "@solidjs/testing-library";
import { createSignal } from "solid-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Header, backupWarning, devPill } from "./Header";
import type { WorkCounts } from "../forest";
import type { BackupStatus } from "../types";

afterEach(cleanup);

function renderHeader(over: Partial<Parameters<typeof Header>[0]> = {}) {
  return render(() => (
    <Header
      project={{ owner: "md", project: "things" }}
      counts={{ claimed: 0, reviewable: 0 }}
      store={undefined}
      backup={undefined}
      onOpenPalette={() => undefined}
      {...over}
    />
  ));
}

describe("Header", () => {
  it("re-renders the counters when the counts change", () => {
    // The reactivity guard: a header that read its counts once would keep showing
    // the first poll's numbers forever, and nothing would error.
    const [counts, setCounts] = createSignal<WorkCounts>({ claimed: 1, reviewable: 0 });
    const result = render(() => (
      <Header
        project={{ owner: "md", project: "things" }}
        counts={counts()}
        store={undefined}
        backup={undefined}
        onOpenPalette={() => undefined}
      />
    ));

    expect(result.getByText("1 claimed")).toBeTruthy();
    setCounts({ claimed: 3, reviewable: 4 });
    expect(result.getByText("3 claimed")).toBeTruthy();
    expect(result.getByText("4 reviewable")).toBeTruthy();
  });

  it("opens the palette from the search button", () => {
    const onOpenPalette = vi.fn();
    const result = renderHeader({ onOpenPalette });
    fireEvent.click(result.getByText("Search or jump…"));
    expect(onOpenPalette).toHaveBeenCalledTimes(1);
  });

  it("renders capture hatched and inert, since nothing backs it yet", () => {
    const result = renderHeader();
    const capture = result.getByRole("button", {
      name: "Capture — not wired up yet",
    }) as HTMLButtonElement;
    expect(capture.disabled).toBe(true);
    expect(capture.className).toContain("not-wired");
  });

  it("names the project, linking to its list, and leads back to every project", () => {
    const result = renderHeader();
    expect(result.getByText("md/things").getAttribute("href")).toBe("/md/things/");
    expect(result.getByText("things").getAttribute("href")).toBe("/");
  });
});

describe("devPill", () => {
  // These run under vitest, which is a dev build, so the pill is always present
  // here. The production case — no pill at all — is the absence of these strings
  // from the built bundle, which the build check covers, not a unit test.
  it("says real data, in the alarming treatment, for the live store", () => {
    const pill = devPill({ path: "/x/store", live: true });
    expect(pill?.label).toContain("REAL DATA");
    expect(pill?.class).toBe("pillLive");
  });

  it("says dev data for the dev store", () => {
    expect(devPill({ path: "/x/store", live: false })?.label).toContain("dev data");
  });

  it("does not read as the dev store when the server didn't say", () => {
    // A server too old to serve the store block could be on either one. Falling
    // back to the dev pill would paint a page that might be on real data in the
    // colour that means nothing here counts.
    const pill = devPill(undefined);
    expect(pill?.class).toBe("pillUnknown");
    expect(pill?.label).not.toContain("dev data");
  });
});

describe("backupWarning", () => {
  const now = new Date("2026-09-30T12:00:00Z");
  const ok: BackupStatus = {
    project: "things",
    checked_at: "2026-09-30T11:55:00.000Z",
    newest_backup_at: "2026-09-30T11:00:00.000Z",
    stale: false,
  };

  it("says nothing when the latest check passed and the newest backup is recent", () => {
    expect(backupWarning(ok, now)).toBeNull();
  });

  it("says nothing when the server reports no backups for the project", () => {
    expect(backupWarning(undefined, now)).toBeNull();
  });

  it("says failing, with the error and the newest backup in its title, when a check failed", () => {
    const warning = backupWarning(
      { ...ok, error: "periodic backup of things: permission denied" },
      now,
    );
    expect(warning?.label).toBe("backup failing");
    expect(warning?.title).toContain("permission denied");
    expect(warning?.title).toContain("newest backup 1h ago");
  });

  it("says stale when the newest backup is too old though the last check passed", () => {
    const warning = backupWarning(
      { ...ok, newest_backup_at: "2026-09-30T07:00:00.000Z", stale: true },
      now,
    );
    expect(warning?.label).toBe("backup stale");
    expect(warning?.title).toBe("newest backup 5h ago");
  });
});

describe("Header backup warning", () => {
  it("appears while the project's backup is failing and goes once it recovers", () => {
    const [backup, setBackup] = createSignal<BackupStatus | undefined>({
      project: "things",
      checked_at: "2026-09-30T11:55:00.000Z",
      error: "periodic backup of things: permission denied",
      newest_backup_at: "2026-09-30T07:00:00.000Z",
      stale: true,
    });
    const result = render(() => (
      <Header
        project={{ owner: "md", project: "things" }}
        counts={{ claimed: 0, reviewable: 0 }}
        store={undefined}
        backup={backup()}
        onOpenPalette={() => undefined}
      />
    ));

    const warning = result.getByText("backup failing");
    expect(warning.getAttribute("title")).toContain("permission denied");

    setBackup({
      project: "things",
      checked_at: "2026-09-30T12:05:00.000Z",
      newest_backup_at: "2026-09-30T12:05:00.000Z",
      stale: false,
    });
    expect(result.queryByText("backup failing")).toBeNull();
    expect(result.queryByText("backup stale")).toBeNull();
  });
});
