import { ApiError, ProjectsResponse } from "#domain/Api";
import { Query } from "@effect/ui";
import { Effect } from "effect";
import { reader } from "./Http.ts";

/**
 * GET /_/projects: the store's projects, with their aliases, per-project
 * counts (needs you, claimed, ready, inbox) and when each last changed. The
 * shell refetches it when the open project's data changes.
 */
export class ListProjects extends Query.Service<ListProjects>()("projects/ListProjects", {
  success: ProjectsResponse,
  error: ApiError,
  staleTime: "30 seconds",
}) {
  // It needs only an `HttpClient`, which the entry module provides: the
  // browser's fetch, or a fake in a test.
  static readonly layer = this.toLayer(
    Effect.map(reader, (get) => () => get("/_/projects", ProjectsResponse)),
  );
}
