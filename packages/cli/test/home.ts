// A scratch home for tests of the config file, identify and credentials:
// HOME and all three XDG base directories inside a temporary directory, git
// reading a config of its own, and none of the runner's ROTTA_, GIT_ or
// harness variables, so nothing reads or writes the user's own files.
import { spawnSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { assert } from "vitest";
import { tempDir } from "./processes.ts";

export type ScratchHome = Awaited<ReturnType<typeof scratchHome>>;

export const scratchHome = async () => {
  const home = await tempDir("rotta-home-");
  const gitconfig = join(home, "gitconfig");
  await writeFile(
    gitconfig,
    "[user]\n\tname = tester\n\temail = tester@example.com\n" +
      "[commit]\n\tgpgsign = false\n[init]\n\tdefaultBranch = main\n",
  );
  const inherited = Object.entries(process.env).filter(
    (entry): entry is [string, string] =>
      entry[1] !== undefined &&
      !/^(ROTTA_|GIT_|CLAUDE|CODEX_|PI_|ANTIGRAVITY_|AGY_|GEMINI_|XDG_)/.test(entry[0]),
  );
  const env: Record<string, string> = {
    ...Object.fromEntries(inherited),
    HOME: home,
    // Set, not just left out: the CLI's processes start from the runner's
    // environment, which may set them to the user's own.
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_DATA_HOME: join(home, ".local", "share"),
    XDG_CACHE_HOME: join(home, ".cache"),
    GIT_CONFIG_GLOBAL: gitconfig,
    GIT_CONFIG_NOSYSTEM: "1",
  };
  const git = (cwd: string, ...args: ReadonlyArray<string>) => {
    const result = spawnSync("git", args, { cwd, env, encoding: "utf8" });
    assert.strictEqual(result.status, 0, result.stderr);
  };
  const configDir = join(home, ".config", "rotta");
  const configFile = join(configDir, "config.json");
  return {
    home,
    env,
    configFile,
    credentialsFile: join(configDir, "credentials.json"),
    /** Writes the config file under HOME's .config: a value as JSON, a string as it is. */
    writeConfig: async (config: unknown) => {
      await mkdir(configDir, { recursive: true });
      await writeFile(configFile, typeof config === "string" ? config : JSON.stringify(config));
    },
    /** A directory under HOME, outside any repository. */
    directory: async (...segments: ReadonlyArray<string>) => {
      const dir = join(home, ...segments);
      await mkdir(dir, { recursive: true });
      return dir;
    },
    /** A repository under HOME with one commit, its `origin` and `rotta.project` as given. */
    repository: async (
      path: string,
      options: { readonly origin?: string; readonly config?: string } = {},
    ) => {
      const dir = join(home, path);
      await mkdir(dir, { recursive: true });
      git(dir, "init", "--quiet");
      git(dir, "commit", "--quiet", "--allow-empty", "-m", "one");
      if (options.origin) git(dir, "remote", "add", "origin", options.origin);
      if (options.config) git(dir, "config", "rotta.project", options.config);
      return dir;
    },
    /** A linked worktree of `repo`, outside it. */
    worktree: (repo: string, path: string) => {
      const dir = join(home, path);
      git(repo, "worktree", "add", "--quiet", "-b", "other", dir);
      return dir;
    },
  };
};
