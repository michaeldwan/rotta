// How each harness finds a session's things project, against one table of
// cases: the Claude Code and Codex headers helpers, and pi's lookup. Each case
// builds temporary git repositories under a git config of its own. The rule:
// THINGS_PROJECT where the harness passes it (Claude Code and pi; Codex runs
// its helper without it), else the repository's `things.project` git config,
// else the repository name from the `origin` remote's URL, else no project. A
// name the server would refuse as a project name is no project.
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { assert, describe, it } from "vitest";
import { projectFor } from "../../../harness/pi/project.ts";
import { tempDir as makeTempDir } from "./processes.ts";

const harness = fileURLToPath(new URL("../../../harness/", import.meta.url));

const tempDir = () => makeTempDir("things-project-");

/**
 * An environment without the test runner's THINGS_* (mise sets
 * THINGS_PROJECT), GIT_* and CLAUDE_* variables, with a git config apart from
 * the user's and a Claude Code config directory with no session files.
 */
const environment = async (): Promise<Record<string, string>> => {
  const dir = await tempDir();
  const gitconfig = join(dir, "gitconfig");
  await writeFile(
    gitconfig,
    "[user]\n\tname = tester\n\temail = tester@example.com\n" +
      "[commit]\n\tgpgsign = false\n[init]\n\tdefaultBranch = main\n",
  );
  const inherited = Object.entries(process.env).filter(
    (entry): entry is [string, string] =>
      entry[1] !== undefined && !/^(THINGS_|GIT_|CLAUDE_)/.test(entry[0]),
  );
  return {
    ...Object.fromEntries(inherited),
    GIT_CONFIG_GLOBAL: gitconfig,
    GIT_CONFIG_NOSYSTEM: "1",
    CLAUDE_CONFIG_DIR: join(dir, "claude"),
  };
};

/** Makes repositories and directories for a case, under the test's environment. */
const fixtures = (env: Record<string, string>) => {
  const git = (cwd: string, ...args: ReadonlyArray<string>) => {
    const result = spawnSync("git", args, { cwd, env, encoding: "utf8" });
    assert.strictEqual(result.status, 0, result.stderr);
  };
  return {
    /** A directory outside any repository. */
    directory: tempDir,
    /** A repository with one commit, its `origin` at `origin` and `things.project` set to `config`. */
    repository: async (options: { readonly origin?: string; readonly config?: string } = {}) => {
      const dir = await tempDir();
      git(dir, "init", "--quiet");
      git(dir, "commit", "--quiet", "--allow-empty", "-m", "one");
      if (options.origin) git(dir, "remote", "add", "origin", options.origin);
      if (options.config) git(dir, "config", "things.project", options.config);
      return dir;
    },
    /** A linked worktree of the repository `repo`, in a directory of its own. */
    worktree: async (repo: string) => {
      const dir = join(await tempDir(), "worktree");
      git(repo, "worktree", "add", "--quiet", "-b", "other", dir);
      return dir;
    },
  };
};

type Fixtures = ReturnType<typeof fixtures>;

interface Case {
  readonly name: string;
  /** Makes the session's directory. */
  readonly session: (make: Fixtures) => Promise<string>;
  /** THINGS_PROJECT, for the harnesses that pass it to the integration. */
  readonly thingsProject?: string;
  /** The project found, or undefined for none. */
  readonly project: string | undefined;
}

const origin = (url: string) => (make: Fixtures) => make.repository({ origin: url });

const cases: ReadonlyArray<Case> = [
  {
    name: "an SSH origin with .git",
    session: origin("git@github.com:michaeldwan/things.git"),
    project: "things",
  },
  {
    name: "an SSH origin without .git",
    session: origin("git@github.com:michaeldwan/things"),
    project: "things",
  },
  {
    name: "an SSH origin with a trailing slash",
    session: origin("git@github.com:michaeldwan/things/"),
    project: "things",
  },
  {
    name: "an SSH origin with .git and a trailing slash",
    session: origin("git@github.com:michaeldwan/things.git/"),
    project: "things",
  },
  {
    name: "an HTTPS origin with .git",
    session: origin("https://github.com/michaeldwan/things.git"),
    project: "things",
  },
  {
    name: "an HTTPS origin without .git",
    session: origin("https://github.com/michaeldwan/things"),
    project: "things",
  },
  {
    name: "an HTTPS origin with a trailing slash",
    session: origin("https://github.com/michaeldwan/things/"),
    project: "things",
  },
  {
    name: "an HTTPS origin with .git and trailing slashes",
    session: origin("https://github.com/michaeldwan/things.git//"),
    project: "things",
  },
  {
    name: "a subdirectory of a repository with an origin",
    session: async (make) => {
      const dir = join(
        await make.repository({ origin: "git@github.com:me/things.git" }),
        "src",
      );
      await mkdir(dir);
      return dir;
    },
    project: "things",
  },
  {
    name: "things.project overriding origin",
    session: (make) =>
      make.repository({ origin: "git@github.com:me/things.git", config: "fizz" }),
    project: "fizz",
  },
  {
    name: "things.project without an origin",
    session: (make) => make.repository({ config: "fizz" }),
    project: "fizz",
  },
  {
    name: "a worktree of a repository with an origin",
    session: async (make) =>
      make.worktree(await make.repository({ origin: "git@github.com:me/things.git" })),
    project: "things",
  },
  {
    name: "a worktree of a repository with things.project",
    session: async (make) =>
      make.worktree(
        await make.repository({ origin: "git@github.com:me/things.git", config: "fizz" }),
      ),
    project: "fizz",
  },
  {
    name: "a repository with neither things.project nor an origin",
    session: (make) => make.repository(),
    project: undefined,
  },
  {
    name: "a things.project of several segments",
    session: (make) => make.repository({ config: "scratch/demo" }),
    project: "scratch/demo",
  },
  {
    name: "a non-ASCII things.project",
    session: (make) =>
      make.repository({ origin: "git@github.com:me/things.git", config: "café" }),
    project: undefined,
  },
  {
    name: "a things.project with a reserved segment",
    session: (make) => make.repository({ config: "scratch/_" }),
    project: undefined,
  },
  {
    name: "a non-ASCII origin name",
    session: (make) => make.repository({ origin: "git@github.com:me/café.git" }),
    project: undefined,
  },
  {
    name: "an origin name with a space",
    session: (make) => make.repository({ origin: "../My Repo" }),
    project: undefined,
  },
  {
    name: "a directory outside any repository",
    session: (make) => make.directory(),
    project: undefined,
  },
  {
    name: "THINGS_PROJECT overriding things.project and origin",
    session: (make) =>
      make.repository({ origin: "git@github.com:me/things.git", config: "fizz" }),
    thingsProject: "buzz",
    project: "buzz",
  },
  {
    name: "THINGS_PROJECT outside any repository",
    session: (make) => make.directory(),
    thingsProject: "buzz",
    project: "buzz",
  },
  {
    name: "a non-ASCII THINGS_PROJECT",
    session: (make) => make.directory(),
    thingsProject: "café",
    project: undefined,
  },
  {
    name: "a THINGS_PROJECT with an empty segment",
    session: (make) => make.directory(),
    thingsProject: "scratch//demo",
    project: undefined,
  },
];

/** The X-Things-Project header in a helper's output, or undefined without one. */
const projectHeader = (result: SpawnSyncReturns<string>) => {
  assert.strictEqual(result.status, 0, result.stderr);
  const headers = JSON.parse(result.stdout) as Record<string, string>;
  return headers["X-Things-Project"];
};

interface Harness {
  readonly name: string;
  /** Whether the harness passes THINGS_PROJECT to its integration. */
  readonly passesThingsProject: boolean;
  /** The project found for a session in `dir`. */
  readonly project: (dir: string, env: Record<string, string>) => string | undefined;
}

const harnesses: ReadonlyArray<Harness> = [
  {
    // Claude Code runs the helper in the plugin's directory, so the helper reads
    // the session's directory from its parent's: here a node process in it.
    name: "the Claude Code headers helper",
    passesThingsProject: true,
    project: (dir, env) =>
      projectHeader(
        spawnSync(
          process.execPath,
          [
            "-e",
            `const { spawnSync } = require("node:child_process");
const [helper, cwd] = process.argv.slice(1);
const result = spawnSync(helper, { cwd, stdio: "inherit" });
process.exit(result.status ?? 1);`,
            join(harness, "claude-code", "scripts", "project-header"),
            join(harness, "claude-code"),
          ],
          { cwd: dir, env, encoding: "utf8" },
        ),
      ),
  },
  {
    // Codex runs the helper in the session's directory, without THINGS_PROJECT.
    name: "the Codex headers helper",
    passesThingsProject: false,
    project: (dir, env) =>
      projectHeader(
        spawnSync(join(harness, "codex", "scripts", "project-header"), {
          cwd: dir,
          env,
          encoding: "utf8",
        }),
      ),
  },
  {
    name: "pi's projectFor",
    passesThingsProject: true,
    project: (dir, env) => projectFor(dir, env),
  },
];

for (const target of harnesses) {
  describe(target.name, () => {
    const applicable = cases.filter((c) => target.passesThingsProject || !c.thingsProject);
    it.each(applicable)("$name", async (c) => {
      const env = await environment();
      const dir = await c.session(fixtures(env));
      const sessionEnv = c.thingsProject ? { ...env, THINGS_PROJECT: c.thingsProject } : env;
      assert.strictEqual(target.project(dir, sessionEnv), c.project);
    });
  });
}
