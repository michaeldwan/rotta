import { isLoopbackHost } from "@things/server";
import { Effect } from "effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import type { AccessContext } from "./access.ts";
import { BackupAdmin, scheduledBackup } from "./backups.ts";
import { Directory } from "./Directory.ts";
import type { WorkerEnv } from "./env.ts";
import type { WorkerOptions } from "./options.ts";
import { Project } from "./Project.ts";
import { health, route, withRequestErrors } from "./routing.ts";

export { noAuth, type AuthMiddleware, type AuthRequest, type AuthResult } from "@things/server";
export { type WorkerAuthContext, type WorkerOptions } from "./options.ts";

const createFetch =
  (auth: WorkerOptions["auth"]) =>
  (request: Request, env: WorkerEnv, ctx: AccessContext): Promise<Response> =>
    withRequestErrors(async () => {
      const publicResponse = health(request);
      if (publicResponse !== undefined) return publicResponse;

      const local = env.THINGS_DEV_EMAIL?.trim().toLowerCase();
      if (local && isLoopbackHost(new URL(request.url).host)) {
        return route(request, { user: local });
      }
      const access = ctx.access;
      const { method, url, headers } = HttpServerRequest.fromWeb(request);
      const result = await Effect.runPromise(
        auth.authenticate(
          { method, url, headers },
          {
            env,
            ...(access === undefined ? {} : { access }),
          },
        ),
      );
      return "response" in result
        ? HttpServerResponse.toWeb(result.response)
        : route(request, result);
    });

export const createWorker = ({ auth }: WorkerOptions) => ({
  worker: {
    fetch: createFetch(auth),
    scheduled: scheduledBackup,
  } satisfies ExportedHandler<WorkerEnv>,
  Directory,
  Project,
  BackupAdmin,
});
