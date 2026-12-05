// The Claude Code integration: the `claude-code` adapter, against a fake
// `claude` that keeps its marketplaces and plugins in memory, and the
// plugin's launcher (harness/claude-code/scripts/relay), run as Claude Code
// runs it, with a bare PATH, in a scratch home (home.ts).
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { chmod, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { assert, describe, it } from "vitest";
import { recordRelay, relayFile } from "../src/config.ts";
import type { AdapterContext, CommandResult, IntegrationSource } from "../src/harnesses/adapter.ts";
import { publishedRepository } from "../src/harnesses/adapter.ts";
import { claudeCode } from "../src/harnesses/claude-code.ts";
import { runSetup } from "../src/setup.ts";
import { scratchHome, type ScratchHome } from "./home.ts";
import { onCleanup, tempDir, track } from "./processes.ts";

const checkout = fileURLToPath(new URL("../../../", import.meta.url)).replace(/\/$/, "");
const launcher = join(checkout, "harness", "claude-code", "scripts", "relay");
const main = fileURLToPath(new URL("../src/main.ts", import.meta.url));

interface FakeMarketplace {
  readonly name: string;
  readonly source: string;
  readonly repo?: string;
  readonly path?: string;
}

/**
 * A fake `claude plugin` that keeps one marketplace and one plugin in
 * memory, as Claude Code 2.1.336 reports them, and records each call's
 * arguments. `fail` makes the call with those arguments exit 1.
 */
const fakeClaude = (
  state: {
    marketplace?: FakeMarketplace | undefined;
    plugin?: { enabled: boolean; version: string } | undefined;
    updated?: boolean;
    fail?: string;
  } = {},
) => {
  const calls: Array<string> = [];
  const ok = (stdout = ""): CommandResult => ({ status: 0, stdout, stderr: "" });
  const run = (program: string, args: ReadonlyArray<string>): CommandResult => {
    assert.strictEqual(program, "/fake/bin/claude");
    const command = args.join(" ");
    calls.push(command);
    if (state.fail === command) return { status: 1, stdout: "", stderr: "it broke" };
    switch (command) {
      case "plugin marketplace list --json":
        return ok(JSON.stringify(state.marketplace ? [state.marketplace] : []));
      case "plugin list --json":
        return ok(
          JSON.stringify([
            { id: "other@builtin", scope: "user", enabled: true },
            ...(state.plugin ? [{ id: "rotta@rotta", scope: "user", ...state.plugin }] : []),
          ]),
        );
      case "plugin marketplace remove rotta":
        state.marketplace = undefined;
        state.plugin = undefined;
        return ok();
      case "plugin marketplace update rotta":
        return ok();
      case "plugin install rotta@rotta --scope user":
        assert.isDefined(state.marketplace, "installed with no marketplace");
        state.plugin = { enabled: true, version: state.plugin?.version ?? "1" };
        return ok();
      case "plugin update rotta@rotta --scope user --json":
        return ok(
          `${JSON.stringify(
            state.updated
              ? { updateOutcome: "updated", oldVersion: "1", newVersion: "2" }
              : { updateOutcome: "up_to_date", oldVersion: "1", newVersion: "1" },
          )}\n`,
        );
      case "plugin uninstall rotta@rotta --scope user":
        state.plugin = undefined;
        return ok();
    }
    if (command.startsWith("plugin marketplace add ")) {
      const source = args[3]!;
      state.marketplace = source.startsWith("/")
        ? { name: "rotta", source: "directory", path: source }
        : { name: "rotta", source: "github", repo: source };
      return ok();
    }
    throw new Error(`unexpected claude ${command}`);
  };
  return { state, calls, run };
};

const context = (
  claude: ReturnType<typeof fakeClaude> | undefined,
  source: IntegrationSource = { kind: "published" },
): AdapterContext => ({
  env: {},
  source,
  paths: { node: "/fake/bin/node", cli: "/fake/rotta/main.js" },
  relay: () => assert.fail("the plugin's launcher starts the relay"),
  which: (program) => (claude && program === "claude" ? "/fake/bin/claude" : undefined),
  run: claude?.run ?? (() => assert.fail("nothing to run")),
});

const github: FakeMarketplace = { name: "rotta", source: "github", repo: publishedRepository };

describe("the claude-code adapter", () => {
  it("finds Claude Code on PATH", () => {
    assert.deepStrictEqual(claudeCode.detect(context(undefined)), {
      installed: false,
      reason: "no claude on PATH",
    });
    assert.deepStrictEqual(claudeCode.detect(context(fakeClaude())), {
      installed: true,
      detail: "/fake/bin/claude",
    });
  });

  it("installs the plugin from the GitHub marketplace, then only refreshes and updates it", async () => {
    const claude = fakeClaude();
    const first = await claudeCode.register(context(claude));
    assert.strictEqual(first.status, "changed");
    assert.include(first.detail, "installed rotta@rotta");
    assert.deepStrictEqual(claude.calls.splice(0), [
      "plugin marketplace list --json",
      `plugin marketplace add ${publishedRepository}`,
      "plugin list --json",
      "plugin install rotta@rotta --scope user",
    ]);
    const second = await claudeCode.register(context(claude));
    assert.deepStrictEqual(second, {
      status: "unchanged",
      detail: `rotta@rotta 1 is installed and current from ${publishedRepository}`,
    });
    assert.deepStrictEqual(claude.calls, [
      "plugin marketplace list --json",
      "plugin marketplace update rotta",
      "plugin list --json",
      "plugin update rotta@rotta --scope user --json",
    ]);
  });

  it("reports an update", async () => {
    const claude = fakeClaude({
      marketplace: github,
      plugin: { enabled: true, version: "1" },
      updated: true,
    });
    const result = await claudeCode.register(context(claude));
    assert.strictEqual(result.status, "changed");
    assert.include(result.detail, "updated rotta@rotta from 1 to 2");
  });

  it("enables a disabled plugin by installing it again", async () => {
    const claude = fakeClaude({ marketplace: github, plugin: { enabled: false, version: "1" } });
    const result = await claudeCode.register(context(claude));
    assert.strictEqual(result.status, "changed");
    assert.include(result.detail, "enabled rotta@rotta");
    assert.isTrue(claude.state.plugin?.enabled);
  });

  it("points the marketplace at a checkout, which loads in place, replacing the published one", async () => {
    const root = await tempDir("rotta-checkout-");
    const claude = fakeClaude({ marketplace: github, plugin: { enabled: true, version: "1" } });
    const source = { kind: "checkout", root } as const;
    const first = await claudeCode.register(context(claude, source));
    assert.strictEqual(first.status, "changed");
    assert.deepStrictEqual(claude.calls.splice(0), [
      "plugin marketplace list --json",
      "plugin marketplace remove rotta",
      `plugin marketplace add ${root}`,
      "plugin list --json",
      "plugin install rotta@rotta --scope user",
    ]);
    assert.deepStrictEqual(claude.state.marketplace, {
      name: "rotta",
      source: "directory",
      path: root,
    });
    const second = await claudeCode.register(context(claude, source));
    assert.strictEqual(second.status, "unchanged");
    assert.notInclude(claude.calls, "plugin marketplace update rotta");
  });

  it("fails with Claude Code's output when a command fails", async () => {
    const claude = fakeClaude({ fail: "plugin install rotta@rotta --scope user" });
    const error = await claudeCode.register(context(claude)).then(
      () => undefined,
      (error: unknown) => error as Error,
    );
    assert.match(
      error?.message ?? "",
      /claude plugin install rotta@rotta --scope user exited 1: it broke/,
    );
  });

  it("carries its skills in the plugin", async () => {
    assert.strictEqual((await claudeCode.installSkills(context(fakeClaude()))).status, "skipped");
  });

  it("removes the plugin and the marketplace, once", async () => {
    const claude = fakeClaude({ marketplace: github, plugin: { enabled: true, version: "1" } });
    assert.strictEqual((await claudeCode.remove(context(claude))).status, "changed");
    assert.include(claude.calls, "plugin uninstall rotta@rotta --scope user");
    assert.include(claude.calls, "plugin marketplace remove rotta");
    assert.isUndefined(claude.state.marketplace);
    assert.isUndefined(claude.state.plugin);
    assert.strictEqual((await claudeCode.remove(context(claude))).status, "unchanged");
  });
});

/** The launcher, run as Claude Code runs a plugin's server: in `cwd`, with PATH=/usr/bin:/bin. */
const runLauncher = (s: ScratchHome, cwd: string, env: Record<string, string> = {}) =>
  new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    const child = track(
      spawn(launcher, [], {
        cwd,
        env: { PATH: "/usr/bin:/bin", HOME: s.home, ...env },
        stdio: ["ignore", "pipe", "pipe"],
      }),
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    child.once("close", (code) => resolve({ code, stdout, stderr }));
  });

/** A stand-in CLI script that prints its arguments and directory as JSON. */
const echoCli = async (dir: string) => {
  const cli = join(dir, "echo.mjs");
  await writeFile(
    cli,
    "console.log(JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd() }));\n",
  );
  return cli;
};

describe("the Claude Code plugin's launcher", () => {
  it("names rotta setup as the fix before setup has run", async () => {
    const s = await scratchHome();
    const result = await runLauncher(s, s.home);
    assert.strictEqual(result.code, 1);
    assert.include(result.stderr, "rotta isn't set up on this machine");
    assert.include(result.stderr, "`rotta setup`");
  });

  it("starts the recorded CLI's relay for Claude Code in the session's directory", async () => {
    const s = await scratchHome();
    const cli = await echoCli(s.home);
    recordRelay({ node: process.execPath, cli }, s.env);
    const session = await s.directory("work", "dir with spaces");
    const result = await runLauncher(s, session, { XDG_CONFIG_HOME: s.env["XDG_CONFIG_HOME"]! });
    assert.strictEqual(result.code, 0, result.stderr);
    assert.deepStrictEqual(JSON.parse(result.stdout), {
      args: ["mcp", "--harness", "claude-code"],
      cwd: session,
    });
  });

  it("reads the config directory from XDG_CONFIG_HOME only when it's absolute", async () => {
    const s = await scratchHome();
    const cli = await echoCli(s.home);
    // Recorded under HOME's .config, as for an unset XDG_CONFIG_HOME.
    recordRelay({ node: process.execPath, cli }, { HOME: s.home });
    assert.strictEqual((await runLauncher(s, s.home)).code, 0);
    assert.strictEqual((await runLauncher(s, s.home, { XDG_CONFIG_HOME: "relative" })).code, 0);
    const elsewhere = await s.directory("elsewhere");
    const result = await runLauncher(s, s.home, { XDG_CONFIG_HOME: elsewhere });
    assert.strictEqual(result.code, 1);
    assert.include(result.stderr, join(elsewhere, "rotta", "relay"));
  });

  it("says which recorded path is gone", async () => {
    const s = await scratchHome();
    const cli = await echoCli(s.home);
    const node = join(s.home, "old-node");
    await writeFile(node, "#!/bin/sh\n");
    await chmod(node, 0o755);
    recordRelay({ node, cli }, { HOME: s.home });
    await rm(node);
    const noNode = await runLauncher(s, s.home);
    assert.strictEqual(noNode.code, 1);
    assert.include(noNode.stderr, `the Node that rotta setup recorded, ${node}, isn't there`);
    recordRelay({ node: process.execPath, cli }, { HOME: s.home });
    await rm(cli);
    const noCli = await runLauncher(s, s.home);
    assert.strictEqual(noCli.code, 1);
    assert.include(noCli.stderr, `the rotta CLI that rotta setup recorded, ${cli}, isn't there`);
    await writeFile(relayFile({ HOME: s.home }), "# nothing\n");
    assert.include((await runLauncher(s, s.home)).stderr, "doesn't name the Node and CLI");
  });

  it("runs the node and rotta on PATH when the recorded ones are gone", async () => {
    const s = await scratchHome();
    const cli = await echoCli(s.home);
    const node = join(s.home, "old-node");
    recordRelay({ node, cli }, { HOME: s.home });
    const path = `${dirname(process.execPath)}:/usr/bin:/bin`;
    const viaNode = await runLauncher(s, s.home, { PATH: path });
    assert.strictEqual(viaNode.code, 0, viaNode.stderr);
    assert.deepStrictEqual(JSON.parse(viaNode.stdout).args, ["mcp", "--harness", "claude-code"]);
    assert.include(viaNode.stderr, `${node}, isn't there any more; running`);
    const bin = await s.directory("bin");
    await writeFile(join(bin, "rotta"), '#!/bin/sh\necho "rotta $*"\n');
    await chmod(join(bin, "rotta"), 0o755);
    recordRelay({ node: process.execPath, cli: join(s.home, "gone.mjs") }, { HOME: s.home });
    const viaRotta = await runLauncher(s, s.home, { PATH: `${bin}:/usr/bin:/bin` });
    assert.strictEqual(viaRotta.code, 0, viaRotta.stderr);
    assert.strictEqual(viaRotta.stdout, "rotta mcp --harness claude-code\n");
  });

  it("answers as a server with no tools whose instructions name the fix before setup has run", async () => {
    const s = await scratchHome();
    const client = new Client({ name: "claude-code", version: "0" });
    const transport = new StdioClientTransport({
      command: launcher,
      cwd: s.home,
      env: { PATH: "/usr/bin:/bin", HOME: s.home },
      stderr: "pipe",
    });
    onCleanup(() => client.close());
    await client.connect(transport);
    const instructions = client.getInstructions() ?? "";
    assert.include(instructions, "rotta isn't set up on this machine");
    assert.include(instructions, "`rotta setup`");
    assert.deepStrictEqual((await client.listTools()).tools, []);
    await client.ping();
  });

  it("serves the relay's tools after setup, with the server down", async () => {
    const s = await scratchHome();
    // Port 9 (discard) on loopback: nothing listens, so the relay lists its own tools.
    const report = await runSetup({
      env: s.env,
      cwd: s.home,
      url: "http://127.0.0.1:9/mcp",
      paths: { node: process.execPath, cli: main },
      adapters: [],
      log: () => {},
    });
    assert.strictEqual(report.relay?.changed, true);
    assert.include(
      readFileSync(relayFile(s.env), "utf8"),
      `node=${process.execPath}\ncli=${main}\n`,
    );
    const session = await s.directory("plain");
    const client = new Client({ name: "claude-code", version: "0" });
    const transport = new StdioClientTransport({
      command: launcher,
      cwd: session,
      env: { PATH: "/usr/bin:/bin", HOME: s.home, XDG_CONFIG_HOME: s.env["XDG_CONFIG_HOME"]! },
      stderr: "pipe",
    });
    onCleanup(() => client.close());
    await client.connect(transport);
    const { tools } = await client.listTools();
    assert.include(
      tools.map((tool) => tool.name),
      "list",
    );
  });
});
