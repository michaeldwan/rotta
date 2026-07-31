import { cleanup, fireEvent, render } from "@solidjs/testing-library";
import { createSignal } from "solid-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Header, devPill } from "./Header";
import type { WorkCounts } from "../forest";

afterEach(cleanup);

function renderHeader(over: Partial<Parameters<typeof Header>[0]> = {}) {
  return render(() => (
    <Header
      scope=""
      scopes={[]}
      counts={{ claimed: 0, reviewable: 0 }}
      store={undefined}
      onOpenPalette={() => undefined}
      onSelectScope={() => undefined}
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
        scope=""
        scopes={[]}
        counts={counts()}
        store={undefined}
        onOpenPalette={() => undefined}
        onSelectScope={() => undefined}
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
    const capture = result.getByRole("button", { name: "Capture — not wired up yet" }) as HTMLButtonElement;
    expect(capture.disabled).toBe(true);
    expect(capture.className).toContain("not-wired");
  });

  it("shows the project selector only when the server offers scopes", () => {
    const withoutScopes = renderHeader();
    expect(withoutScopes.queryByRole("combobox")).toBeNull();
    cleanup();

    const onSelectScope = vi.fn();
    const result = renderHeader({ scopes: ["git:a", "git:b"], scope: "git:a", onSelectScope });
    const select = result.getByRole("combobox") as HTMLSelectElement;
    expect(select.value).toBe("git:a");
    fireEvent.change(select, { target: { value: "git:b" } });
    expect(onSelectScope).toHaveBeenCalledWith("git:b");
  });
});

describe("devPill", () => {
  // These run under vitest, which is a dev build, so the pill is always present
  // here. The production case — no pill at all — is the absence of these strings
  // from the built bundle, which the build check covers, not a unit test.
  it("says real data, in the alarming treatment, for the live store", () => {
    const pill = devPill({ path: "/x/things.db", live: true });
    expect(pill?.label).toContain("REAL DATA");
    expect(pill?.class).toBe("pillLive");
  });

  it("says dev data for the dev store", () => {
    expect(devPill({ path: "/x/things.db", live: false })?.label).toContain("dev data");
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
