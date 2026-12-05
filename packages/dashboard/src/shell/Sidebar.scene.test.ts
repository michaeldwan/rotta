import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing";
import { Locator } from "@effect/ui/testing";
import { describe, it } from "@effect/vitest";
import { Effect } from "effect";
import type { ListThing, ProjectsResponse } from "#domain/Api";
import { ProjectsPageNoDeps } from "./ProjectsPage.ts";
import { ProjectSwitcherNoDeps } from "./ProjectSwitcher.ts";
import { Shell, ShellAction, shellValue } from "./Shell.ts";
import { SidebarNoDeps } from "./Sidebar.ts";

const at = "2026-12-01T12:00:00Z";
const thing = (id: number, fields: Partial<ListThing>): ListThing => ({
  id,
  title: `Thing ${id}`,
  type: "task",
  status: "open",
  frontier: "blocked",
  updated_at: at,
  ...fields,
});

const things = {
  things: [
    thing(1, { type: "plan", frontier: "reviewable" }),
    thing(2, { frontier: "ready", parent_ids: [1] }),
    thing(3, { type: "note", frontier: "open" }),
  ],
};

const meta = {
  project: "things",
  store: { path: "/dev/store", live: false },
  changes: "poll" as const,
};

describe("Sidebar", () => {
  it.effect("scene: counts each view, links it, and asks the shell for the rest", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(SidebarNoDeps, {
        project: "things",
        view: "inbox",
        host: "127.0.0.1:7719",
        theme: "dark",
      });
      s.shared(Shell, shellValue({ view: "inbox" }))
        .loaded("things", things)
        .loaded("meta", meta)
        .loaded("status", {
          version: "dev",
          backups: [{ project: "things", stale: false, newest_backup_at: "2026-12-02T10:00:00Z" }],
        })
        .loaded("changes", { version: 3, connection: "live", syncedAt: 0 })
        .expect(HtmlLocator.role("link", { name: /^Activity$/ }))
        .toHaveAttribute("href", "/things")
        .expect(HtmlLocator.role("link", { name: /^Needs you\s*1$/ }))
        .toHaveAttribute("href", "/things?view=needs-you")
        .expect(HtmlLocator.role("link", { name: /^Inbox\s*1$/ }))
        .toHaveAttribute("aria-current", "page")
        .expect(HtmlLocator.role("link", { name: /^Ready\s*1$/ }))
        .toHaveAttribute("href", "/things?view=ready")
        .expect(Locator.text("Live"))
        .toExist()
        .expect(Locator.text("Backed up 2h ago"))
        .toExist()
        .click(HtmlLocator.role("button", { name: "Theme: dark" }))
        .sent(Shell, ShellAction.RequestedNextTheme())
        .click(HtmlLocator.role("button", { name: /^Capture/ }))
        .sent(Shell, ShellAction.RequestedOpenCapture({ parent: null }))
        .click(HtmlLocator.role("button", { name: /^Graph/ }))
        .sent(Shell, ShellAction.RequestedOpenGraph({ id: null }));
    }),
  );
});

const projects: ProjectsResponse = {
  projects: [
    {
      project: "alpha-old",
      aliases: [],
      counts: { needs_you: 0, reviewable: 0, claimed: 0, ready: 1, inbox: 0 },
      updated_at: "2026-10-01T12:00:00Z",
    },
    {
      project: "choreo",
      aliases: [],
      counts: { needs_you: 0, reviewable: 0, claimed: 1, ready: 0, inbox: 2 },
      updated_at: at,
      active_claims: [
        {
          id: 9,
          title: "Run live job",
          claimed_at: at,
          claimed_by: { agent: "claude-code" },
        },
      ],
      focus: { id: 4, title: "Active epic", frontier: "blocked", live: true, done: 1, total: 3 },
    },
    {
      project: "things",
      aliases: ["backlog"],
      counts: { needs_you: 4, reviewable: 1, claimed: 0, ready: 1, inbox: 9 },
      updated_at: "2026-11-30T12:00:00Z",
    },
    { project: "scratch/demo", aliases: [] },
  ],
};

describe("ProjectSwitcher", () => {
  it.effect(
    "scene: orders live and recent projects first, filters by name or alias, and opens with Enter",
    () =>
      Effect.gen(function* () {
        const field = HtmlLocator.role("textbox", { name: "Project name" });
        const s = yield* HtmlScene.make(ProjectSwitcherNoDeps, {
          project: "things",
          host: "127.0.0.1:7719",
          compact: false,
          open: true,
        });
        // Activity order puts choreo (claimed) -> things (Nov 30) -> alpha-old (Oct 1) -> scratch/demo (none).
        s.shared(Shell, shellValue())
          .loaded("projects", projects)
          .loaded("status", { version: "dev", backups: [{ project: "choreo", stale: true }] })
          .expect(Locator.text("current · also backlog"))
          .toExist()
          .expect(Locator.text("4"))
          .toExist()
          .expect(HtmlLocator.role("button", { name: /^choreo/ }))
          .toHaveText(/!/)
          .expect(Locator.text("Quiet"))
          .toExist()
          .type(field, "back")
          .expect(HtmlLocator.role("button", { name: /^choreo/ }))
          .toBeAbsent()
          .type(field, "")
          .keydown(field, "ArrowDown")
          .keydown(field, "ArrowDown")
          .keydown(field, "ArrowDown")
          .keydown(field, "Enter")
          .sent(Shell, ShellAction.RequestedOpenProject({ project: "scratch/demo" }))
          .click(HtmlLocator.role("button", { name: "All projects" }))
          .sent(Shell, ShellAction.RequestedOpenProjects());
      }),
  );
});

describe("ProjectsPage", () => {
  it.effect(
    "scene: shows Running now strip, active cards before quiet rows, and supports filtering and A–Z sort",
    () =>
      Effect.gen(function* () {
        const s = yield* HtmlScene.make(ProjectsPageNoDeps, {
          host: "rotta.dwan.dev",
          from: null,
        });
        // Unreadable scratch/demo stays out of Quiet so its error remains visible.
        s.shared(Shell, shellValue({ project: null }))
          .loaded("projects", projects)
          .loaded("status", { version: "dev", backups: [] })
          .expect(Locator.text("Running now · 1 active claim across 1 project"))
          .toExist()
          .expect(HtmlLocator.role("link", { name: /Run live job/ }))
          .toHaveAttribute("href", "/choreo/-/9")
          .expect(Locator.text("T4 Active epic"))
          .toExist()
          .expect(Locator.text("Its database couldn't be read."))
          .toExist()
          .expect(Locator.text("3 more need you"))
          .toExist()
          .expect(HtmlLocator.role("heading", { name: /^Active\s*3$/ }))
          .toExist()
          .expect(HtmlLocator.role("heading", { name: /^Quiet/ }))
          .toExist()
          .type(HtmlLocator.role("textbox", { name: "Filter projects" }), "alpha")
          .expect(HtmlLocator.role("link", { name: /^alpha-old/ }))
          .toExist()
          .expect(HtmlLocator.role("link", { name: /^choreo/ }))
          .toBeAbsent();
      }),
  );
});
