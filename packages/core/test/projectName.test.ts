// Project names: one or more '/'-separated segments.
import { assert, describe, it } from "@effect/vitest";
import { projectNameError, sameProjectName } from "../src/projectName.ts";

describe("projectNameError", () => {
  for (const name of ["things", "Things-2", "a.b_c", "scratch/demo", "md/things/web", "a/.x/_b"]) {
    it(`accepts ${JSON.stringify(name)}`, () => {
      assert.isUndefined(projectNameError(name));
    });
  }

  for (const name of [
    "",
    ".",
    "..",
    "_",
    "-",
    "a/",
    "/a",
    "a//b",
    "a/./b",
    "a/../b",
    "a/_",
    "-/b",
    "a+b",
    "a b",
    "a\\b",
    "a/b%2Fc",
  ]) {
    it(`refuses ${JSON.stringify(name)}`, () => {
      assert.include(projectNameError(name), "isn't usable as a project name");
    });
  }

  it("names an alias as one", () => {
    assert.include(projectNameError("a+b", "alias"), `alias "a+b" isn't usable as an alias`);
  });
});

describe("sameProjectName", () => {
  it("matches names ignoring case", () => {
    assert.isTrue(sameProjectName("Scratch/Demo", "scratch/DEMO"));
    assert.isTrue(sameProjectName("things", "things"));
    assert.isFalse(sameProjectName("things", "thing"));
  });
});
