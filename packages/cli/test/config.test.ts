// `rotta config set` and `rotta config unset`, which edit the config file
// `identify` reads, keeping what they don't change. Every case runs in a
// scratch home (home.ts).
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { assert, describe, it } from "vitest";
import { editConfig } from "../src/config.ts";
import { identify } from "../src/identify.ts";
import { scratchHome } from "./home.ts";
import { runCli } from "./processes.ts";

const readJson = async (file: string): Promise<unknown> => JSON.parse(await readFile(file, "utf8"));

describe("rotta config set", () => {
  it("writes the top-level url, creating the file and keeping the rest", async () => {
    const s = await scratchHome();
    const first = await runCli(["config", "set", "url", "https://one.example/mcp"], { env: s.env });
    assert.strictEqual(first.code, 0, first.stderr);
    assert.deepStrictEqual(JSON.parse(first.stdout), {
      file: s.configFile,
      at: "url",
      value: "https://one.example/mcp",
      changed: true,
    });
    await s.writeConfig({
      url: "https://one.example/mcp",
      paths: { "~/src": { project: "src" } },
      later: { kept: true },
    });
    const second = await runCli(["config", "set", "url", "https://two.example/mcp"], {
      env: s.env,
    });
    assert.strictEqual(second.code, 0, second.stderr);
    assert.deepStrictEqual(await readJson(s.configFile), {
      url: "https://two.example/mcp",
      paths: { "~/src": { project: "src" } },
      later: { kept: true },
    });
  });

  it("writes a url and project for a directory tree, as a paths rule under ~", async () => {
    const s = await scratchHome();
    const acme = await s.directory("src", "acme");
    const url = await runCli(["config", "set", "url", "--path", acme, "https://acme.example/mcp"], {
      env: s.env,
    });
    assert.strictEqual(url.code, 0, url.stderr);
    assert.strictEqual(JSON.parse(url.stdout).at, 'paths["~/src/acme"].url');
    // Without --path, a project is set for the current directory.
    const project = await runCli(["config", "set", "project", "acme/web"], {
      cwd: acme,
      env: s.env,
    });
    assert.strictEqual(project.code, 0, project.stderr);
    assert.deepStrictEqual(await readJson(s.configFile), {
      paths: { "~/src/acme": { url: "https://acme.example/mcp", project: "acme/web" } },
    });
    const identity = identify({ cwd: join(acme), env: s.env, processes: () => undefined });
    assert.strictEqual(identity.url.value, "https://acme.example/mcp");
    assert.strictEqual(identity.project.value, "acme/web");
  });

  it("gives a url that names only the server the /mcp path, as setup does", async () => {
    const s = await scratchHome();
    const acme = await s.directory("src", "acme");
    const set = await runCli(["config", "set", "url", "--path", acme, "http://127.0.0.1:8796"], {
      env: s.env,
    });
    assert.strictEqual(set.code, 0, set.stderr);
    assert.strictEqual(JSON.parse(set.stdout).value, "http://127.0.0.1:8796/mcp");
    assert.deepStrictEqual(await readJson(s.configFile), {
      paths: { "~/src/acme": { url: "http://127.0.0.1:8796/mcp" } },
    });
    // A bare origin written by hand resolves the same way.
    await s.writeConfig({ url: "https://rotta.example" });
    const identity = identify({ cwd: s.home, env: s.env, processes: () => undefined });
    assert.strictEqual(identity.url.value, "https://rotta.example/mcp");
  });

  it("adds to an existing rule written another way, and writes a path outside HOME as it is", async () => {
    const s = await scratchHome();
    await s.writeConfig({ paths: { "~/src/": { project: "src" } } });
    const src = await s.directory("src");
    editConfig("url", "https://src.example/mcp", { path: src }, s.env);
    editConfig("project", "outside", { path: "/opt/elsewhere" }, s.env);
    assert.deepStrictEqual(await readJson(s.configFile), {
      paths: {
        "~/src/": { project: "src", url: "https://src.example/mcp" },
        "/opt/elsewhere": { project: "outside" },
      },
    });
  });

  it("writes hooks globally, per harness and per directory", async () => {
    const s = await scratchHome();
    const acme = await s.directory("src", "acme");
    const set = async (...args: ReadonlyArray<string>) => {
      const result = await runCli(["config", "set", "hook", ...args], { env: s.env });
      assert.strictEqual(result.code, 0, result.stderr);
      return JSON.parse(result.stdout).at as string;
    };
    assert.strictEqual(await set("after_run", "Run the review"), "hooks.after_run");
    assert.strictEqual(
      await set("--harness", "codex", "after_task", "Review with Sol"),
      'harness["codex"].hooks.after_task',
    );
    assert.strictEqual(
      await set("--path", acme, "after_task", ""),
      'paths["~/src/acme"].hooks.after_task',
    );
    assert.deepStrictEqual(await readJson(s.configFile), {
      hooks: { after_run: "Run the review" },
      harness: { codex: { hooks: { after_task: "Review with Sol" } } },
      paths: { "~/src/acme": { hooks: { after_task: "" } } },
    });
  });

  it("refuses a bad value or scope, and a config file that isn't valid, leaving it unchanged", async () => {
    const s = await scratchHome();
    const refused = async (args: ReadonlyArray<string>, message: string) => {
      const result = await runCli(["config", "set", ...args], { cwd: s.home, env: s.env });
      assert.strictEqual(result.code, 1, result.stdout);
      assert.include(result.stderr, message);
    };
    await refused(["url", "rotta.example"], "isn't a URL");
    await refused(["url", "ftp://rotta.example"], "isn't an http or https URL");
    await refused(["project", "scratch/_"], "isn't usable as a project name");
    await refused(["hook", "--harness", "pi", "--path", s.home, "after_run", "x"], "not both");
    await s.writeConfig("[]");
    await refused(["url", "https://x.example/mcp"], s.configFile);
    assert.strictEqual(await readFile(s.configFile, "utf8"), "[]");
  });
});

describe("rotta config unset", () => {
  it("removes a value and the objects it leaves empty, keeping the rest", async () => {
    const s = await scratchHome();
    const acme = await s.directory("src", "acme");
    await s.writeConfig({
      url: "https://top.example/mcp",
      hooks: { after_run: "run" },
      harness: { codex: { hooks: { after_task: "task" } }, pi: { other: 1 } },
      paths: { "~/src/acme": { project: "acme", hooks: { after_task: "acme" } } },
    });
    const unset = async (...args: ReadonlyArray<string>) => {
      const result = await runCli(["config", "unset", ...args], { cwd: acme, env: s.env });
      assert.strictEqual(result.code, 0, result.stderr);
      return JSON.parse(result.stdout) as { at: string; changed: boolean };
    };
    assert.deepStrictEqual(await unset("hook", "--harness", "codex", "after_task"), {
      file: s.configFile,
      at: 'harness["codex"].hooks.after_task',
      changed: true,
    } as never);
    await unset("hook", "after_run");
    await unset("project");
    await unset("hook", "--path", acme, "after_task");
    assert.deepStrictEqual(await readJson(s.configFile), {
      url: "https://top.example/mcp",
      harness: { pi: { other: 1 } },
    });
    assert.isFalse((await unset("hook", "after_run")).changed);
  });

  it("doesn't create a config file to remove nothing from", async () => {
    const s = await scratchHome();
    const result = editConfig("url", undefined, {}, s.env);
    assert.deepStrictEqual(result, {
      file: s.configFile,
      at: "url",
      value: undefined,
      changed: false,
    });
    await readFile(s.configFile).then(
      () => assert.fail("the config file was created"),
      () => undefined,
    );
  });
});
