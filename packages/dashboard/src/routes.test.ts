import { assert, describe, it } from "@effect/vitest";
import { Option } from "effect";
import { apiBase, parseProjectPath, parseThingId } from "#domain/Location";
import { AppRoute, placeOf, projectHref, projectRoute, projectsHref } from "./routes.ts";

const place = (url: string) => placeOf(Option.getOrThrow(AppRoute.parse(url)));

describe("routes", () => {
  it("reads the projects page, a project, a view and a thing", () => {
    assert.deepStrictEqual(place("/"), { _tag: "Projects" });
    assert.deepStrictEqual(place("/things"), {
      _tag: "Project",
      project: "things",
      view: "activity",
      thing: undefined,
      thingId: undefined,
    });
    assert.deepStrictEqual(place("/things/?view=inbox"), {
      _tag: "Project",
      project: "things",
      view: "inbox",
      thing: undefined,
      thingId: undefined,
    });
    assert.deepStrictEqual(place("/things/-/1299"), {
      _tag: "Project",
      project: "things",
      view: "activity",
      thing: "1299",
      thingId: 1299,
    });
  });

  it("takes a project name with slashes", () => {
    assert.deepStrictEqual(place("/scratch/demo/-/42?view=plans"), {
      _tag: "Project",
      project: "scratch/demo",
      view: "plans",
      thing: "42",
      thingId: 42,
    });
    assert.strictEqual(projectHref("scratch/demo", "plans", 42), "/scratch/demo/-/42?view=plans");
    assert.strictEqual(apiBase("scratch/demo"), "/scratch/demo/-/api");
  });

  it("keeps an old 16-character id, or a prefix of one, for the app to resolve", () => {
    const old = place("/things/-/37nkzk9cbx38w5a1");
    assert.strictEqual(old._tag, "Project");
    if (old._tag !== "Project") return;
    assert.strictEqual(old.thing, "37nkzk9cbx38w5a1");
    assert.isUndefined(old.thingId);
    assert.isUndefined(parseThingId("37nkzk"));
    assert.isUndefined(parseThingId("012"));
    assert.strictEqual(parseThingId("12"), 12);
  });

  it("leaves the default view out of a link, and reads an unknown view as the default", () => {
    assert.strictEqual(projectHref("things"), "/things");
    assert.strictEqual(projectHref("things", "activity", 5), "/things/-/5");
    assert.strictEqual(projectHref("things", "needs-you", 5), "/things/-/5?view=needs-you");
    assert.strictEqual(projectHref("things", "inbox"), "/things?view=inbox");
    const unknown = place("/things?view=nonsense");
    assert.strictEqual(unknown._tag === "Project" && unknown.view, "activity");
    assert.strictEqual(projectsHref(), "/");
  });

  it("prints what it parses", () => {
    for (const url of [
      "/",
      "/things",
      "/things?view=ready",
      "/things/-/12",
      "/scratch/demo/-/12?view=recent",
    ]) {
      assert.strictEqual(AppRoute.print(Option.getOrThrow(AppRoute.parse(url))), url);
    }
    assert.strictEqual(AppRoute.print(projectRoute("a b", "inbox")), "/a%20b?view=inbox");
  });

  it("is no page for a path with more after the thing, or no project", () => {
    assert.deepStrictEqual(place("/things/-/12/extra"), {
      _tag: "NotFound",
      path: "/things/-/12/extra",
    });
    assert.isUndefined(parseProjectPath("-/12"));
    assert.deepStrictEqual(parseProjectPath("things/-"), { project: "things", thing: undefined });
  });
});
