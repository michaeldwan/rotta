// Routes shared by Worker hosts after authentication.
// Every authenticated person can reach every project.
// A request names a project by its name or an alias, ignoring case, as
// locally: the Worker resolves it through the Directory object to the
// project's own name, the name of the object that serves it.
//
//   GET  /_/health                 public: the Worker answers
//   GET  /_/me                     the signed-in user
//   GET  /_/export?project=<name>  a project's rows, to copy it elsewhere
//   POST /_/import                 {project, snapshot, replace?}: makes a
//                                  project's rows a snapshot's, creating the
//                                  project when it's new
//   /mcp                           the project X-Rotta-Project names, or with
//                                  none, or one the directory doesn't have,
//                                  the server whose operation tools refuse
//   /<project>/…                   that project's dashboard and API, with
//                                  /<project>/-/api/changes the WebSocket
//                                  its object pushes changes over
//   /, /_/projects, /_/assets/*,   the dashboard's shell, assets and project
//   /_/version, /_/status          list, the version and status, which the
//                                  Directory object serves
//
// Export and import copy a whole project, never merging: every project row
// (things, edges, comments, goals, stamps, actors, claims, summaries and the
// id counter), ids kept. A `Snapshot` (@rotta/core) is
//
//   {migrations: [[id, name], …],
//    sequences: [[<table>, <highest id handed out>], …],
//    tables: {<table>: {columns: [name, …], rows: [[value, …], …]}}}
//
// with a BLOB as `{"$base64": "…"}`. `sequences` carries the comment and
// stamp ids the project has handed out, so a copy doesn't reuse a deleted
// row's; an import without it takes the highest id it loads. A refusal is
// `{error, code, detail?}`.
//
// GET /_/export?project=<name or alias> answers
// `{project, state, snapshot}`: the project's own name, its rows read in one
// transaction after migrating it to this build's migrations, and `state`, a
// string that identifies exactly those rows.
//   400 validation   `project` isn't a usable project name
//   404 not_found    no such project; it isn't created
//   413 too_large    the project is too large to copy (`carrying`)
//
// POST /_/import takes `{project, snapshot}` and answers
// `{project, imported: {<table>: rows}}`. The project is created when it's new
// and must have no things. With `"replace": <state>`, a state an export
// returned, the project's rows are replaced instead, in one transaction, when
// they are still the rows that export read. So a caller that saves the export
// before replacing knows the save holds what it replaced: any write since,
// a summary saved or a claim renewed included, refuses the replace.
//   400 validation         `project` isn't a usable project name, there's no
//                          snapshot or it isn't shaped as one, `replace`
//                          isn't a state, or the snapshot's rows don't load
//                          into the schema or leave no usable id counter
//   404 not_found          `replace` names a project that doesn't exist
//   409 has_things         the project has things and `replace` isn't given
//   409 changed            the project isn't in the state `replace` names
//   409 migrations_differ  the snapshot wasn't taken at this build's
//                          migrations; `detail` is `{behind, migrations}`:
//                          `behind` is "snapshot" or "destination", the end
//                          whose migrations are the first of the other's, or
//                          "neither" when each has one the other lacks, and
//                          `migrations` is this project's, as in a snapshot
//   409 unknown_tables     the snapshot has a table that isn't a project's
//   409 conflict           the project's name is taken in another case
//   413 too_large          the snapshot is too large to copy (`carrying`),
//                          or the request's Content-Length says its body
//                          is over `importBodyLimit`, and it isn't read
// Nothing is written when an import is refused.
import { projectNameError, type Snapshot } from "@rotta/core";
import { parseDashboardPath, projectHeader, refuseWrite as refuseServerWrite } from "@rotta/server";
import { Effect } from "effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import { directory, hostedDirectory, isRefused, refused, type Refused } from "./Directory.ts";
import { failure, json, userHeader, version } from "./app.ts";
import { projectObject } from "./namespaces.ts";

interface Caller {
  readonly user: string;
}

const registered = new Set<string>();

const register = async (user: string): Promise<void> => {
  if (registered.has(user)) return;
  const outcome = await directory().registerUser(user);
  if ("error" in outcome) throw new Error(`register user ${user}: ${outcome.error._tag}`);
  registered.add(user);
};

export const health = (request: Request): Response | undefined =>
  new URL(request.url).pathname === "/_/health" ? json({ ok: true, version }) : undefined;

export const withRequestErrors = async (run: () => Promise<Response>): Promise<Response> => {
  try {
    return await run();
  } catch (error) {
    console.error(error);
    return failure(500, "internal", "request failed");
  }
};

/**
 * A write from a page on another site, or with a body that isn't JSON:
 * `refuseWrite` from @rotta/server, the app's own guard, for the routes the
 * Worker answers itself.
 */
const refuseWrite = (request: Request): Response | undefined => {
  const refused = refuseServerWrite(HttpServerRequest.fromWeb(request));
  return refused === undefined ? undefined : HttpServerResponse.toWeb(refused);
};

const body = async (request: Request): Promise<Record<string, unknown>> => {
  try {
    const value = (await request.json()) as unknown;
    return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
};

const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");

/** A Project object's refusal as the response it stands for. */
const refusal = ({ refused: { status, code, error, detail } }: Refused) =>
  failure(status, code, error, detail);

/** How workerd's error begins when an RPC call's arguments or return value are over its limit. */
const overRpcLimit = "Serialized RPC arguments or return values are limited to";

/**
 * Runs a call that carries a project's snapshot to or from its object. One
 * RPC call carries all of it, and Workers RPC refuses a call whose arguments
 * or return value serialize to more than its limit, 32 MiB: measured, about
 * one byte per character of Latin-1 text and two per character of a string
 * with any other character. workerd reports that only in the error's
 * message, which goes on to say the limit and the size. An import that large
 * never reaches the object.
 */
const carrying = async <A>(project: string, call: () => Promise<A>): Promise<A | Refused> => {
  try {
    return await call();
  } catch (error) {
    if (!(error instanceof Error && error.message.includes(overRpcLimit))) throw error;
    return refused(
      413,
      "too_large",
      `project ${project} is too large to copy in one request: ${error.message}`,
    );
  }
};

/**
 * The largest import body that is read: twice the RPC limit, 64 MiB. A larger
 * one is refused from its Content-Length, before it is parsed into the
 * isolate's memory only for `carrying` to refuse it.
 *
 * No real project under the RPC limit has a body over this. Measured with
 * V8's serializer, which the limit counts by, a string's JSON is at most
 * twice its serialized size: a Latin-1 character serializes as one byte and
 * is at most two in UTF-8 or as an escape such as `\n`, and any other
 * character serializes as two bytes per UTF-16 unit and is at most three in
 * UTF-8. Only two things take more: `null`, five bytes with its comma for
 * one, and a control character written `\u00XX`, six for one. A snapshot
 * made mostly of those could fit the RPC limit and still be refused here.
 */
const importBodyLimit = 2 * 32 * 1024 * 1024;

/**
 * The project `name` names: for a project's name or one of its aliases,
 * ignoring case, the project's own name, or `undefined` when it's neither.
 */
const resolveProject = (name: string) => Effect.runPromise(hostedDirectory.resolveProject(name));

/** A request as the Worker hands it on, with `headers` set over the client's. */
const handOn = (request: Request, headers: Record<string, string>) => {
  const forwarded = new Headers(request.headers);
  for (const [name, value] of Object.entries(headers)) forwarded.set(name, value);
  return new Request(request, { headers: forwarded });
};

/** Hands a request to its project's Durable Object, by the project's own name. */
const forward = (request: Request, project: string) => projectObject(project).fetch(request);

export const route = async (request: Request, caller: Caller): Promise<Response> => {
  const url = new URL(request.url);
  const path = url.pathname;
  const { user } = caller;
  await register(user);
  // The app's own routes check their writes; these are the Worker's.
  if (path === "/_/me" || path === "/_/import" || path === "/_/export") {
    const refusedWrite = refuseWrite(request);
    if (refusedWrite !== undefined) return refusedWrite;
  }

  if (path === "/_/me" && request.method === "GET") return json(caller);
  if (path === "/_/export" && request.method === "GET") {
    const name = text(url.searchParams.get("project"));
    const invalid = projectNameError(name);
    if (invalid !== undefined) return failure(400, "validation", invalid);
    // A name the directory doesn't have is no project: its object isn't asked.
    const project = await resolveProject(name);
    if (project === undefined) return failure(404, "not_found", `no project ${name}`);
    const exported = await carrying(project, async () => projectObject(project).exportSnapshot());
    return isRefused(exported) ? refusal(exported) : json({ project, ...exported });
  }
  if (path === "/_/import" && request.method === "POST") {
    // A request that doesn't say its length is read, and refused by
    // `carrying` when it's too large.
    const length = Number(request.headers.get("content-length") ?? "0");
    if (length > importBodyLimit) {
      return failure(
        413,
        "too_large",
        `the import's body is ${length} bytes, over the ${importBodyLimit} read: the project is too large to copy in one request`,
      );
    }
    const input = (await body(request)) as {
      project?: unknown;
      snapshot?: Snapshot;
      replace?: unknown;
    };
    const name = text(input.project);
    const invalid = projectNameError(name);
    if (invalid !== undefined) return failure(400, "validation", invalid);
    const { snapshot, replace } = input;
    if (
      !Array.isArray(snapshot?.migrations) ||
      typeof snapshot.tables !== "object" ||
      snapshot.tables === null
    ) {
      return failure(400, "validation", "no snapshot to import");
    }
    if (replace !== undefined && (typeof replace !== "string" || replace === "")) {
      return failure(400, "validation", `"replace" must be the state an export returned`);
    }
    const project = (await resolveProject(name)) ?? name;
    const imported = await carrying(project, async () =>
      projectObject(project).importSnapshot(snapshot, replace),
    );
    return isRefused(imported) ? refusal(imported) : json({ project, imported });
  }
  // The user the app records writes as is the Worker's to say, never the client's.
  const signedIn = handOn(request, { [userHeader]: user });
  if (path === "/mcp") {
    // Naming no project, a name no project can have, or a project the
    // directory doesn't have gets the Directory object's app: the server
    // whose operation tools refuse the call, or a 400. Only create_project
    // creates a project.
    const name = request.headers.get(projectHeader) ?? "";
    if (name === "" || projectNameError(name) !== undefined) return directory().fetch(signedIn);
    const project = await resolveProject(name);
    if (project === undefined) return directory().fetch(signedIn);
    return forward(handOn(signedIn, { [projectHeader]: project }), project);
  }
  if (path === "/" || path.startsWith("/_/")) return directory().fetch(signedIn);

  // A project's own name reaches its object; for an alias, a name in another
  // case or no project's name, the Directory object answers with the app's
  // redirect or 404.
  const parsed = parseDashboardPath(path);
  const project = parsed === undefined ? undefined : await resolveProject(parsed.project);
  if (project === undefined || project !== parsed?.project) return directory().fetch(signedIn);
  return forward(signedIn, project);
};
