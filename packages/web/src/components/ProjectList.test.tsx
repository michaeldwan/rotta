import { cleanup, render, waitFor } from "@solidjs/testing-library";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProjectsResponse } from "../types";
import { ProjectList } from "./ProjectList";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function stubFetch() {
  const projects: ProjectsResponse = {
    projects: [
      { project: "alpha", aliases: [] },
      { project: "beta", aliases: ["fine", "ok"] },
      { project: "scratch/demo", aliases: [] },
      { project: "tools", aliases: [] },
    ],
  };
  vi.stubGlobal(
    "fetch",
    vi.fn((input: string) => {
      if (input !== "/_/projects") throw new Error(`unexpected request: ${input}`);
      return Promise.resolve(Response.json(projects));
    }),
  );
}

describe("ProjectList", () => {
  it("lists every project by name, in the server's order, linking to its path", async () => {
    stubFetch();
    const result = render(() => <ProjectList />);
    await waitFor(() => expect(result.getByRole("link", { name: "beta" })).toBeTruthy());
    expect(result.getAllByRole("link").map((link) => link.textContent)).toEqual([
      "alpha",
      "beta",
      "scratch/demo",
      "tools",
    ]);
    expect(result.getByRole("link", { name: "scratch/demo" }).getAttribute("href")).toBe(
      "/scratch/demo/",
    );
  });

  it("shows each project's aliases after its name, outside its link", async () => {
    stubFetch();
    const result = render(() => <ProjectList />);
    await waitFor(() => expect(result.getByRole("link", { name: "beta" })).toBeTruthy());
    const itemOf = (project: string) => result.getByRole("link", { name: project }).closest("li");
    expect(itemOf("beta")?.textContent).toContain("fine, ok");
    expect(itemOf("alpha")?.textContent).toBe("alpha");
  });
});
