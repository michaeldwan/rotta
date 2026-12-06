// `identify`, which works out a directory's server URL, project, host,
// harness and hooks, and the `rotta identify` command. Every case runs
// against temporary directories and git repositories, in a scratch home
// (home.ts).
import { mkdir, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { assert, describe, it } from "vitest";
import { hookValues } from "../src/config.ts";
import {
  harnessOfCommand,
  identify,
  repositoryName,
  type Identity,
  type ProcessEntry,
} from "../src/identify.ts";
import { scratchHome } from "./home.ts";
import { runCli } from "./processes.ts";

const scratch = scratchHome;

/** `identify` in `cwd`, with no process table so the harness comes from `env` alone. */
const run = (cwd: string, env: Record<string, string>): Identity =>
  identify({ cwd, env, processes: () => undefined });

describe("an invalid config file", () => {
  it("leaves the url and project missing, naming the file and why, rather than using other sources", async () => {
    const s = await scratch();
    // A paths rule that routes the tree to acme/web, in a file that is invalid as a whole.
    await s.writeConfig({
      url: "https://file.example/mcp",
      paths: { "~/src/acme": { project: "acme/web", url: 5 } },
    });
    const repo = await s.repository("src/acme/site", {
      origin: "git@github.com:me/other.git",
    });
    const identity = run(repo, s.env);
    assert.isUndefined(identity.url.value);
    assert.isUndefined(identity.project.value);
    for (const found of [identity.url, identity.project]) {
      assert.include(found.value === undefined ? found.missing : "", s.configFile);
      assert.include(found.value === undefined ? found.missing : "", "isn't a string");
      assert.include(found.value === undefined ? found.fix : "", "correct");
    }
    assert.isFalse(identity.ready);
    // The environment's overrides still apply.
    const env = run(repo, {
      ...s.env,
      ROTTA_MCP_URL: "https://env.example/mcp",
      ROTTA_PROJECT: "p",
    });
    assert.strictEqual(env.url.value, "https://env.example/mcp");
    assert.strictEqual(env.project.value, "p");
  });
});

describe("the url", () => {
  it("comes from ROTTA_MCP_URL before the config file", async () => {
    const s = await scratch();
    await s.writeConfig({ url: "https://file.example/mcp" });
    const identity = run(await s.directory("a"), {
      ...s.env,
      ROTTA_MCP_URL: "https://env.example/mcp",
    });
    assert.deepStrictEqual(identity.url, {
      value: "https://env.example/mcp",
      source: "ROTTA_MCP_URL",
    });
  });

  it("comes from the config file's top-level url", async () => {
    const s = await scratch();
    await s.writeConfig({ url: "https://file.example/mcp" });
    const identity = run(await s.directory("a"), s.env);
    assert.deepStrictEqual(identity.url, {
      value: "https://file.example/mcp",
      source: "config",
      file: s.configFile,
    });
    assert.deepStrictEqual(identity.config, { file: s.configFile, exists: true });
  });

  it("comes from the longest matching paths prefix, by whole segments, before the top-level url", async () => {
    const s = await scratch();
    await s.writeConfig({
      url: "https://top.example/mcp",
      paths: {
        "~/src": { url: "https://src.example/mcp" },
        "~/src/acme": { url: "https://acme.example/mcp" },
        "~/src/acme/web": { project: "web" },
      },
    });
    const url = (dir: string) => run(dir, s.env).url;
    assert.deepStrictEqual(url(await s.directory("src", "acme", "web", "lib")), {
      value: "https://acme.example/mcp",
      source: "paths",
      file: s.configFile,
      path: "~/src/acme",
    });
    assert.strictEqual(url(await s.directory("src", "acme")).value, "https://acme.example/mcp");
    assert.strictEqual(
      url(await s.directory("src", "acme-other")).value,
      "https://src.example/mcp",
    );
    assert.strictEqual(url(await s.directory("elsewhere")).value, "https://top.example/mcp");
  });

  it("is read from ~/.config without XDG_CONFIG_HOME", async () => {
    const s = await scratch();
    await s.writeConfig({ url: "https://home.example/mcp" });
    const { XDG_CONFIG_HOME: _, ...env } = s.env;
    const identity = run(await s.directory("a"), env);
    assert.strictEqual(identity.url.value, "https://home.example/mcp");
    assert.strictEqual(identity.config.file, s.configFile);
  });

  it("is read from XDG_CONFIG_HOME when set", async () => {
    const s = await scratch();
    await s.writeConfig({ url: "https://home.example/mcp" });
    const xdg = await s.directory("xdg");
    await mkdir(join(xdg, "rotta"));
    await writeFile(
      join(xdg, "rotta", "config.json"),
      JSON.stringify({ url: "https://xdg.example/mcp" }),
    );
    const identity = run(await s.directory("a"), { ...s.env, XDG_CONFIG_HOME: xdg });
    assert.strictEqual(identity.url.value, "https://xdg.example/mcp");
    assert.strictEqual(identity.config.file, join(xdg, "rotta", "config.json"));
  });

  it("is missing without a source, with a fix naming the config command and file", async () => {
    const s = await scratch();
    const identity = run(await s.directory("a"), s.env);
    assert.isUndefined(identity.url.value);
    assert.include("fix" in identity.url ? identity.url.fix : "", "rotta config set url");
    assert.include("fix" in identity.url ? identity.url.fix : "", s.configFile);
    assert.deepStrictEqual(identity.config, { file: s.configFile, exists: false });
    assert.isFalse(identity.ready);
  });

  it("is missing when the value isn't an http URL", async () => {
    const s = await scratch();
    await s.writeConfig({ url: "ftp://file.example" });
    const identity = run(await s.directory("a"), s.env);
    assert.isUndefined(identity.url.value);
    assert.include("missing" in identity.url ? identity.url.missing : "", "ftp://file.example");
  });

  it("names the paths rule, not the global URL, as the fix for a rule's bad URL", async () => {
    const s = await scratch();
    const dir = await s.directory("a");
    await s.writeConfig({ url: "https://rotta.example/mcp", paths: { [dir]: { url: "ftp://x" } } });
    const identity = run(dir, s.env);
    assert.isUndefined(identity.url.value);
    assert.include("fix" in identity.url ? identity.url.fix : "", `--path ${dir}`);
  });

  it("ignores a config file that isn't valid, saying why", async () => {
    const s = await scratch();
    await s.writeConfig("{ not json");
    const identity = run(await s.directory("a"), s.env);
    assert.isTrue(identity.config.exists);
    assert.include(identity.config.error ?? "", "isn't JSON");
    assert.isUndefined(identity.url.value);
    await s.writeConfig({ paths: { "~": "https://x.example/mcp" } });
    assert.include(run(await s.directory("a"), s.env).config.error ?? "", 'paths["~"]');
    await s.writeConfig({ paths: { "src/acme": { project: "acme" } } });
    assert.include(run(await s.directory("a"), s.env).config.error ?? "", "absolute");
  });
});

describe("the project", () => {
  it("comes from ROTTA_PROJECT first", async () => {
    const s = await scratch();
    const dir = await s.repository("r", { origin: "git@github.com:me/rotta.git", config: "fizz" });
    assert.deepStrictEqual(run(dir, { ...s.env, ROTTA_PROJECT: "buzz" }).project, {
      value: "buzz",
      source: "ROTTA_PROJECT",
    });
  });

  it("comes from the longest matching paths rule, before git config and origin", async () => {
    const s = await scratch();
    await s.writeConfig({
      paths: { "~/src": { project: "src" }, "~/src/acme": { project: "acme/web" } },
    });
    const repo = await s.repository("src/acme/r", {
      origin: "git@github.com:me/rotta.git",
      config: "fizz",
    });
    assert.deepStrictEqual(run(repo, s.env).project, {
      value: "acme/web",
      source: "paths",
      file: s.configFile,
      path: "~/src/acme",
    });
    assert.strictEqual(run(await s.directory("src", "notes"), s.env).project.value, "src");
    assert.strictEqual(run(await s.directory("src", "acme-other"), s.env).project.value, "src");
  });

  it("comes from git config rotta.project, shared by worktrees, before origin", async () => {
    const s = await scratch();
    const repo = await s.repository("r", { origin: "git@github.com:me/rotta.git", config: "fizz" });
    const expected = { value: "fizz", source: "git config" } as const;
    assert.deepStrictEqual(run(repo, s.env).project, expected);
    assert.deepStrictEqual(run(s.worktree(repo, "wt"), s.env).project, expected);
  });

  it("comes from the origin remote's repository name", async () => {
    const s = await scratch();
    const repo = await s.repository("r", { origin: "https://github.com/me/rotta.git/" });
    await mkdir(join(repo, "sub"));
    assert.deepStrictEqual(run(join(repo, "sub"), s.env).project, {
      value: "rotta",
      source: "origin",
      remote: "https://github.com/me/rotta.git/",
    });
  });

  it("is missing for a name the server would refuse, without falling through", async () => {
    const s = await scratch();
    const repo = await s.repository("r", { origin: "git@github.com:me/rotta.git", config: "café" });
    const project = run(repo, s.env).project;
    assert.isUndefined(project.value);
    assert.include("missing" in project ? project.missing : "", "café");
    const env = run(repo, { ...s.env, ROTTA_PROJECT: "scratch/_" }).project;
    assert.isUndefined(env.value);
    assert.include("fix" in env ? env.fix : "", "ROTTA_PROJECT");
  });

  it("is missing in a repository without a source, with git config as the fix", async () => {
    const s = await scratch();
    const project = run(await s.repository("r"), s.env).project;
    assert.isUndefined(project.value);
    assert.include("fix" in project ? project.fix : "", "git config rotta.project <name>");
  });

  it("is missing outside a repository, with a paths rule for the directory as the fix", async () => {
    const s = await scratch();
    const dir = await s.directory("plain");
    const project = run(dir, s.env).project;
    assert.isUndefined(project.value);
    assert.include(
      "fix" in project ? project.fix : "",
      `rotta config set project <name> --path ${dir}`,
    );
  });

  it("makes the identity ready with a url", async () => {
    const s = await scratch();
    const repo = await s.repository("r", { config: "fizz" });
    assert.isTrue(run(repo, { ...s.env, ROTTA_MCP_URL: "http://127.0.0.1:8787/mcp" }).ready);
  });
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
  it("is ROTTA_HOST, else the hostname up to its first dot", async () => {
    const s = await scratch();
    const dir = await s.directory("a");
    assert.deepStrictEqual(run(dir, { ...s.env, ROTTA_HOST: "box" }).host, {
      value: "box",
      source: "ROTTA_HOST",
    });
    assert.deepStrictEqual(run(dir, s.env).host, {
      value: hostname().split(".")[0] ?? "",
      source: "hostname",
    });
  });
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
  const harnessOf = async (pid: number, env: Record<string, string>, rows = table) => {
    const s = await scratch();
    return identify({ cwd: s.home, env: { ...s.env, ...env }, pid, processes: () => rows }).harness;
  };

  it("is the nearest harness among the parent processes, with its own variables", async () => {
    assert.deepStrictEqual(await harnessOf(60, inherited), {
      name: "pi",
      source: "processes",
      pid: 40,
      session: "pi-session",
      model: "anthropic/claude-opus-5-5",
    });
    const { PI_SESSION_ID: _, PI_PROVIDER: __, PI_MODEL: ___, ...claudeOnly } = inherited;
    assert.deepStrictEqual(await harnessOf(80, claudeOnly), {
      name: "claude-code",
      source: "processes",
      pid: 20,
      session: "claude-session",
    });
  });

  it("leaves the session out when the harness's pid variable names another process", async () => {
    assert.deepStrictEqual(await harnessOf(80, { ...inherited, CLAUDE_PID: "999" }), {
      name: "claude-code",
      source: "processes",
      pid: 20,
    });
  });

  it("takes the session of a harness that started this process directly", async () => {
    // Claude Code starts its MCP servers with its own session id and an
    // inherited CLAUDE_PID: here an outer Claude Code's.
    const rows = [...table, { pid: 90, ppid: 20, args: "node /x/main.ts mcp" }];
    assert.deepStrictEqual(await harnessOf(90, { ...inherited, CLAUDE_PID: "999" }, rows), {
      name: "claude-code",
      source: "processes",
      pid: 20,
      session: "claude-session",
    });
  });

  it("is the harness the caller gives, with its variables, without reading the process table", async () => {
    const s = await scratch();
    const harness = (given: string) =>
      identify({
        cwd: s.home,
        env: { ...s.env, ...inherited },
        harness: given,
        processes: () => assert.fail("the process table was read"),
      }).harness;
    assert.deepStrictEqual(harness("pi"), {
      name: "pi",
      source: "option",
      session: "pi-session",
      model: "anthropic/claude-opus-5-5",
    });
    assert.deepStrictEqual(harness("claude-code"), {
      name: "claude-code",
      source: "option",
      session: "claude-session",
    });
    assert.deepStrictEqual(harness("opencode"), { name: "opencode", source: "option" });
  });

  it("falls back to one harness's variables when the process table can't settle it", async () => {
    const s = await scratch();
    const harness = (env: Record<string, string>) =>
      identify({ cwd: s.home, env: { ...s.env, ...env }, processes: () => undefined }).harness;
    assert.deepStrictEqual(harness({ CODEX_THREAD_ID: "codex-thread" }), {
      name: "codex",
      source: "environment",
      session: "codex-thread",
    });
    assert.deepStrictEqual(harness({ ANTIGRAVITY_CONVERSATION_ID: "agy-conv" }), {
      name: "antigravity",
      source: "environment",
      session: "agy-conv",
    });
    const several = harness({ CODEX_THREAD_ID: "t", CLAUDE_CODE_SESSION_ID: "c" });
    assert.strictEqual(several.name, "unknown");
    assert.include("reason" in several ? several.reason : "", "claude-code, codex");
    const none = harness({});
    assert.strictEqual(none.name, "unknown");
    assert.include("reason" in none ? none.reason : "", "can't be read");
    const noHarness = await harnessOf(60, { PI_SESSION_ID: "p" }, [
      { pid: 50, ppid: 1, args: "/bin/bash" },
      { pid: 60, ppid: 50, args: "node /x/main.ts identify" },
    ]);
    assert.deepStrictEqual(noHarness, { name: "pi", source: "environment", session: "p" });
  });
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
  const hooksOf = async (harness: string, ...segments: ReadonlyArray<string>) => {
    const s = await scratch();
    await s.writeConfig(config);
    const cwd = await s.directory(...segments);
    return identify({ cwd, env: s.env, harness, processes: () => undefined }).hooks;
  };

  it("are the config file's own hooks", async () => {
    assert.deepStrictEqual(await hooksOf("pi", "elsewhere"), {
      after_task: { value: "global task", source: "config" },
      after_run: { value: "global run", source: "config" },
    });
  });

  it("take a harness's hooks over the global ones, only for the keys it names", async () => {
    assert.deepStrictEqual(await hooksOf("codex", "elsewhere"), {
      after_task: { value: "codex task", source: "harness", harness: "codex" },
      after_run: { value: "global run", source: "config" },
    });
  });

  it("take the matching paths rules' hooks over the harness's, the most specific last", async () => {
    assert.deepStrictEqual(await hooksOf("codex", "src", "lib"), {
      after_task: { value: "codex task", source: "harness", harness: "codex" },
      after_run: { value: "src run", source: "paths", path: "~/src" },
    });
    assert.deepStrictEqual(await hooksOf("codex", "src", "acme", "web"), {
      after_task: { value: "acme task", source: "paths", path: "~/src/acme" },
      after_run: { value: "src run", source: "paths", path: "~/src" },
    });
  });

  it("use the detected harness's settings", async () => {
    const s = await scratch();
    await s.writeConfig({ harness: { "claude-code": { hooks: { after_run: "claude run" } } } });
    const hooks = identify({
      cwd: s.home,
      env: { ...s.env, CLAUDE_CODE_SESSION_ID: "c" },
      processes: () => undefined,
    }).hooks;
    assert.deepStrictEqual(hookValues(hooks), { after_run: "claude run" });
  });

  it("keep an empty prompt as a value that replaces a broader one", async () => {
    const s = await scratch();
    await s.writeConfig({
      hooks: { after_run: "run" },
      paths: { "~": { hooks: { after_run: "" } } },
    });
    assert.deepStrictEqual(hookValues(run(s.home, s.env).hooks), { after_run: "" });
  });

  it("are none without a config file, and a hook the config doesn't know makes it invalid", async () => {
    const s = await scratch();
    assert.deepStrictEqual(run(s.home, s.env).hooks, {});
    await s.writeConfig({ hooks: { after_tsak: "typo" } });
    const identity = run(s.home, s.env);
    assert.include(identity.config.error ?? "", "after_tsak");
    assert.deepStrictEqual(identity.hooks, {});
  });
});

describe("rotta identify", () => {
  it("prints the identity of the directory it's given as JSON", async () => {
    const s = await scratch();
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
    const s = await scratch();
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
    const s = await scratch();
    const dir = await s.directory("plain");
    const result = await runCli(["identify"], { cwd: dir, env: s.env });
    assert.strictEqual(result.code, 0, result.stderr);
    const identity = JSON.parse(result.stdout) as Identity;
    assert.strictEqual(identity.directory, dir);
    assert.isFalse(identity.ready);
  });
});
