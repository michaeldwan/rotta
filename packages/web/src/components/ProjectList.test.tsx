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
      { project: "failing", aliases: [] },
      { project: "healthy", aliases: ["fine", "ok"] },
      { project: "scratch/demo", aliases: [] },
      { project: "stale", aliases: [] },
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

  it("marks directory.db above the list when its backup is failing, and not when it's healthy", async () => {
    stubFetch({
      version: "test",
      backups: [
        { project: "healthy", checked_at: checked, newest_backup_at: checked, stale: false },
        {
          directory: true,
          checked_at: checked,
          error: "periodic backup of directory.db: permission denied",
          stale: false,
        },
      ],
    });
    const result = render(() => <ProjectList />);
    await waitFor(() => expect(result.getAllByRole("status")).toHaveLength(1));
    const pill = result.getByRole("status");
    expect(pill.textContent).toBe("backup failing");
    expect(pill.getAttribute("title")).toContain("periodic backup of directory.db");
    expect(pill.closest("p")?.textContent).toContain("directory.db");
    expect(pill.closest("li")).toBeNull();

    cleanup();
    stubFetch({
      version: "test",
      backups: [{ directory: true, checked_at: checked, newest_backup_at: checked, stale: false }],
    });
    const healthy = render(() => <ProjectList />);
    await waitFor(() => expect(healthy.getByRole("link", { name: "healthy" })).toBeTruthy());
    expect(healthy.queryByText("directory.db")).toBeNull();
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

  it("shows each project's aliases after its name, outside its link", async () => {
    stubFetch(new Error("offline"));
    const result = render(() => <ProjectList />);
    await waitFor(() => expect(result.getByRole("link", { name: "healthy" })).toBeTruthy());
    const itemOf = (project: string) => result.getByRole("link", { name: project }).closest("li");
    expect(itemOf("healthy")?.textContent).toContain("fine, ok");
    expect(itemOf("failing")?.textContent).toBe("failing");
  });
});
