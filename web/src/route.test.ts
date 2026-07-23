import { describe, it, expect } from "vitest";
import { scopePath, thingPath, canonicalThingPath, lensQuery, parseLenses, parseList, emptyLenses } from "./route";

describe("scopePath", () => {
  it("roots the all-scopes view at /", () => {
    expect(scopePath("")).toBe("/");
  });

  it("percent-encodes a typed scope id into one path segment", () => {
    // The ':' and '/' in a git scope would otherwise split into extra segments and
    // misroute, so they ride encoded.
    expect(scopePath("git:github.com/acme/repo")).toBe("/scope/git%3Agithub.com%2Facme%2Frepo");
  });
});

describe("thingPath", () => {
  it("nests the focused thing under its scope", () => {
    expect(thingPath("project:alpha", "abc123")).toBe("/scope/project%3Aalpha/thing/abc123");
  });

  it("falls back to the canonical entry when the scope is unknown", () => {
    // A focused thing always implies a scope; with none, route through /thing/<id>,
    // which resolves one server-side.
    expect(thingPath("", "abc123")).toBe("/thing/abc123");
    expect(thingPath("", "abc123")).toBe(canonicalThingPath("abc123"));
  });
});

describe("lensQuery", () => {
  it("is empty when no lens is set", () => {
    expect(lensQuery(emptyLenses)).toBe("");
  });

  it("serializes each active lens, dropping the empties", () => {
    expect(lensQuery({ query: "foo", showAll: true, status: ["open", "ready"], subtype: ["plan"], tags: [] })).toBe(
      "?q=foo&all=1&status=open%2Cready&subtype=plan",
    );
  });

  it("serializes tags", () => {
    expect(lensQuery({ ...emptyLenses, tags: ["web", "db"] })).toBe("?tag=web%2Cdb");
  });

  it("omits the done/canceled toggle when off", () => {
    expect(lensQuery({ ...emptyLenses, query: "x" })).toBe("?q=x");
  });
});

describe("parseLenses", () => {
  it("decodes nothing into the empty lenses", () => {
    expect(parseLenses({})).toEqual(emptyLenses);
  });

  it("decodes the query-param half of the grammar", () => {
    expect(parseLenses({ q: "foo", all: "1", status: "open,ready", subtype: "plan" })).toEqual({
      query: "foo",
      showAll: true,
      status: ["open", "ready"],
      subtype: ["plan"],
      tags: [],
    });
  });

  it("decodes tag selections", () => {
    expect(parseLenses({ tag: "web,db" }).tags).toEqual(["web", "db"]);
  });

  it("reads the done/canceled toggle as a presence flag", () => {
    // Only the sentinel turns it on; any other value (or absence) is off.
    expect(parseLenses({ all: "1" }).showAll).toBe(true);
    expect(parseLenses({ all: "true" }).showAll).toBe(false);
    expect(parseLenses({}).showAll).toBe(false);
  });

  it("round-trips with lensQuery", () => {
    const lenses = { query: "x", showAll: true, status: ["open"], subtype: ["issue"], tags: ["web"] };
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
