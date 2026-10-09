import { execFileSync } from "node:child_process";

/** The output of `git <args>` in the directory, trimmed, or empty when git fails. */
function git(cwd: string, args: string[], env: NodeJS.ProcessEnv): string {
  try {
    return execFileSync("git", args, {
      cwd,
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "";
  }
}

/**
 * A session's project: `THINGS_PROJECT`, else the directory's `things.project`
 * git config, else the last path segment of its `origin` URL without `.git`, as
 * in git@github.com:me/things.git or https://github.com/me/things. Undefined
 * outside a repository or with neither, and for a name the server would refuse,
 * so the session gets the no-project path rather than a failed connection.
 */
export function projectFor(cwd: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const name = env["THINGS_PROJECT"] || repoProject(cwd, env);
  return usableProject(name) ? name : undefined;
}

/**
 * Whether the name is usable as a project, by the server's rule: one or more
 * `/`-separated segments of letters, digits, `.`, `_` and `-`, none of them
 * empty, `.`, `..`, `_` or `-`.
 */
function usableProject(name: string): boolean {
  return name
    .split("/")
    .every(
      (segment) => /^[A-Za-z0-9._-]+$/.test(segment) && ![".", "..", "_", "-"].includes(segment),
    );
}

function repoProject(cwd: string, env: NodeJS.ProcessEnv): string {
  const configured = git(cwd, ["config", "--get", "things.project"], env);
  if (configured) return configured;
  const url = git(cwd, ["remote", "get-url", "origin"], env)
    .replace(/\/+$/, "")
    .replace(/\.git$/, "");
  return url.split(/[/:]/).pop() ?? "";
}
