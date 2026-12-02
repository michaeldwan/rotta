import { ApiError, ServerStatus as ServerStatusBody } from "#domain/Api";
import { Query } from "@effect/ui";
import { Effect } from "effect";
import { reader } from "./Http.ts";

/**
 * GET /_/status: the server's version and the periodic backups of each
 * project and of the directory, for the footer's backup age and the
 * projects' stale-backup marks. The server checks its backups every ten
 * minutes, so reading it each minute is enough.
 */
export class ServerStatus extends Query.Service<ServerStatus>()("server/ServerStatus", {
  success: ServerStatusBody,
  error: ApiError,
  staleTime: "1 minute",
  refetchInterval: "1 minute",
}) {
  static readonly layer = this.toLayer(
    Effect.map(reader, (get) => () => get("/_/status", ServerStatusBody)),
  );
}
