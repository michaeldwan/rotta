import { ApiError, SearchResponse } from "#domain/Api";
import { apiBase } from "#domain/Location";
import { Query } from "@effect/ui";
import { Effect, Schema } from "effect";
import { reader } from "./Http.ts";

/**
 * GET api/search?q=: at most 50 things whose title holds the query, or that
 * it names by id, ranked by the server, and `has_more` when another matched.
 * A blank query returns the most recently changed things.
 *
 * Results stay fresh for a short while only: a search is typed and thrown
 * away, and the project's data version doesn't invalidate it.
 */
export class SearchThings extends Query.Service<SearchThings>()("things/SearchThings", {
  args: { project: Schema.String, q: Schema.String },
  success: SearchResponse,
  error: ApiError,
  staleTime: "30 seconds",
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      reader,
      (get) =>
        ({ project, q }: { readonly project: string; readonly q: string }) =>
          get(
            `${apiBase(project)}/search?${new URLSearchParams({ q }).toString()}`,
            SearchResponse,
          ),
    ),
  );
}
