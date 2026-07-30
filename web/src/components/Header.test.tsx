import { cleanup, fireEvent, render } from "@solidjs/testing-library";
import { createSignal } from "solid-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Header } from "./Header";
import type { WorkCounts } from "../forest";

afterEach(cleanup);

function renderHeader(over: Partial<Parameters<typeof Header>[0]> = {}) {
  return render(() => (
    <Header
      scope=""
      scopes={[]}
      counts={{ claimed: 0, reviewable: 0 }}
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
