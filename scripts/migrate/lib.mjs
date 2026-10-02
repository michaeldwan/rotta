// Shared helpers for the temporary Go-store migration scripts. Plain node (24+),
// no dependencies. Selection mirrors packages/cli/src/importer.ts selectThings.
import { DatabaseSync } from "node:sqlite";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const storeDir = (arg) => arg ?? process.env.THINGS_DIR ?? join(homedir(), ".config", "things");

export const openRO = (path) => {
  if (!existsSync(path)) throw new Error(`no database at ${path}`);
  return new DatabaseSync(path, { readOnly: true });
};

/** Plan file: one project per line, `<project> <scope> [<scope>...]`; # comments. */
export const readPlan = (path) =>
  readFileSync(path, "utf8")
    .split("\n")
    .map((line, i) => ({ line: line.replace(/#.*/, "").trim(), n: i + 1 }))
    .filter(({ line }) => line !== "")
    .map(({ line, n }) => {
      const [project, ...scopes] = line.split(/\s+/);
      if (scopes.length === 0) throw new Error(`plan line ${n}: project ${project} has no scopes`);
      return { project, scopes };
    });

/** Rows of a Go store backup (live things only; edges/comments/goals/stamps live only). */
export const readGo = (path) => {
  if (/(^|\/)things\.db$/.test(path)) throw new Error("pass a backup, never the live things.db");
  const db = openRO(path);
  const all = (sql) => db.prepare(sql).all();
  const things = all("SELECT id, title, status, type, scopes FROM things WHERE deleted_at IS NULL").map(
    (t) => ({ ...t, scopes: JSON.parse(t.scopes) }),
  );
  const go = {
    things,
    edges: all("SELECT source_id, target_id, type FROM edges WHERE deleted_at IS NULL"),
    comments: all("SELECT thing_id FROM comments WHERE deleted_at IS NULL"),
    goals: all("SELECT thing_id FROM goals WHERE deleted_at IS NULL"),
    // The import carries stamps on soft-deleted goals too, so only stamp deletion counts.
    stampRows: all(
      "SELECT g.thing_id AS thing_id FROM stamps s JOIN goals g ON g.id = s.goal_id WHERE s.deleted_at IS NULL",
    ),
    properties: all("SELECT thing_id, key FROM properties WHERE deleted_at IS NULL AND key != 'thing_oid'"),
  };
  db.close();
  return go;
};

/** Ids an import of `scopes` takes: live things with a scope, plus unscoped live things under them via child_of. */
export const select = (go, scopes) => {
  const wanted = new Set(scopes);
  const live = new Map(go.things.map((t) => [t.id, t]));
  const children = new Map();
  for (const e of go.edges) {
    if (e.type !== "child_of") continue;
    (children.get(e.target_id) ?? children.set(e.target_id, []).get(e.target_id)).push(e.source_id);
  }
  const selected = new Set();
  const queue = [];
  for (const t of go.things) {
    if (t.scopes.some((s) => wanted.has(s))) {
      selected.add(t.id);
      queue.push(t.id);
    }
  }
  while (queue.length) {
    for (const c of children.get(queue.pop()) ?? []) {
      const t = live.get(c);
      if (!t || t.scopes.length > 0 || selected.has(c)) continue;
      selected.add(c);
      queue.push(c);
    }
  }
  return selected;
};

export const projectDbPath = (dir, project) => join(dir, "projects", `${project.replaceAll("/", "+")}.db`);

export const existingProjects = (dir) =>
  existsSync(join(dir, "projects"))
    ? readdirSync(join(dir, "projects")).filter((f) => f.endsWith(".db")).map((f) => f.slice(0, -3).replaceAll("+", "/"))
    : [];
