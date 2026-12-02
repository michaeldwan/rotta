import { ApiError, Thing } from "#domain/Api";
import { apiBase } from "#domain/Location";
import { Query } from "@effect/ui";
import { Effect, Schema } from "effect";
import { reader } from "./Http.ts";

/**
 * GET api/things/<ref>: one thing with its detail, as MCP `show` returns it:
 * body, goals with their stamps, comments, ancestors and summary. `ref` is
 * its integer id as a string, or an imported thing's old 16-character id or
 * a unique prefix of it, which the server resolves; the app reads the
 * resolved `id` to put the integer id in the URL. A 404 is an `ApiError`
 * with `status: 404`.
 *
 * Like `ThingList`, it is invalidated when the project's data changes.
 */
export class ThingDetail extends Query.Service<ThingDetail>()("things/ThingDetail", {
  args: { project: Schema.String, ref: Schema.String },
  success: Thing,
  error: ApiError,
  staleTime: "Infinity",
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      reader,
      (get) =>
        ({ project, ref }: { readonly project: string; readonly ref: string }) =>
          get(`${apiBase(project)}/things/${encodeURIComponent(ref)}`, Thing),
    ),
  );
}
