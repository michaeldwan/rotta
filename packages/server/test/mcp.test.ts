import { assert, describe, it } from "@effect/vitest";
import { actorOf } from "../src/index.ts";

describe("actorOf", () => {
  it("records a request without clientInfo, or without a client name, as unknown", () => {
    assert.strictEqual(actorOf(undefined), "unknown");
    assert.strictEqual(actorOf({ name: "", version: "1.0" }), "unknown");
  });

  it("records a client as name/version, or its name when it sends no version", () => {
    assert.strictEqual(actorOf({ name: "claude-code", version: "2.1.284" }), "claude-code/2.1.284");
    assert.strictEqual(actorOf({ name: "pi", version: "" }), "pi");
  });
});
