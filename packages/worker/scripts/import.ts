#!/usr/bin/env node
// Copies a local project into a hosted one:
//
//   mise run worker-import -- <snapshot.db> <server> <project>
//
// <snapshot.db> is a backup snapshot (`backups/<project>/things-….db`), read
// read-only; a store's live `projects/` database is refused, since a running
// server may be writing it. <server> is the hosted Worker's URL. <project>
// names the project as anywhere else, by its name or an alias; the import
// creates it, as a first write does, and is refused when it already has
// things.
//
// The import is made as a person signed in through Cloudflare Access, like
// any other request. cloudflared gets that person's token for the server's
// Access application, opening a browser to sign them in when it has none or
// it has expired, and the request carries it in `cf-access-token`, which
// Access checks before handing the request on to the Worker. A server on a
// loopback address is local development's (`cf dev`), where every request is
// DEV_EMAIL's, so none is needed.
import { execFile, spawn } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { resolve, sep } from "node:path";
import { promisify } from "node:util";
import { isLoopbackHost } from "@things/server";
import {
  bookkeepingTables,
  snapshotTables,
  type Snapshot,
  type SnapshotValue,
} from "../src/snapshot.ts";

const [path, server, project, ...extra] = process.argv.slice(2);
if (path === undefined || server === undefined || project === undefined || extra.length > 0) {
  process.stderr.write("usage: mise run worker-import -- <snapshot.db> <server> <project>\n");
  process.exit(2);
}
if (resolve(path).split(sep).includes("projects")) {
  process.stderr.write(
    `import: ${path} looks like a store's live database; import a backup snapshot\n`,
  );
  process.exit(1);
}

const db = new DatabaseSync(path, { readOnly: true });
const tables = db
  .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
  .all()
  .map((row) => String(row["name"]));
const unknown = tables.filter(
  (table) =>
    !(snapshotTables as ReadonlyArray<string>).includes(table) &&
    !bookkeepingTables.includes(table),
);
if (unknown.length > 0) {
  process.stderr.write(`import: unknown tables ${unknown.join(", ")}; is this a things project?\n`);
  process.exit(1);
}

const value = (cell: unknown): SnapshotValue =>
  cell instanceof Uint8Array
    ? { $base64: Buffer.from(cell).toString("base64") }
    : typeof cell === "bigint"
      ? Number(cell)
      : (cell as string | number | null);

const snapshot: Snapshot = {
  migrations: db
    .prepare("SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id")
    .all()
    .map((row) => [Number(row["migration_id"]), String(row["name"])] as const),
  tables: Object.fromEntries(
    snapshotTables
      .filter((table) => tables.includes(table))
      .map((table) => {
        const statement = db.prepare(`SELECT * FROM ${table}`);
        const columns = statement.columns().map((column) => column.name);
        const rows = statement.all().map((row) => columns.map((column) => value(row[column])));
        return [table, { columns, rows }];
      }),
  ),
};
db.close();

/** Runs cloudflared, failing with how to get it when it isn't installed. */
const cloudflared = async (args: ReadonlyArray<string>, interactive = false): Promise<string> => {
  try {
    if (!interactive) return (await promisify(execFile)("cloudflared", args)).stdout.trim();
    // A sign-in opens a browser, or prints the URL to visit, on the terminal.
    const child = spawn("cloudflared", args, { stdio: ["inherit", "inherit", "inherit"] });
    const code = await new Promise<number | null>((done, fail) => {
      child.once("error", fail);
      child.once("close", done);
    });
    if (code !== 0) throw new Error(`cloudflared ${args.join(" ")} exited ${code}`);
    return "";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(
        "signing in through Cloudflare Access needs cloudflared: run the import with " +
          "`mise run worker-import`, which provides it",
        { cause: error },
      );
    }
    throw error;
  }
};

/** The headers that sign the import in to the server's Cloudflare Access application. */
const credentials = async (origin: string): Promise<Record<string, string>> => {
  const url = new URL(origin);
  if (isLoopbackHost(url.host)) return {};
  // The token and the project's data would cross the network in the clear.
  if (url.protocol !== "https:") throw new Error(`${origin} isn't https; import only over https`);
  const token = () => cloudflared(["access", "token", `-app=${origin}`]);
  const jwt = /^[\w-]+\.[\w-]+\.[\w-]+$/;
  let found = await token().catch(() => "");
  if (!jwt.test(found)) {
    await cloudflared(["access", "login", "--quiet", origin], true);
    found = await token();
  }
  if (!jwt.test(found)) {
    throw new Error(`cloudflared access token -app=${origin} printed no token`);
  }
  return { "cf-access-token": found };
};

let signIn: Record<string, string>;
try {
  signIn = await credentials(new URL(server).origin);
} catch (error) {
  process.stderr.write(`import: ${(error as Error).message}\n`);
  process.exit(1);
}

const response = await fetch(new URL("/_/import", server), {
  method: "POST",
  headers: { ...signIn, "content-type": "application/json" },
  body: JSON.stringify({ project, snapshot }),
});
const text = await response.text();
if (!response.ok) {
  process.stderr.write(`import: HTTP ${response.status}: ${text}\n`);
  process.exit(1);
}
process.stdout.write(`${text}\n`);
