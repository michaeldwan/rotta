// The dashboard paths a project name is read from and written into.
import { assert, describe, it } from "@effect/vitest";
import { parseDashboardPath, projectPath } from "../src/index.ts";

describe("parseDashboardPath", () => {
  const cases: ReadonlyArray<[string, ReturnType<typeof parseDashboardPath>]> = [
    ["/things/", { project: "things", rest: undefined }],
    ["/things", { project: "things", rest: undefined }],
    ["/scratch/demo/", { project: "scratch/demo", rest: undefined }],
    ["/scratch/demo/-/42", { project: "scratch/demo", rest: ["42"] }],
    [
      "/things/-/api/things/7/reopen",
      { project: "things", rest: ["api", "things", "7", "reopen"] },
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
