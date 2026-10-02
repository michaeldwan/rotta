// Project names: one or more '/'-separated segments, the case-only clash, and
// the dashboard paths a name is read from and written into.
import { assert, describe, it } from "@effect/vitest";
import {
  parseDashboardPath,
  projectNameClash,
  projectNameError,
  projectPath,
} from "../src/index.ts";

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
});

describe("projectNameClash", () => {
  it("finds an existing name that differs only in case, across the whole name", () => {
    assert.strictEqual(
      projectNameClash(["scratch/Demo", "things"], "Scratch/demo"),
      "scratch/Demo",
    );
    assert.strictEqual(projectNameClash(["things"], "THINGS"), "things");
  });

  it("finds no clash for the same name or a different one", () => {
    assert.isUndefined(projectNameClash(["scratch/demo"], "scratch/demo"));
    assert.isUndefined(projectNameClash(["scratch/demo"], "scratch/demo2"));
    assert.isUndefined(projectNameClash(["scratch/demo"], "scratch"));
  });
});

describe("parseDashboardPath", () => {
  const cases: ReadonlyArray<[string, ReturnType<typeof parseDashboardPath>]> = [
    ["/things/", { project: "things", rest: undefined }],
    ["/things", { project: "things", rest: undefined }],
    ["/scratch/demo/", { project: "scratch/demo", rest: undefined }],
    ["/scratch/demo/-/42", { project: "scratch/demo", rest: ["42"] }],
    [
      "/things/-/api/things/7/status",
      { project: "things", rest: ["api", "things", "7", "status"] },
    ],
    ["/things/-/", { project: "things", rest: [] }],
    ["/a/-/b/-/c", { project: "a", rest: ["b", "-", "c"] }],
    // Decoded after the split: an encoded `-` stays in the project.
    ["/a/%2D/-/x%20y", { project: "a/-", rest: ["x y"] }],
    ["/-/api", { project: "", rest: ["api"] }],
    ["/things/%ZZ/", undefined],
    ["/things/-/%ZZ", undefined],
  ];
  for (const [path, parsed] of cases) {
    it(`reads ${path}`, () => {
      assert.deepStrictEqual(parseDashboardPath(path), parsed);
    });
  }

  it("reads back every project's own path", () => {
    for (const project of ["things", "scratch/demo", "md/things/web", "a.b_c"]) {
      assert.deepStrictEqual(parseDashboardPath(projectPath(project)), {
        project,
        rest: undefined,
      });
    }
  });
});

describe("projectPath", () => {
  it("is the name, slashes included, with a trailing slash", () => {
    assert.strictEqual(projectPath("things"), "/things/");
    assert.strictEqual(projectPath("scratch/demo"), "/scratch/demo/");
  });
});
