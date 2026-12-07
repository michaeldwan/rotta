// `rotta uninstall`: the harnesses it takes rotta out of, the files it
// removes from the machine, and the CLI it leaves for a package manager.
// Every case runs in a scratch home (home.ts), with fake adapters, so
// nothing reads or changes a real harness.
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { existsSync, lstatSync } from "node:fs";
import { mkdir, readdir, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { relayFile } from "../src/config.ts";
import {
  type AdapterContext,
  HarnessError,
  type HarnessAdapter,
  type StepResult,
} from "../src/harnesses/adapter.ts";
import { installedBinary, type RunningCli, runSetup, SetupError } from "../src/setup.ts";
import { cliLeft, runUninstall, type UninstallOptions } from "../src/uninstall.ts";
import { scratchHome, type ScratchHome } from "./home.ts";
import { runCli, tempDir } from "./processes.ts";
import { withServices } from "./services.ts";

const main = fileURLToPath(new URL("../src/main.ts", import.meta.url));

const scratch = Effect.promise(scratchHome);
const promise = <A>(run: () => Promise<A>) => Effect.promise(run);

/** A fake adapter that records the steps run and the skills directory each was given. */
const fakeAdapter = (
  name: string,
  options: {
    readonly installed?: boolean;
    readonly onlyWhenNamed?: boolean;
    readonly result?: StepResult;
    readonly fails?: string;
  } = {},
) => {
  const calls: Array<{ readonly step: string; readonly skillsDir: string | undefined }> = [];
  const step = (stepName: string) => (context: AdapterContext) =>
    Effect.suspend(() => {
      calls.push({ step: stepName, skillsDir: context.skillsDir });
      if (options.fails !== undefined && stepName === "remove") {
        return Effect.fail(new HarnessError({ message: options.fails }));
      }
      return Effect.succeed<StepResult>(
        options.result ?? { status: "changed", detail: `${stepName} done` },
      );
    });
  const adapter: HarnessAdapter = {
    name,
    title: `The ${name} harness`,
    ...(options.onlyWhenNamed ? { onlyWhenNamed: true } : {}),
    detect: () =>
      Effect.succeed(
        options.installed === false
          ? { installed: false, reason: `no ${name} on PATH` }
          : { installed: true, detail: `/fake/bin/${name}` },
      ),
    register: step("register"),
    installSkills: step("skills"),
    remove: step("remove"),
  };
  return { adapter, calls };
};

/** The CLI from source, run by this Node. */
const fromSource: RunningCli = { kind: "script", runtime: process.execPath, script: main };

const uninstall = (s: ScratchHome, options: Partial<UninstallOptions> = {}) =>
  runUninstall({ env: s.env, cli: fromSource, log: () => {}, ...options });

/** A stand-in for a compiled binary somewhere a package manager would put it. */
const binaryAt = (...segments: ReadonlyArray<string>) =>
  promise(async () => {
    const path = join(await tempDir("rotta-binary-"), ...segments);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, "a binary");
    return { kind: "binary", path } as const;
  });

/** A scratch home set up from the binary `cli`, signed in, with install.sh's link. */
const setUp = (s: ScratchHome, cli: RunningCli, adapters: ReadonlyArray<HarnessAdapter>) =>
  Effect.gen(function* () {
    const report = yield* runSetup({
      env: s.env,
      cwd: s.home,
      cli,
      url: "http://127.0.0.1:8787",
      adapters,
      log: () => {},
    });
    assert.isTrue(report.ok);
    const fixed = yield* installedBinary(s.env);
    const link = join(s.home, ".local", "bin", "rotta");
    yield* promise(async () => {
      await writeFile(s.credentialsFile, '{"version":1,"servers":{}}');
      await mkdir(dirname(link), { recursive: true });
      await symlink(fixed, link);
    });
    return { fixed, link, relay: yield* relayFile(s.env) };
  });

/** Whether anything, a dangling link included, is at `path`. */
const present = (path: string) => lstatSync(path, { throwIfNoEntry: false }) !== undefined;

describe("rotta uninstall", () => {
  it.live(
    "with no harness named, removes every installed harness's integration, the config, sign-ins, binary and link",
    () =>
      Effect.gen(function* () {
        const s = yield* scratch;
        const one = fakeAdapter("one");
        const absent = fakeAdapter("absent", { installed: false });
        const other = fakeAdapter("other", { onlyWhenNamed: true });
        const adapters = [one.adapter, absent.adapter, other.adapter];
        const cli = yield* binaryAt("rotta-darwin-arm64");
        const { fixed, link, relay } = yield* setUp(s, cli, [one.adapter]);
        one.calls.length = 0;
        // Run from the copy setup made, as after install.sh.
        const report = yield* uninstall(s, { adapters, cli: { kind: "binary", path: fixed } });
        assert.isTrue(report.ok);
        assert.strictEqual(report.scope, "machine");
        assert.deepStrictEqual(
          one.calls.map((call) => call.step),
          ["remove"],
        );
        // A harness that isn't installed is passed over, and one set up only when named isn't run.
        assert.deepStrictEqual(
          report.harnesses.map((harness) => [harness.name, Object.keys(harness.steps ?? {})]),
          [
            ["one", ["remove"]],
            ["absent", []],
          ],
        );
        assert.deepStrictEqual(other.calls, []);
        assert.deepStrictEqual(report.removed, [
          { what: "sign-ins", path: s.credentialsFile },
          { what: "config", path: s.configFile },
          { what: "relay", path: relay },
          { what: "binary", path: fixed },
          { what: "link", path: link },
        ]);
        for (const path of [s.credentialsFile, s.configFile, relay, fixed, link]) {
          assert.isFalse(present(path), path);
        }
        // The directories they leave empty go too; the link's, which isn't rotta's, stays.
        assert.isFalse(existsSync(dirname(s.configFile)));
        assert.isFalse(existsSync(dirname(dirname(fixed))));
        assert.isTrue(existsSync(dirname(link)));
        assert.strictEqual(report.cli_left, undefined);
        // The binary a setup was run from, somewhere else, is untouched.
        assert.isTrue(existsSync(cli.path));

        const again = yield* uninstall(s, { adapters: [one.adapter] });
        assert.isTrue(again.ok);
        assert.deepStrictEqual(again.removed, []);
      }).pipe(withServices),
  );

  it.live("leaves the CLI a package manager installed, with the command that removes it", () =>
    Effect.gen(function* () {
      const s = yield* scratch;
      const cli = yield* binaryAt(
        "lib",
        "node_modules",
        "rotta",
        "node_modules",
        "@michaeldwan",
        "rotta-darwin-arm64",
        "bin",
        "rotta",
      );
      const { fixed } = yield* setUp(s, cli, []);
      const report = yield* uninstall(s, { adapters: [], cli });
      assert.isTrue(report.ok);
      assert.isFalse(existsSync(fixed));
      assert.isTrue(existsSync(cli.path));
      assert.deepStrictEqual(report.cli_left, {
        path: cli.path,
        installed_by: "npm",
        command: "npm uninstall -g rotta",
      });
    }).pipe(withServices),
  );

  it("picks the command by where the CLI is", () => {
    assert.deepStrictEqual(
      cliLeft(
        "/Users/a/Library/pnpm/global/5/.pnpm/@michaeldwan+rotta-darwin-arm64@2026.12.6/node_modules/@michaeldwan/rotta-darwin-arm64/bin/rotta",
      ).command,
      "pnpm remove -g rotta",
    );
    assert.deepStrictEqual(
      cliLeft("/home/a/.local/share/mise/installs/github-michaeldwan-rotta/2026.12.6/rotta"),
      {
        path: "/home/a/.local/share/mise/installs/github-michaeldwan-rotta/2026.12.6/rotta",
        installed_by: "mise",
        command: "mise unuse -g github:michaeldwan/rotta",
      },
    );
    assert.deepStrictEqual(cliLeft("/home/a/my tools/rotta"), {
      path: "/home/a/my tools/rotta",
      command: "rm '/home/a/my tools/rotta'",
    });
  });

  it.live("leaves a ~/.local/bin/rotta that isn't a link to the binary", () =>
    Effect.gen(function* () {
      const s = yield* scratch;
      const link = join(s.home, ".local", "bin", "rotta");
      yield* promise(async () => {
        await mkdir(dirname(link), { recursive: true });
        await symlink(join(s.home, "elsewhere", "rotta"), link);
      });
      const report = yield* uninstall(s, { adapters: [] });
      assert.deepStrictEqual(report.removed, []);
      assert.isTrue(present(link));
    }).pipe(withServices),
  );

  it.live("removes a config file it can't read, and keeps what else is in the directory", () =>
    Effect.gen(function* () {
      const s = yield* scratch;
      yield* promise(async () => {
        await s.writeConfig("{not json");
        await writeFile(join(dirname(s.configFile), "notes.txt"), "mine\n");
      });
      const report = yield* uninstall(s, { adapters: [] });
      assert.deepStrictEqual(report.removed, [{ what: "config", path: s.configFile }]);
      assert.deepStrictEqual(yield* promise(() => readdir(dirname(s.configFile))), ["notes.txt"]);
    }).pipe(withServices),
  );

  it.live("with harnesses named, removes only their integrations and keeps the files", () =>
    Effect.gen(function* () {
      const s = yield* scratch;
      const one = fakeAdapter("one");
      const two = fakeAdapter("two");
      const adapters = [one.adapter, two.adapter];
      const cli = yield* binaryAt("rotta-darwin-arm64");
      const { fixed, link, relay } = yield* setUp(s, cli, adapters);
      two.calls.length = 0;
      const report = yield* uninstall(s, { adapters, harnesses: ["two"] });
      assert.isTrue(report.ok);
      assert.strictEqual(report.scope, "agents");
      assert.strictEqual(report.removed, undefined);
      assert.strictEqual(report.cli_left, undefined);
      assert.deepStrictEqual(
        report.harnesses.map((harness) => harness.name),
        ["two"],
      );
      assert.deepStrictEqual(
        two.calls.map((call) => call.step),
        ["remove"],
      );
      assert.notInclude(
        one.calls.map((call) => call.step),
        "remove",
      );
      for (const path of [s.credentialsFile, s.configFile, relay, fixed, link]) {
        assert.isTrue(present(path), path);
      }
    }).pipe(withServices),
  );

  it.live("fails for a named harness that isn't installed, and refuses an unknown one", () =>
    Effect.gen(function* () {
      const s = yield* scratch;
      const absent = fakeAdapter("absent", { installed: false });
      const report = yield* uninstall(s, { adapters: [absent.adapter], harnesses: ["absent"] });
      assert.isFalse(report.ok);
      assert.strictEqual(report.note, "none of the named harnesses is installed");
      const error = yield* Effect.flip(
        uninstall(s, { adapters: [absent.adapter], harnesses: ["nope"] }),
      );
      assert.instanceOf(error, SetupError);
      assert.include(error.message, 'no harness named "nope"');
    }).pipe(withServices),
  );

  it.live("keeps the files when a harness's removal fails, so it can run again", () =>
    Effect.gen(function* () {
      const s = yield* scratch;
      const stuck = fakeAdapter("stuck", { fails: "the harness refused" });
      const fine = fakeAdapter("fine");
      yield* promise(() => s.writeConfig({ url: "http://127.0.0.1:8787/mcp" }));
      const report = yield* uninstall(s, { adapters: [stuck.adapter, fine.adapter] });
      assert.isFalse(report.ok);
      assert.deepStrictEqual(report.harnesses[0]?.steps?.["remove"], {
        status: "failed",
        detail: "the harness refused",
      });
      // The harnesses after it are still removed.
      assert.strictEqual(report.harnesses[1]?.steps?.["remove"]?.status, "changed");
      assert.strictEqual(report.removed, undefined);
      assert.include(report.note ?? "", "The stuck harness");
      assert.isTrue(existsSync(s.configFile));
    }).pipe(withServices),
  );

  it.live("with --skills-dir, runs the adapter set up only when named, with the directory", () =>
    Effect.gen(function* () {
      const s = yield* scratch;
      const one = fakeAdapter("one");
      const other = fakeAdapter("other", { onlyWhenNamed: true });
      const adapters = [one.adapter, other.adapter];
      yield* promise(() => s.writeConfig({ url: "http://127.0.0.1:8787/mcp" }));
      const named = yield* uninstall(s, { adapters, harnesses: ["one"], skillsDir: "/skills" });
      assert.deepStrictEqual(
        named.harnesses.map((harness) => harness.name),
        ["one", "other"],
      );
      assert.deepStrictEqual(other.calls, [{ step: "remove", skillsDir: "/skills" }]);
      assert.isTrue(existsSync(s.configFile));
      // Alone, it removes the skills only: no other harness, and the files stay.
      const alone = yield* uninstall(s, { adapters, skillsDir: "/skills" });
      assert.strictEqual(alone.scope, "agents");
      assert.deepStrictEqual(
        alone.harnesses.map((harness) => harness.name),
        ["other"],
      );
      assert.strictEqual(other.calls.length, 2);
      assert.strictEqual(one.calls.length, 1);
      assert.isTrue(existsSync(s.configFile));
    }).pipe(withServices),
  );
});

describe("rotta uninstall, as a process", () => {
  it("prints what it removed as text or JSON, and exits 1 when a named agent isn't installed", async () => {
    const s = await scratchHome();
    // A PATH with no harness program on it, so none is found or run.
    const env = { ...s.env, PATH: await s.directory("bin") };
    await s.writeConfig({ url: "http://127.0.0.1:8787/mcp" });
    const text = await runCli(["uninstall", "--no-json"], { cwd: s.home, env });
    assert.strictEqual(text.code, 0, text.stderr);
    // No agent is installed here, so it doesn't claim to have taken rotta out of one.
    assert.notInclude(text.stdout, "Took rotta out");
    assert.include(text.stdout, `the config file`);
    assert.include(text.stdout, s.configFile);
    assert.isFalse(existsSync(s.configFile));

    const json = await runCli(["--json", "uninstall"], { cwd: s.home, env });
    assert.strictEqual(json.code, 0, json.stderr);
    const report = JSON.parse(json.stdout);
    assert.strictEqual(report.scope, "machine");
    assert.deepStrictEqual(report.removed, []);
    assert.isTrue(report.ok);

    const named = await runCli(["--json", "uninstall", "codex"], { cwd: s.home, env });
    assert.strictEqual(named.code, 1);
    assert.isFalse(JSON.parse(named.stdout).ok);
  });

  it("no longer takes --remove on setup", async () => {
    const s = await scratchHome();
    const result = await runCli(["setup", "--remove", "codex"], { cwd: s.home, env: s.env });
    assert.strictEqual(result.code, 1);
    assert.include(result.stderr, "Unrecognized flag: --remove");
    assert.isFalse(existsSync(s.configFile));
  });
});
