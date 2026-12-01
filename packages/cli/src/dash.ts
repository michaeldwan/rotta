// `things dash`: the URL of a project's dashboard on the server already
// running on a store directory, opened in the browser.
import * as Dashboard from "@things/core/dashboard";
import { projectPath } from "@things/server";
import { Data, Effect, Schema } from "effect";
import { spawn } from "node:child_process";
import { liveServer, serverOrigin } from "./lock.ts";
import { openCommand } from "./openCommand.ts";
import { paths, resolveProjectName } from "./StoreDirectory.ts";

/** A failure `dash` reports on stderr before exiting non-zero. */
export class DashFailure extends Data.TaggedError("DashFailure")<{ readonly message: string }> {}

const decodeProjects = Schema.decodeUnknownEffect(Dashboard.ProjectsResponse);

/**
 * The dashboard URL for `name`, a project or one of its aliases, on the server
 * running on `dir`: the project's page, by the project's own name, or the
 * project list without a name. Fails when no server runs on `dir` or it serves
 * no such project. Opens no project database; the name is resolved through
 * `directory.db` (`resolveProjectName`).
 */
export const dashboardUrl = (dir: string, name: string | undefined) =>
  Effect.gen(function* () {
    const server = yield* liveServer(paths(dir).lock);
    if (server === undefined) {
      return yield* new DashFailure({
        message: `no server is running on ${dir}; start one with things serve`,
      });
    }
    const host =
      server.host === "::" ? "::1" : server.host === "0.0.0.0" ? "127.0.0.1" : server.host;
    const origin = serverOrigin(host ?? "127.0.0.1", server.port);
    if (name === undefined) return `${origin}/`;
    const project = yield* resolveProjectName(dir, name);
    const { projects } = yield* Effect.tryPromise(() =>
      fetch(`${origin}/_/projects`, { signal: AbortSignal.timeout(2000) }).then((response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return response.json();
      }),
    ).pipe(
      Effect.flatMap(decodeProjects),
      Effect.mapError(
        (cause) => new DashFailure({ message: `list projects at ${origin}: ${String(cause)}` }),
      ),
    );
    if (!projects.some((entry) => entry.project === project)) {
      return yield* new DashFailure({
        message: `${dir} has no project ${project}; its first write creates it`,
      });
    }
    return `${origin}${projectPath(project)}`;
  });

/** Opens `url` in the default browser. */
export const openUrl = (url: string) =>
  Effect.callback<void, DashFailure>((resume) => {
    const [command, ...args] = openCommand(url);
    const child = spawn(command, args, { stdio: "ignore" });
    child.once("error", (error) =>
      resume(Effect.fail(new DashFailure({ message: `open ${url}: ${error.message}` }))),
    );
    child.once("exit", (code, signal) =>
      resume(
        code === 0
          ? Effect.void
          : Effect.fail(
              new DashFailure({
                message: `open ${url}: ${command} ${signal === null ? `exited ${code}` : `killed by ${signal}`}`,
              }),
            ),
      ),
    );
  });
