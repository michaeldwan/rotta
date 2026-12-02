import { Component, Router } from "@effect/ui";
import { Story } from "@effect/ui/testing";
import { assert, describe, it } from "@effect/vitest";
import { Effect, Option } from "effect";
import type { SyncState } from "#domain/Changes";
import { Overlay, ShellAction } from "#shell/Shell";
import { ApplyTheme, AppMessage, AppNoDeps, RefreshProject, shellValueOf } from "./App.ts";
import { AppRoute, projectRoute } from "./routes.ts";

const now = Date.parse("2026-12-02T12:00:00Z");
const props = (url: string) => ({
  route: Option.getOrThrow(AppRoute.parse(url)),
  host: "127.0.0.1:7719",
  initialTheme: "system" as const,
  initialNow: now,
});
const live = (version: number): SyncState => ({ version, connection: "live", syncedAt: now });
const act = (action: ShellAction) => AppMessage.RequestedShellAction({ action });
const routeOf = (pending: { readonly command: { readonly args: unknown } }) =>
  AppRoute.print((pending.command.args as { readonly route: AppRoute }).route);

describe("App", () => {
  it.effect("story: opens a thing as a new history entry, closing what was over the page", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(AppNoDeps, props("/things?view=inbox"));
      s.loaded("changes", live(1));
      s.send(act(ShellAction.RequestedOpenGraph({ id: 4 })));
      assert.deepStrictEqual(s.model.overlay, Overlay.cases.Graph.make({ id: 4 }));
      s.send(act(ShellAction.RequestedOpenThing({ id: 12 }))).expectExact(Router.Push);
      assert.strictEqual(s.model.overlay._tag, "None");
      assert.strictEqual(routeOf(s.pending[0]!), "/things/-/12?view=inbox");
      s.resolve(Router.Push, "navigated");
      // The new route comes back through the Router subscription.
      s.send(AppMessage.ChangedRoute({ route: projectRoute("things", "inbox", 12) }));
      assert.deepStrictEqual(shellValueOf(s.model), {
        project: "things",
        view: "inbox",
        thingId: 12,
        overlay: Overlay.cases.None.make({}),
        narrow: false,
        now,
        written: null,
      });
    }),
  );

  it.effect("story: moves the selection in place, and goes back to the list on close", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(AppNoDeps, props("/things/-/12?view=ready"));
      s.loaded("changes", live(1));
      s.send(act(ShellAction.RequestedSelectThing({ id: 13 }))).expectExact(Router.Replace);
      assert.strictEqual(routeOf(s.pending[0]!), "/things/-/13?view=ready");
      s.resolve(Router.Replace, "navigated");
      s.send(act(ShellAction.RequestedCloseThing())).expectExact(Router.Push);
      assert.strictEqual(routeOf(s.pending[0]!), "/things?view=ready");
      s.resolve(Router.Push, "navigated");
      s.send(act(ShellAction.RequestedOpenView({ view: "plans" }))).expectExact(Router.Push);
      assert.strictEqual(routeOf(s.pending[0]!), "/things/-/12?view=plans");
      s.resolve(Router.Push, "navigated");
    }),
  );

  it.effect("story: opens and closes each overlay", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(AppNoDeps, props("/things"));
      s.loaded("changes", live(1));
      const opened = [
        [ShellAction.RequestedOpenPalette(), "Palette"],
        [ShellAction.RequestedOpenCapture({ parent: 7 }), "Capture"],
        [ShellAction.RequestedOpenMovePicker({ ids: [3, 4], makeTask: false }), "MovePicker"],
        [ShellAction.RequestedOpenHelp(), "Help"],
        [ShellAction.RequestedOpenProjectSwitcher(), "ProjectSwitcher"],
      ] as const;
      for (const [action, tag] of opened) {
        s.send(act(action));
        assert.strictEqual(s.model.overlay._tag, tag);
        s.send(act(ShellAction.RequestedCloseOverlay()));
        assert.strictEqual(s.model.overlay._tag, "None");
      }
      s.send(act(ShellAction.RequestedOpenMovePicker({ ids: [3, 4], makeTask: false })));
      assert.deepStrictEqual(
        s.model.overlay,
        Overlay.cases.MovePicker.make({ ids: [3, 4], makeTask: false }),
      );
    }),
  );

  it.effect("story: refetches the project's reads when the data version changes", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(AppNoDeps, props("/things"));
      // The first version is the one the reads were fetched at.
      s.loaded("changes", live(1)).expectNone();
      assert.strictEqual(s.model.version, 1);
      // A reconnect at the same version is no change.
      s.loaded("changes", { ...live(1), connection: "lost" }).expectNone();
      s.loaded("changes", live(2)).expectExact(RefreshProject);
      assert.deepStrictEqual(s.pending[0]!.command.args, { project: "things" });
      s.resolve(RefreshProject, Component.noop);
      assert.strictEqual(s.model.version, 2);
    }),
  );

  it.effect("story: switches project, closing the overlay and forgetting the version", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(AppNoDeps, props("/things/-/5"));
      s.loaded("changes", live(9));
      s.send(act(ShellAction.RequestedOpenProjectSwitcher()));
      s.send(act(ShellAction.RequestedOpenProject({ project: "scratch/demo" }))).expectExact(
        Router.Push,
      );
      assert.strictEqual(routeOf(s.pending[0]!), "/scratch/demo");
      assert.strictEqual(s.model.overlay._tag, "None");
      s.resolve(Router.Push, "navigated");
      s.send(AppMessage.ChangedRoute({ route: projectRoute("scratch/demo") }));
      assert.strictEqual(s.model.version, null);
      assert.strictEqual(s.model.lastProject, "scratch/demo");
      s.loaded("changes", live(3));
      s.send(act(ShellAction.RequestedOpenProjects())).expectExact(Router.Push);
      assert.strictEqual(routeOf(s.pending[0]!), "/");
      s.resolve(Router.Push, "navigated");
      s.send(AppMessage.ChangedRoute({ route: AppRoute.Projects() }));
      // The All projects page offers the way back to the last project.
      assert.strictEqual(s.model.lastProject, "scratch/demo");
      assert.strictEqual(shellValueOf(s.model).project, null);
    }),
  );

  it.effect("story: replaces an old id in the URL with the integer id it resolves to", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(AppNoDeps, props("/things/-/37nkzk9cbx38w5a1?view=plans"));
      assert.strictEqual(shellValueOf(s.model).thingId, null);
      s.loaded("changes", live(1));
      s.loaded("resolved", {
        id: 5,
        title: "ID format is hostile to humans",
        body: "",
        type: "task",
        status: "done",
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      }).expectExact(Router.Replace);
      assert.strictEqual(routeOf(s.pending[0]!), "/things/-/5?view=plans");
      s.resolve(Router.Replace, "navigated");
    }),
  );

  it.effect("story: cycles the theme and keeps the choice", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(AppNoDeps, props("/"));
      s.send(act(ShellAction.RequestedNextTheme())).expectExact(ApplyTheme);
      assert.strictEqual(s.model.theme, "light");
      assert.deepStrictEqual(s.pending[0]!.command.args, { theme: "light" });
      s.resolve(ApplyTheme, Component.noop);
      s.send(act(ShellAction.RequestedNextTheme()));
      s.resolve(ApplyTheme, Component.noop);
      s.send(act(ShellAction.RequestedNextTheme()));
      assert.strictEqual(s.model.theme, "system");
      s.resolve(ApplyTheme, Component.noop);
    }),
  );

  it.effect("story: asks nothing of the router for a thing on the All projects page", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(AppNoDeps, props("/"));
      s.send(act(ShellAction.RequestedOpenThing({ id: 1 }))).expectNone();
      assert.deepStrictEqual(s.subscriptions.length, 3);
    }),
  );
});
