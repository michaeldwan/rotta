import { ApiError, Meta, VersionResponse } from "#domain/Api";
import { connecting, followChanges, socketUrl, SyncState } from "#domain/Changes";
import { apiBase } from "#domain/Location";
import { Query } from "@effect/ui";
import { Effect, Queue, Schema, Stream } from "effect";
import { reader } from "./Http.ts";

/**
 * A project's sync state, following the server's data version by poll or
 * socket as api/meta says (`followChanges`). Every watcher of a project
 * shares one stream. The shell watches it, and when the version changes it
 * invalidates the project's reads (App.ts, `RefreshProject`); the footer
 * shows its connection.
 *
 * The stream never fails: a server it can't reach is `connection: "lost"`,
 * and it keeps trying.
 */
export class ProjectChanges extends Query.StreamService<ProjectChanges>()(
  "projects/ProjectChanges",
  {
    args: { project: Schema.String },
    success: SyncState,
    error: ApiError,
  },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      reader,
      (get) =>
        ({ project }: { readonly project: string }) =>
          Stream.unwrap(
            get(`${apiBase(project)}/meta`, Meta).pipe(
              Effect.map(({ changes }) => changes),
              // Without meta the page still polls, which reports the outage.
              Effect.orElseSucceed(() => "poll" as const),
              Effect.map((changes) =>
                Stream.callback<SyncState>((queue) =>
                  Effect.acquireRelease(
                    Effect.sync(() => {
                      let last: SyncState = connecting;
                      // A poll answers twice a second; only a new version or
                      // a change of connection is news.
                      const offer = (state: SyncState) => {
                        if (state.version === last.version && state.connection === last.connection)
                          return;
                        last = state;
                        Queue.offerUnsafe(queue, state);
                      };
                      Queue.offerUnsafe(queue, connecting);
                      return followChanges({
                        changes,
                        socketUrl:
                          changes === "socket"
                            ? socketUrl(`${apiBase(project)}/changes`, window.location)
                            : "",
                        version: () =>
                          Effect.runPromise(
                            get(`${apiBase(project)}/version`, VersionResponse).pipe(
                              Effect.map(({ data_version }) => data_version),
                            ),
                          ),
                        onVersion: (version) =>
                          offer({ version, connection: "live", syncedAt: Date.now() }),
                        onError: (error) =>
                          offer({
                            version: last.version,
                            connection: "lost",
                            syncedAt: last.syncedAt,
                            error: error instanceof Error ? error.message : String(error),
                          }),
                      });
                    }),
                    (stop) => Effect.sync(stop),
                  ),
                ),
              ),
            ),
          ),
    ),
  );
}
