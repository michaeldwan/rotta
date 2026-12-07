// The CLI's commands, run as a process the way a person runs them.
import { assert, describe, it } from "vitest";
import { runCli as run } from "./processes.ts";

describe("rotta --version", () => {
  it("prints a dev version from source", async () => {
    const result = await run(["--version"]);
    assert.strictEqual(result.code, 0);
    assert.match(result.stdout, /^rotta dev [0-9a-f]+(-dirty)? \d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ\n$/);
  });
});

describe("rotta --help", () => {
  it("lists the commands by group, setup first, without identify and mcp", async () => {
    const result = await run(["--help"]);
    assert.strictEqual(result.code, 0, result.stderr);
    const sections = result.stdout.split("\n\n");
    const commands = (title: string) =>
      sections
        .find((section) => section.startsWith(`${title}\n`))
        ?.split("\n")
        .slice(1)
        .map((line) => line.trim().split(/\s+/)[0]);
    assert.deepStrictEqual(commands("SET UP"), [
      "setup",
      "status",
      "doctor",
      "login",
      "logout",
      "config",
      "uninstall",
    ]);
    assert.deepStrictEqual(commands("PROJECTS"), ["push", "pull"]);
    assert.deepStrictEqual(commands("FLAGS"), ["-h,", "-v,", "--completions", "--json"]);
    assert.notMatch(result.stdout, /identify|\bmcp\b|--wizard|--log-level/);
    assert.include(result.stdout, "EXAMPLES");
  });

  it("still runs identify and mcp, which it leaves out", async () => {
    for (const command of ["identify", "mcp"]) {
      const result = await run([command, "--help"]);
      assert.strictEqual(result.code, 0, `${command}: ${result.stderr}`);
      assert.include(result.stdout, `rotta ${command} [flags]`);
    }
  });

  it("refuses --wizard and --log-level as unknown flags", async () => {
    for (const flag of [["--wizard"], ["--log-level", "debug"]]) {
      const result = await run([...flag, "logout", "https://rotta.example.com"]);
      assert.strictEqual(result.code, 1, flag[0]);
      assert.include(result.stderr, `Unrecognized flag: ${flag[0]}`);
    }
  });
});
