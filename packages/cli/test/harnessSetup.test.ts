// `rotta setup`: the URL, sign-in and relay command it records, the binary it
// copies into place, how it picks and reports harnesses through their
// adapters, and the generic adapter.
// Every case runs in a scratch home (home.ts), with fake adapters or no
// harness program on PATH, so nothing reads or changes a real harness.
import {
  closeSync,
  existsSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import { chmod, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { assert, describe, it } from "vitest";
import { Effect } from "effect";
import { readConfig, relayFile as relayFileEffect } from "../src/config.ts";
import { storedSignIn } from "../src/credentials.ts";
import type { AdapterContext, HarnessAdapter, StepResult } from "../src/harnesses/adapter.ts";
import { generic } from "../src/harnesses/generic.ts";
import { identify } from "../src/identify.ts";
import {
  installedBinary,
  lastingPath,
  type RunningCli,
  runningCli,
  runSetup,
  SetupError,
  type SetupOptions,
} from "../src/setup.ts";
import type { SignedIn } from "../src/signIn.ts";
import { readSkills } from "../src/skills.ts";
import { scratchHome, type ScratchHome } from "./home.ts";
import { runCli, tempDir } from "./processes.ts";
import { runEffect, withServices } from "./services.ts";

const relayFile = (env: NodeJS.ProcessEnv) => Effect.runSync(withServices(relayFileEffect(env)));

const checkout = fileURLToPath(new URL("../../../", import.meta.url));
const main = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const piSkills = readSkills(join(checkout, "harness", "pi", "skills"));

const readJson = async (file: string): Promise<unknown> => JSON.parse(await readFile(file, "utf8"));

/** A fake adapter that records each call's context and returns `results`. */
const fakeAdapter = (
  name: string,
  options: {
    readonly installed?: boolean;
    readonly onlyWhenNamed?: boolean;
    readonly results?: Partial<Record<"register" | "skills" | "remove", StepResult>>;
    readonly throws?: string;
  } = {},
) => {
  const calls: Array<{ readonly step: string; readonly context: AdapterContext }> = [];
  const step =
    (stepName: "register" | "skills" | "remove") =>
    async (context: AdapterContext): Promise<StepResult> => {
      calls.push({ step: stepName, context });
      if (options.throws !== undefined && stepName === "register") throw new Error(options.throws);
      return options.results?.[stepName] ?? { status: "changed", detail: `${stepName} done` };
    };
  const adapter: HarnessAdapter = {
    name,
    title: `The ${name} harness`,
    ...(options.onlyWhenNamed ? { onlyWhenNamed: true } : {}),
    detect: () =>
      options.installed === false
        ? { installed: false, reason: `no ${name} on PATH` }
        : { installed: true, detail: `/fake/bin/${name}` },
    register: step("register"),
    installSkills: step("skills"),
    remove: step("remove"),
  };
  return { adapter, calls };
};

/** The CLI from source, run by this Node. */
const fromSource: RunningCli = { kind: "script", runtime: process.execPath, script: main };

/** runSetup in a scratch home, recording the CLI from source. */
const setup = (s: ScratchHome, options: Partial<SetupOptions> = {}) =>
  runSetup({
    env: s.env,
    cwd: s.home,
    cli: fromSource,
    signIn: () => Promise.reject(new Error("no sign-in in this test")),
    log: () => {},
    ...options,
  });

const signedIn = (server: string): SignedIn => ({
  tokens: { access_token: "a1", token_type: "Bearer", expires_in: 300, refresh_token: "r1" },
  clientId: "rotta-cli",
  issuer: "https://signin.example",
  metadata: {
    issuer: "https://signin.example",
    authorization_endpoint: "https://signin.example/authorize",
    response_types_supported: ["code"],
  } as SignedIn["metadata"],
  resource: `${server}/`,
});

describe("rotta setup", () => {
  it("saves the URL and the relay's command, keeping the rest of the config file, and changes nothing the second time", async () => {
    const s = await scratchHome();
    await s.writeConfig({ hooks: { after_run: "review" }, later: { kept: true } });
    const first = await setup(s, { url: "http://127.0.0.1:8787", adapters: [] });
    assert.deepStrictEqual(first.url, { value: "http://127.0.0.1:8787/mcp", changed: true });
    assert.deepStrictEqual(first.sign_in, {
      status: "not_needed",
      server: "http://127.0.0.1:8787",
    });
    assert.deepStrictEqual(first.relay, {
      command: process.execPath,
      args: [main],
      changed: true,
    });
    assert.strictEqual(first.ok, true);
    assert.deepStrictEqual(await readJson(s.configFile), {
      hooks: { after_run: "review" },
      later: { kept: true },
      url: "http://127.0.0.1:8787/mcp",
      relay: { command: process.execPath, args: [main] },
    });
    assert.strictEqual(
      await readFile(relayFile(s.env), "utf8"),
      "# Written by `rotta setup`, which also records this in config.json's relay. A harness\n" +
        "# launcher runs the command, then each arg in order, then `mcp --harness <name>`.\n" +
        "# Run `rotta setup` again to change it.\n" +
        `command=${process.execPath}\narg=${main}\n`,
    );
    const second = await setup(s, { adapters: [] });
    assert.deepStrictEqual(second.url, { value: "http://127.0.0.1:8787/mcp", changed: false });
    assert.strictEqual(second.relay?.changed, false);
  });

  it("refuses to start without a URL, an unknown harness, or a directory that isn't a checkout, changing nothing", async () => {
    const s = await scratchHome();
    const { adapter } = fakeAdapter("one");
    // Each refusal is caught as it's made, since the others settle while one is awaited.
    const refused = (setup: Promise<unknown>) =>
      setup.then(
        () => undefined,
        (error: unknown) => error,
      );
    const refusals = [
      refused(setup(s, { adapters: [adapter] })),
      refused(setup(s, { url: "http://127.0.0.1:8787", adapters: [adapter], harnesses: ["nope"] })),
      refused(setup(s, { url: "http://127.0.0.1:8787", adapters: [adapter], from: s.home })),
      refused(setup(s, { url: "ftp://example.com", adapters: [adapter] })),
    ];
    for (const refusal of refusals) assert.instanceOf(await refusal, SetupError);
    assert.isFalse(existsSync(s.configFile));
  });

  it("sets up every installed harness it may choose, reports the rest, and passes each the relay command", async () => {
    const s = await scratchHome();
    const one = fakeAdapter("one");
    const absent = fakeAdapter("absent", { installed: false });
    const named = fakeAdapter("named", { onlyWhenNamed: true });
    const report = await setup(s, {
      url: "http://127.0.0.1:8787/mcp",
      adapters: [one.adapter, absent.adapter, named.adapter],
    });
    assert.deepStrictEqual(
      report.harnesses.map(({ name, detected, steps }) => ({
        name,
        installed: detected.installed,
        steps,
      })),
      [
        {
          name: "one",
          installed: true,
          steps: {
            register: { status: "changed", detail: "register done" },
            skills: { status: "changed", detail: "skills done" },
          },
        },
        { name: "absent", installed: false, steps: undefined },
      ],
    );
    assert.deepStrictEqual(
      one.calls.map((call) => call.step),
      ["register", "skills"],
    );
    assert.deepStrictEqual(absent.calls, []);
    assert.deepStrictEqual(named.calls, []);
    const { context } = one.calls[0]!;
    assert.deepStrictEqual(context.source, { kind: "published" });
    assert.deepStrictEqual(context.relay("one"), {
      command: process.execPath,
      args: [main, "mcp", "--harness", "one"],
      env: { XDG_CONFIG_HOME: s.env["XDG_CONFIG_HOME"]! },
    });
  });

  it("sets up only the named harnesses, from a checkout when given one", async () => {
    const s = await scratchHome();
    const one = fakeAdapter("one");
    const two = fakeAdapter("two", { onlyWhenNamed: true });
    const report = await setup(s, {
      url: "http://127.0.0.1:8787/mcp",
      adapters: [one.adapter, two.adapter],
      harnesses: ["two"],
      from: join(checkout, "packages", ".."),
      skillsDir: "/some/skills",
    });
    assert.deepStrictEqual(
      report.harnesses.map((harness) => harness.name),
      ["two"],
    );
    assert.deepStrictEqual(one.calls, []);
    const { context } = two.calls[0]!;
    const source = { kind: "checkout" as const, root: realpathSync(checkout) };
    assert.deepStrictEqual(context.source, source);
    assert.deepStrictEqual(report.source, source);
    assert.strictEqual(context.skillsDir, "/some/skills");
  });

  it("fails when a named harness isn't installed", async () => {
    const s = await scratchHome();
    const absent = fakeAdapter("absent", { installed: false });
    const report = await setup(s, {
      url: "http://127.0.0.1:8787/mcp",
      adapters: [absent.adapter],
      harnesses: ["absent"],
    });
    assert.strictEqual(report.ok, false);
    assert.deepStrictEqual(report.harnesses[0]?.detected, {
      installed: false,
      reason: "no absent on PATH",
    });
  });

  it("reports a failing step and carries on with the next harness", async () => {
    const s = await scratchHome();
    const broken = fakeAdapter("broken", { throws: "the harness refused" });
    const fine = fakeAdapter("fine", {
      results: { register: { status: "unchanged", detail: "already registered" } },
    });
    const report = await setup(s, {
      url: "http://127.0.0.1:8787/mcp",
      adapters: [broken.adapter, fine.adapter],
    });
    assert.strictEqual(report.ok, false);
    assert.deepStrictEqual(report.harnesses[0]?.steps?.["register"], {
      status: "failed",
      detail: "the harness refused",
    });
    assert.deepStrictEqual(report.harnesses[1]?.steps?.["register"], {
      status: "unchanged",
      detail: "already registered",
    });
  });

  it("removes only the registrations with --remove, leaving the config file alone", async () => {
    const s = await scratchHome();
    const one = fakeAdapter("one");
    const report = await setup(s, { adapters: [one.adapter], remove: true });
    assert.deepStrictEqual(
      one.calls.map((call) => call.step),
      ["remove"],
    );
    assert.strictEqual(report.url, undefined);
    assert.strictEqual(report.relay, undefined);
    assert.isFalse(existsSync(s.configFile));
    // An invalid config file doesn't stand in the way of removing.
    await s.writeConfig("{not json");
    const again = await setup(s, { adapters: [one.adapter], remove: true });
    assert.isTrue(again.ok);
  });

  it("signs in to a server that needs it, once", async () => {
    const s = await scratchHome();
    const server = "https://rotta.example";
    let signIns = 0;
    const signIn = async (origin: string) => {
      signIns++;
      assert.strictEqual(origin, server);
      return signedIn(server);
    };
    const first = await setup(s, { url: `${server}/mcp`, adapters: [], signIn });
    assert.deepStrictEqual(first.sign_in, { status: "new", server });
    assert.strictEqual((await runEffect(storedSignIn(server, s.env)))?.access_token, "a1");
    // The server accepts the stored token.
    const accepts = (async (_input: string | URL | Request, init?: RequestInit) =>
      Response.json({
        jsonrpc: "2.0",
        id: (JSON.parse(String(init?.body)) as { id: number }).id,
        result: { instructions: "" },
      })) as typeof fetch;
    const second = await setup(s, { adapters: [], signIn, fetchFn: accepts });
    assert.deepStrictEqual(second.sign_in, { status: "signed_in", server });
    assert.strictEqual(signIns, 1);
    // A token the server refuses, with no way to renew it, means signing in again.
    const refuses = (async () => new Response(null, { status: 401 })) as typeof fetch;
    const third = await setup(s, { adapters: [], signIn, fetchFn: refuses });
    assert.deepStrictEqual(third.sign_in, { status: "new", server });
    assert.strictEqual(signIns, 2);
  });

  it("reports a failed sign-in and still sets up the harnesses", async () => {
    const s = await scratchHome();
    const one = fakeAdapter("one");
    const report = await setup(s, { url: "https://rotta.example/mcp", adapters: [one.adapter] });
    assert.strictEqual(report.ok, false);
    assert.strictEqual(report.sign_in?.status, "failed");
    assert.include(report.sign_in?.status === "failed" ? report.sign_in.fix : "", "rotta login");
    assert.strictEqual(one.calls.length, 2);
  });

  it("records the script a symlink names", async () => {
    const dir = await tempDir("rotta-paths-");
    await mkdir(join(dir, "pkg"), { recursive: true });
    const script = join(dir, "pkg", "main.js");
    await writeFile(script, "");
    await mkdir(join(dir, "bin"));
    await symlink(script, join(dir, "bin", "rotta"));
    const cli = runningCli(import.meta.url, join(dir, "bin", "rotta"));
    assert.strictEqual(cli.kind === "script" ? cli.script : undefined, script);
    assert.strictEqual(
      cli.kind === "script" ? realpathSync(cli.runtime) : undefined,
      realpathSync(process.execPath),
    );
  });

  it("replaces the record an earlier rotta wrote, reading the URL beside it", async () => {
    const s = await scratchHome();
    const earlier = { node: process.execPath, cli: main };
    await s.writeConfig({ url: "http://127.0.0.1:8787/mcp", relay: earlier });
    // It doesn't stop this CLI reading the rest of the file.
    assert.isUndefined((await runEffect(readConfig(s.configFile))).error);
    assert.strictEqual(
      (await runEffect(identify({ cwd: s.home, env: s.env, processes: Effect.succeed(undefined) })))
        .url.value,
      "http://127.0.0.1:8787/mcp",
    );
    const report = await setup(s, { adapters: [] });
    assert.strictEqual(report.ok, true);
    assert.deepStrictEqual(report.url, { value: "http://127.0.0.1:8787/mcp", changed: false });
    assert.strictEqual(report.relay?.changed, true);
    assert.deepStrictEqual(await readJson(s.configFile), {
      url: "http://127.0.0.1:8787/mcp",
      relay: { command: process.execPath, args: [main] },
    });
    // Anything else wrong with the file still stops it, changing nothing.
    await s.writeConfig({ url: 7, relay: earlier });
    const error = await setup(s, { adapters: [] }).then(
      () => undefined,
      (error: unknown) => error as Error,
    );
    assert.instanceOf(error, SetupError);
    assert.match(error?.message ?? "", /`url` isn't a string/);
    assert.deepStrictEqual(await readJson(s.configFile), { url: 7, relay: earlier });
  });

  it("keeps an earlier rotta's record when it stops before recording the relay", async () => {
    const s = await scratchHome();
    const earlier = { node: process.execPath, cli: main };
    // No URL anywhere: setup needs --url.
    await s.writeConfig({ relay: earlier });
    const error = await setup(s, { adapters: [] }).then(
      () => undefined,
      (error: unknown) => error as Error,
    );
    assert.instanceOf(error, SetupError);
    assert.match(error?.message ?? "", /--url/);
    assert.deepStrictEqual(await readJson(s.configFile), { relay: earlier });
  });

  it("sets up named harnesses over an earlier rotta's record only by setting up all of them", async () => {
    const s = await scratchHome();
    const earlier = { node: process.execPath, cli: main };
    await s.writeConfig({ url: "http://127.0.0.1:8787/mcp", relay: earlier });
    const one = fakeAdapter("one");
    const error = await setup(s, { adapters: [one.adapter], harnesses: ["one"] }).then(
      () => undefined,
      (error: unknown) => error as Error,
    );
    assert.instanceOf(error, SetupError);
    assert.match(error?.message ?? "", /without naming harnesses/);
    assert.lengthOf(one.calls, 0);
    assert.deepStrictEqual(await readJson(s.configFile), {
      url: "http://127.0.0.1:8787/mcp",
      relay: earlier,
    });
    // Once every harness is set up with this CLI's record, one can be named.
    assert.isTrue((await setup(s, { adapters: [one.adapter] })).ok);
    assert.isTrue((await setup(s, { adapters: [one.adapter], harnesses: ["one"] })).ok);
  });
});

describe("rotta setup, run from the compiled binary", () => {
  /** A stand-in for a compiled binary: a file holding `bytes`. */
  const binary = async (bytes: string) => {
    const dir = await tempDir("rotta-binary-");
    const path = join(dir, "rotta-darwin-arm64");
    await writeFile(path, bytes);
    return { kind: "binary", path } as const;
  };

  /** What an open file descriptor reads from the start, up to `length` bytes. */
  const readFd = (fd: number, length: number) => {
    const buffer = Buffer.alloc(length);
    return buffer.subarray(0, readSync(fd, buffer, 0, length, 0)).toString();
  };

  it("copies itself to the fixed path and records it, then changes nothing the second time", async () => {
    const s = await scratchHome();
    const cli = await binary("binary one");
    const fixed = join(s.env["XDG_DATA_HOME"]!, "rotta", "bin", "rotta");
    assert.strictEqual(installedBinary(s.env), fixed);
    const one = fakeAdapter("one");
    const first = await setup(s, { url: "http://127.0.0.1:8787", adapters: [one.adapter], cli });
    assert.deepStrictEqual(first.relay, { command: fixed, changed: true, copied_from: cli.path });
    assert.strictEqual(await readFile(fixed, "utf8"), "binary one");
    assert.strictEqual(statSync(fixed).mode & 0o777, 0o755);
    assert.deepStrictEqual(await readJson(s.configFile), {
      url: "http://127.0.0.1:8787/mcp",
      relay: { command: fixed },
    });
    assert.isTrue((await readFile(relayFile(s.env), "utf8")).endsWith(`\ncommand=${fixed}\n`));
    assert.deepStrictEqual(one.calls[0]!.context.relay("one"), {
      command: fixed,
      args: ["mcp", "--harness", "one"],
      env: { XDG_CONFIG_HOME: s.env["XDG_CONFIG_HOME"]! },
    });
    const second = await setup(s, { adapters: [], cli });
    assert.deepStrictEqual(second.relay, { command: fixed, changed: false });
    // Run from the fixed path itself, it has nothing to copy.
    const installed = await setup(s, { adapters: [], cli: { kind: "binary", path: fixed } });
    assert.deepStrictEqual(installed.relay, { command: fixed, changed: false });
  });

  it("replaces an older copy by renaming a new one over it, leaving the old file to whoever has it open", async () => {
    const s = await scratchHome();
    await setup(s, { url: "http://127.0.0.1:8787", adapters: [], cli: await binary("old copy") });
    const fixed = installedBinary(s.env);
    const before = statSync(fixed).ino;
    const running = openSync(fixed, "r");
    try {
      const cli = await binary("new copy");
      const report = await setup(s, { adapters: [], cli });
      assert.deepStrictEqual(report.relay, {
        command: fixed,
        changed: true,
        copied_from: cli.path,
      });
      assert.strictEqual(await readFile(fixed, "utf8"), "new copy");
      assert.notStrictEqual(statSync(fixed).ino, before);
      assert.strictEqual(readFd(running, 64), "old copy");
    } finally {
      closeSync(running);
    }
  });

  it("replaces a link at the fixed path with a copy", async () => {
    const s = await scratchHome();
    const cli = await binary("linked binary");
    const fixed = installedBinary(s.env);
    await mkdir(dirname(fixed), { recursive: true });
    await symlink(cli.path, fixed);
    const report = await setup(s, { url: "http://127.0.0.1:8787", adapters: [], cli });
    assert.deepStrictEqual(report.relay, { command: fixed, changed: true, copied_from: cli.path });
    assert.isFalse(lstatSync(fixed).isSymbolicLink());
    assert.strictEqual(await readFile(fixed, "utf8"), "linked binary");
  });

  it("makes an identical copy that isn't executable executable again", async () => {
    const s = await scratchHome();
    const cli = await binary("same bytes");
    await setup(s, { url: "http://127.0.0.1:8787", adapters: [], cli });
    const fixed = installedBinary(s.env);
    await chmod(fixed, 0o644);
    const report = await setup(s, { adapters: [], cli });
    assert.deepStrictEqual(report.relay, { command: fixed, changed: true });
    assert.strictEqual(statSync(fixed).mode & 0o777, 0o755);
  });

  it("puts the copy under ~/.local/share without an absolute XDG_DATA_HOME, and leaves it on --remove", async () => {
    const s = await scratchHome();
    const env = { ...s.env, XDG_DATA_HOME: "relative" };
    const fixed = join(s.home, ".local", "share", "rotta", "bin", "rotta");
    assert.strictEqual(installedBinary(env), fixed);
    const one = fakeAdapter("one");
    await setup(s, { env, url: "http://127.0.0.1:8787", adapters: [], cli: await binary("b") });
    assert.strictEqual(await readFile(fixed, "utf8"), "b");
    const removed = await setup(s, { env, adapters: [one.adapter], remove: true });
    assert.isTrue(removed.ok);
    assert.isTrue(existsSync(fixed));
  });

  it("knows it's the compiled binary by its modules' URLs in Bun's embedded file system", () => {
    assert.deepStrictEqual(runningCli("file:///$bunfs/root/rotta-darwin-arm64", undefined), {
      kind: "binary",
      path: process.execPath,
    });
    assert.strictEqual(runningCli(import.meta.url, main).kind, "script");
  });
});

describe("lastingPath", () => {
  /** A file at `path`, with its directory. */
  const touch = async (path: string) => {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, "");
  };

  it("goes through mise's shortest version link", async () => {
    const dir = realpathSync(await tempDir("rotta-mise-"));
    const installed = join(dir, "installs", "node", "24.23.0");
    await touch(join(installed, "bin", "node"));
    await symlink("./24.23.0", join(dir, "installs", "node", "24.23"));
    await symlink("./24.23.0", join(dir, "installs", "node", "24"));
    await touch(join(dir, "installs", "node", "24.2.0", "bin", "node"));
    assert.strictEqual(
      lastingPath(join(installed, "bin", "node")),
      join(dir, "installs", "node", "24", "bin", "node"),
    );
  });

  it("goes through Homebrew's opt link", async () => {
    const dir = realpathSync(await tempDir("rotta-brew-"));
    const installed = join(dir, "Cellar", "node", "24.1.0");
    await touch(join(installed, "bin", "node"));
    await mkdir(join(dir, "opt"));
    await symlink("../Cellar/node/24.1.0", join(dir, "opt", "node"));
    assert.strictEqual(
      lastingPath(join(installed, "bin", "node")),
      join(dir, "opt", "node", "bin", "node"),
    );
  });

  it("keeps the path when there's no link to the version", async () => {
    const dir = realpathSync(await tempDir("rotta-plain-"));
    const node = join(dir, "node", "24.23.0", "bin", "node");
    await touch(node);
    assert.strictEqual(lastingPath(node), node);
  });
});

describe("the generic adapter", () => {
  it("prints a stdio entry and installs the skills into --skills-dir, then finds them current", async () => {
    const s = await scratchHome();
    const skills = join(s.home, "agent", "skills");
    const first = await setup(s, {
      url: "http://127.0.0.1:8787/mcp",
      harnesses: ["generic"],
      adapters: [generic],
      skillsDir: skills,
    });
    const steps = first.harnesses[0]?.steps;
    assert.strictEqual(steps?.["register"]?.status, "manual");
    assert.deepStrictEqual(steps?.["register"]?.entry, {
      mcpServers: {
        rotta: {
          type: "stdio",
          command: process.execPath,
          args: [main, "mcp", "--harness", "generic"],
          env: { XDG_CONFIG_HOME: s.env["XDG_CONFIG_HOME"]! },
        },
      },
    });
    assert.strictEqual(steps?.["skills"]?.status, "changed");
    assert.deepStrictEqual(readSkills(skills), piSkills);
    const second = await setup(s, {
      harnesses: ["generic"],
      adapters: [generic],
      skillsDir: skills,
    });
    assert.strictEqual(second.harnesses[0]?.steps?.["skills"]?.status, "unchanged");
    // An edited skill is left in place.
    const edited = piSkills[0]!;
    await writeFile(join(skills, edited.name, "SKILL.md"), "my own\n");
    const kept = await setup(s, {
      harnesses: ["generic"],
      adapters: [generic],
      skillsDir: skills,
      remove: true,
    });
    assert.include(kept.harnesses[0]?.steps?.["remove"]?.detail ?? "", `left ${edited.name}`);
    assert.deepStrictEqual(readSkills(skills), [{ name: edited.name, content: "my own\n" }]);
    await setup(s, { harnesses: ["generic"], adapters: [generic], skillsDir: skills });
    const removed = await setup(s, {
      harnesses: ["generic"],
      adapters: [generic],
      skillsDir: skills,
      remove: true,
    });
    assert.strictEqual(removed.harnesses[0]?.steps?.["remove"]?.status, "manual");
    assert.deepStrictEqual(readSkills(skills), []);
  });

  it("installs a checkout's skills with --from, and skips the skills without --skills-dir", async () => {
    const s = await scratchHome();
    const fork = await tempDir("rotta-checkout-");
    await mkdir(join(fork, "packages", "cli"), { recursive: true });
    await writeFile(join(fork, "packages", "cli", "package.json"), '{"name":"rotta"}');
    await mkdir(join(fork, "harness", "pi", "skills", "rotta-branch"), { recursive: true });
    await writeFile(join(fork, "harness", "pi", "skills", "rotta-branch", "SKILL.md"), "branch\n");
    const skills = join(s.home, "skills");
    const report = await setup(s, {
      url: "http://127.0.0.1:8787/mcp",
      harnesses: ["generic"],
      adapters: [generic],
      from: fork,
      skillsDir: skills,
    });
    assert.deepStrictEqual(report.source, { kind: "checkout", root: fork });
    assert.deepStrictEqual(readSkills(skills), [{ name: "rotta-branch", content: "branch\n" }]);
    const without = await setup(s, { harnesses: ["generic"], adapters: [generic] });
    assert.strictEqual(without.harnesses[0]?.steps?.["skills"]?.status, "skipped");
  });
});

describe("rotta setup, as a process", () => {
  /** A PATH with Node and the system's tools only, so no real harness is found. */
  const path = `${dirname(process.execPath)}:/usr/bin:/bin`;

  it("sets up the generic adapter and prints the report", async () => {
    const s = await scratchHome();
    const skills = join(s.home, "skills");
    const result = await runCli(
      ["setup", "--url", "http://127.0.0.1:8787", "--skills-dir", skills, "generic"],
      { cwd: s.home, env: { ...s.env, PATH: path } },
    );
    assert.strictEqual(result.code, 0, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.deepStrictEqual(report.relay, {
      command: lastingPath(process.execPath),
      args: [main],
      changed: true,
    });
    assert.strictEqual(report.harnesses[0].name, "generic");
    assert.strictEqual(report.harnesses[0].steps.skills.status, "changed");
    assert.deepStrictEqual(
      readSkills(skills).map((skill) => skill.name),
      piSkills.map((skill) => skill.name),
    );
  });

  it("refuses an unknown harness", async () => {
    const s = await scratchHome();
    const result = await runCli(["setup", "--url", "http://127.0.0.1:8787", "nope"], {
      cwd: s.home,
      env: { ...s.env, PATH: path },
    });
    assert.strictEqual(result.code, 1);
    assert.match(result.stderr, /no harness named "nope"/);
    assert.isFalse(existsSync(s.configFile));
  });
});
