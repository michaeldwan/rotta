import { cleanup, render, waitFor } from "@solidjs/testing-library";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProjectsResponse, ServerStatus } from "../types";
import { ProjectList } from "./ProjectList";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

// The list reads /_/projects and /_/status; the stub answers each by path.
function stubFetch(status: ServerStatus | Error) {
  const projects: ProjectsResponse = {
    projects: [
      { project: "failing" },
      { project: "healthy" },
      { project: "scratch/demo" },
      { project: "stale" },
    ],
  };
  const json = (body: unknown) =>
    new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });
  vi.stubGlobal(
    "fetch",
    vi.fn((input: string) => {
      if (input === "/_/projects") return Promise.resolve(json(projects));
      if (status instanceof Error) return Promise.reject(status);
      return Promise.resolve(json(status));
    }),
  );
}

const checked = "2026-09-30T11:55:00.000Z";

describe("ProjectList", () => {
  it("marks each project whose backup is failing or stale, from /_/status", async () => {
    stubFetch({
      version: "test",
      backups: [
        {
          project: "failing",
          checked_at: checked,
          error: "periodic backup of failing: permission denied",
          stale: false,
        },
        { project: "healthy", checked_at: checked, newest_backup_at: checked, stale: false },
        { project: "stale", checked_at: checked, stale: true },
      ],
    });
    const result = render(() => <ProjectList />);
    await waitFor(() => expect(result.getAllByRole("status")).toHaveLength(2));
    const pillOf = (project: string) =>
      result.getByRole("link", { name: project }).closest("li")?.querySelector("[role=status]");
    expect(pillOf("failing")?.textContent).toBe("backup failing");
    expect(pillOf("failing")?.getAttribute("title")).toContain("permission denied");
    expect(pillOf("stale")?.textContent).toBe("backup stale");
    expect(pillOf("healthy")).toBeNull();
  });

  it("lists the projects unmarked when /_/status can't be read", async () => {
    stubFetch(new Error("offline"));
    const result = render(() => <ProjectList />);
    await waitFor(() => expect(result.getByRole("link", { name: "healthy" })).toBeTruthy());
    expect(result.queryAllByRole("status")).toHaveLength(0);
  });

  it("lists every project by name, in the server's order, linking to its path", async () => {
    stubFetch(new Error("offline"));
    const result = render(() => <ProjectList />);
    await waitFor(() => expect(result.getByRole("link", { name: "healthy" })).toBeTruthy());
    expect(result.getAllByRole("link").map((link) => link.textContent)).toEqual([
      "failing",
      "healthy",
      "scratch/demo",
      "stale",
    ]);
    expect(result.getByRole("link", { name: "scratch/demo" }).getAttribute("href")).toBe(
      "/scratch/demo/",
    );
  });
});
