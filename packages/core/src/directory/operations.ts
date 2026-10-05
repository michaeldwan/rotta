import { Clock, Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { projectNameError, sameProjectName } from "../projectName.ts";
import {
  AliasNotFoundError,
  InvalidNameError,
  NameTakenError,
  ProjectNotFoundError,
} from "./errors.ts";

// The directory's operations, on a database `migrate` (./migrate.ts) brought
// up to date. Project names and aliases share one namespace and are compared
// ignoring case, the columns' declared collation (NOCASE): a name is taken by
// a project's name or an alias that matches it ignoring case, and every
// lookup by name matches ignoring case. Results name projects and aliases as
// they were registered.
//
// A host keeps a database per project named after it. `registerDatabases`
// keeps each project's name the same as its database's, case included, so a
// host opens a project's database by its name exactly.

/** A project in the directory, with its aliases. */
export interface DirectoryProject {
  readonly name: string;
  /** By name. */
  readonly aliases: ReadonlyArray<string>;
}

/** The project name or alias that takes `name`, ignoring case, if any. */
const holderOf = (name: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const [row] = yield* sql<{
      readonly taken: string;
      readonly kind: "project" | "alias";
      readonly project: string;
    }>`
      SELECT name AS taken, 'project' AS kind, name AS project FROM projects WHERE name = ${name}
      UNION ALL
      SELECT a.name, 'alias', p.name FROM aliases a JOIN projects p ON p.id = a.project_id
      WHERE a.name = ${name}
    `;
    return row;
  });

/** The project `name` is the name or an alias of, ignoring case: its id and name. */
const findProject = (name: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const [row] = yield* sql<{ readonly id: number; readonly name: string }>`
      SELECT id, name FROM projects WHERE name = ${name}
      UNION ALL
      SELECT p.id, p.name FROM aliases a JOIN projects p ON p.id = a.project_id
      WHERE a.name = ${name}
    `;
    return row;
  });

/**
 * Refuses `name` with `NameTakenError` when a project's name or an alias takes
 * it, ignoring case; succeeds when it's free.
 */
const checkNameFree = (name: string) =>
  Effect.flatMap(holderOf(name), (holder) =>
    holder === undefined ? Effect.void : Effect.fail(new NameTakenError({ name, ...holder })),
  );

const checkName = (kind: "project" | "alias", name: string) => {
  const reason = projectNameError(name, kind);
  return reason === undefined
    ? Effect.void
    : Effect.fail(new InvalidNameError({ kind, name, reason }));
};

/**
 * Adds a user, or does nothing when the directory has one by this name.
 * `registered` says whether it added one. Refuses an empty name.
 */
export const registerUser = (name: string) =>
  Effect.gen(function* () {
    if (name === "") {
      return yield* new InvalidNameError({ kind: "user", name, reason: "a user name is empty" });
    }
    const sql = yield* SqlClient;
    const now = yield* Clock.currentTimeMillis;
    const added = yield* sql<{ readonly id: number }>`
      INSERT INTO users (name, created_at) VALUES (${name}, ${now})
      ON CONFLICT (name) DO NOTHING
      RETURNING id
    `;
    return { user: name, registered: added.length > 0 };
  });

/**
 * Adds a project, or does nothing when the directory has one by this name,
 * ignoring case. `project` is the project's name as registered, and
 * `registered` says whether this call added it. Refuses a name that breaks
 * the project name rule, and one taken by an alias.
 */
export const registerProject = (name: string) =>
  Effect.gen(function* () {
    yield* checkName("project", name);
    const sql = yield* SqlClient;
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const holder = yield* holderOf(name);
        if (holder?.kind === "project") return { project: holder.taken, registered: false };
        if (holder !== undefined) return yield* new NameTakenError({ name, ...holder });
        const now = yield* Clock.currentTimeMillis;
        yield* sql`INSERT INTO projects (name, created_at) VALUES (${name}, ${now})`;
        return { project: name, registered: true };
      }),
    );
  });

/**
 * Gives a project another name it answers to. `project` is the project's name
 * or one of its aliases, ignoring case; the result names the project by its
 * own name. Refuses
 * an alias that breaks the project name rule, a `project` the directory doesn't
 * have, and an alias already taken by a project's name or an alias, its own
 * included.
 */
export const addAlias = (project: string, alias: string) =>
  Effect.gen(function* () {
    yield* checkName("alias", alias);
    const sql = yield* SqlClient;
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const target = yield* findProject(project);
        if (target === undefined) return yield* new ProjectNotFoundError({ name: project });
        yield* checkNameFree(alias);
        const now = yield* Clock.currentTimeMillis;
        yield* sql`
          INSERT INTO aliases (name, project_id, created_at) VALUES (${alias}, ${target.id}, ${now})
        `;
        return { project: target.name, alias };
      }),
    );
  });

/**
 * Removes a project, matched by its own name ignoring case, with its aliases,
 * and returns its name as registered. Refuses a name that isn't a project's,
 * such as an alias. Touches no project database.
 */
export const unregisterProject = (name: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const [project] = yield* sql<{ readonly id: number; readonly name: string }>`
          SELECT id, name FROM projects WHERE name = ${name}
        `;
        if (project === undefined) return yield* new ProjectNotFoundError({ name });
        // Deleted here rather than by the foreign key's cascade, which only a
        // connection with foreign keys on enforces.
        yield* sql`DELETE FROM aliases WHERE project_id = ${project.id}`;
        yield* sql`DELETE FROM projects WHERE id = ${project.id}`;
        return { project: project.name };
      }),
    );
  });

/**
 * Removes an alias, matched ignoring case, and returns it as registered with
 * the project it was for. Refuses a name that isn't an alias.
 */
export const removeAlias = (alias: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const [removed] = yield* sql<{ readonly project: string; readonly alias: string }>`
      DELETE FROM aliases WHERE name = ${alias}
      RETURNING (SELECT name FROM projects WHERE id = project_id) AS project, name AS alias
    `;
    if (removed === undefined) return yield* new AliasNotFoundError({ alias });
    return { project: removed.project, alias: removed.alias };
  });

/**
 * The project `name` is the name or an alias of, ignoring case, by its own
 * name as registered, or `undefined` when it's neither.
 */
export const resolveProject = (name: string) => Effect.map(findProject(name), (row) => row?.name);

/** Every project in the directory with its aliases, by name. */
export const listProjects = Effect.gen(function* () {
  const sql = yield* SqlClient;
  const rows = yield* sql<{ readonly name: string; readonly alias: string | null }>`
    SELECT p.name, a.name AS alias FROM projects p
    LEFT JOIN aliases a ON a.project_id = p.id
    ORDER BY p.name COLLATE BINARY, a.name COLLATE BINARY
  `;
  const projects = new Map<string, Array<string>>();
  for (const row of rows) {
    const aliases = projects.get(row.name) ?? [];
    if (row.alias !== null) aliases.push(row.alias);
    projects.set(row.name, aliases);
  }
  return [...projects].map(([name, aliases]): DirectoryProject => ({ name, aliases }));
});

/**
 * Changes the case of a project's name: `from` is the project's name, matched
 * ignoring case, and `to` is the same name in the case it takes. Its aliases
 * stay its. Refuses a `from` that isn't a project's name (an alias, say), and
 * a `to` that differs from it by more than case. Returns the project's name
 * before and after.
 */
export const renameProject = (from: string, to: string) =>
  Effect.gen(function* () {
    if (!sameProjectName(from, to)) {
      return yield* new InvalidNameError({
        kind: "project",
        name: to,
        reason: `can't rename project ${JSON.stringify(from)} to ${JSON.stringify(to)}: a rename changes only the case of a project's name`,
      });
    }
    const sql = yield* SqlClient;
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const [project] = yield* sql<{ readonly id: number; readonly name: string }>`
          SELECT id, name FROM projects WHERE name = ${from}
        `;
        if (project === undefined) return yield* new ProjectNotFoundError({ name: from });
        yield* sql`UPDATE projects SET name = ${to} WHERE id = ${project.id}`;
        return { from: project.name, project: to };
      }),
    );
  });

/** A project database `projectDatabases` leaves out, and the one it keeps in its place. */
export interface LeftOutDatabase {
  readonly database: string;
  readonly kept: string;
}

/**
 * Which of `databases`, the project names a host's databases are named for,
 * are projects' databases: every one, except that of several whose names
 * differ only in case, which a case-sensitive filesystem can hold, only one
 * is kept: the one a project in the directory has exactly as its name, else
 * the first by name. `databases` is the kept ones, by name, and `leftOut`
 * each of the others with the one kept in its place.
 */
export const projectDatabases = (databases: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const registered = (yield* listProjects).map(({ name }) => name);
    const sorted = [...new Set(databases)].toSorted();
    const kept = new Map<string, string>();
    for (const database of sorted) {
      const others = sorted.filter((other) => sameProjectName(other, database));
      kept.set(database, others.find((other) => registered.includes(other)) ?? others[0]!);
    }
    return {
      databases: sorted.filter((database) => kept.get(database) === database),
      leftOut: sorted.flatMap((database): ReadonlyArray<LeftOutDatabase> => {
        const keeper = kept.get(database)!;
        return keeper === database ? [] : [{ database, kept: keeper }];
      }),
    };
  });

/**
 * Brings the directory into agreement with a host's project databases,
 * `databases` (`projectDatabases` picks which are kept). A kept database that
 * a project has in another case, renamed by hand or made on another
 * filesystem, renames that project to the database's name (`renameProject`),
 * so a project's name and its database's stay the same. Any other the
 * directory doesn't have is registered (`registerProject`); one it refuses,
 * a name taken by an alias, stays unregistered. Returns the databases kept
 * and left out, those renamed to, and the refusals.
 */
export const registerDatabases = (databases: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const kept = yield* projectDatabases(databases);
        const registered = (yield* listProjects).map(({ name }) => name);
        const renamed: Array<{ readonly from: string; readonly project: string }> = [];
        const refused: Array<{
          readonly database: string;
          readonly error: NameTakenError | InvalidNameError;
        }> = [];
        for (const database of kept.databases) {
          if (registered.includes(database)) continue;
          const other = registered.find((name) => sameProjectName(name, database));
          if (other !== undefined) {
            renamed.push(yield* renameProject(other, database));
            continue;
          }
          yield* registerProject(database).pipe(
            Effect.catchTag(["NameTakenError", "InvalidNameError"], (error) =>
              Effect.sync(() => refused.push({ database, error })),
            ),
          );
        }
        return { ...kept, renamed, refused };
      }),
    );
  }).pipe(Effect.catchTag(["InvalidNameError", "ProjectNotFoundError"], Effect.die));
