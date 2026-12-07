// `rotta doctor`: its checks, the fixes it makes, asks before or leaves
// alone, against a fake server (`fetchFn`) and fake adapters, in a scratch
// home (home.ts).
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { chmod, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  checkRelease,
  type DoctorCheck,
  type DoctorOptions,
  type DoctorReport,
  runDoctor,
} from "../src/doctor.ts";
import type { HarnessAdapter, StepResult } from "../src/harnesses/adapter.ts";
import { textStyle } from "../src/output.ts";
import { doctorText } from "../src/readable.ts";
import type { RunningCli } from "../src/setup.ts";
import { scratchHome, type ScratchHome } from "./home.ts";
import { runCli } from "./processes.ts";
import { withServices } from "./services.ts";

const scratch = Effect.promise(scratchHome);
const promise = <A>(run: () => Promise<A>) => Effect.promise(run);
const missing = (file: string) =>
  stat(file).then(
    () => false,
    () => true,
  );

/** A rotta server that has the project `rotta`, at version `version`. */
const fakeServer = (version = "2026.12.3") =>
  (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.pathname === "/_/me") return Response.json({ user: "dev@example.com" });
    const body = JSON.parse(String(init?.body)) as { id: number };
    const items = [{ name: "rotta", aliases: [] }];
    return Response.json({
      jsonrpc: "2.0",
      id: body.id,
      result: {
        _meta: { "io.modelcontextprotocol/serverInfo": { name: "rotta", version } },
        content: [{ type: "text", text: JSON.stringify({ items }) }],
        structuredContent: { items },
      },
    });
  }) as typeof fetch;

const changed = (detail: string): StepResult => ({ status: "changed", detail, summary: detail });

/** A Codex-like agent: it registers the relay itself, and `registered` is the command it runs. */
const codexLike = (state: { registered: string }): HarnessAdapter => ({
  name: "codex",
  title: "Codex",
  detect: () => Effect.succeed({ installed: true, detail: "/bin/codex" }),
  register: (context) =>
    Effect.sync(() => {
      state.registered = context.relay("codex").command;
      return changed("registered the relay");
    }),
  installSkills: () => Effect.succeed({ status: "unchanged", detail: "installed" }),
  remove: () => Effect.die("doctor removed an agent"),
  installedVersion: () =>
    Effect.succeed({
      integration: "rotta@rotta",
      version: "2026.12.3",
      updateFix: () => "update it",
    }),
  registration: (context) =>
    Effect.sync(() => ({
      matches: state.registered === context.relay("codex").command,
      detail: `Codex runs ${state.registered}`,
    })),
});

/**
 * A pi-like agent whose integration is at `state.version`; setting it up
 * moves it to `to`, or fails when `to` is an Error.
 */
const piLike = (state: { version: string }, to: string | Error | undefined): HarnessAdapter => ({
  name: "pi",
  title: "pi",
  detect: () => Effect.succeed({ installed: true, detail: "/bin/pi" }),
  register: () =>
    Effect.sync((): StepResult => {
      if (to instanceof Error) return { status: "failed", detail: to.message };
      if (to !== undefined) state.version = to;
      return changed(`updated pi-rotta to ${state.version}`);
    }),
  installSkills: () => Effect.succeed({ status: "skipped", detail: "the extension has them" }),
  remove: () => Effect.die("doctor removed an agent"),
  installedVersion: () =>
    Effect.sync(() => ({
      integration: "pi-rotta",
      version: state.version,
      updateFix: (expected: string) => `update pi-rotta to ${expected}`,
    })),
});

/** A stand-in for the compiled CLI: prints its version. */
const fakeBinary = (s: ScratchHome) =>
  promise(async () => {
    const file = join(s.home, "dist", "rotta-host");
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, '#!/bin/sh\necho "rotta 2026.12.3"\n', { mode: 0o755 });
    return { kind: "binary", path: file } satisfies RunningCli;
  });

/** Where setup copies the binary in the scratch home. */
const installed = (s: ScratchHome) => join(s.home, ".local", "share", "rotta", "bin", "rotta");

/**
 * A machine with every problem doctor fixes, and a repository whose
 * `.mcp.json` registers another rotta server: the copied relay is gone,
 * Codex runs /bin/false, pi's integration is behind, and credentials.json
 * is mode 644.
 */
const broken = (s: ScratchHome) =>
  Effect.gen(function* () {
    yield* promise(() =>
      s.writeConfig({ url: "http://127.0.0.1:8787/mcp", relay: { command: installed(s) } }),
    );
    yield* promise(async () => {
      await writeFile(s.credentialsFile, '{"servers":{}}\n');
      await chmod(s.credentialsFile, 0o644);
    });
    const repo = yield* promise(() =>
      s.repository("src/rotta", { origin: "git@github.com:me/rotta.git" }),
    );
    yield* promise(async () => {
      await writeFile(
        join(repo, ".mcp.json"),
        JSON.stringify({
          mcpServers: { rotta: { type: "http", url: "https://other.example/mcp" } },
        }),
      );
      // The relay, registered by a repository above it, isn't another server.
      await writeFile(
        join(s.home, "src", ".mcp.json"),
        JSON.stringify({ mcpServers: { rotta: { command: "rotta", args: ["mcp"] } } }),
      );
    });
    return repo;
  });

const byName = (report: DoctorReport): Readonly<Record<string, DoctorCheck>> =>
  Object.fromEntries(report.checks.map((check) => [check.name, check]));

const options = (
  s: ScratchHome,
  repo: string,
  adapters: ReadonlyArray<HarnessAdapter>,
  cli: RunningCli,
): DoctorOptions => ({
  env: s.env,
  cwd: repo,
  adapters,
  cli,
  release: "2026.12.3",
  fetchFn: fakeServer(),
  log: () => {},
});

describe("rotta doctor", () => {
  it.live("names each problem with its fix, and changes nothing without being asked to", () =>
    Effect.gen(function* () {
      const s = yield* scratch;
      const repo = yield* broken(s);
      const cli = yield* fakeBinary(s);
      const codex = { registered: "/bin/false" };
      const report = yield* runDoctor(
        options(s, repo, [codexLike(codex), piLike({ version: "2026.12.2" }, "2026.12.3")], cli),
      );
      const checks = byName(report);
      assert.isFalse(report.ok);
      assert.deepStrictEqual(report.fixes, []);
      for (const name of ["server", "sign_in", "project", "config", "integration:codex"]) {
        assert.strictEqual(checks[name]?.status, "ok", name);
      }
      assert.include(checks["relay"], { status: "problem", fix: "run `rotta setup`" });
      assert.include(checks["relay"]?.detail, "doesn't exist");
      assert.include(checks["relay"]?.repair, `copy this CLI to ${installed(s)}`);
      assert.include(checks["credentials"], {
        status: "problem",
        mode: "644",
        fix: `run \`chmod 600 ${s.credentialsFile}\``,
      });
      assert.isString(checks["credentials"]?.repair);
      assert.include(checks["registration:codex"], { status: "problem", title: "Codex relay" });
      assert.isString(checks["registration:codex"]?.repair);
      assert.include(checks["integration:pi"], {
        status: "problem",
        installed: "2026.12.2",
        expected: "2026.12.3",
        fix: "update pi-rotta to 2026.12.3",
      });
      assert.isString(checks["integration:pi"]?.repair);
      // The repository's .mcp.json is the repository's: a fix by hand.
      assert.include(checks["mcp_json"], { status: "problem" });
      assert.include(checks["mcp_json"]?.detail, "https://other.example/mcp");
      assert.notInclude(checks["mcp_json"]?.detail, join(s.home, "src", ".mcp.json"));
      assert.isUndefined(checks["mcp_json"]?.repair);
      // Nothing changed.
      assert.strictEqual(codex.registered, "/bin/false");
      assert.strictEqual((yield* promise(() => stat(s.credentialsFile))).mode & 0o777, 0o644);
      assert.isTrue(yield* promise(() => missing(installed(s))));
    }).pipe(withServices),
  );

  it.live("fixes what it can with --fix, checks again, and leaves the rest", () =>
    Effect.gen(function* () {
      const s = yield* scratch;
      const repo = yield* broken(s);
      const cli = yield* fakeBinary(s);
      const codex = { registered: "/bin/false" };
      const pi = { version: "2026.12.2" };
      const report = yield* runDoctor({
        ...options(s, repo, [codexLike(codex), piLike(pi, "2026.12.3")], cli),
        fix: "all",
      });
      assert.deepStrictEqual(
        report.fixes.map((fix) => [fix.check, fix.status]),
        [
          ["credentials", "fixed"],
          ["relay", "fixed"],
          ["registration:codex", "fixed"],
          ["integration:pi", "fixed"],
        ],
      );
      const checks = byName(report);
      for (const name of ["credentials", "relay", "integration:pi", "registration:codex"]) {
        assert.strictEqual(checks[name]?.status, "ok", name);
      }
      assert.include(checks["relay"], { command: installed(s), version: "2026.12.3" });
      assert.strictEqual(codex.registered, installed(s));
      assert.strictEqual((yield* promise(() => stat(s.credentialsFile))).mode & 0o777, 0o600);
      assert.include(
        yield* promise(() => readFile(join(dirname(s.configFile), "relay"), "utf8")),
        `command=${installed(s)}\n`,
      );
      // Only the repository's .mcp.json is left.
      assert.deepStrictEqual(
        report.checks.filter((check) => check.status === "problem").map((check) => check.name),
        ["mcp_json"],
      );
      assert.isFalse(report.ok);

      yield* promise(() => writeFile(join(repo, ".mcp.json"), "{}"));
      const after = yield* runDoctor(
        options(s, repo, [codexLike(codex), piLike(pi, undefined)], cli),
      );
      assert.isTrue(after.ok, JSON.stringify(after.checks.filter((c) => c.status === "problem")));
    }).pipe(withServices),
  );

  it.live("counts the relay run with another server's ROTTA_MCP_URL as another server", () =>
    Effect.gen(function* () {
      const s = yield* scratch;
      const repo = yield* broken(s);
      const cli = yield* fakeBinary(s);
      const relay = (url: string) =>
        JSON.stringify({
          mcpServers: { rotta: { command: "rotta", args: ["mcp"], env: { ROTTA_MCP_URL: url } } },
        });
      yield* promise(async () => {
        await writeFile(join(repo, ".mcp.json"), relay("https://other.example"));
        // The server this directory uses, spelled without its /mcp path, isn't another.
        await writeFile(join(s.home, "src", ".mcp.json"), relay("http://127.0.0.1:8787"));
      });
      const report = yield* runDoctor(options(s, repo, [], cli));
      const check = byName(report)["mcp_json"];
      assert.include(check, { status: "problem" });
      assert.include(check?.detail, "ROTTA_MCP_URL https://other.example");
      assert.notInclude(check?.detail, join(s.home, "src", ".mcp.json"));

      // Claude Code expands a reference to the environment, as doctor does.
      const env = {
        ...s.env,
        SHARED: "http://127.0.0.1:8787/mcp",
        ELSEWHERE: "https://other.example",
      };
      const mcpCheck = (value: string) =>
        Effect.gen(function* () {
          yield* promise(() => writeFile(join(repo, ".mcp.json"), relay(value)));
          const found = yield* runDoctor({ ...options(s, repo, [], cli), env });
          return byName(found)["mcp_json"]?.status;
        });
      assert.strictEqual(yield* mcpCheck("${SHARED}"), "ok");
      assert.strictEqual(yield* mcpCheck("${UNSET:-http://127.0.0.1:8787}"), "ok");
      // An unset variable with no default can't be told apart from this server.
      assert.strictEqual(yield* mcpCheck("${UNSET}"), "ok");
      assert.strictEqual(yield* mcpCheck("${ELSEWHERE}"), "problem");
      // A variable set to nothing leaves the relay on the config file's URL.
      yield* promise(() => writeFile(join(repo, ".mcp.json"), relay("${EMPTY}")));
      const empty = yield* runDoctor({ ...options(s, repo, [], cli), env: { ...env, EMPTY: "" } });
      assert.strictEqual(byName(empty)["mcp_json"]?.status, "ok");
      // The relay named through a reference is the relay.
      yield* promise(() =>
        writeFile(
          join(repo, ".mcp.json"),
          JSON.stringify({
            mcpServers: {
              rotta: { command: "${ROTTA_BIN}", args: ["${ROTTA_TEST_SUBCOMMAND:-mcp}"] },
            },
          }),
        ),
      );
      const named = yield* runDoctor({
        ...options(s, repo, [], cli),
        env: { ...env, ROTTA_BIN: "/opt/rotta/bin/rotta" },
      });
      assert.strictEqual(byName(named)["mcp_json"]?.status, "ok");
    }).pipe(withServices),
  );

  it.live("finds a relay record no integration of this release can run", () =>
    Effect.gen(function* () {
      const s = yield* scratch;
      const repo = yield* promise(() =>
        s.repository("src/rotta", { origin: "git@github.com:me/rotta.git" }),
      );
      const cli = yield* fakeBinary(s);
      const relayWith = (relay: unknown) =>
        Effect.gen(function* () {
          yield* promise(() => s.writeConfig({ url: "http://127.0.0.1:8787/mcp", relay }));
          return byName(yield* runDoctor(options(s, repo, [], cli)))["relay"];
        });

      // An earlier rotta's record: setup replaces it once the integrations are on this release.
      const earlier = yield* relayWith({ node: "/bin/node", cli: "/opt/rotta/main.js" });
      assert.include(earlier, { status: "problem", earlier: true });
      assert.include(earlier?.fix, "rotta setup");
      assert.isUndefined(earlier?.repair);

      const relative = yield* relayWith({ command: "rotta" });
      assert.include(relative, { status: "problem", fix: "run `rotta setup`" });
      assert.include(relative?.detail, "absolute path");
      assert.isString(relative?.repair);

      // A command that runs, but isn't rotta.
      const other = join(s.home, "bin", "node");
      yield* promise(async () => {
        await mkdir(dirname(other), { recursive: true });
        await writeFile(other, '#!/bin/sh\necho "v24.0.0"\n', { mode: 0o755 });
      });
      const notRotta = yield* relayWith({ command: other });
      assert.include(notRotta, { status: "problem" });
      assert.include(notRotta?.detail, "isn't rotta");
      assert.isString(notRotta?.repair);
    }).pipe(withServices),
  );

  it.live("turns an integration that's turned off back on", () =>
    Effect.gen(function* () {
      const s = yield* scratch;
      yield* promise(() => s.writeConfig({ url: "http://127.0.0.1:8787/mcp" }));
      const repo = yield* promise(() =>
        s.repository("src/rotta", { origin: "git@github.com:me/rotta.git" }),
      );
      const cli = yield* fakeBinary(s);
      const codex = { registered: "/bin/false", disabled: true };
      const adapter: HarnessAdapter = {
        ...codexLike(codex),
        register: (context) =>
          Effect.sync(() => {
            codex.registered = context.relay("codex").command;
            codex.disabled = false;
            return changed("enabled rotta@rotta");
          }),
        installedVersion: () =>
          Effect.sync(() => ({
            integration: "rotta@rotta",
            version: "2026.12.3",
            disabled: codex.disabled,
            updateFix: () => "update it",
          })),
      };
      const found = byName(yield* runDoctor(options(s, repo, [adapter], cli)))["integration:codex"];
      assert.include(found, { status: "problem", disabled: true, fix: "run `rotta setup`" });
      assert.include(found?.detail, "turned off");
      assert.isString(found?.repair);
      assert.isTrue(codex.disabled);

      const report = yield* runDoctor({ ...options(s, repo, [adapter], cli), fix: "all" });
      assert.deepInclude(
        report.fixes.map((fix) => [fix.check, fix.status]),
        ["integration:codex", "fixed"],
      );
      assert.strictEqual(byName(report)["integration:codex"]?.status, "ok");
      assert.isFalse(codex.disabled);

      // Turned off and behind: both are said, and one fix does both.
      const behind: HarnessAdapter = {
        ...adapter,
        installedVersion: () =>
          Effect.succeed({
            integration: "rotta@rotta",
            version: "2026.12.2",
            disabled: true,
            updateFix: () => "update it",
          }),
      };
      const both = byName(yield* runDoctor(options(s, repo, [behind], cli)))["integration:codex"];
      assert.include(both, { status: "problem", disabled: true, installed: "2026.12.2" });
      assert.include(both?.detail, "also turned off");
      assert.include(both?.repair, "turn on and update rotta@rotta");
    }).pipe(withServices),
  );

  it.live("asks before each fix, and leaves the ones it's told not to make", () =>
    Effect.gen(function* () {
      const s = yield* scratch;
      const repo = yield* broken(s);
      const cli = yield* fakeBinary(s);
      const codex = { registered: "/bin/false" };
      const asked: Array<string> = [];
      let shown = 0;
      const report = yield* runDoctor({
        ...options(s, repo, [codexLike(codex), piLike({ version: "2026.12.2" }, "2026.12.3")], cli),
        fix: "ask",
        beforeAsking: (first) =>
          Effect.sync(() => {
            shown++;
            assert.deepStrictEqual(first.fixes, []);
          }),
        confirm: (check) =>
          Effect.sync(() => {
            asked.push(check.name);
            return check.name === "credentials";
          }),
      });
      assert.strictEqual(shown, 1);
      assert.deepStrictEqual(asked, [
        "credentials",
        "relay",
        "registration:codex",
        "integration:pi",
      ]);
      assert.deepStrictEqual(
        report.fixes.map((fix) => [fix.check, fix.status]),
        [
          ["credentials", "fixed"],
          ["relay", "declined"],
          ["registration:codex", "declined"],
          ["integration:pi", "declined"],
        ],
      );
      assert.strictEqual(byName(report)["credentials"]?.status, "ok");
      assert.strictEqual(byName(report)["relay"]?.status, "problem");
      assert.strictEqual(codex.registered, "/bin/false");
    }).pipe(withServices),
  );

  it.live("reports a fix that failed, and an integration it couldn't bring up", () =>
    Effect.gen(function* () {
      const s = yield* scratch;
      const repo = yield* broken(s);
      const cli = yield* fakeBinary(s);
      const report = yield* runDoctor({
        ...options(
          s,
          repo,
          [
            codexLike({ registered: "/bin/false" }),
            piLike({ version: "2026.12.2" }, new Error("pi update failed")),
          ],
          cli,
        ),
        fix: "all",
      });
      const pi = report.fixes.find((fix) => fix.check === "integration:pi");
      assert.include(pi, { status: "failed", detail: "pi update failed" });
      // Its fix ran, so what's left is the fix by hand.
      assert.include(byName(report)["integration:pi"], {
        status: "problem",
        fix: "update pi-rotta to 2026.12.3",
      });
      assert.notProperty(byName(report)["integration:pi"], "repair");
      assert.match(
        doctorText(report, textStyle(false)),
        /✗ pi +pi-rotta is 2026\.12\.2, and this CLI is 2026\.12\.3\n +Fix: update pi-rotta to 2026\.12\.3\n/,
      );
    }).pipe(withServices),
  );

  it.live("counts a fix that ran but left its problem as failed", () =>
    Effect.gen(function* () {
      const s = yield* scratch;
      const repo = yield* broken(s);
      const report = yield* runDoctor({
        ...options(
          s,
          repo,
          [codexLike({ registered: "/bin/false" }), piLike({ version: "2026.12.2" }, undefined)],
          yield* fakeBinary(s),
        ),
        fix: "all",
      });
      const pi = report.fixes.find((fix) => fix.check === "integration:pi");
      assert.strictEqual(pi?.status, "failed");
      assert.include(pi?.detail, "but the problem is still there");
      assert.strictEqual(byName(report)["integration:pi"]?.status, "problem");
    }).pipe(withServices),
  );

  it.live("reports an invalid config file once, and doesn't fix what depends on it", () =>
    Effect.gen(function* () {
      const s = yield* scratch;
      const repo = yield* promise(() =>
        s.repository("src/rotta", { origin: "git@github.com:me/rotta.git" }),
      );
      yield* promise(() => s.writeConfig("{ not json"));
      const report = yield* runDoctor({
        env: s.env,
        cwd: repo,
        adapters: [],
        cli: yield* fakeBinary(s),
        fetchFn: fakeServer(),
        fix: "all",
        log: () => {},
      });
      const checks = byName(report);
      assert.include(checks["config"], { status: "problem" });
      assert.include(checks["config"]?.detail, "isn't JSON");
      assert.include(checks["config"]?.fix, `correct ${s.configFile}`);
      for (const name of ["server", "project", "relay"]) {
        assert.strictEqual(checks[name]?.status, "unknown", name);
      }
      assert.deepStrictEqual(
        report.checks.filter((check) => check.status === "problem").map((check) => check.name),
        ["config"],
      );
      assert.deepStrictEqual(report.fixes, []);
      assert.strictEqual(yield* promise(() => readFile(s.configFile, "utf8")), "{ not json");
    }).pipe(withServices),
  );

  it.live("writes the relay file again when it doesn't hold config.json's record", () =>
    Effect.gen(function* () {
      const s = yield* scratch;
      const repo = yield* promise(() =>
        s.repository("src/rotta", { origin: "git@github.com:me/rotta.git" }),
      );
      const cli = yield* fakeBinary(s);
      yield* promise(() =>
        s.writeConfig({ url: "http://127.0.0.1:8787/mcp", relay: { command: cli.path } }),
      );
      const before = yield* runDoctor(options(s, repo, [], cli));
      assert.include(byName(before)["relay"], { status: "problem" });
      assert.include(byName(before)["relay"]?.detail, "is missing");
      const after = yield* runDoctor({ ...options(s, repo, [], cli), fix: "all" });
      assert.include(byName(after)["relay"], { status: "ok", command: cli.path });
      assert.include(
        yield* promise(() => readFile(join(dirname(s.configFile), "relay"), "utf8")),
        `command=${cli.path}\n`,
      );
      assert.isTrue(after.ok);
    }).pipe(withServices),
  );
});

describe("rotta doctor's release check", () => {
  const server = (version: string) =>
    ({ status: "ok", detail: "it answers", url: "http://x/mcp", version }) as const;

  it("compares release versions, naming the side to update", () => {
    assert.include(checkRelease({ cli: { version: "2026.12.3" }, server: server("2026.12.3") }), {
      status: "ok",
    });
    const older = checkRelease({ cli: { version: "2026.12.3" }, server: server("2026.12.2") });
    assert.include(older, { status: "problem" });
    assert.include(older.fix, "update the server to 2026.12.3");
    const newer = checkRelease({ cli: { version: "2026.12.2" }, server: server("2026.12.3") });
    assert.include(newer, { status: "problem" });
    assert.include(newer.fix, "update this CLI to 2026.12.3");
  });

  it("shows a dev build on either side without comparing it", () => {
    const dev = "dev abc1234 2026-12-07T10:00:00Z";
    for (const [cli, srv] of [
      [dev, "2026.12.3"],
      ["2026.12.3", dev],
    ] as const) {
      const check = checkRelease({ cli: { version: cli }, server: server(srv) });
      assert.include(check, { status: "ok", cli, server: srv });
      assert.include(check.detail, "a dev build isn't compared");
    }
  });

  it("can't compare with a server that didn't answer", () => {
    const check = checkRelease({
      cli: { version: "2026.12.3" },
      server: { status: "problem", detail: "it doesn't answer", answers: false },
    });
    assert.strictEqual(check.status, "unknown");
  });
});

describe("rotta doctor's readable text", () => {
  const plain = textStyle(false);
  const report: DoctorReport = {
    cli: { version: "2026.12.3" },
    config: { file: "/home/a/.config/rotta/config.json", exists: true },
    checks: [
      {
        name: "server",
        title: "Server",
        group: "connection",
        status: "ok",
        detail: "it answers",
        url: "http://127.0.0.1:8787/mcp",
        source: "config",
        version: "2026.12.3",
      },
      {
        name: "project",
        title: "Project",
        group: "connection",
        status: "ok",
        detail: "from the origin remote; the server has it",
        project: "rotta",
      },
      {
        name: "credentials",
        title: "Credentials",
        group: "machine",
        status: "problem",
        detail: "credentials.json has mode 644",
        fix: "run `chmod 600 credentials.json`",
        repair: "make credentials.json readable only by you, with chmod 600",
      },
      {
        name: "mcp_json",
        title: "Project MCP",
        group: "machine",
        status: "problem",
        detail: "/r/.mcp.json registers a rotta server",
        fix: "remove it",
      },
      {
        name: "integration:pi",
        title: "pi",
        group: "agents",
        status: "none",
        detail: "no pi on PATH",
      },
    ],
    fixes: [],
    ok: false,
  };

  it("shows each group of checks, a problem's fix, and which ones doctor makes", () => {
    assert.strictEqual(
      doctorText(report, plain),
      [
        "rotta 2026.12.3",
        "Config: /home/a/.config/rotta/config.json",
        "",
        "✓ Server       http://127.0.0.1:8787/mcp, version 2026.12.3",
        "✓ Project      rotta, from the origin remote; the server has it",
        "",
        "✗ Credentials  credentials.json has mode 644",
        "               Fix: make credentials.json readable only by you, with chmod 600 (`rotta doctor --fix` does this)",
        "✗ Project MCP  /r/.mcp.json registers a rotta server",
        "               Fix: remove it",
        "",
        "– pi           not installed",
        "",
        "2 problems. `rotta doctor --fix` fixes 1 of them; fix the others by hand.",
      ].join("\n"),
    );
  });

  it("lists the fixes it tried, and what's left", () => {
    const text = doctorText(
      {
        ...report,
        checks: report.checks.filter((check) => check.name !== "credentials"),
        fixes: [
          {
            check: "credentials",
            title: "Credentials",
            repair: "make credentials.json readable only by you, with chmod 600",
            status: "fixed",
            detail: "made credentials.json readable only by you",
          },
          {
            check: "relay",
            title: "Relay",
            repair: "copy this CLI",
            status: "declined",
          },
        ],
      },
      plain,
    );
    assert.include(
      text,
      "Fixes:\n✓ Credentials  made credentials.json readable only by you\n– Relay        not fixed: you said no to copy this CLI",
    );
    assert.isTrue(text.endsWith("1 problem left: fix it by hand, then run `rotta doctor` again."));
  });
});

describe("rotta doctor, as a process", () => {
  it("reports without fixing when it can't ask, and exits 1 while a problem is left", async () => {
    const s = await scratchHome();
    await s.writeConfig({ url: "http://127.0.0.1:1/mcp" });
    const env = { ...s.env, PATH: "/usr/bin:/bin" };
    const json = await runCli(["doctor", "--json", s.home], { env });
    assert.strictEqual(json.code, 1, json.stderr);
    const report = JSON.parse(json.stdout) as DoctorReport;
    assert.isFalse(report.ok);
    assert.deepStrictEqual(report.fixes, []);
    assert.include(
      report.checks.find((check) => check.name === "relay"),
      { status: "problem" },
    );
    // Not a terminal: it reports, and fixes nothing.
    const text = await runCli(["doctor", "--no-json", s.home], { env });
    assert.strictEqual(text.code, 1, text.stderr);
    assert.match(text.stdout, /^rotta dev /);
    assert.include(text.stdout, "✗ Relay");
    assert.include(text.stdout, "`rotta doctor --fix` fixes");
    assert.isTrue(await missing(join(dirname(s.configFile), "relay")));
  });
});
