// pi: the extension (harness/pi) that registers the relay in each session
// with pi's session and model, and the setup adapter that installs it. The
// extension runs against a fake pi API; the adapter against a fake `pi`
// program or an injected runner, so no real pi is read or changed.
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { writeFileSync } from "node:fs";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, vi } from "vitest";
import extension, { literal, recordedRelay, relayServer } from "../../../harness/pi/index.ts";
import { recordRelay, relayFile } from "../src/config.ts";
import type { AdapterContext, CommandResult } from "../src/harnesses/adapter.ts";
import { parsePiList, pi } from "../src/harnesses/pi.ts";
import { runSetup } from "../src/setup.ts";
import { scratchHome, type ScratchHome } from "./home.ts";
import { tempDir } from "./processes.ts";
import { withServices } from "./services.ts";

const scratch = Effect.promise(scratchHome);
const promise = <A>(run: () => Promise<A>) => Effect.promise(run);

const checkout = fileURLToPath(new URL("../../../", import.meta.url));
const extensionDir = join(checkout, "harness", "pi");
const main = fileURLToPath(new URL("../src/main.ts", import.meta.url));
/** The relay as setup records it for the CLI from source. */
const relay = { command: process.execPath, args: [main] };

/** A fake pi API: the handlers the extension adds, the servers it registers and the notices it gives. */
const fakePi = () => {
  const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
  const registered: Array<{ name: string; config: unknown }> = [];
  const notices: Array<string> = [];
  const api = {
    on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => {
      handlers.set(event, handler);
    },
    registerMcpServer: (name: string, config: unknown) => {
      registered.push({ name, config });
    },
  };
  const ctx = (model?: { provider: string; id: string }, hasUI = true) => ({
    cwd: "/anywhere",
    hasUI,
    model,
    sessionManager: { getSessionId: () => "session-1" },
    ui: { notify: (message: string) => notices.push(message) },
  });
  const emit = (event: string, payload: unknown, context: unknown) =>
    handlers.get(event)?.(payload, context);
  return { api, ctx, emit, registered, notices };
};

const loadExtension = (s: ScratchHome) => {
  vi.stubEnv("XDG_CONFIG_HOME", s.env["XDG_CONFIG_HOME"]);
  const fake = fakePi();
  extension(fake.api as never);
  return fake;
};

describe("the pi extension", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("registers the relay with the session and model, again only when the model changes", async () => {
    const s = await scratchHome();
    await s.writeConfig({ url: "http://127.0.0.1:8787/mcp", relay });
    const fake = loadExtension(s);
    const model = { provider: "anthropic", id: "claude-opus" };
    fake.emit("session_start", { reason: "startup" }, fake.ctx(model));
    fake.emit("model_select", { model }, fake.ctx(model));
    fake.emit("model_select", { model: { provider: "openai", id: "gpt" } }, fake.ctx(model));
    assert.deepStrictEqual(
      fake.registered.map(({ name, config }) => ({
        name,
        command: (config as { command: string }).command,
        args: (config as { args: unknown }).args,
        env: (config as { env: unknown }).env,
      })),
      [
        {
          name: "rotta",
          command: process.execPath,
          args: [main, "mcp", "--harness", "pi"],
          env: { PI_SESSION_ID: "session-1", PI_PROVIDER: "anthropic", PI_MODEL: "claude-opus" },
        },
        {
          name: "rotta",
          command: process.execPath,
          args: [main, "mcp", "--harness", "pi"],
          env: { PI_SESSION_ID: "session-1", PI_PROVIDER: "openai", PI_MODEL: "gpt" },
        },
      ],
    );
    assert.deepStrictEqual(fake.notices, []);
  });

  it("adds the skills and commands in every directory, and without setup says once to run it", async () => {
    const s = await scratchHome();
    const fake = loadExtension(s);
    fake.emit("session_start", { reason: "startup" }, fake.ctx());
    fake.emit("model_select", { model: { provider: "a", id: "b" } }, fake.ctx());
    assert.deepStrictEqual(fake.registered, []);
    assert.strictEqual(fake.notices.length, 1);
    assert.match(fake.notices[0]!, /rotta setup/);
    const resources = fake.emit("resources_discover", { cwd: s.home, reason: "startup" }, {}) as {
      skillPaths: Array<string>;
      promptPaths: Array<string>;
    };
    assert.deepStrictEqual(resources.skillPaths.sort(), [
      join(extensionDir, "skills", "rotta-execute", "SKILL.md"),
      join(extensionDir, "skills", "rotta-plan", "SKILL.md"),
      join(extensionDir, "skills", "rotta-triage", "SKILL.md"),
    ]);
    assert.deepStrictEqual(resources.promptPaths.sort(), [
      join(extensionDir, "prompts", "rotta-execute.md"),
      join(extensionDir, "prompts", "rotta-plan.md"),
      join(extensionDir, "prompts", "rotta-triage.md"),
    ]);
  });

  it("names the ways to install the CLI when it says to run setup", async () => {
    const s = await scratchHome();
    const fake = loadExtension(s);
    fake.emit("session_start", { reason: "startup" }, fake.ctx());
    assert.strictEqual(fake.notices.length, 1);
    assert.match(fake.notices[0]!, /^rotta: this session has no rotta tools\./);
    for (const route of [
      "curl -fsSL https://raw.githubusercontent.com/michaeldwan/rotta/main/install.sh | sh",
      "npm install -g rotta",
      "mise use -g github:michaeldwan/rotta",
      "https://github.com/michaeldwan/rotta/releases/latest",
    ]) {
      assert.include(fake.notices[0], route);
    }
  });

  it("says to run setup on stderr in print mode, which has no UI", async () => {
    const s = await scratchHome();
    const written: Array<string> = [];
    vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      written.push(String(chunk));
      return true;
    });
    try {
      const fake = loadExtension(s);
      fake.emit("session_start", { reason: "startup" }, fake.ctx(undefined, false));
      assert.deepStrictEqual(fake.notices, []);
      assert.strictEqual(written.length, 1);
      assert.match(written[0]!, /^rotta: .*rotta setup/);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it.live("names what's wrong with the recorded relay, with `rotta setup` as the fix", () =>
    Effect.gen(function* () {
      const s = yield* scratch;
      const problem = (result: ReturnType<typeof recordedRelay>) =>
        "problem" in result ? result.problem : "";
      assert.match(problem(recordedRelay(s.env)), /doesn't exist\. Run `rotta setup`/);
      yield* promise(() => s.writeConfig("{not json"));
      assert.match(problem(recordedRelay(s.env)), /isn't valid JSON/);
      // The relay file setup writes beside it still starts the relay, which reports the invalid file.
      yield* promise(() => s.writeConfig({}));
      yield* recordRelay(relay, s.env);
      yield* promise(() => s.writeConfig("{not json"));
      assert.deepStrictEqual(recordedRelay(s.env), relay);
      // Unless it names no command.
      const file = yield* relayFile(s.env);
      yield* promise(() => writeFile(file, `node=${process.execPath}\ncli=${main}\n`));
      assert.match(problem(recordedRelay(s.env)), /isn't valid JSON/);
      yield* promise(() => rm(file));
      yield* promise(() => s.writeConfig({ url: "http://127.0.0.1:8787/mcp" }));
      assert.match(problem(recordedRelay(s.env)), /doesn't record the command .*`rotta setup`/);
      yield* promise(() => s.writeConfig({ relay: { command: "rotta" } }));
      assert.match(problem(recordedRelay(s.env)), /doesn't record the command .*`rotta setup`/);
      // Nor does the record earlier versions of setup wrote.
      yield* promise(() => s.writeConfig({ relay: { node: process.execPath, cli: main } }));
      assert.match(problem(recordedRelay(s.env)), /older rotta CLI.*`rotta setup`/);
      const gone = join(s.home, "gone");
      yield* promise(() => s.writeConfig({ relay: { command: gone } }));
      assert.include(problem(recordedRelay(s.env)), `${gone}, which`);
      assert.match(problem(recordedRelay(s.env)), /`rotta setup`/);
      // A command that's there but can't run: a directory, or a file that isn't executable.
      const plain = join(s.home, "plain");
      yield* promise(() => writeFile(plain, ""));
      for (const command of [s.home, plain]) {
        yield* promise(() => s.writeConfig({ relay: { command } }));
        assert.include(problem(recordedRelay(s.env)), `${command}, which`);
        assert.match(problem(recordedRelay(s.env)), /isn't a program this user can run/);
      }
      // A checkout's script, recorded for Node, that's moved.
      const script = join(s.home, "checkout", "main.ts");
      yield* promise(() => s.writeConfig({ relay: { command: process.execPath, args: [script] } }));
      assert.include(problem(recordedRelay(s.env)), `${script}, which`);
      assert.match(problem(recordedRelay(s.env)), /`rotta setup`/);
      yield* promise(() => s.writeConfig({ relay: { command: process.execPath } }));
      assert.deepStrictEqual(recordedRelay(s.env), { command: process.execPath });
      // An argument that isn't a path isn't checked.
      yield* promise(() =>
        s.writeConfig({ relay: { command: process.execPath, args: ["--flag"] } }),
      );
      assert.deepStrictEqual(recordedRelay(s.env), { command: process.execPath, args: ["--flag"] });
    }).pipe(withServices),
  );

  it("registers values pi would expand as literals, and unknown ones empty", () => {
    assert.strictEqual(literal("a$b"), "a$$b");
    assert.strictEqual(literal("!cmd"), "$!cmd");
    assert.strictEqual(literal("${HOME}"), "$${HOME}");
    const config = relayServer({ command: "/bin/rotta" }, undefined, undefined) as {
      args: Array<string>;
      env: Record<string, string>;
    };
    assert.deepStrictEqual(config.args, ["mcp", "--harness", "pi"]);
    assert.deepStrictEqual(config.env, { PI_SESSION_ID: "", PI_PROVIDER: "", PI_MODEL: "" });
  });
});

const listing = (...entries: ReadonlyArray<[string, string]>) =>
  entries.length === 0
    ? "No packages installed.\n"
    : `User packages:\n${entries.map(([source, path]) => `  ${source}\n    ${path}\n`).join("")}`;

/** An adapter context whose runner answers `pi list` with `list` and records every call. */
const fakeContext = (
  options: {
    readonly list?: string;
    readonly update?: string;
    readonly from?: string;
    readonly fail?: string;
    /** Runs when pi is asked to update, as a package manager would. */
    readonly onUpdate?: () => void;
  } = {},
) => {
  const calls: Array<ReadonlyArray<string>> = [];
  const ok = (stdout = ""): CommandResult => ({ status: 0, stdout, stderr: "" });
  const context: AdapterContext = {
    env: {},
    source:
      options.from === undefined ? { kind: "published" } : { kind: "checkout", root: options.from },
    relay: () => ({ command: relay.command, args: relay.args, env: {} }),
    which: (program) => Effect.succeed(program === "pi" ? "/fake/bin/pi" : undefined),
    run: (program, args, runOptions) =>
      Effect.sync(() => {
        assert.strictEqual(program, "/fake/bin/pi");
        // Outside any project, whose own packages aren't setup's.
        assert.strictEqual(runOptions?.cwd, "/");
        calls.push(args);
        if (args[0] === options.fail) return { status: 1, stdout: "", stderr: "npm is offline" };
        if (args[0] === "list") return ok(options.list ?? listing());
        if (args[0] === "update") {
          options.onUpdate?.();
          return ok(options.update ?? "Updated\n");
        }
        return ok();
      }),
  };
  return { context, calls };
};

/** A directory holding a copy of the extension's package.json, as pi lists an installed package. */
const copyOfExtension = async (packageName = "@michaeldwan/pi-rotta") => {
  const dir = await tempDir("rotta-pi-copy-");
  await writeFile(join(dir, "package.json"), JSON.stringify({ name: packageName }));
  return dir;
};

/**
 * The extension as pi installs it from npm, at `version`: in pi's npm
 * directory's node_modules, with a pnpm lockfile beside it when pi uses pnpm.
 */
const npmInstall = async (version: string, options: { readonly pnpm?: boolean } = {}) => {
  const npmDir = join(await tempDir("rotta-pi-npm-"), "npm");
  const dir = join(npmDir, "node_modules", "@michaeldwan", "pi-rotta");
  await mkdir(dir, { recursive: true });
  const setVersion = (next: string) =>
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ name: "@michaeldwan/pi-rotta", version: next }),
    );
  setVersion(version);
  if (options.pnpm) await writeFile(join(npmDir, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
  return { npmDir, dir, setVersion };
};

describe("the pi adapter", () => {
  it("reads the user packages pi lists, with the path each loads from", () => {
    const output = [
      "User packages:",
      "  ../../src/rotta/harness/pi",
      "    /home/me/src/rotta/harness/pi",
      "  npm:pi-web-access",
      "    /home/me/.pi/agent/npm/node_modules/pi-web-access",
      "Project packages:",
      "  npm:other",
      "    /work/.pi/npm/node_modules/other",
      "",
    ].join("\n");
    assert.deepStrictEqual(parsePiList(output), [
      { source: "../../src/rotta/harness/pi", path: "/home/me/src/rotta/harness/pi" },
      { source: "npm:pi-web-access", path: "/home/me/.pi/agent/npm/node_modules/pi-web-access" },
    ]);
    assert.deepStrictEqual(parsePiList("No packages installed.\n"), []);
  });

  it.live("installs the extension from npm, then updates it, replacing a checkout's copy", () =>
    Effect.gen(function* () {
      const fresh = fakeContext();
      const installed = yield* pi.register(fresh.context);
      assert.strictEqual(installed.status, "changed");
      assert.deepStrictEqual(fresh.calls, [["list"], ["install", "npm:@michaeldwan/pi-rotta"]]);

      const copy = yield* promise(() => copyOfExtension());
      const npmPath = yield* promise(() => copyOfExtension());
      const other = yield* promise(() => copyOfExtension("pi-web-access"));
      const both = fakeContext({
        list: listing(
          ["../src/rotta/harness/pi", copy],
          ["npm:pi-web-access", other],
          ["npm:@michaeldwan/pi-rotta", npmPath],
        ),
      });
      const switched = yield* pi.register(both.context);
      assert.strictEqual(switched.status, "changed");
      assert.deepStrictEqual(both.calls, [
        ["list"],
        ["remove", copy],
        ["update", "npm:@michaeldwan/pi-rotta"],
      ]);

      const current = fakeContext({
        list: listing(["npm:@michaeldwan/pi-rotta", npmPath]),
        update: "npm:@michaeldwan/pi-rotta is already up to date\n",
      });
      assert.strictEqual((yield* pi.register(current.context)).status, "unchanged");
    }).pipe(withServices),
  );

  it.live("reports an update only when it moves the installed version", () =>
    Effect.gen(function* () {
      const installed = yield* promise(() => npmInstall("2026.12.2"));
      const list = listing(["npm:@michaeldwan/pi-rotta", installed.dir]);
      // pnpm holding a release back: `pi update` succeeds and changes nothing.
      const held = yield* pi.register(fakeContext({ list }).context);
      assert.strictEqual(held.status, "unchanged");
      assert.include(held.detail, "2026.12.2");
      const moved = yield* pi.register(
        fakeContext({ list, onUpdate: () => installed.setVersion("2026.12.3") }).context,
      );
      assert.strictEqual(moved.status, "changed");
      assert.include(moved.detail, "from 2026.12.2 to 2026.12.3");
    }).pipe(withServices),
  );

  it.live(
    "reads the installed version from the copy pi loads, with the fix for pi's package manager",
    () =>
      Effect.gen(function* () {
        const read = pi.installedVersion!;
        assert.isUndefined(yield* read(fakeContext().context));

        const withPnpm = yield* promise(() => npmInstall("2026.12.2", { pnpm: true }));
        const checkout = yield* promise(() => copyOfExtension());
        const found = yield* read(
          fakeContext({
            list: listing(
              ["../src/rotta/harness/pi", checkout],
              ["npm:@michaeldwan/pi-rotta", withPnpm.dir],
            ),
          }).context,
        );
        assert.strictEqual(found?.integration, "@michaeldwan/pi-rotta");
        assert.strictEqual(found?.version, "2026.12.2");
        const pnpmFix = found!.updateFix("2026.12.3");
        assert.include(pnpmFix, "pnpm update @michaeldwan/pi-rotta --config.minimum-release-age=0");
        assert.include(pnpmFix, withPnpm.npmDir);
        assert.include(pnpmFix, "a day after the release");

        const withNpm = yield* promise(() => npmInstall("2026.12.2"));
        const npmFound = yield* read(
          fakeContext({ list: listing(["npm:@michaeldwan/pi-rotta", withNpm.dir]) }).context,
        );
        assert.include(
          npmFound!.updateFix("2026.12.3"),
          `npm install @michaeldwan/pi-rotta@2026.12.3\` in ${withNpm.npmDir}`,
        );

        // A copy with no version to read.
        const failed = yield* Effect.flip(
          read(fakeContext({ list: listing(["npm:@michaeldwan/pi-rotta", checkout]) }).context),
        );
        assert.include(failed.message, checkout);
      }).pipe(withServices),
  );

  it.live(
    "installs a checkout's extension with --from, replacing npm's, and finds it in place the next time",
    () =>
      Effect.gen(function* () {
        const root = yield* promise(() => tempDir("rotta-checkout-"));
        const local = join(root, "harness", "pi");
        yield* promise(() => mkdir(local, { recursive: true }));
        yield* promise(() =>
          writeFile(join(local, "package.json"), JSON.stringify({ name: "@michaeldwan/pi-rotta" })),
        );
        const npmPath = yield* promise(() => copyOfExtension());
        const first = fakeContext({
          from: root,
          list: listing(["npm:@michaeldwan/pi-rotta", npmPath]),
        });
        assert.strictEqual((yield* pi.register(first.context)).status, "changed");
        assert.deepStrictEqual(first.calls, [
          ["list"],
          ["remove", "npm:@michaeldwan/pi-rotta"],
          ["install", local],
        ]);
        const second = fakeContext({ from: root, list: listing(["../../x/harness/pi", local]) });
        assert.strictEqual((yield* pi.register(second.context)).status, "unchanged");
        assert.deepStrictEqual(second.calls, [["list"]]);
      }).pipe(withServices),
  );

  it.live(
    "reports a failed pi command, refuses a checkout without the extension, and leaves skills to the extension",
    () =>
      Effect.gen(function* () {
        const offline = fakeContext({ fail: "install" });
        const failed = yield* Effect.flip(pi.register(offline.context));
        assert.include(failed.message, "npm is offline");
        const empty = yield* promise(() => tempDir("rotta-checkout-"));
        assert.strictEqual(
          (yield* pi.register(fakeContext({ from: empty }).context)).status,
          "failed",
        );
        assert.strictEqual((yield* pi.installSkills(fakeContext().context)).status, "skipped");
      }).pipe(withServices),
  );

  it.live("removes every copy of the extension and nothing else", () =>
    Effect.gen(function* () {
      const copy = yield* promise(() => copyOfExtension());
      const other = yield* promise(() => copyOfExtension("pi-web-access"));
      const both = fakeContext({
        list: listing(
          ["../src/rotta/harness/pi", copy],
          ["npm:pi-web-access", other],
          ["npm:@michaeldwan/pi-rotta", copy],
        ),
      });
      assert.strictEqual((yield* pi.remove(both.context)).status, "changed");
      assert.deepStrictEqual(both.calls, [
        ["list"],
        ["remove", copy],
        ["remove", "npm:@michaeldwan/pi-rotta"],
      ]);
      const none = fakeContext();
      assert.strictEqual((yield* pi.remove(none.context)).status, "unchanged");
    }).pipe(withServices),
  );

  it.live(
    "replaces the repository installed from GitHub or a checkout's root, and a filtered copy",
    () =>
      Effect.gen(function* () {
        const repository = yield* promise(() => copyOfExtension("rotta-workspace"));
        const filtered = yield* promise(() => copyOfExtension());
        const old = fakeContext({
          list: [
            "User packages:",
            "  https://github.com/michaeldwan/rotta",
            `    ${yield* promise(() => copyOfExtension("rotta-workspace"))}`,
            "  ../src/rotta",
            `    ${repository}`,
            "  npm:@michaeldwan/pi-rotta (filtered)",
            `    ${filtered}`,
            "",
          ].join("\n"),
        });
        assert.strictEqual((yield* pi.register(old.context)).status, "changed");
        assert.deepStrictEqual(old.calls, [
          ["list"],
          ["remove", "https://github.com/michaeldwan/rotta"],
          ["remove", repository],
          ["update", "npm:@michaeldwan/pi-rotta"],
        ]);
      }).pipe(withServices),
  );

  it.live("runs from rotta setup against a pi on PATH", () =>
    Effect.gen(function* () {
      const s = yield* scratch;
      const bin = yield* promise(() => s.directory("bin"));
      const log = join(s.home, "pi-calls");
      // A fake pi: records its arguments, lists nothing, and succeeds.
      yield* promise(() =>
        writeFile(
          join(bin, "pi"),
          `#!/bin/sh\necho "$@" >> '${log}'\n[ "$1" = list ] && echo 'No packages installed.'\nexit 0\n`,
        ),
      );
      yield* promise(() => chmod(join(bin, "pi"), 0o755));
      const report = yield* runSetup({
        env: { ...s.env, PATH: `${bin}:/usr/bin:/bin` },
        cwd: s.home,
        url: "http://127.0.0.1:8787",
        cli: { kind: "script", runtime: process.execPath, script: main },
        adapters: [pi],
        log: () => {},
      });
      assert.strictEqual(report.ok, true);
      assert.deepStrictEqual(report.harnesses[0]?.detected, {
        installed: true,
        detail: join(bin, "pi"),
      });
      assert.strictEqual(report.harnesses[0]?.steps?.["register"]?.status, "changed");
      assert.strictEqual(
        yield* promise(() => readFile(log, "utf8")),
        // The last list reads the installed version, for the report.
        "list\ninstall npm:@michaeldwan/pi-rotta\nlist\n",
      );
    }).pipe(withServices),
  );
});
