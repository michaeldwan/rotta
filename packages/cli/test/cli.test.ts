// The CLI's commands, run as a process the way a person runs them.
import { assert, describe, it } from "vitest";
import { runCli as run } from "./processes.ts";

describe("things --version", () => {
  it("prints a dev version from source", async () => {
    const result = await run(["--version"]);
    assert.strictEqual(result.code, 0);
    assert.match(
      result.stdout,
      /^things dev [0-9a-f]+(-dirty)? \d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ\n$/,
    );
  });
});
