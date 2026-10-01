// `things init <project>`: creates the project and points the repo's harness
// MCP config at it.
import { projectNameClash, projectNameError, StoreError } from "@things/server";
import { Effect, Layer } from "effect";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { layerProjectDatabase } from "./ProjectDatabase.ts";
import { resolvePort } from "./serve.ts";
import { listProjects, paths, readConfig, resolveOwner } from "./StoreDirectory.ts";

/** The harness MCP configs `init` writes, relative to the repo root: Claude Code's, then pi's. */
export const mcpConfigFiles = [".mcp.json", join(".pi", "mcp.json")] as const;

/** The repo containing `cwd`: the nearest directory at or above it with a `.git`. */
export const findRepoRoot = (cwd: string): string | undefined => {
  for (let dir = cwd; ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".git"))) return dir;
    if (dirname(dir) === dir) return undefined;
  }
};

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * `text` (an MCP config file's contents, or `undefined` when there's none)
 * with its `things` server set to `url`. Other servers and keys stay as they
 * are. Refuses a file that isn't a JSON object, rather than overwrite it.
 */
export const withThingsServer = (
  path: string,
  text: string | undefined,
  url: string,
): Effect.Effect<string, StoreError> =>
  Effect.gen(function* () {
    let config: Record<string, unknown> = {};
    if (text !== undefined) {
      const parsed = yield* Effect.try({
        try: () => JSON.parse(text) as unknown,
        catch: (cause) => new StoreError({ message: `parse ${path}: ${String(cause)}`, cause }),
      });
      if (
        !isObject(parsed) ||
        (parsed["mcpServers"] !== undefined && !isObject(parsed["mcpServers"]))
      ) {
        return yield* new StoreError({
          message: `${path} isn't an MCP config (a JSON object whose mcpServers is an object); fix or remove it`,
        });
      }
      config = parsed;
    }
    const servers = (config["mcpServers"] ?? {}) as Record<string, unknown>;
    return `${JSON.stringify(
      { ...config, mcpServers: { ...servers, things: { type: "http", url } } },
      null,
      2,
    )}\n`;
  });

export interface InitResult {
  readonly project: string;
  readonly url: string;
  readonly database: string;
  /** Whether `init` created the database; false when the project already existed. */
  readonly created: boolean;
  readonly files: ReadonlyArray<{
    readonly path: string;
    readonly status: "created" | "updated" | "unchanged";
  }>;
}

/**
 * Creates `project`'s database in `dir` if missing, and writes the `things`
 * server into the MCP configs of the repo containing `cwd`, at
 * `http://127.0.0.1:<port>/<owner>/<project>/mcp` (the port `serve` binds).
 * Everything is checked before anything is written.
 */
export const init = (options: {
  readonly dir: string;
  readonly project: string;
  readonly cwd: string;
}) =>
  Effect.gen(function* () {
    const { dir, project, cwd } = options;
    const invalid = projectNameError(project);
    if (invalid !== undefined) return yield* new StoreError({ message: invalid });
    const clash = projectNameClash(yield* listProjects(dir), project);
    if (clash !== undefined) {
      return yield* new StoreError({
        message: `project ${JSON.stringify(project)} differs only in case from the existing ${JSON.stringify(clash)}`,
      });
    }
    const owner = yield* Effect.flatMap(readConfig(dir), resolveOwner);
    const repo = findRepoRoot(cwd);
    if (repo === undefined) {
      return yield* new StoreError({
        message: `${cwd} isn't in a git repository; run things init from the repo that should use ${project}`,
      });
    }
    const url = `http://127.0.0.1:${resolvePort()}/${owner}/${project}/mcp`;

    const writes: Array<{
      path: string;
      text: string;
      status: "created" | "updated" | "unchanged";
    }> = [];
    for (const file of mcpConfigFiles) {
      const path = join(repo, file);
      const existing = existsSync(path) ? readFileSync(path, "utf8") : undefined;
      const text = yield* withThingsServer(path, existing, url);
      writes.push({
        path,
        text,
        status: existing === undefined ? "created" : existing === text ? "unchanged" : "updated",
      });
    }

    const database = paths(dir).database(project);
    const created = !existsSync(database);
    if (created) {
      yield* Effect.try({
        try: () => mkdirSync(paths(dir).projects, { recursive: true }),
        catch: (cause) =>
          new StoreError({ message: `create ${paths(dir).projects}: ${String(cause)}`, cause }),
      });
      // Opening the database creates and migrates it.
      yield* Layer.build(layerProjectDatabase(database, paths(dir).backups(project))).pipe(
        Effect.scoped,
        Effect.mapError(
          (cause) => new StoreError({ message: `create ${database}: ${String(cause)}`, cause }),
        ),
      );
    }

    for (const write of writes) {
      if (write.status === "unchanged") continue;
      yield* Effect.try({
        try: () => {
          mkdirSync(dirname(write.path), { recursive: true });
          writeFileSync(write.path, write.text);
        },
        catch: (cause) =>
          new StoreError({ message: `write ${write.path}: ${String(cause)}`, cause }),
      });
    }

    return {
      project,
      url,
      database,
      created,
      files: writes.map(({ path, status }) => ({ path, status })),
    } satisfies InitResult;
  });
