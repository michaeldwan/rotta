import { ApiError, ProjectsResponse } from "#domain/Api";
import { Query } from "@effect/ui";
import { Effect } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";

/** GET /_/projects: the store's projects, with their aliases. */
export class ListProjects extends Query.Service<ListProjects>()("projects/ListProjects", {
  success: ProjectsResponse,
  error: ApiError,
  staleTime: "30 seconds",
}) {
  // It needs only an `HttpClient`, which the entry module provides: the
  // browser's fetch, or a fake in a test.
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = HttpClient.filterStatusOk(yield* HttpClient.HttpClient);
      return () =>
        client.get("/_/projects").pipe(
          Effect.flatMap(HttpClientResponse.schemaBodyJson(ProjectsResponse)),
          Effect.mapError((cause) => new ApiError({ message: cause.message })),
        );
    }),
  );
}
