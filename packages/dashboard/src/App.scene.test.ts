import { DialogEvents } from "@effect/ui-kit/Dialog";
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing";
import { Locator } from "@effect/ui/testing";
import { describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { Dialog } from "@effect/ui-kit";
import { AppNoDeps, DrawProjectCount } from "./App.ts";

const projects = {
  projects: [
    { project: "things", aliases: ["backlog"] },
    { project: "scratch/demo", aliases: [] },
  ],
};

const about = HtmlLocator.role("dialog", { name: "About this dashboard" });

describe("App", () => {
  it.effect("scene: lists the projects, counts them and opens About", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(AppNoDeps, {});
      s.expect(Locator.text("Loading projects…"))
        .toExist()
        .loaded("projects", projects)
        .expectMount(DrawProjectCount({ count: 2 }))
        .expect(HtmlLocator.role("link", { name: "things" }))
        .toHaveAttribute("href", "/things/")
        .expect(HtmlLocator.role("link", { name: "scratch/demo" }))
        .toHaveAttribute("href", "/scratch/demo/")
        .expect(Locator.text("also backlog"))
        .toExist()
        .expect(about)
        .toBeAbsent()
        // A scene of the consumer doesn't run the Dialog's update, so the
        // Dialog's own request stands in for the click on its trigger.
        .childEmit(Dialog, "about", DialogEvents.RequestedOpen({ triggerId: null }))
        .expect(about)
        .toExist();
    }),
  );
});
