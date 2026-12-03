// A stand-in for a hosted rotta server on loopback, where the CLI signs in to
// nothing: GET /_/export and POST /_/import as packages/worker/src/worker.ts
// documents them, over a scratch store of its own, read and loaded with the
// core's snapshot code as the Worker's Project object does. A test can run it
// at other migrations than this build's, give a project an alias, change what
// an export or an import answers, run something just after an export is read
// or just before an import is loaded, and have it never answer an import.
import {
  type IdCounter,
  loadSnapshot,
  readSnapshot,
  type Snapshot,
  snapshotState,
} from "@rotta/core";
import { Effect } from "effect";
import type { SqlClient } from "effect/sql/SqlClient";
import { existsSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { paths } from "../src/StoreDirectory.ts";
import { onCleanup } from "./processes.ts";
import { emptyStore, type Migrations, onProject } from "./stores.ts";

interface ExportReply {
  project: string;
  state: string;
  snapshot: Snapshot;
}

export interface HostedFake {
  /** The server's URL. */
  readonly origin: string;
  /** Each request's method and path, in order. */
  readonly requests: ReadonlyArray<string>;
  /** The scratch store its projects are in, to fill and read them by. */
  readonly store: string;
  /** Whether the server has a project by this name. */
  readonly has: (project: string) => boolean;
  /** Other names projects answer to, by alias. */
  readonly aliases: Record<string, string>;
  /** Changes what an export answers. */
  onExport: ((reply: ExportReply) => ExportReply) | undefined;
  /** Runs once an export has been read, before it is answered. */
  afterExport: ((project: string) => Promise<void>) | undefined;
  /** Runs once an import has been received, before it is loaded. */
  beforeImport: ((project: string) => Promise<void>) | undefined;
  /** Changes what an import that loaded answers. */
  onImport: ((body: unknown) => unknown) | undefined;
  /** Whether an import is received and never answered. */
  stallImports: boolean;
}

const read = async (request: IncomingMessage) => {
  let text = "";
  for await (const chunk of request) text += String(chunk);
  return text;
};

/** Starts the stand-in, at this build's migrations unless `migrations` gives others. */
export const startHostedFake = async (migrations?: Migrations): Promise<HostedFake> => {
  const dir = await emptyStore();
  const database = (project: string) => paths(dir).database(project);
  const has = (project: string) => existsSync(database(project));
  const run = <A, E>(project: string, effect: Effect.Effect<A, E, SqlClient | IdCounter>) =>
    onProject(dir, project, effect, migrations);
  const requests: Array<string> = [];

  const answer = async (
    request: IncomingMessage,
  ): Promise<readonly [status: number, body: unknown]> => {
    const url = new URL(request.url ?? "/", "http://fake");
    requests.push(`${request.method} ${url.pathname}`);
    if (request.method === "GET" && url.pathname === "/_/export") {
      const name = url.searchParams.get("project") ?? "";
      const project = fake.aliases[name] ?? name;
      if (!has(project)) return [404, { error: `no project ${name}`, code: "not_found" }];
      const snapshot = await run(project, readSnapshot);
      const reply = { project, state: snapshotState(snapshot), snapshot };
      await fake.afterExport?.(project);
      return [200, fake.onExport?.(reply) ?? reply];
    }
    if (request.method === "POST" && url.pathname === "/_/import") {
      const input = JSON.parse(await read(request)) as {
        project: string;
        snapshot: Snapshot;
        replace?: string;
      };
      if (fake.stallImports) await new Promise(() => {});
      const project = fake.aliases[input.project] ?? input.project;
      await fake.beforeImport?.(project);
      const created = !has(project);
      if (input.replace !== undefined && created) {
        return [404, { error: `no project ${project} to replace`, code: "not_found" }];
      }
      const loaded = await run(project, Effect.result(loadSnapshot(input.snapshot, input.replace)));
      if (loaded._tag === "Success") {
        const reply = { project, imported: loaded.success };
        return [200, fake.onImport === undefined ? reply : fake.onImport(reply)];
      }
      if (created) {
        for (const suffix of ["", "-wal", "-shm"]) {
          rmSync(`${database(project)}${suffix}`, { force: true });
        }
      }
      const refused = loaded.failure;
      if (refused._tag !== "SnapshotRefused") throw new Error(String(refused));
      return [
        refused.reason === "invalid" ? 400 : 409,
        {
          error: refused.message,
          code: refused.reason === "invalid" ? "validation" : refused.reason,
          ...(refused.reason === "migrations_differ"
            ? { detail: { behind: refused.behind, migrations: refused.destination } }
            : {}),
        },
      ];
    }
    return [404, { error: "not found", code: "not_found" }];
  };

  const server = createServer((request, response) => {
    answer(request).then(
      ([status, body]) =>
        response
          .writeHead(status, { "content-type": "application/json" })
          .end(JSON.stringify(body)),
      (error: unknown) => response.writeHead(500).end(String(error)),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onCleanup(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  );
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no address");

  const fake: HostedFake = {
    origin: `http://127.0.0.1:${address.port}`,
    requests,
    store: dir,
    has,
    aliases: {},
    onExport: undefined,
    afterExport: undefined,
    beforeImport: undefined,
    onImport: undefined,
    stallImports: false,
  };
  return fake;
};
