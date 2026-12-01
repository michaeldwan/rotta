import { cleanup, fireEvent, render } from "@solidjs/testing-library";
import { createSignal } from "solid-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Header } from "./Header";
import type { WorkCounts } from "../forest";

afterEach(cleanup);

function renderHeader(over: Partial<Parameters<typeof Header>[0]> = {}) {
  return render(() => (
    <Header
      project="things"
      counts={{ claimed: 0, reviewable: 0 }}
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
      <Header project="things" counts={counts()} onOpenPalette={() => undefined} />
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
    const result = renderHeader({ project: "scratch/demo" });
    expect(result.getByText("scratch/demo").getAttribute("href")).toBe("/scratch/demo/");
    expect(result.getByText("things").getAttribute("href")).toBe("/");
  });
});
