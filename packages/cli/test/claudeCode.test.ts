// The Claude Code integration: the `claude-code` adapter, against a fake
// `claude` that keeps its marketplaces and plugins in memory, and the
// plugin's launcher (harness/claude-code/scripts/relay), run as Claude Code
// runs it, with a bare PATH, in a scratch home (home.ts).
import { assert, describe, it } from "@effect/vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { Effect } from "effect";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { chmod, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { recordRelay, relayFile } from "../src/config.ts";
import type { AdapterContext, CommandResult, IntegrationSource } from "../src/harnesses/adapter.ts";
import { publishedRepository } from "../src/harnesses/adapter.ts";
import { claudeCode } from "../src/harnesses/claude-code.ts";
import { runSetup } from "../src/setup.ts";
import { scratchHome, type ScratchHome } from "./home.ts";
import { onCleanup, tempDir, track } from "./processes.ts";
import { withServices } from "./services.ts";

const scratch = Effect.promise(scratchHome);
const promise = <A>(run: () => Promise<A>) => Effect.promise(run);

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
  const answer = (program: string, args: ReadonlyArray<string>): CommandResult => {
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
  const run = (program: string, args: ReadonlyArray<string>) =>
    Effect.sync(() => answer(program, args));
  return { state, calls, run };
};

const context = (
  claude: ReturnType<typeof fakeClaude> | undefined,
  source: IntegrationSource = { kind: "published" },
): AdapterContext => ({
  env: {},
  source,
  relay: () => assert.fail("the plugin's launcher starts the relay"),
  which: (program) =>
    Effect.succeed(claude && program === "claude" ? "/fake/bin/claude" : undefined),
  run: claude?.run ?? (() => assert.fail("nothing to run")),
});

const github: FakeMarketplace = { name: "rotta", source: "github", repo: publishedRepository };

describe("the claude-code adapter", () => {
  it.live("finds Claude Code on PATH", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* claudeCode.detect(context(undefined)), {
        installed: false,
        reason: "no claude on PATH",
      });
      assert.deepStrictEqual(yield* claudeCode.detect(context(fakeClaude())), {
        installed: true,
        detail: "/fake/bin/claude",
      });
    }).pipe(withServices),
  );

  it.live(
    "installs the plugin from the GitHub marketplace, then only refreshes and updates it",
    () =>
      Effect.gen(function* () {
        const claude = fakeClaude();
        const first = yield* claudeCode.register(context(claude));
        assert.strictEqual(first.status, "changed");
        assert.include(first.detail, "installed rotta@rotta");
        assert.deepStrictEqual(claude.calls.splice(0), [
          "plugin marketplace list --json",
          `plugin marketplace add ${publishedRepository}`,
          "plugin list --json",
          "plugin install rotta@rotta --scope user",
        ]);
        const second = yield* claudeCode.register(context(claude));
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
      }).pipe(withServices),
  );

  it.live("reports an update", () =>
    Effect.gen(function* () {
      const claude = fakeClaude({
        marketplace: github,
        plugin: { enabled: true, version: "1" },
        updated: true,
      });
      const result = yield* claudeCode.register(context(claude));
      assert.strictEqual(result.status, "changed");
      assert.include(result.detail, "updated rotta@rotta from 1 to 2");
    }).pipe(withServices),
  );

  it.live("reads the installed plugin's version from claude plugin list", () =>
    Effect.gen(function* () {
      const read = claudeCode.installedVersion!;
      assert.isUndefined(yield* read(context(fakeClaude())));
      const found = yield* read(
        context(
          fakeClaude({ marketplace: github, plugin: { enabled: true, version: "2026.12.2" } }),
        ),
      );
      assert.strictEqual(found?.integration, "rotta@rotta");
      assert.strictEqual(found?.version, "2026.12.2");
      assert.include(found?.updateFix("2026.12.3"), "rotta@rotta 2026.12.3");
      assert.isUndefined(found?.disabled);
      const off = yield* read(
        context(
          fakeClaude({ marketplace: github, plugin: { enabled: false, version: "2026.12.2" } }),
        ),
      );
      assert.isTrue(off?.disabled);
      const failed = yield* Effect.flip(
        read(context(fakeClaude({ marketplace: github, plugin: { enabled: true, version: "" } }))),
      );
      assert.include(failed.message, "without a version");
    }).pipe(withServices),
  );

  it.live("enables a disabled plugin by installing it again", () =>
    Effect.gen(function* () {
      const claude = fakeClaude({ marketplace: github, plugin: { enabled: false, version: "1" } });
      const result = yield* claudeCode.register(context(claude));
      assert.strictEqual(result.status, "changed");
      assert.include(result.detail, "enabled rotta@rotta");
      assert.isTrue(claude.state.plugin?.enabled);
      // A disabled plugin that's behind is enabled and updated in one step.
      const behind = fakeClaude({
        marketplace: github,
        plugin: { enabled: false, version: "1" },
        updated: true,
      });
      const both = yield* claudeCode.register(context(behind));
      assert.include(both.detail, "enabled rotta@rotta");
      assert.include(both.detail, "updated rotta@rotta from 1 to 2");
      assert.isTrue(behind.calls.includes("plugin update rotta@rotta --scope user --json"));
    }).pipe(withServices),
  );

  it.live(
    "points the marketplace at a checkout, which loads in place, replacing the published one",
    () =>
      Effect.gen(function* () {
        const root = yield* promise(() => tempDir("rotta-checkout-"));
        const claude = fakeClaude({ marketplace: github, plugin: { enabled: true, version: "1" } });
        const source = { kind: "checkout", root } as const;
        const first = yield* claudeCode.register(context(claude, source));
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
        const second = yield* claudeCode.register(context(claude, source));
        assert.strictEqual(second.status, "unchanged");
        assert.notInclude(claude.calls, "plugin marketplace update rotta");
      }).pipe(withServices),
  );

  it.live("fails with Claude Code's output when a command fails", () =>
    Effect.gen(function* () {
      const claude = fakeClaude({ fail: "plugin install rotta@rotta --scope user" });
      const error = yield* Effect.flip(claudeCode.register(context(claude)));
      assert.match(
        error.message,
        /claude plugin install rotta@rotta --scope user exited 1: it broke/,
      );
    }).pipe(withServices),
  );

  it.live("carries its skills in the plugin", () =>
    Effect.gen(function* () {
      assert.strictEqual(
        (yield* claudeCode.installSkills(context(fakeClaude()))).status,
        "skipped",
      );
    }).pipe(withServices),
  );

  it.live("removes the plugin and the marketplace, once", () =>
    Effect.gen(function* () {
      const claude = fakeClaude({ marketplace: github, plugin: { enabled: true, version: "1" } });
      assert.strictEqual((yield* claudeCode.remove(context(claude))).status, "changed");
      assert.include(claude.calls, "plugin uninstall rotta@rotta --scope user");
      assert.include(claude.calls, "plugin marketplace remove rotta");
      assert.isUndefined(claude.state.marketplace);
      assert.isUndefined(claude.state.plugin);
      assert.strictEqual((yield* claudeCode.remove(context(claude))).status, "unchanged");
    }).pipe(withServices),
  );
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

/** The install routes the launcher's messages name, as the rotta package's launcher does. */
const installRoutes = [
  "curl -fsSL https://raw.githubusercontent.com/michaeldwan/rotta/main/install.sh | sh",
  "npm install -g rotta",
  "mise use -g github:michaeldwan/rotta",
  "https://github.com/michaeldwan/rotta/releases/latest",
];

describe("the Claude Code plugin's launcher", () => {
  it("names rotta setup as the fix, and the ways to install the CLI, before setup has run", async () => {
    const s = await scratchHome();
    const result = await runLauncher(s, s.home);
    assert.strictEqual(result.code, 1);
    assert.include(result.stderr, "rotta isn't set up on this machine");
    assert.include(result.stderr, "`rotta setup`");
    for (const route of installRoutes) assert.include(result.stderr, route);
  });

  it.live(
    "runs the recorded command and its arguments for Claude Code in the session's directory",
    () =>
      Effect.gen(function* () {
        const s = yield* scratch;
        const cli = yield* promise(() => echoCli(s.home));
        yield* recordRelay({ command: process.execPath, args: [cli, "two words"] }, s.env);
        const session = yield* promise(() => s.directory("work", "dir with spaces"));
        const env = { XDG_CONFIG_HOME: s.env["XDG_CONFIG_HOME"]! };
        const result = yield* promise(() => runLauncher(s, session, env));
        assert.strictEqual(result.code, 0, result.stderr);
        assert.deepStrictEqual(JSON.parse(result.stdout), {
          args: ["two words", "mcp", "--harness", "claude-code"],
          cwd: session,
        });
        // A command recorded alone, as the installed binary is.
        const binary = join(s.home, "rotta");
        yield* promise(() => writeFile(binary, '#!/bin/sh\necho "$# $*"\n'));
        yield* promise(() => chmod(binary, 0o755));
        yield* recordRelay({ command: binary }, s.env);
        const alone = yield* promise(() => runLauncher(s, session, env));
        assert.strictEqual(alone.code, 0, alone.stderr);
        assert.strictEqual(alone.stdout, "3 mcp --harness claude-code\n");
      }).pipe(withServices),
  );

  it.live("reads the config directory from XDG_CONFIG_HOME only when it's absolute", () =>
    Effect.gen(function* () {
      const s = yield* scratch;
      const cli = yield* promise(() => echoCli(s.home));
      // Recorded under HOME's .config, as for an unset XDG_CONFIG_HOME.
      yield* recordRelay({ command: process.execPath, args: [cli] }, { HOME: s.home });
      assert.strictEqual((yield* promise(() => runLauncher(s, s.home))).code, 0);
      assert.strictEqual(
        (yield* promise(() => runLauncher(s, s.home, { XDG_CONFIG_HOME: "relative" }))).code,
        0,
      );
      const elsewhere = yield* promise(() => s.directory("elsewhere"));
      const result = yield* promise(() => runLauncher(s, s.home, { XDG_CONFIG_HOME: elsewhere }));
      assert.strictEqual(result.code, 1);
      assert.include(result.stderr, join(elsewhere, "rotta", "relay"));
    }).pipe(withServices),
  );

  it.live("says when the recorded command or script is gone, with rotta setup as the fix", () =>
    Effect.gen(function* () {
      const s = yield* scratch;
      const command = join(s.home, "old-rotta");
      yield* promise(() => writeFile(command, "#!/bin/sh\n"));
      yield* promise(() => chmod(command, 0o755));
      yield* recordRelay({ command }, { HOME: s.home });
      yield* promise(() => rm(command));
      const gone = yield* promise(() => runLauncher(s, s.home));
      assert.strictEqual(gone.code, 1);
      assert.include(
        gone.stderr,
        `${command}, which rotta setup recorded to start the relay, isn't there`,
      );
      assert.include(gone.stderr, "`rotta setup`");
      // A checkout's script, recorded for Node, that's moved.
      const script = join(s.home, "checkout", "main.ts");
      yield* recordRelay({ command: process.execPath, args: [script] }, { HOME: s.home });
      const moved = yield* promise(() => runLauncher(s, s.home));
      assert.strictEqual(moved.code, 1);
      assert.include(
        moved.stderr,
        `${script}, which rotta setup recorded to start the relay, isn't there`,
      );
      assert.include(moved.stderr, "`rotta setup`");
    }).pipe(withServices),
  );

  it.live("refuses a relay file that names no command, or holds an older rotta's record", () =>
    Effect.gen(function* () {
      const s = yield* scratch;
      const file = yield* relayFile({ HOME: s.home });
      yield* recordRelay({ command: process.execPath }, { HOME: s.home });
      yield* promise(() => writeFile(file, "# nothing\n"));
      const none = yield* promise(() => runLauncher(s, s.home));
      assert.strictEqual(none.code, 1);
      assert.include(none.stderr, "doesn't name the command to run");
      assert.include(none.stderr, "`rotta setup`");
      // A command that isn't absolute, which `exec` would look for on PATH.
      yield* promise(() => writeFile(file, "command=rotta\n"));
      const relative = yield* promise(() => runLauncher(s, s.home));
      assert.strictEqual(relative.code, 1);
      assert.include(relative.stderr, "isn't an absolute path");
      // The record setup wrote before it recorded a command, which runs nothing even with a rotta on PATH.
      const bin = yield* promise(() => s.directory("bin"));
      yield* promise(() => writeFile(join(bin, "rotta"), '#!/bin/sh\necho "rotta $*"\n'));
      yield* promise(() => chmod(join(bin, "rotta"), 0o755));
      yield* promise(() => writeFile(file, `node=${process.execPath}\ncli=${main}\n`));
      const old = yield* promise(() => runLauncher(s, s.home, { PATH: `${bin}:/usr/bin:/bin` }));
      assert.strictEqual(old.code, 1);
      assert.strictEqual(old.stdout, "");
      assert.include(old.stderr, "the relay record of an older rotta CLI");
      assert.include(old.stderr, "`rotta setup`");
      for (const route of installRoutes) assert.include(old.stderr, route);
    }).pipe(withServices),
  );

  it.live("runs the rotta on PATH when the recorded command or script is gone", () =>
    Effect.gen(function* () {
      const s = yield* scratch;
      const bin = yield* promise(() => s.directory("bin"));
      yield* promise(() => writeFile(join(bin, "rotta"), '#!/bin/sh\necho "rotta $*"\n'));
      yield* promise(() => chmod(join(bin, "rotta"), 0o755));
      const command = join(s.home, "gone");
      const script = join(s.home, "checkout", "main.ts");
      for (const [relay, missing] of [
        [{ command, args: ["--old"] }, command],
        [{ command: process.execPath, args: [script] }, script],
      ] as const) {
        yield* recordRelay(relay, { HOME: s.home });
        const viaRotta = yield* promise(() =>
          runLauncher(s, s.home, { PATH: `${bin}:/usr/bin:/bin` }),
        );
        assert.strictEqual(viaRotta.code, 0, viaRotta.stderr);
        assert.strictEqual(viaRotta.stdout, "rotta mcp --harness claude-code\n");
        assert.include(
          viaRotta.stderr,
          `${missing}, which rotta setup recorded to start the relay`,
        );
        assert.include(viaRotta.stderr, `running ${join(bin, "rotta")} instead`);
      }
    }).pipe(withServices),
  );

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
    for (const route of installRoutes) assert.include(instructions, route);
    assert.deepStrictEqual((await client.listTools()).tools, []);
    await client.ping();
  });

  it.live("serves the relay's tools after setup, with the server down", () =>
    Effect.gen(function* () {
      const s = yield* scratch;
      // Port 9 (discard) on loopback: nothing listens, so the relay lists its own tools.
      const report = yield* runSetup({
        env: s.env,
        cwd: s.home,
        url: "http://127.0.0.1:9/mcp",
        cli: { kind: "script", runtime: process.execPath, script: main },
        adapters: [],
        log: () => {},
      });
      assert.strictEqual(report.relay?.changed, true);
      assert.include(
        readFileSync(yield* relayFile(s.env), "utf8"),
        `command=${process.execPath}\narg=${main}\n`,
      );
      const session = yield* promise(() => s.directory("plain"));
      const client = new Client({ name: "claude-code", version: "0" });
      const transport = new StdioClientTransport({
        command: launcher,
        cwd: session,
        env: { PATH: "/usr/bin:/bin", HOME: s.home, XDG_CONFIG_HOME: s.env["XDG_CONFIG_HOME"]! },
        stderr: "pipe",
      });
      onCleanup(() => client.close());
      yield* promise(() => client.connect(transport));
      const { tools } = yield* promise(() => client.listTools());
      assert.include(
        tools.map((tool) => tool.name),
        "list",
      );
    }).pipe(withServices),
  );
});
