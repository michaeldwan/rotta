import { Story } from "@effect/ui/testing";
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { AppMessage, AppNoDeps } from "./App.ts";

const projects = { projects: [{ project: "things", aliases: [] }] };

describe("App", () => {
  it.effect("story: opens and closes the About dialog", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(AppNoDeps, {});
      s.loaded("projects", projects);
      assert.isFalse(s.model.aboutOpen);
      s.send(AppMessage.RequestedOpenAbout());
      assert.isTrue(s.model.aboutOpen);
      s.send(AppMessage.RequestedCloseAbout());
      assert.isFalse(s.model.aboutOpen);
    }),
  );
});
