// `rotta config set` and `rotta config unset`, which edit the config file
// `identify` reads, keeping what they don't change. Every case runs in a
// scratch home (home.ts).
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { readFile } from "node:fs/promises";
import { editConfig, shellPath } from "../src/config.ts";
import { identify } from "../src/identify.ts";
import { scratchHome } from "./home.ts";
import { runCli } from "./processes.ts";
import { withServices } from "./services.ts";

/** `identify` in `cwd`, with no process table to read. */
const identifyIn = (cwd: string, env: Record<string, string>) =>
  withServices(identify({ cwd, env, processes: Effect.succeed(undefined) }));

const readJson = async (file: string): Promise<unknown> => JSON.parse(await readFile(file, "utf8"));

describe("rotta config set", () => {
  it("writes the top-level url, creating the file and keeping the rest", async () => {
    const s = await scratchHome();
    const first = await runCli(["--json", "config", "set", "url", "https://one.example/mcp"], {
      env: s.env,
    });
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
    const second = await runCli(["--json", "config", "set", "url", "https://two.example/mcp"], {
      env: s.env,
    });
    assert.strictEqual(second.code, 0, second.stderr);
    assert.deepStrictEqual(await readJson(s.configFile), {
      url: "https://two.example/mcp",
      paths: { "~/src": { project: "src" } },
      later: { kept: true },
    });
  });

  it.effect("writes a url and project for a directory tree, as a paths rule under ~", () =>
    Effect.gen(function* () {
      const s = yield* Effect.promise(scratchHome);
      const acme = yield* Effect.promise(() => s.directory("src", "acme"));
      const url = yield* Effect.promise(() =>
        runCli(["--json", "config", "set", "url", "--path", acme, "https://acme.example/mcp"], {
          env: s.env,
        }),
      );
      assert.strictEqual(url.code, 0, url.stderr);
      assert.strictEqual(JSON.parse(url.stdout).at, 'paths["~/src/acme"].url');
      // Without --path, a project is set for the current directory.
      const project = yield* Effect.promise(() =>
        runCli(["--json", "config", "set", "project", "acme/web"], { cwd: acme, env: s.env }),
      );
      assert.strictEqual(project.code, 0, project.stderr);
      assert.deepStrictEqual(yield* Effect.promise(() => readJson(s.configFile)), {
        paths: { "~/src/acme": { url: "https://acme.example/mcp", project: "acme/web" } },
      });
      const identity = yield* identifyIn(acme, s.env);
      assert.strictEqual(identity.url.value, "https://acme.example/mcp");
      assert.strictEqual(identity.project.value, "acme/web");
    }),
  );

  it.effect("gives a url that names only the server the /mcp path, as setup does", () =>
    Effect.gen(function* () {
      const s = yield* Effect.promise(scratchHome);
      const acme = yield* Effect.promise(() => s.directory("src", "acme"));
      const set = yield* Effect.promise(() =>
        runCli(["--json", "config", "set", "url", "--path", acme, "http://127.0.0.1:8796"], {
          env: s.env,
        }),
      );
      assert.strictEqual(set.code, 0, set.stderr);
      assert.strictEqual(JSON.parse(set.stdout).value, "http://127.0.0.1:8796/mcp");
      assert.deepStrictEqual(yield* Effect.promise(() => readJson(s.configFile)), {
        paths: { "~/src/acme": { url: "http://127.0.0.1:8796/mcp" } },
      });
      // A bare origin written by hand resolves the same way.
      yield* Effect.promise(() => s.writeConfig({ url: "https://rotta.example" }));
      const identity = yield* identifyIn(s.home, s.env);
      assert.strictEqual(identity.url.value, "https://rotta.example/mcp");
    }),
  );

  it.effect(
    "adds to an existing rule written another way, and writes a path outside HOME as it is",
    () =>
      Effect.gen(function* () {
        const s = yield* Effect.promise(scratchHome);
        yield* Effect.promise(() => s.writeConfig({ paths: { "~/src/": { project: "src" } } }));
        const src = yield* Effect.promise(() => s.directory("src"));
        yield* withServices(editConfig("url", "https://src.example/mcp", { path: src }, s.env));
        yield* withServices(editConfig("project", "outside", { path: "/opt/elsewhere" }, s.env));
        assert.deepStrictEqual(yield* Effect.promise(() => readJson(s.configFile)), {
          paths: {
            "~/src/": { project: "src", url: "https://src.example/mcp" },
            "/opt/elsewhere": { project: "outside" },
          },
        });
      }),
  );

  it("writes hooks globally, per harness and per directory", async () => {
    const s = await scratchHome();
    const acme = await s.directory("src", "acme");
    const set = async (...args: ReadonlyArray<string>) => {
      const result = await runCli(["--json", "config", "set", "hook", ...args], { env: s.env });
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
      const result = await runCli(["--json", "config", "set", ...args], {
        cwd: s.home,
        env: s.env,
      });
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

describe("a directory in a fix", () => {
  it("is one shell word, with a leading ~/ left for the shell", () => {
    assert.strictEqual(shellPath("/Users/me/src/acme"), "/Users/me/src/acme");
    assert.strictEqual(shellPath("~"), "~");
    assert.strictEqual(shellPath("~/src/acme"), "~/src/acme");
    assert.strictEqual(shellPath("~/Client Projects"), "~/'Client Projects'");
    assert.strictEqual(shellPath("/tmp/it's here"), `'/tmp/it'\\''s here'`);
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
      const result = await runCli(["--json", "config", "unset", ...args], {
        cwd: acme,
        env: s.env,
      });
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

  it.effect("doesn't create a config file to remove nothing from", () =>
    Effect.gen(function* () {
      const s = yield* Effect.promise(scratchHome);
      const result = yield* withServices(editConfig("url", undefined, {}, s.env));
      assert.deepStrictEqual(result, {
        file: s.configFile,
        at: "url",
        value: undefined,
        changed: false,
      });
      yield* Effect.promise(() =>
        readFile(s.configFile).then(
          () => assert.fail("the config file was created"),
          () => undefined,
        ),
      );
    }),
  );
});
