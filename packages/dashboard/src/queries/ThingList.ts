import { ApiError, ThingList as ThingListBody } from "#domain/Api";
import { apiBase } from "#domain/Location";
import { Query } from "@effect/ui";
import { Effect, Schema } from "effect";
import { reader } from "./Http.ts";

/**
 * GET api/things: every live thing in the project, open and closed, oldest
 * first, as a list row, an outline row or a graph node draws it. Views turn
 * it into an index with `indexThings` (#domain/Thing).
 *
 * It never goes stale by age: the shell invalidates it when the server
 * reports a new data version (App.ts, `RefreshProject`), and the entry keeps
 * its last result while the new one loads, so a refresh loses neither
 * scroll nor selection.
 */
export class ThingList extends Query.Service<ThingList>()("things/ThingList", {
  args: { project: Schema.String },
  success: ThingListBody,
  error: ApiError,
  staleTime: "Infinity",
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      reader,
      (get) =>
        ({ project }: { readonly project: string }) =>
          get(`${apiBase(project)}/things`, ThingListBody),
    ),
  );
}
