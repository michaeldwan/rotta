import { describe, it, expect } from "vitest";
import {
  apiBase,
  projectPath,
  thingPath,
  parseRoute,
  parseThingId,
  lensQuery,
  parseLenses,
  parseList,
  emptyLenses,
} from "./route";

describe("projectPath", () => {
  it("roots a project's list at /<project>/", () => {
    expect(projectPath("things")).toBe("/things/");
  });

  it("keeps a name's slashes as path segments, percent-encoding each", () => {
    expect(projectPath("scratch/demo")).toBe("/scratch/demo/");
    expect(projectPath("a b/c")).toBe("/a%20b/c/");
  });
});

describe("thingPath", () => {
  it("puts the focused thing's integer id after the project's -", () => {
    expect(thingPath("things", 42)).toBe("/things/-/42");
    expect(thingPath("scratch/demo", 42)).toBe("/scratch/demo/-/42");
  });
});

describe("apiBase", () => {
  it("is the project's api path, after its -", () => {
    expect(apiBase("things")).toBe("/things/-/api");
    expect(apiBase("scratch/demo")).toBe("/scratch/demo/-/api");
  });
});

describe("parseRoute", () => {
  it("reads / as no project: the project list", () => {
    expect(parseRoute("/")).toEqual({});
  });

  it("reads a project's list, with or without its trailing slash", () => {
    expect(parseRoute("/things/")).toEqual({ project: "things" });
    expect(parseRoute("/things")).toEqual({ project: "things" });
    expect(parseRoute("/scratch/demo/")).toEqual({ project: "scratch/demo" });
  });

  it("reads the thing position after the project's -", () => {
    expect(parseRoute("/things/-/42")).toEqual({ project: "things", id: "42" });
    expect(parseRoute("/scratch/demo/-/42")).toEqual({ project: "scratch/demo", id: "42" });
    expect(parseRoute("/things/-/pj3633mw")).toEqual({ project: "things", id: "pj3633mw" });
    expect(parseRoute("/things/-/")).toEqual({ project: "things" });
  });

  it("decodes each segment after splitting at -", () => {
    expect(parseRoute("/a%20b/%2D/-/4%32")).toEqual({ project: "a b/-", id: "42" });
  });

  it("reads a path that isn't valid percent-encoding as nothing", () => {
    expect(parseRoute("/things/%ZZ/")).toEqual({});
  });

  it("round-trips with projectPath and thingPath", () => {
    for (const project of ["things", "scratch/demo", "md/things/web"]) {
      expect(parseRoute(projectPath(project))).toEqual({ project });
      expect(parseRoute(thingPath(project, 7))).toEqual({ project, id: "7" });
    }
  });
});

describe("parseThingId", () => {
  it("reads an integer id", () => {
    expect(parseThingId("42")).toBe(42);
  });

  it("reads anything else as no id", () => {
    // An old 16-character id is resolved by the shell, not parsed here.
    for (const raw of [undefined, "", "0", "042", "-1", "4.2", "#42", "pj3633mwv8gj2kq1"]) {
      expect(parseThingId(raw)).toBeUndefined();
    }
  });
});

describe("lensQuery", () => {
  it("is empty when no lens is set", () => {
    expect(lensQuery(emptyLenses)).toBe("");
  });

  it("serializes each active lens, dropping the empties", () => {
    expect(lensQuery({ subtype: ["plan", "issue"], tags: [] })).toBe("?subtype=plan%2Cissue");
  });

  it("serializes tags", () => {
    expect(lensQuery({ ...emptyLenses, tags: ["web", "db"] })).toBe("?tag=web%2Cdb");
  });
});

describe("parseLenses", () => {
  it("decodes nothing into the empty lenses", () => {
    expect(parseLenses({})).toEqual(emptyLenses);
  });

  it("decodes the query-param half of the grammar", () => {
    expect(parseLenses({ subtype: "plan,issue", tag: "web" })).toEqual({
      subtype: ["plan", "issue"],
      tags: ["web"],
    });
  });

  it("decodes tag selections", () => {
    expect(parseLenses({ tag: "web,db" }).tags).toEqual(["web", "db"]);
  });

  it("ignores the params the grammar dropped", () => {
    // q, all and status left the URL with the search box, the done/canceled toggle
    // and the status facet. A stale link carrying them still opens the list — the
    // params are simply not read.
    expect(parseLenses({ q: "foo", all: "1", status: "open,ready" })).toEqual(emptyLenses);
  });

  it("round-trips with lensQuery", () => {
    const lenses = { subtype: ["issue"], tags: ["web"] };
    const params = Object.fromEntries(new URLSearchParams(lensQuery(lenses).slice(1)));
    expect(parseLenses(params)).toEqual(lenses);
  });
});

describe("parseList", () => {
  it("splits a comma-joined param into non-empty members", () => {
    expect(parseList("open,ready")).toEqual(["open", "ready"]);
  });

  it("trims and drops blanks", () => {
    expect(parseList(" open , , ready ")).toEqual(["open", "ready"]);
  });

  it("treats an absent param as empty", () => {
    expect(parseList(undefined)).toEqual([]);
  });

  it("joins a repeated param before splitting", () => {
    expect(parseList(["open", "ready"])).toEqual(["open", "ready"]);
  });
});
