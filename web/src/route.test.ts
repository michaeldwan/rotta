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
    expect(lensQuery({ query: "foo", showAll: true, status: ["observed", "ready"], subtype: ["plan"], facets: {} })).toBe(
      "?q=foo&all=1&status=observed%2Cready&subtype=plan",
    );
  });

  it("serializes declared facets as namespaced params, sorted for determinism", () => {
    // Keys fed out of order — the output must still sort area before milestone, so
    // this actually exercises the sort (not just insertion order).
    expect(lensQuery({ ...emptyLenses, facets: { milestone: ["v1"], area: ["web", "db"] } })).toBe(
      "?f.area=web%2Cdb&f.milestone=v1",
    );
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
    expect(parseLenses({ q: "foo", all: "1", status: "observed,ready", subtype: "plan" })).toEqual({
      query: "foo",
      showAll: true,
      status: ["observed", "ready"],
      subtype: ["plan"],
      facets: {},
    });
  });

  it("collects namespaced facet params into the facets map", () => {
    expect(parseLenses({ "f.area": "web,db", "f.milestone": "v1" })).toEqual({
      ...emptyLenses,
      facets: { area: ["web", "db"], milestone: ["v1"] },
    });
  });

  it("namespaces facets so a facet key can't collide with a reserved param", () => {
    // The f. prefix is the whole point: a facet literally named "status" lands in
    // its own bucket and never shadows the status lens.
    const lenses = parseLenses({ status: "observed", "f.status": "web" });
    expect(lenses.status).toEqual(["observed"]);
    expect(lenses.facets).toEqual({ status: ["web"] });
  });

  it("drops a facet param whose values parse empty", () => {
    expect(parseLenses({ "f.area": "" }).facets).toEqual({});
    expect(parseLenses({ "f.area": " , " }).facets).toEqual({});
  });

  it("reads the done/canceled toggle as a presence flag", () => {
    // Only the sentinel turns it on; any other value (or absence) is off.
    expect(parseLenses({ all: "1" }).showAll).toBe(true);
    expect(parseLenses({ all: "true" }).showAll).toBe(false);
    expect(parseLenses({}).showAll).toBe(false);
  });

  it("round-trips with lensQuery", () => {
    const lenses = { query: "x", showAll: true, status: ["observed"], subtype: ["issue"], facets: { area: ["web"] } };
    const params = Object.fromEntries(new URLSearchParams(lensQuery(lenses).slice(1)));
    expect(parseLenses(params)).toEqual(lenses);
  });
});

describe("parseList", () => {
  it("splits a comma-joined param into non-empty members", () => {
    expect(parseList("observed,ready")).toEqual(["observed", "ready"]);
  });

  it("trims and drops blanks", () => {
    expect(parseList(" observed , , ready ")).toEqual(["observed", "ready"]);
  });

  it("treats an absent param as empty", () => {
    expect(parseList(undefined)).toEqual([]);
  });

  it("joins a repeated param before splitting", () => {
    expect(parseList(["observed", "ready"])).toEqual(["observed", "ready"]);
  });
});
