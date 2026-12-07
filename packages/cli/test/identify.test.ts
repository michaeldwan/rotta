// `identify`, which works out a directory's server URL, project, host,
// harness and hooks, and the `rotta identify` command. Every case runs
// against temporary directories and git repositories, in a scratch home
// (home.ts).
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { mkdir, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { hookValues } from "../src/config.ts";
import {
  harnessOfCommand,
  identify,
  type IdentifyOptions,
  repositoryName,
  type Identity,
  type ProcessEntry,
} from "../src/identify.ts";
import { type ScratchHome, scratchHome } from "./home.ts";
import { runCli } from "./processes.ts";
import { withServices } from "./services.ts";

const scratch = Effect.promise(scratchHome);

/** `identify` with the platform's services. */
const identifyWith = (options: IdentifyOptions) => withServices(identify(options));

/** `identify` in `cwd`, with no process table so the harness comes from `env` alone. */
const run = (cwd: string, env: Record<string, string>) =>
  identifyWith({ cwd, env, processes: Effect.succeed(undefined) });

/** A directory under the scratch home (`ScratchHome.directory`). */
const directory = (s: ScratchHome, ...segments: ReadonlyArray<string>) =>
  Effect.promise(() => s.directory(...segments));

/** A repository under the scratch home (`ScratchHome.repository`). */
const repository = (s: ScratchHome, ...args: Parameters<ScratchHome["repository"]>) =>
  Effect.promise(() => s.repository(...args));

const writeConfig = (s: ScratchHome, config: unknown) =>
  Effect.promise(() => s.writeConfig(config));

describe("an invalid config file", () => {
  it.effect(
    "leaves the url and project missing, naming the file and why, rather than using other sources",
    () =>
      Effect.gen(function* () {
        const s = yield* scratch;
        // A paths rule that routes the tree to acme/web, in a file that is invalid as a whole.
        yield* writeConfig(s, {
          url: "https://file.example/mcp",
          paths: { "~/src/acme": { project: "acme/web", url: 5 } },
        });
        const repo = yield* repository(s, "src/acme/site", {
          origin: "git@github.com:me/other.git",
        });
        const identity = yield* run(repo, s.env);
        assert.isUndefined(identity.url.value);
        assert.isUndefined(identity.project.value);
        for (const found of [identity.url, identity.project]) {
          assert.include(found.value === undefined ? found.missing : "", s.configFile);
          assert.include(found.value === undefined ? found.missing : "", "isn't a string");
          assert.include(found.value === undefined ? found.fix : "", "correct");
        }
        assert.isFalse(identity.ready);
        // The environment's overrides still apply.
        const env = yield* run(repo, {
          ...s.env,
          ROTTA_MCP_URL: "https://env.example/mcp",
          ROTTA_PROJECT: "p",
        });
        assert.strictEqual(env.url.value, "https://env.example/mcp");
        assert.strictEqual(env.project.value, "p");
      }),
  );
});

describe("the url", () => {
  it.effect("comes from ROTTA_MCP_URL before the config file", () =>
    Effect.gen(function* () {
      const s = yield* scratch;
      yield* writeConfig(s, { url: "https://file.example/mcp" });
      const identity = yield* run(yield* directory(s, "a"), {
        ...s.env,
        ROTTA_MCP_URL: "https://env.example/mcp",
      });
      assert.deepStrictEqual(identity.url, {
        value: "https://env.example/mcp",
        source: "ROTTA_MCP_URL",
      });
    }),
  );

  it.effect("comes from the config file's top-level url", () =>
    Effect.gen(function* () {
      const s = yield* scratch;
      yield* writeConfig(s, { url: "https://file.example/mcp" });
      const identity = yield* run(yield* directory(s, "a"), s.env);
      assert.deepStrictEqual(identity.url, {
        value: "https://file.example/mcp",
        source: "config",
        file: s.configFile,
      });
      assert.deepStrictEqual(identity.config, { file: s.configFile, exists: true });
    }),
  );

  it.effect(
    "comes from the longest matching paths prefix, by whole segments, before the top-level url",
    () =>
      Effect.gen(function* () {
        const s = yield* scratch;
        yield* writeConfig(s, {
          url: "https://top.example/mcp",
          paths: {
            "~/src": { url: "https://src.example/mcp" },
            "~/src/acme": { url: "https://acme.example/mcp" },
            "~/src/acme/web": { project: "web" },
          },
        });
        const url = (...segments: ReadonlyArray<string>) =>
          Effect.flatMap(directory(s, ...segments), (dir) =>
            Effect.map(run(dir, s.env), (identity) => identity.url),
          );
        assert.deepStrictEqual(yield* url("src", "acme", "web", "lib"), {
          value: "https://acme.example/mcp",
          source: "paths",
          file: s.configFile,
          path: "~/src/acme",
        });
        assert.strictEqual((yield* url("src", "acme")).value, "https://acme.example/mcp");
        assert.strictEqual((yield* url("src", "acme-other")).value, "https://src.example/mcp");
        assert.strictEqual((yield* url("elsewhere")).value, "https://top.example/mcp");
      }),
  );

  it.effect("is read from ~/.config without XDG_CONFIG_HOME", () =>
    Effect.gen(function* () {
      const s = yield* scratch;
      yield* writeConfig(s, { url: "https://home.example/mcp" });
      const { XDG_CONFIG_HOME: _, ...env } = s.env;
      const identity = yield* run(yield* directory(s, "a"), env);
      assert.strictEqual(identity.url.value, "https://home.example/mcp");
      assert.strictEqual(identity.config.file, s.configFile);
    }),
  );

  it.effect("is read from XDG_CONFIG_HOME when set", () =>
    Effect.gen(function* () {
      const s = yield* scratch;
      yield* writeConfig(s, { url: "https://home.example/mcp" });
      const xdg = yield* directory(s, "xdg");
      yield* Effect.promise(async () => {
        await mkdir(join(xdg, "rotta"));
        await writeFile(
          join(xdg, "rotta", "config.json"),
          JSON.stringify({ url: "https://xdg.example/mcp" }),
        );
      });
      const identity = yield* run(yield* directory(s, "a"), { ...s.env, XDG_CONFIG_HOME: xdg });
      assert.strictEqual(identity.url.value, "https://xdg.example/mcp");
      assert.strictEqual(identity.config.file, join(xdg, "rotta", "config.json"));
    }),
  );

  it.effect("is missing without a source, with a fix naming the config command and file", () =>
    Effect.gen(function* () {
      const s = yield* scratch;
      const identity = yield* run(yield* directory(s, "a"), s.env);
      assert.isUndefined(identity.url.value);
      assert.include("fix" in identity.url ? identity.url.fix : "", "rotta config set url");
      assert.include("fix" in identity.url ? identity.url.fix : "", s.configFile);
      assert.deepStrictEqual(identity.config, { file: s.configFile, exists: false });
      assert.isFalse(identity.ready);
    }),
  );

  it.effect("is missing when the value isn't an http URL", () =>
    Effect.gen(function* () {
      const s = yield* scratch;
      yield* writeConfig(s, { url: "ftp://file.example" });
      const identity = yield* run(yield* directory(s, "a"), s.env);
      assert.isUndefined(identity.url.value);
      assert.include("missing" in identity.url ? identity.url.missing : "", "ftp://file.example");
    }),
  );

  it.effect("names the paths rule, not the global URL, as the fix for a rule's bad URL", () =>
    Effect.gen(function* () {
      const s = yield* scratch;
      const dir = yield* directory(s, "a");
      yield* writeConfig(s, {
        url: "https://rotta.example/mcp",
        paths: { [dir]: { url: "ftp://x" } },
      });
      const identity = yield* run(dir, s.env);
      assert.isUndefined(identity.url.value);
      assert.include("fix" in identity.url ? identity.url.fix : "", `--path ${dir}`);
    }),
  );

  it.effect("ignores a config file that isn't valid, saying why", () =>
    Effect.gen(function* () {
      const s = yield* scratch;
      const dir = yield* directory(s, "a");
      yield* writeConfig(s, "{ not json");
      const identity = yield* run(dir, s.env);
      assert.isTrue(identity.config.exists);
      assert.include(identity.config.error ?? "", "isn't JSON");
      assert.isUndefined(identity.url.value);
      yield* writeConfig(s, { paths: { "~": "https://x.example/mcp" } });
      assert.include((yield* run(dir, s.env)).config.error ?? "", 'paths["~"]');
      yield* writeConfig(s, { paths: { "src/acme": { project: "acme" } } });
      assert.include((yield* run(dir, s.env)).config.error ?? "", "absolute");
    }),
  );
});

describe("the project", () => {
  it.effect("comes from ROTTA_PROJECT first", () =>
    Effect.gen(function* () {
      const s = yield* scratch;
      const dir = yield* repository(s, "r", {
        origin: "git@github.com:me/rotta.git",
        config: "fizz",
      });
      assert.deepStrictEqual((yield* run(dir, { ...s.env, ROTTA_PROJECT: "buzz" })).project, {
        value: "buzz",
        source: "ROTTA_PROJECT",
      });
    }),
  );

  it.effect("comes from the longest matching paths rule, before git config and origin", () =>
    Effect.gen(function* () {
      const s = yield* scratch;
      yield* writeConfig(s, {
        paths: { "~/src": { project: "src" }, "~/src/acme": { project: "acme/web" } },
      });
      const repo = yield* repository(s, "src/acme/r", {
        origin: "git@github.com:me/rotta.git",
        config: "fizz",
      });
      assert.deepStrictEqual((yield* run(repo, s.env)).project, {
        value: "acme/web",
        source: "paths",
        file: s.configFile,
        path: "~/src/acme",
      });
      const project = (...segments: ReadonlyArray<string>) =>
        Effect.flatMap(directory(s, ...segments), (dir) =>
          Effect.map(run(dir, s.env), (identity) => identity.project.value),
        );
      assert.strictEqual(yield* project("src", "notes"), "src");
      assert.strictEqual(yield* project("src", "acme-other"), "src");
    }),
  );

  it.effect("comes from git config rotta.project, shared by worktrees, before origin", () =>
    Effect.gen(function* () {
      const s = yield* scratch;
      const repo = yield* repository(s, "r", {
        origin: "git@github.com:me/rotta.git",
        config: "fizz",
      });
      const expected = { value: "fizz", source: "git config" } as const;
      assert.deepStrictEqual((yield* run(repo, s.env)).project, expected);
      assert.deepStrictEqual((yield* run(s.worktree(repo, "wt"), s.env)).project, expected);
    }),
  );

  it.effect("comes from the origin remote's repository name", () =>
    Effect.gen(function* () {
      const s = yield* scratch;
      const repo = yield* repository(s, "r", { origin: "https://github.com/me/rotta.git/" });
      yield* Effect.promise(() => mkdir(join(repo, "sub")));
      assert.deepStrictEqual((yield* run(join(repo, "sub"), s.env)).project, {
        value: "rotta",
        source: "origin",
        remote: "https://github.com/me/rotta.git/",
      });
    }),
  );

  it.effect("is missing for a name the server would refuse, without falling through", () =>
    Effect.gen(function* () {
      const s = yield* scratch;
      const repo = yield* repository(s, "r", {
        origin: "git@github.com:me/rotta.git",
        config: "café",
      });
      const project = (yield* run(repo, s.env)).project;
      assert.isUndefined(project.value);
      assert.include("missing" in project ? project.missing : "", "café");
      const env = (yield* run(repo, { ...s.env, ROTTA_PROJECT: "scratch/_" })).project;
      assert.isUndefined(env.value);
      assert.include("fix" in env ? env.fix : "", "ROTTA_PROJECT");
    }),
  );

  it.effect("is missing in a repository without a source, with git config as the fix", () =>
    Effect.gen(function* () {
      const s = yield* scratch;
      const project = (yield* run(yield* repository(s, "r"), s.env)).project;
      assert.isUndefined(project.value);
      assert.include("fix" in project ? project.fix : "", "git config rotta.project <name>");
    }),
  );

  it.effect("is missing outside a repository, with a paths rule for the directory as the fix", () =>
    Effect.gen(function* () {
      const s = yield* scratch;
      const dir = yield* directory(s, "plain");
      const project = (yield* run(dir, s.env)).project;
      assert.isUndefined(project.value);
      assert.include(
        "fix" in project ? project.fix : "",
        `rotta config set project <name> --path ${dir}`,
      );
    }),
  );

  it.effect("is missing in a directory that doesn't exist", () =>
    Effect.gen(function* () {
      const s = yield* scratch;
      const project = (yield* run(join(s.home, "gone"), s.env)).project;
      assert.isUndefined(project.value);
      assert.include("missing" in project ? project.missing : "", "doesn't exist");
    }),
  );

  it.effect("makes the identity ready with a url", () =>
    Effect.gen(function* () {
      const s = yield* scratch;
      const repo = yield* repository(s, "r", { config: "fizz" });
      const identity = yield* run(repo, { ...s.env, ROTTA_MCP_URL: "http://127.0.0.1:8787/mcp" });
      assert.isTrue(identity.ready);
    }),
  );
});

describe("repositoryName", () => {
  it.each([
    ["git@github.com:me/rotta.git", "rotta"],
    ["git@github.com:me/rotta/", "rotta"],
    ["git@github.com:me/rotta.git/", "rotta"],
    ["https://github.com/me/rotta", "rotta"],
    ["https://github.com/me/rotta.git//", "rotta"],
    ["../My Repo", "My Repo"],
  ])("%s is %s", (remote, name) => {
    assert.strictEqual(repositoryName(remote), name);
  });
});

describe("the host", () => {
  it.effect("is ROTTA_HOST, else the hostname up to its first dot", () =>
    Effect.gen(function* () {
      const s = yield* scratch;
      const dir = yield* directory(s, "a");
      assert.deepStrictEqual((yield* run(dir, { ...s.env, ROTTA_HOST: "box" })).host, {
        value: "box",
        source: "ROTTA_HOST",
      });
      assert.deepStrictEqual((yield* run(dir, s.env)).host, {
        value: hostname().split(".")[0] ?? "",
        source: "hostname",
      });
    }),
  );
});

describe("the harness", () => {
  it.each([
    [
      "/Users/me/.local/share/mise/installs/claude/2.1.336/claude --output-format stream-json",
      "claude-code",
    ],
    ["node /usr/lib/node_modules/@anthropic-ai/claude-code/cli.js -p hi", "claude-code"],
    ["/opt/codex/vendor/aarch64-apple-darwin/codex/codex exec hi", "codex"],
    ["node /usr/lib/node_modules/@openai/codex/bin/codex.js", "codex"],
    ["/Users/me/.local/share/mise/installs/pi/latest/pi/pi --no-session -p hi", "pi"],
    ["node /usr/lib/node_modules/@mariozechner/pi-coding-agent/dist/cli.js", "pi"],
    ["/Users/me/.local/share/mise/installs/antigravity-cli/latest/agy -p hi", "antigravity"],
    [
      "/Users/me/.t3/userdata/providers/antigravity/antigravity-acp/bin/antigravity-acp",
      "antigravity",
    ],
    ["/bin/zsh -c pi", undefined],
    ["node /x/rotta/packages/cli/src/main.ts identify", undefined],
    ["/Applications/T3 Code (Beta).app/Contents/MacOS/T3 Code (Beta)", undefined],
  ])("%s is %s", (args, name) => {
    assert.strictEqual(harnessOfCommand(args), name);
  });

  // T3 Code started Claude Code, which started pi, whose shell runs identify.
  const table: ReadonlyArray<ProcessEntry> = [
    { pid: 10, ppid: 1, args: "/Applications/T3 Code (Beta).app/Contents/MacOS/T3 Code (Beta)" },
    { pid: 20, ppid: 10, args: "/x/claude --output-format stream-json" },
    { pid: 30, ppid: 20, args: "/bin/zsh -c pi -p hi" },
    { pid: 40, ppid: 30, args: "/x/pi/pi -p hi" },
    { pid: 50, ppid: 40, args: "/bin/bash -c rotta identify" },
    { pid: 60, ppid: 50, args: "node /x/main.ts identify" },
    { pid: 70, ppid: 20, args: "/bin/zsh -c rotta identify" },
    { pid: 80, ppid: 70, args: "node /x/main.ts identify" },
  ];
  const inherited = {
    CLAUDE_PID: "20",
    CLAUDE_CODE_SESSION_ID: "claude-session",
    PI_SESSION_ID: "pi-session",
    PI_PROVIDER: "anthropic",
    PI_MODEL: "claude-opus-5-5",
  };
  const harnessOf = (pid: number, env: Record<string, string>, rows = table) =>
    Effect.gen(function* () {
      const s = yield* scratch;
      const identity = yield* identifyWith({
        cwd: s.home,
        env: { ...s.env, ...env },
        pid,
        processes: Effect.succeed(rows),
      });
      return identity.harness;
    });

  it.effect("is the nearest harness among the parent processes, with its own variables", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* harnessOf(60, inherited), {
        name: "pi",
        source: "processes",
        pid: 40,
        session: "pi-session",
        model: "anthropic/claude-opus-5-5",
      });
      const { PI_SESSION_ID: _, PI_PROVIDER: __, PI_MODEL: ___, ...claudeOnly } = inherited;
      assert.deepStrictEqual(yield* harnessOf(80, claudeOnly), {
        name: "claude-code",
        source: "processes",
        pid: 20,
        session: "claude-session",
      });
    }),
  );

  it.effect("leaves the session out when the harness's pid variable names another process", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* harnessOf(80, { ...inherited, CLAUDE_PID: "999" }), {
        name: "claude-code",
        source: "processes",
        pid: 20,
      });
    }),
  );

  it.effect("takes the session of a harness that started this process directly", () =>
    Effect.gen(function* () {
      // Claude Code starts its MCP servers with its own session id and an
      // inherited CLAUDE_PID: here an outer Claude Code's.
      const rows = [...table, { pid: 90, ppid: 20, args: "node /x/main.ts mcp" }];
      assert.deepStrictEqual(yield* harnessOf(90, { ...inherited, CLAUDE_PID: "999" }, rows), {
        name: "claude-code",
        source: "processes",
        pid: 20,
        session: "claude-session",
      });
    }),
  );

  it.effect(
    "is the harness the caller gives, with its variables, without reading the process table",
    () =>
      Effect.gen(function* () {
        const s = yield* scratch;
        const harness = (given: string) =>
          Effect.map(
            identifyWith({
              cwd: s.home,
              env: { ...s.env, ...inherited },
              harness: given,
              processes: Effect.sync(() => assert.fail("the process table was read")),
            }),
            (identity) => identity.harness,
          );
        assert.deepStrictEqual(yield* harness("pi"), {
          name: "pi",
          source: "option",
          session: "pi-session",
          model: "anthropic/claude-opus-5-5",
        });
        assert.deepStrictEqual(yield* harness("claude-code"), {
          name: "claude-code",
          source: "option",
          session: "claude-session",
        });
        assert.deepStrictEqual(yield* harness("opencode"), { name: "opencode", source: "option" });
      }),
  );

  it.effect("falls back to one harness's variables when the process table can't settle it", () =>
    Effect.gen(function* () {
      const s = yield* scratch;
      const harness = (env: Record<string, string>) =>
        Effect.map(run(s.home, { ...s.env, ...env }), (identity) => identity.harness);
      assert.deepStrictEqual(yield* harness({ CODEX_THREAD_ID: "codex-thread" }), {
        name: "codex",
        source: "environment",
        session: "codex-thread",
      });
      assert.deepStrictEqual(yield* harness({ ANTIGRAVITY_CONVERSATION_ID: "agy-conv" }), {
        name: "antigravity",
        source: "environment",
        session: "agy-conv",
      });
      const several = yield* harness({ CODEX_THREAD_ID: "t", CLAUDE_CODE_SESSION_ID: "c" });
      assert.strictEqual(several.name, "unknown");
      assert.include("reason" in several ? several.reason : "", "claude-code, codex");
      const none = yield* harness({});
      assert.strictEqual(none.name, "unknown");
      assert.include("reason" in none ? none.reason : "", "can't be read");
      const noHarness = yield* harnessOf(60, { PI_SESSION_ID: "p" }, [
        { pid: 50, ppid: 1, args: "/bin/bash" },
        { pid: 60, ppid: 50, args: "node /x/main.ts identify" },
      ]);
      assert.deepStrictEqual(noHarness, { name: "pi", source: "environment", session: "p" });
    }),
  );
});

describe("the hooks", () => {
  const config = {
    hooks: { after_task: "global task", after_run: "global run" },
    harness: { codex: { hooks: { after_task: "codex task" } } },
    paths: {
      "~/src": { hooks: { after_run: "src run" } },
      "~/src/acme": { hooks: { after_task: "acme task" } },
    },
  };
  const hooksOf = (harness: string, ...segments: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const s = yield* scratch;
      yield* writeConfig(s, config);
      const cwd = yield* directory(s, ...segments);
      const identity = yield* identifyWith({
        cwd,
        env: s.env,
        harness,
        processes: Effect.succeed(undefined),
      });
      return identity.hooks;
    });

  it.effect("are the config file's own hooks", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* hooksOf("pi", "elsewhere"), {
        after_task: { value: "global task", source: "config" },
        after_run: { value: "global run", source: "config" },
      });
    }),
  );

  it.effect("take a harness's hooks over the global ones, only for the keys it names", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* hooksOf("codex", "elsewhere"), {
        after_task: { value: "codex task", source: "harness", harness: "codex" },
        after_run: { value: "global run", source: "config" },
      });
    }),
  );

  it.effect("take the matching paths rules' hooks over the harness's, the most specific last", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* hooksOf("codex", "src", "lib"), {
        after_task: { value: "codex task", source: "harness", harness: "codex" },
        after_run: { value: "src run", source: "paths", path: "~/src" },
      });
      assert.deepStrictEqual(yield* hooksOf("codex", "src", "acme", "web"), {
        after_task: { value: "acme task", source: "paths", path: "~/src/acme" },
        after_run: { value: "src run", source: "paths", path: "~/src" },
      });
    }),
  );

  it.effect("use the detected harness's settings", () =>
    Effect.gen(function* () {
      const s = yield* scratch;
      yield* writeConfig(s, { harness: { "claude-code": { hooks: { after_run: "claude run" } } } });
      const { hooks } = yield* run(s.home, { ...s.env, CLAUDE_CODE_SESSION_ID: "c" });
      assert.deepStrictEqual(hookValues(hooks), { after_run: "claude run" });
    }),
  );

  it.effect("keep an empty prompt as a value that replaces a broader one", () =>
    Effect.gen(function* () {
      const s = yield* scratch;
      yield* writeConfig(s, {
        hooks: { after_run: "run" },
        paths: { "~": { hooks: { after_run: "" } } },
      });
      assert.deepStrictEqual(hookValues((yield* run(s.home, s.env)).hooks), { after_run: "" });
    }),
  );

  it.effect(
    "are none without a config file, and a hook the config doesn't know makes it invalid",
    () =>
      Effect.gen(function* () {
        const s = yield* scratch;
        assert.deepStrictEqual((yield* run(s.home, s.env)).hooks, {});
        yield* writeConfig(s, { hooks: { after_tsak: "typo" } });
        const identity = yield* run(s.home, s.env);
        assert.include(identity.config.error ?? "", "after_tsak");
        assert.deepStrictEqual(identity.hooks, {});
      }),
  );
});

describe("rotta identify", () => {
  it("prints the identity of the directory it's given as JSON", async () => {
    const s = await scratchHome();
    const repo = await s.repository("r", { config: "fizz" });
    await s.writeConfig({ url: "https://file.example/mcp" });
    const result = await runCli(["identify", repo], { cwd: s.home, env: s.env });
    assert.strictEqual(result.code, 0, result.stderr);
    const identity = JSON.parse(result.stdout) as Identity;
    assert.strictEqual(identity.directory, repo);
    assert.strictEqual(identity.url.value, "https://file.example/mcp");
    assert.strictEqual(identity.project.value, "fizz");
    assert.isTrue(identity.ready);
  });

  it("resolves for the harness --harness names, with its hooks", async () => {
    const s = await scratchHome();
    await s.writeConfig({ harness: { codex: { hooks: { after_task: "codex task" } } } });
    const result = await runCli(["identify", "--harness", "codex", s.home], {
      cwd: s.home,
      env: s.env,
    });
    assert.strictEqual(result.code, 0, result.stderr);
    const identity = JSON.parse(result.stdout) as Identity;
    assert.deepStrictEqual(identity.harness, { name: "codex", source: "option" });
    assert.deepStrictEqual(hookValues(identity.hooks), { after_task: "codex task" });
  });

  it("defaults to the current directory, and exits 0 when values are missing", async () => {
    const s = await scratchHome();
    const dir = await s.directory("plain");
    const result = await runCli(["identify"], { cwd: dir, env: s.env });
    assert.strictEqual(result.code, 0, result.stderr);
    const identity = JSON.parse(result.stdout) as Identity;
    assert.strictEqual(identity.directory, dir);
    assert.isFalse(identity.ready);
  });
});
