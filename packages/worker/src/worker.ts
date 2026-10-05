// The hosted things Worker: identifies every request by its Cloudflare Access
// token (auth.ts) and hands it to the project it names, that project's
// Durable Object, which serves the same app the local server does. Anyone
// signed in reaches every project: Access's Allow policy decides who that is.
// A request names a project by its name or an alias, ignoring case, as
// locally: the Worker resolves it through the Directory object to the
// project's own name, the name of the object that serves it.
//
//   GET  /_/health                 public: the Worker answers
//   GET  /_/me                     the signed-in user and their email
//   POST /_/import                 {project, snapshot}: loads a new project's rows
//                                  from a local database (scripts/import.ts),
//                                  creating the project
//   /mcp                           the project X-Things-Project names, or with
//                                  none, the server that offers only `prime`
//   /<project>/…                   that project's dashboard and API, with
//                                  /<project>/-/api/changes the WebSocket
//                                  its object pushes changes over
//   /, /_/projects, /_/assets/*,   the dashboard's shell, assets and project
//   /_/version, /_/status          list, the version and status, which the
//                                  Directory object serves
import { projectNameError } from "@things/core";
import {
  parseDashboardPath,
  projectHeader,
  refuseWrite as refuseServerWrite,
} from "@things/server";
import { exports } from "cloudflare:workers";
import { Effect } from "effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import { accessEmail, devEmail, personName } from "./auth.ts";
import { directory, hostedDirectory, isRefused } from "./Directory.ts";
import type { Env } from "./env.ts";
import type { Snapshot } from "./snapshot.ts";
import { failure, json, userHeader, version } from "./app.ts";

export { Directory } from "./Directory.ts";
export { Project } from "./Project.ts";

/** Who sent a request: their name, and the email Access signed them in with. */
interface Caller {
  readonly user: string;
  readonly email: string;
}

// The users this isolate has registered in the directory, so only a person's
// first request in each asks the Directory object to register them.
const registered = new Set<string>();

const identify = async (request: Request, env: Env): Promise<Caller | Response> => {
  const email = (await accessEmail(request, env)) ?? devEmail(request, env);
  if (email === undefined) {
    return failure(401, "unauthorized", "sign in through Cloudflare Access");
  }
  const user = personName(email, env);
  if (user === undefined) {
    return failure(403, "forbidden", `${email} isn't one of this server's people`);
  }
  if (!registered.has(user)) {
    const outcome = await directory().registerUser(user);
    if ("error" in outcome) throw new Error(`register user ${user}: ${outcome.error._tag}`);
    registered.add(user);
  }
  return { user, email };
};

/**
 * A write from a page on another site, or with a body that isn't JSON:
 * `refuseWrite` from @things/server, the app's own guard, for the routes the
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
const forward = (request: Request, project: string) =>
  exports.Project.getByName(project).fetch(request);

const handle = async (request: Request, env: Env): Promise<Response> => {
  const url = new URL(request.url);
  const path = url.pathname;
  if (path === "/_/health") return json({ ok: true, version });

  const caller = await identify(request, env);
  if (caller instanceof Response) return caller;
  const { user } = caller;
  // The app's own routes check their writes; these are the Worker's.
  if (path === "/_/me" || path === "/_/import") {
    const refused = refuseWrite(request);
    if (refused !== undefined) return refused;
  }

  if (path === "/_/me" && request.method === "GET") return json(caller);
  if (path === "/_/import" && request.method === "POST") {
    const input = (await body(request)) as { project?: unknown; snapshot?: Snapshot };
    const name = text(input.project);
    const invalid = projectNameError(name);
    if (invalid !== undefined) return failure(400, "validation", invalid);
    const { snapshot } = input;
    if (!Array.isArray(snapshot?.migrations) || typeof snapshot.tables !== "object") {
      return failure(400, "validation", "no snapshot to import");
    }
    const project = (await resolveProject(name)) ?? name;
    const imported = await exports.Project.getByName(project).importSnapshot(snapshot);
    if (isRefused(imported)) {
      const { status, code, error } = imported.refused;
      return failure(status, code, error);
    }
    return json({ project, imported });
  }
  // The user the app records writes as is the Worker's to say, never the client's.
  const signedIn = handOn(request, { [userHeader]: user });
  if (path === "/mcp") {
    // Naming no project, or a name no project can have, gets the app's
    // prime-only server or 400.
    const name = request.headers.get(projectHeader) ?? "";
    if (name === "" || projectNameError(name) !== undefined) return directory().fetch(signedIn);
    // A name the directory doesn't have is a new project, which its first
    // write creates.
    const project = (await resolveProject(name)) ?? name;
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

export default {
  fetch: async (request, env) => {
    try {
      return await handle(request, env);
    } catch (error) {
      console.error(error);
      return failure(500, "internal", error instanceof Error ? error.message : String(error));
    }
  },
} satisfies ExportedHandler<Env>;
