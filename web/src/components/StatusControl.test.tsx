import { cleanup, fireEvent, render, waitFor } from "@solidjs/testing-library";
import { createSignal } from "solid-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { effectLabel, StatusControl } from "./StatusControl";
import type { Effect } from "../status";
import type { Status } from "../types";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("StatusControl", () => {
  it("updates the rendered status when its current prop changes", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            statuses: ["open", "done", "canceled"],
            frontiers: [],
            terminal: ["done", "canceled"],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      ),
    );

    function TestSubject() {
      const [current, setCurrent] = createSignal<Status>("open");
      return (
        <>
          <StatusControl
            project={{ owner: "md", project: "things" }}
            id={1}
            current={current()}
            onChanged={() => undefined}
          />
          <button onClick={() => setCurrent("done")}>receive update</button>
        </>
      );
    }

    const result = render(() => <TestSubject />);
    const status = result.getByRole("combobox") as HTMLSelectElement;
    await waitFor(() => expect(status.value).toBe("open"));

    fireEvent.click(result.getByRole("button", { name: "receive update" }));

    await waitFor(() => expect(status.value).toBe("done"));
  });
});

describe("effectLabel", () => {
  it("renders a titled record as title (id)", () => {
    const effect: Effect = {
      record: { id: 12, title: "open child", status: "canceled", type: "task" },
      relation: "cascaded_descendant",
    };
    expect(effectLabel(effect)).toBe("open child (#12)");
  });

  // An imported thing can have an empty title.
  it("falls back to the bare id for a record with an empty title", () => {
    const effect: Effect = {
      record: { id: 7, title: "", status: "canceled", type: "task" },
      relation: "preserved_boundary",
    };
    expect(effectLabel(effect)).toBe("#7");
  });
});
