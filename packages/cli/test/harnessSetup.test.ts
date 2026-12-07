// `rotta setup`: the URL, sign-in and relay command it records, the binary it
// copies into place, how it picks and reports harnesses through their
// adapters, and the generic adapter.
// Every case runs in a scratch home (home.ts), with fake adapters or no
// harness program on PATH, so nothing reads or changes a real harness.
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import {
  closeSync,
  existsSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import { chmod, mkdir, readdir, readFile, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readConfig, recordRelay, relayFile } from "../src/config.ts";
import { storedSignIn } from "../src/credentials.ts";
import {
  type AdapterContext,
  HarnessError,
  type HarnessAdapter,
  type StepResult,
} from "../src/harnesses/adapter.ts";
import { generic } from "../src/harnesses/generic.ts";
import { identify } from "../src/identify.ts";
import { compareVersions } from "../src/integrationVersion.ts";
import {
  installedBinary,
  lastingPath,
  type RunningCli,
  runningCli,
  runSetup,
  SetupError,
  type SetupOptions,
} from "../src/setup.ts";
import { type SignedIn, SignInError } from "../src/signIn.ts";
import { readSkills } from "../src/skills.ts";
import { scratchHome, type ScratchHome } from "./home.ts";
import { runCli, tempDir } from "./processes.ts";
import { withServices } from "./services.ts";

const checkout = fileURLToPath(new URL("../../../", import.meta.url));
const main = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const piSkills = readSkills(join(checkout, "harness", "pi", "skills"));

const scratch = Effect.promise(scratchHome);
const promise = <A>(run: () => Promise<A>) => Effect.promise(run);
const readJson = (file: string) =>
  promise(async (): Promise<unknown> => JSON.parse(await readFile(file, "utf8")));
const readText = (file: string) => promise(() => readFile(file, "utf8"));

/** A fake adapter that records each call's context and returns `results`. */
const fakeAdapter = (
  name: string,
  options: {
    readonly installed?: boolean;
    readonly onlyWhenNamed?: boolean;
    readonly results?: Partial<Record<"register" | "skills" | "remove", StepResult>>;
    readonly fails?: string;
    /**
     * Its integration's installed version: none for an adapter with no
     * integration to check, `null` for one that isn't installed, and an
     * Error for one that can't be read.
     */
    readonly version?: string | null | Error;
  } = {},
) => {
  const calls: Array<{ readonly step: string; readonly context: AdapterContext }> = [];
  const step = (stepName: "register" | "skills" | "remove") => (context: AdapterContext) =>
    Effect.suspend(() => {
      calls.push({ step: stepName, context });
      if (options.fails !== undefined && stepName === "register") {
        return Effect.fail(new HarnessError({ message: options.fails }));
      }
      return Effect.succeed<StepResult>(
        options.results?.[stepName] ?? { status: "changed", detail: `${stepName} done` },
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
    ...(options.version === undefined
      ? {}
      : {
          installedVersion: () => {
            const { version } = options;
            if (version instanceof Error) {
              return Effect.fail(new HarnessError({ message: version.message }));
            }
            return Effect.succeed(
              version === null || version === undefined
                ? undefined
                : {
                    integration: `${name}-rotta`,
                    version,
                    updateFix: (expected: string) => `update ${name}-rotta to ${expected}`,
                  },
            );
          },
        }),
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
    signIn: () => Effect.fail(new SignInError({ message: "no sign-in in this test" })),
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
  it.live(
    "saves the URL and the relay's command, keeping the rest of the config file, and changes nothing the second time",
    () =>
      Effect.gen(function* () {
        const s = yield* scratch;
        yield* promise(() =>
          s.writeConfig({ hooks: { after_run: "review" }, later: { kept: true } }),
        );
        const first = yield* setup(s, { url: "http://127.0.0.1:8787", adapters: [] });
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
        assert.deepStrictEqual(yield* readJson(s.configFile), {
          hooks: { after_run: "review" },
          later: { kept: true },
          url: "http://127.0.0.1:8787/mcp",
          relay: { command: process.execPath, args: [main] },
        });
        assert.strictEqual(
          yield* readText(yield* relayFile(s.env)),
          "# Written by `rotta setup`, which also records this in config.json's relay. A harness\n" +
            "# launcher runs the command, then each arg in order, then `mcp --harness <name>`.\n" +
            "# Run `rotta setup` again to change it.\n" +
            `command=${process.execPath}\narg=${main}\n`,
        );
        const second = yield* setup(s, { adapters: [] });
        assert.deepStrictEqual(second.url, { value: "http://127.0.0.1:8787/mcp", changed: false });
        assert.strictEqual(second.relay?.changed, false);
      }).pipe(withServices),
  );

  it.live("notes an ROTTA_MCP_URL only when the config file doesn't hold the same URL", () =>
    Effect.gen(function* () {
      const s = yield* scratch;
      const withEnv = (url: string) => ({ ...s.env, ROTTA_MCP_URL: url });
      const missing = yield* setup(s, { env: withEnv("http://127.0.0.1:8787"), adapters: [] });
      assert.strictEqual(missing.url?.value, "http://127.0.0.1:8787/mcp");
      assert.match(missing.url?.note ?? "", /ROTTA_MCP_URL/);
      yield* promise(() => s.writeConfig({ url: "http://127.0.0.1:8787" }));
      const held = yield* setup(s, { env: withEnv("http://127.0.0.1:8787/mcp"), adapters: [] });
      assert.deepStrictEqual(held.url, { value: "http://127.0.0.1:8787/mcp", changed: false });
      const differs = yield* setup(s, { env: withEnv("http://127.0.0.1:9999"), adapters: [] });
      assert.strictEqual(differs.url?.value, "http://127.0.0.1:9999/mcp");
      assert.match(differs.url?.note ?? "", /ROTTA_MCP_URL/);
      // A `paths` rule for the directory gives another URL than the file's `url`.
      yield* promise(() =>
        s.writeConfig({
          url: "http://127.0.0.1:8787",
          paths: { [s.home]: { url: "http://127.0.0.1:9999" } },
        }),
      );
      const ruled = yield* setup(s, {
        env: withEnv("http://127.0.0.1:8787"),
        adapters: [],
        cwd: s.home,
      });
      assert.include(ruled.url?.note, "ROTTA_MCP_URL");
      // A rule whose URL is bad: the note gives the rule's fix, not --url.
      yield* promise(() =>
        s.writeConfig({ url: "http://127.0.0.1:8787", paths: { [s.home]: { url: "nope" } } }),
      );
      const bad = yield* setup(s, {
        env: withEnv("http://127.0.0.1:8787"),
        adapters: [],
        cwd: s.home,
      });
      assert.include(bad.url?.note, "paths[");
      assert.include(bad.url?.note, `--path ${s.home}`);
      assert.notInclude(bad.url?.note, "--url");
      assert.include(ruled.url?.note, `rotta config unset url --path ${s.home}`);
      assert.notInclude(ruled.url?.note, "--url");
    }).pipe(withServices),
  );

  it.live(
    "refuses to start without a URL, an unknown harness, or a directory that isn't a checkout, changing nothing",
    () =>
      Effect.gen(function* () {
        const s = yield* scratch;
        const { adapter } = fakeAdapter("one");
        for (const refused of [
          setup(s, { adapters: [adapter] }),
          setup(s, { url: "http://127.0.0.1:8787", adapters: [adapter], harnesses: ["nope"] }),
          setup(s, { url: "http://127.0.0.1:8787", adapters: [adapter], from: s.home }),
          setup(s, { url: "ftp://example.com", adapters: [adapter] }),
        ]) {
          assert.instanceOf(yield* Effect.flip(refused), SetupError);
        }
        assert.isFalse(existsSync(s.configFile));
      }).pipe(withServices),
  );

  it.live(
    "sets up every installed harness it may choose, reports the rest, and passes each the relay command",
    () =>
      Effect.gen(function* () {
        const s = yield* scratch;
        const one = fakeAdapter("one");
        const absent = fakeAdapter("absent", { installed: false });
        const named = fakeAdapter("named", { onlyWhenNamed: true });
        const report = yield* setup(s, {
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
      }).pipe(withServices),
  );

  it.live("sets up only the named harnesses, from a checkout when given one", () =>
    Effect.gen(function* () {
      const s = yield* scratch;
      const one = fakeAdapter("one");
      const two = fakeAdapter("two", { onlyWhenNamed: true });
      const report = yield* setup(s, {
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
    }).pipe(withServices),
  );

  it.live("fails when a named harness isn't installed", () =>
    Effect.gen(function* () {
      const s = yield* scratch;
      const absent = fakeAdapter("absent", { installed: false });
      const report = yield* setup(s, {
        url: "http://127.0.0.1:8787/mcp",
        adapters: [absent.adapter],
        harnesses: ["absent"],
      });
      assert.strictEqual(report.ok, false);
      assert.deepStrictEqual(report.harnesses[0]?.detected, {
        installed: false,
        reason: "no absent on PATH",
      });
    }).pipe(withServices),
  );

  it.live("reports a failing step and carries on with the next harness", () =>
    Effect.gen(function* () {
      const s = yield* scratch;
      const broken = fakeAdapter("broken", { fails: "the harness refused" });
      const fine = fakeAdapter("fine", {
        results: { register: { status: "unchanged", detail: "already registered" } },
      });
      const report = yield* setup(s, {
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
    }).pipe(withServices),
  );

  it.live("removes only the registrations with --remove, leaving the config file alone", () =>
    Effect.gen(function* () {
      const s = yield* scratch;
      const one = fakeAdapter("one");
      const report = yield* setup(s, { adapters: [one.adapter], remove: true });
      assert.deepStrictEqual(
        one.calls.map((call) => call.step),
        ["remove"],
      );
      assert.strictEqual(report.url, undefined);
      assert.strictEqual(report.relay, undefined);
      assert.isFalse(existsSync(s.configFile));
      // An invalid config file doesn't stand in the way of removing.
      yield* promise(() => s.writeConfig("{not json"));
      const again = yield* setup(s, { adapters: [one.adapter], remove: true });
      assert.isTrue(again.ok);
    }).pipe(withServices),
  );

  it.live("signs in to a server that needs it, once", () =>
    Effect.gen(function* () {
      const s = yield* scratch;
      const server = "https://rotta.example";
      let signIns = 0;
      const signIn = (origin: string) =>
        Effect.sync(() => {
          signIns++;
          assert.strictEqual(origin, server);
          return signedIn(server);
        });
      const first = yield* setup(s, { url: `${server}/mcp`, adapters: [], signIn });
      assert.deepStrictEqual(first.sign_in, { status: "new", server });
      assert.strictEqual((yield* storedSignIn(server, s.env))?.access_token, "a1");
      // The server accepts the stored token.
      const accepts = (async (_input: string | URL | Request, init?: RequestInit) =>
        Response.json({
          jsonrpc: "2.0",
          id: (JSON.parse(String(init?.body)) as { id: number }).id,
          result: { instructions: "" },
        })) as typeof fetch;
      const second = yield* setup(s, { adapters: [], signIn, fetchFn: accepts });
      assert.deepStrictEqual(second.sign_in, { status: "signed_in", server });
      assert.strictEqual(signIns, 1);
      // A token the server refuses, with no way to renew it, means signing in again.
      const refuses = (async () => new Response(null, { status: 401 })) as typeof fetch;
      const third = yield* setup(s, { adapters: [], signIn, fetchFn: refuses });
      assert.deepStrictEqual(third.sign_in, { status: "new", server });
      assert.strictEqual(signIns, 2);
    }).pipe(withServices),
  );

  it.live("reports a failed sign-in and still sets up the harnesses", () =>
    Effect.gen(function* () {
      const s = yield* scratch;
      const one = fakeAdapter("one");
      const report = yield* setup(s, { url: "https://rotta.example/mcp", adapters: [one.adapter] });
      assert.strictEqual(report.ok, false);
      assert.strictEqual(report.sign_in?.status, "failed");
      assert.include(report.sign_in?.status === "failed" ? report.sign_in.fix : "", "rotta login");
      assert.strictEqual(one.calls.length, 2);
    }).pipe(withServices),
  );

  it.live("records the script a symlink names", () =>
    Effect.gen(function* () {
      const dir = yield* promise(() => tempDir("rotta-paths-"));
      const script = join(dir, "pkg", "main.js");
      yield* promise(async () => {
        await mkdir(join(dir, "pkg"), { recursive: true });
        await writeFile(script, "");
        await mkdir(join(dir, "bin"));
        await symlink(script, join(dir, "bin", "rotta"));
      });
      const cli = yield* runningCli(import.meta.url, join(dir, "bin", "rotta"));
      assert.strictEqual(cli.kind === "script" ? cli.script : undefined, script);
      assert.strictEqual(
        cli.kind === "script" ? realpathSync(cli.runtime) : undefined,
        realpathSync(process.execPath),
      );
    }).pipe(withServices),
  );

  it.live("replaces the record an earlier rotta wrote, reading the URL beside it", () =>
    Effect.gen(function* () {
      const s = yield* scratch;
      const earlier = { node: process.execPath, cli: main };
      yield* promise(() => s.writeConfig({ url: "http://127.0.0.1:8787/mcp", relay: earlier }));
      // It doesn't stop this CLI reading the rest of the file.
      assert.isUndefined((yield* readConfig(s.configFile)).error);
      assert.strictEqual(
        (yield* identify({ cwd: s.home, env: s.env, processes: Effect.succeed(undefined) })).url
          .value,
        "http://127.0.0.1:8787/mcp",
      );
      const report = yield* setup(s, { adapters: [] });
      assert.strictEqual(report.ok, true);
      assert.deepStrictEqual(report.url, { value: "http://127.0.0.1:8787/mcp", changed: false });
      assert.strictEqual(report.relay?.changed, true);
      assert.deepStrictEqual(yield* readJson(s.configFile), {
        url: "http://127.0.0.1:8787/mcp",
        relay: { command: process.execPath, args: [main] },
      });
      // Anything else wrong with the file still stops it, changing nothing.
      yield* promise(() => s.writeConfig({ url: 7, relay: earlier }));
      const error = yield* Effect.flip(setup(s, { adapters: [] }));
      assert.instanceOf(error, SetupError);
      assert.match(error.message, /`url` isn't a string/);
      assert.deepStrictEqual(yield* readJson(s.configFile), { url: 7, relay: earlier });
    }).pipe(withServices),
  );

  it.live("keeps an earlier rotta's record when it stops before recording the relay", () =>
    Effect.gen(function* () {
      const s = yield* scratch;
      const earlier = { node: process.execPath, cli: main };
      // No URL anywhere: setup needs --url.
      yield* promise(() => s.writeConfig({ relay: earlier }));
      const error = yield* Effect.flip(setup(s, { adapters: [] }));
      assert.instanceOf(error, SetupError);
      assert.match(error.message, /--url/);
      assert.deepStrictEqual(yield* readJson(s.configFile), { relay: earlier });
    }).pipe(withServices),
  );

  it.live(
    "sets up named harnesses over an earlier rotta's record only by setting up all of them",
    () =>
      Effect.gen(function* () {
        const s = yield* scratch;
        const earlier = { node: process.execPath, cli: main };
        yield* promise(() => s.writeConfig({ url: "http://127.0.0.1:8787/mcp", relay: earlier }));
        const one = fakeAdapter("one");
        const error = yield* Effect.flip(setup(s, { adapters: [one.adapter], harnesses: ["one"] }));
        assert.instanceOf(error, SetupError);
        assert.match(error.message, /without naming harnesses/);
        assert.lengthOf(one.calls, 0);
        assert.deepStrictEqual(yield* readJson(s.configFile), {
          url: "http://127.0.0.1:8787/mcp",
          relay: earlier,
        });
        // Once every harness is set up with this CLI's record, one can be named.
        assert.isTrue((yield* setup(s, { adapters: [one.adapter] })).ok);
        assert.isTrue((yield* setup(s, { adapters: [one.adapter], harnesses: ["one"] })).ok);
      }).pipe(withServices),
  );
});

describe("rotta setup, checking the integrations' versions", () => {
  const url = "http://127.0.0.1:8787/mcp";
  /** A relay record unlike the one setup records for the CLI it runs as. */
  const earlier = { command: "/opt/earlier/rotta", args: ["--earlier"] };
  /** The config file and the relay file, byte for byte. */
  const recordFiles = (s: ScratchHome) =>
    Effect.gen(function* () {
      return {
        config: yield* readText(s.configFile),
        relay: yield* readText(yield* relayFile(s.env)),
      };
    });
  /** The config file's `relay`. */
  const configRelay = (s: ScratchHome) =>
    Effect.map(readConfig(s.configFile), ({ config }) => config.relay);
  /** A scratch home holding `earlier` as the record, written by recordRelay as setup writes it. */
  const withEarlierRecord = Effect.gen(function* () {
    const s = yield* scratch;
    yield* promise(() => s.writeConfig({ url }));
    yield* recordRelay(earlier, s.env);
    return s;
  });

  it("orders release versions, a prerelease before its release", () => {
    assert.isBelow(compareVersions("2026.12.2", "2026.12.3")!, 0);
    assert.isAbove(compareVersions("2026.12.10", "2026.12.9")!, 0);
    assert.isAbove(compareVersions("2027.1.1", "2026.12.9")!, 0);
    assert.strictEqual(compareVersions("2026.12.3", "2026.12.3"), 0);
    assert.isBelow(compareVersions("2026.12.3-rc.1", "2026.12.3")!, 0);
    assert.isAbove(compareVersions("2026.12.3-rc.10", "2026.12.3-rc.2")!, 0);
    assert.isAbove(
      compareVersions("2026.12.3-rc.9007199254740993", "2026.12.3-rc.9007199254740992")!,
      0,
    );
    assert.isBelow(compareVersions("2026.12.3-rc", "2026.12.3-rc.1")!, 0);
    assert.isBelow(compareVersions("2026.12.3-1", "2026.12.3-alpha")!, 0);
    assert.isBelow(compareVersions("2026.12.3-alpha", "2026.12.3-beta")!, 0);
    assert.isUndefined(compareVersions("dev abc 2026-12-06T00:00:00Z", "2026.12.3"));
  });

  it.live(
    "keeps the record it found while an integration is behind the CLI's release, and replaces it once they match",
    () =>
      Effect.gen(function* () {
        const s = yield* withEarlierRecord;
        const before = yield* recordFiles(s);
        const current = fakeAdapter("current", { version: "2026.12.3" });
        const behind = fakeAdapter("behind", { version: "2026.12.2" });
        const report = yield* setup(s, {
          adapters: [current.adapter, behind.adapter],
          release: "2026.12.3",
        });
        assert.strictEqual(report.ok, false);
        assert.deepStrictEqual(yield* recordFiles(s), before);
        assert.strictEqual(report.relay?.changed, false);
        assert.include(report.relay?.not_recorded, "The behind harness");
        assert.notInclude(report.relay?.not_recorded, "The current harness");
        assert.deepStrictEqual(report.harnesses[0]?.version, {
          installed: "2026.12.3",
          expected: "2026.12.3",
        });
        assert.strictEqual(report.harnesses[0]?.steps?.["version"]?.status, "unchanged");
        assert.deepStrictEqual(report.harnesses[1]?.version, {
          installed: "2026.12.2",
          expected: "2026.12.3",
        });
        const step = report.harnesses[1]?.steps?.["version"];
        assert.strictEqual(step?.status, "failed");
        assert.include(step?.detail, "2026.12.2");
        assert.include(step?.detail, "2026.12.3");
        assert.include(step?.fix, "update behind-rotta to 2026.12.3");
        // Every harness was still set up.
        assert.deepStrictEqual(
          behind.calls.map((call) => call.step),
          ["register", "skills"],
        );

        const caughtUp = fakeAdapter("behind", { version: "2026.12.3" });
        const again = yield* setup(s, {
          adapters: [current.adapter, caughtUp.adapter],
          release: "2026.12.3",
        });
        assert.strictEqual(again.ok, true);
        assert.strictEqual(again.relay?.changed, true);
        assert.isUndefined(again.relay?.not_recorded);
        assert.deepStrictEqual(yield* configRelay(s), {
          command: process.execPath,
          args: [main],
        });
      }).pipe(withServices),
  );

  it.live(
    "keeps the record for an integration ahead of the CLI, or whose version can't be read, naming the fix",
    () =>
      Effect.gen(function* () {
        const s = yield* withEarlierRecord;
        const before = yield* recordFiles(s);
        const report = yield* setup(s, {
          adapters: [
            fakeAdapter("ahead", { version: "2026.12.4" }).adapter,
            fakeAdapter("unreadable", { version: new Error("the listing is garbled") }).adapter,
            fakeAdapter("missing", { version: null }).adapter,
            // No integration of its own, as the generic adapter: not checked.
            fakeAdapter("plain").adapter,
          ],
          release: "2026.12.3",
        });
        assert.strictEqual(report.ok, false);
        assert.deepStrictEqual(yield* recordFiles(s), before);
        const [ahead, unreadable, missing, plain] = report.harnesses;
        assert.strictEqual(ahead?.steps?.["version"]?.status, "failed");
        assert.include(ahead?.steps?.["version"]?.fix, "upgrade the rotta CLI to 2026.12.4");
        assert.strictEqual(unreadable?.steps?.["version"]?.status, "failed");
        assert.include(unreadable?.steps?.["version"]?.detail, "the listing is garbled");
        assert.deepStrictEqual(unreadable?.version, { expected: "2026.12.3" });
        assert.strictEqual(missing?.steps?.["version"]?.status, "failed");
        assert.isUndefined(plain?.steps?.["version"]);
        assert.isUndefined(plain?.version);
      }).pipe(withServices),
  );

  it.live("keeps the record when run from the binary, though it puts the new binary in place", () =>
    Effect.gen(function* () {
      const s = yield* withEarlierRecord;
      const before = yield* recordFiles(s);
      const dir = yield* promise(() => tempDir("rotta-binary-"));
      const cli = { kind: "binary", path: join(dir, "rotta-darwin-arm64") } as const;
      yield* promise(() => writeFile(cli.path, "binary"));
      const report = yield* setup(s, {
        adapters: [fakeAdapter("behind", { version: "2026.12.2" }).adapter],
        cli,
        release: "2026.12.3",
      });
      const fixed = yield* installedBinary(s.env);
      assert.strictEqual(report.ok, false);
      assert.deepStrictEqual(yield* recordFiles(s), before);
      assert.strictEqual(yield* readText(fixed), "binary");
      assert.strictEqual(report.relay?.changed, true);
      assert.strictEqual(report.relay?.copied_from, cli.path);
      assert.isString(report.relay?.not_recorded);
    }).pipe(withServices),
  );

  it.live("writes a record when there's none yet, still failing the version step", () =>
    Effect.gen(function* () {
      const s = yield* scratch;
      const report = yield* setup(s, {
        url,
        adapters: [fakeAdapter("behind", { version: "2026.12.2" }).adapter],
        release: "2026.12.3",
      });
      assert.strictEqual(report.ok, false);
      assert.strictEqual(report.harnesses[0]?.steps?.["version"]?.status, "failed");
      assert.strictEqual(report.relay?.changed, true);
      assert.isUndefined(report.relay?.not_recorded);
      assert.deepStrictEqual(yield* configRelay(s), {
        command: process.execPath,
        args: [main],
      });
    }).pipe(withServices),
  );

  it.live(
    "reports the versions without comparing them for a CLI from source or integrations from a checkout",
    () =>
      Effect.gen(function* () {
        for (const options of [{}, { from: checkout, release: "2026.12.3" }]) {
          const s = yield* withEarlierRecord;
          const report = yield* setup(s, {
            adapters: [fakeAdapter("behind", { version: "2026.12.2" }).adapter],
            ...options,
          });
          assert.strictEqual(report.ok, true);
          assert.strictEqual(report.harnesses[0]?.steps?.["version"]?.status, "skipped");
          assert.include(report.harnesses[0]?.steps?.["version"]?.detail, "2026.12.2");
          assert.deepStrictEqual(report.harnesses[0]?.version, { installed: "2026.12.2" });
          assert.strictEqual(report.relay?.changed, true);
          assert.notDeepEqual(yield* configRelay(s), earlier);
        }
      }).pipe(withServices),
  );

  it.live("checks no version when removing", () =>
    Effect.gen(function* () {
      const s = yield* withEarlierRecord;
      const report = yield* setup(s, {
        adapters: [fakeAdapter("behind", { version: "2026.12.2" }).adapter],
        remove: true,
        release: "2026.12.3",
      });
      assert.strictEqual(report.ok, true);
      assert.deepStrictEqual(Object.keys(report.harnesses[0]?.steps ?? {}), ["remove"]);
    }).pipe(withServices),
  );
});

describe("rotta setup, run from the compiled binary", () => {
  /** A stand-in for a compiled binary: a file holding `bytes`. */
  const binary = (bytes: string) =>
    promise(async () => {
      const dir = await tempDir("rotta-binary-");
      const path = join(dir, "rotta-darwin-arm64");
      await writeFile(path, bytes);
      return { kind: "binary", path } as const;
    });

  /** What an open file descriptor reads from the start, up to `length` bytes. */
  const readFd = (fd: number, length: number) => {
    const buffer = Buffer.alloc(length);
    return buffer.subarray(0, readSync(fd, buffer, 0, length, 0)).toString();
  };

  it.live(
    "copies itself to the fixed path and records it, then changes nothing the second time",
    () =>
      Effect.gen(function* () {
        const s = yield* scratch;
        const cli = yield* binary("binary one");
        const fixed = join(s.env["XDG_DATA_HOME"]!, "rotta", "bin", "rotta");
        assert.strictEqual(yield* installedBinary(s.env), fixed);
        const one = fakeAdapter("one");
        const first = yield* setup(s, {
          url: "http://127.0.0.1:8787",
          adapters: [one.adapter],
          cli,
        });
        assert.deepStrictEqual(first.relay, {
          command: fixed,
          changed: true,
          copied_from: cli.path,
        });
        assert.strictEqual(yield* readText(fixed), "binary one");
        assert.strictEqual(statSync(fixed).mode & 0o777, 0o755);
        assert.deepStrictEqual(yield* readJson(s.configFile), {
          url: "http://127.0.0.1:8787/mcp",
          relay: { command: fixed },
        });
        assert.isTrue((yield* readText(yield* relayFile(s.env))).endsWith(`\ncommand=${fixed}\n`));
        assert.deepStrictEqual(one.calls[0]!.context.relay("one"), {
          command: fixed,
          args: ["mcp", "--harness", "one"],
          env: { XDG_CONFIG_HOME: s.env["XDG_CONFIG_HOME"]! },
        });
        const second = yield* setup(s, { adapters: [], cli });
        assert.deepStrictEqual(second.relay, { command: fixed, changed: false });
        // Run from the fixed path itself, it has nothing to copy.
        const installed = yield* setup(s, { adapters: [], cli: { kind: "binary", path: fixed } });
        assert.deepStrictEqual(installed.relay, { command: fixed, changed: false });
      }).pipe(withServices),
  );

  it.live(
    "replaces an older copy by renaming a new one over it, leaving the old file to whoever has it open",
    () =>
      Effect.gen(function* () {
        const s = yield* scratch;
        yield* setup(s, {
          url: "http://127.0.0.1:8787",
          adapters: [],
          cli: yield* binary("old copy"),
        });
        const fixed = yield* installedBinary(s.env);
        const before = statSync(fixed).ino;
        const running = openSync(fixed, "r");
        yield* Effect.gen(function* () {
          const cli = yield* binary("new copy");
          const report = yield* setup(s, { adapters: [], cli });
          assert.deepStrictEqual(report.relay, {
            command: fixed,
            changed: true,
            copied_from: cli.path,
          });
          assert.strictEqual(yield* readText(fixed), "new copy");
          assert.notStrictEqual(statSync(fixed).ino, before);
          assert.strictEqual(readFd(running, 64), "old copy");
        }).pipe(Effect.ensuring(Effect.sync(() => closeSync(running))));
      }).pipe(withServices),
  );

  it.live("replaces a link at the fixed path with a copy", () =>
    Effect.gen(function* () {
      const s = yield* scratch;
      const cli = yield* binary("linked binary");
      const fixed = yield* installedBinary(s.env);
      yield* promise(async () => {
        await mkdir(dirname(fixed), { recursive: true });
        await symlink(cli.path, fixed);
      });
      const report = yield* setup(s, { url: "http://127.0.0.1:8787", adapters: [], cli });
      assert.deepStrictEqual(report.relay, {
        command: fixed,
        changed: true,
        copied_from: cli.path,
      });
      assert.isFalse(lstatSync(fixed).isSymbolicLink());
      assert.strictEqual(yield* readText(fixed), "linked binary");
    }).pipe(withServices),
  );

  it.live("makes an identical copy that isn't executable executable again", () =>
    Effect.gen(function* () {
      const s = yield* scratch;
      const cli = yield* binary("same bytes");
      yield* setup(s, { url: "http://127.0.0.1:8787", adapters: [], cli });
      const fixed = yield* installedBinary(s.env);
      yield* promise(() => chmod(fixed, 0o644));
      const report = yield* setup(s, { adapters: [], cli });
      assert.deepStrictEqual(report.relay, { command: fixed, changed: true });
      assert.strictEqual(statSync(fixed).mode & 0o777, 0o755);
    }).pipe(withServices),
  );

  it.live(
    "puts the copy under ~/.local/share without an absolute XDG_DATA_HOME, and leaves it on --remove",
    () =>
      Effect.gen(function* () {
        const s = yield* scratch;
        const env = { ...s.env, XDG_DATA_HOME: "relative" };
        const fixed = join(s.home, ".local", "share", "rotta", "bin", "rotta");
        assert.strictEqual(yield* installedBinary(env), fixed);
        const one = fakeAdapter("one");
        yield* setup(s, {
          env,
          url: "http://127.0.0.1:8787",
          adapters: [],
          cli: yield* binary("b"),
        });
        assert.strictEqual(yield* readText(fixed), "b");
        const removed = yield* setup(s, { env, adapters: [one.adapter], remove: true });
        assert.isTrue(removed.ok);
        assert.isTrue(existsSync(fixed));
      }).pipe(withServices),
  );

  it.live("knows it's the compiled binary by its modules' URLs in Bun's embedded file system", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(
        yield* runningCli("file:///$bunfs/root/rotta-darwin-arm64", undefined),
        {
          kind: "binary",
          path: process.execPath,
        },
      );
      assert.strictEqual((yield* runningCli(import.meta.url, main)).kind, "script");
    }).pipe(withServices),
  );
});

describe("lastingPath", () => {
  /** A file at `path`, with its directory. */
  const touch = async (path: string) => {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, "");
  };

  it.live("goes through mise's shortest version link", () =>
    Effect.gen(function* () {
      const dir = realpathSync(yield* promise(() => tempDir("rotta-mise-")));
      const installed = join(dir, "installs", "node", "24.23.0");
      yield* promise(async () => {
        await touch(join(installed, "bin", "node"));
        await symlink("./24.23.0", join(dir, "installs", "node", "24.23"));
        await symlink("./24.23.0", join(dir, "installs", "node", "24"));
        await touch(join(dir, "installs", "node", "24.2.0", "bin", "node"));
      });
      assert.strictEqual(
        yield* lastingPath(join(installed, "bin", "node")),
        join(dir, "installs", "node", "24", "bin", "node"),
      );
    }).pipe(withServices),
  );

  it.live("goes through Homebrew's opt link", () =>
    Effect.gen(function* () {
      const dir = realpathSync(yield* promise(() => tempDir("rotta-brew-")));
      const installed = join(dir, "Cellar", "node", "24.1.0");
      yield* promise(async () => {
        await touch(join(installed, "bin", "node"));
        await mkdir(join(dir, "opt"));
        await symlink("../Cellar/node/24.1.0", join(dir, "opt", "node"));
      });
      assert.strictEqual(
        yield* lastingPath(join(installed, "bin", "node")),
        join(dir, "opt", "node", "bin", "node"),
      );
    }).pipe(withServices),
  );

  it.live("keeps the path when there's no link to the version", () =>
    Effect.gen(function* () {
      const dir = realpathSync(yield* promise(() => tempDir("rotta-plain-")));
      const node = join(dir, "node", "24.23.0", "bin", "node");
      yield* promise(() => touch(node));
      assert.strictEqual(yield* lastingPath(node), node);
    }).pipe(withServices),
  );
});

describe("the generic adapter", () => {
  it.live(
    "prints a stdio entry and installs the skills into --skills-dir, then finds them current",
    () =>
      Effect.gen(function* () {
        const s = yield* scratch;
        const skills = join(s.home, "agent", "skills");
        const first = yield* setup(s, {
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
        const expected = yield* piSkills;
        assert.deepStrictEqual(yield* readSkills(skills), expected);
        const second = yield* setup(s, {
          harnesses: ["generic"],
          adapters: [generic],
          skillsDir: skills,
        });
        assert.strictEqual(second.harnesses[0]?.steps?.["skills"]?.status, "unchanged");
        // An edited skill is left in place.
        const edited = expected[0]!;
        yield* promise(() => writeFile(join(skills, edited.name, "SKILL.md"), "my own\n"));
        const kept = yield* setup(s, {
          harnesses: ["generic"],
          adapters: [generic],
          skillsDir: skills,
          remove: true,
        });
        assert.include(kept.harnesses[0]?.steps?.["remove"]?.detail ?? "", `left ${edited.name}`);
        assert.deepStrictEqual(yield* readSkills(skills), [
          { name: edited.name, content: "my own\n" },
        ]);
        yield* setup(s, { harnesses: ["generic"], adapters: [generic], skillsDir: skills });
        const removed = yield* setup(s, {
          harnesses: ["generic"],
          adapters: [generic],
          skillsDir: skills,
          remove: true,
        });
        assert.strictEqual(removed.harnesses[0]?.steps?.["remove"]?.status, "manual");
        assert.deepStrictEqual(yield* readSkills(skills), []);
        // A skill's directory that holds something else stays, with it.
        yield* setup(s, { harnesses: ["generic"], adapters: [generic], skillsDir: skills });
        const name = (yield* readSkills(skills))[0]!.name;
        yield* promise(() => writeFile(join(skills, name, "notes.md"), "mine\n"));
        yield* setup(s, {
          harnesses: ["generic"],
          adapters: [generic],
          skillsDir: skills,
          remove: true,
        });
        assert.deepStrictEqual(yield* promise(() => readdir(skills)), [name]);
        assert.deepStrictEqual(yield* promise(() => readdir(join(skills, name))), ["notes.md"]);
      }).pipe(withServices),
  );

  it.live(
    "installs a checkout's skills with --from, and skips the skills without --skills-dir",
    () =>
      Effect.gen(function* () {
        const s = yield* scratch;
        const fork = yield* promise(() => tempDir("rotta-checkout-"));
        yield* promise(async () => {
          await mkdir(join(fork, "packages", "cli"), { recursive: true });
          await writeFile(join(fork, "packages", "cli", "package.json"), '{"name":"rotta"}');
          await mkdir(join(fork, "harness", "pi", "skills", "rotta-branch"), { recursive: true });
          await writeFile(
            join(fork, "harness", "pi", "skills", "rotta-branch", "SKILL.md"),
            "branch\n",
          );
        });
        const skills = join(s.home, "skills");
        const report = yield* setup(s, {
          url: "http://127.0.0.1:8787/mcp",
          harnesses: ["generic"],
          adapters: [generic],
          from: fork,
          skillsDir: skills,
        });
        assert.deepStrictEqual(report.source, { kind: "checkout", root: fork });
        assert.deepStrictEqual(yield* readSkills(skills), [
          { name: "rotta-branch", content: "branch\n" },
        ]);
        const without = yield* setup(s, { harnesses: ["generic"], adapters: [generic] });
        assert.strictEqual(without.harnesses[0]?.steps?.["skills"]?.status, "skipped");
      }).pipe(withServices),
  );
});

describe("rotta setup, as a process", () => {
  /** A PATH with Node and the system's tools only, so no real harness is found. */
  const path = `${dirname(process.execPath)}:/usr/bin:/bin`;

  it.live("sets up the generic adapter and prints the report", () =>
    Effect.gen(function* () {
      const s = yield* scratch;
      const skills = join(s.home, "skills");
      const result = yield* promise(() =>
        runCli(
          ["--json", "setup", "--url", "http://127.0.0.1:8787", "--skills-dir", skills, "generic"],
          {
            cwd: s.home,
            env: { ...s.env, PATH: path },
          },
        ),
      );
      assert.strictEqual(result.code, 0, result.stderr);
      const report = JSON.parse(result.stdout);
      assert.deepStrictEqual(report.relay, {
        command: yield* lastingPath(process.execPath),
        args: [main],
        changed: true,
      });
      assert.strictEqual(report.harnesses[0].name, "generic");
      assert.strictEqual(report.harnesses[0].steps.skills.status, "changed");
      assert.deepStrictEqual(
        (yield* readSkills(skills)).map((skill) => skill.name),
        (yield* piSkills).map((skill) => skill.name),
      );
    }).pipe(withServices),
  );

  it("prints the report and the MCP server entry readably with --no-json", async () => {
    const s = await scratchHome();
    const result = await runCli(
      ["setup", "--url", "http://127.0.0.1:8787", "--no-json", "generic"],
      { cwd: s.home, env: { ...s.env, PATH: path } },
    );
    assert.strictEqual(result.code, 0, result.stderr);
    const [connected, line, add, entry] = result.stdout.split("\n\n");
    assert.strictEqual(
      connected?.split("\n")[0],
      "Connected to http://127.0.0.1:8787 (no sign-in needed on loopback)",
    );
    assert.match(line ?? "", /^✓ Other agent {2}add the MCP server below/);
    assert.include(add, "Add this MCP server to your agent's configuration");
    const pasted = JSON.parse(entry ?? "");
    assert.deepStrictEqual(pasted.mcpServers.rotta.args, [main, "mcp", "--harness", "generic"]);
    assert.include(
      result.stdout,
      "Next: restart your agent, then run the rotta-plan skill or planning prompt",
    );
  });

  it("refuses an unknown harness", async () => {
    const s = await scratchHome();
    const result = await runCli(["--json", "setup", "--url", "http://127.0.0.1:8787", "nope"], {
      cwd: s.home,
      env: { ...s.env, PATH: path },
    });
    assert.strictEqual(result.code, 1);
    assert.match(result.stderr, /no harness named "nope"/);
    assert.isFalse(existsSync(s.configFile));
  });
});
