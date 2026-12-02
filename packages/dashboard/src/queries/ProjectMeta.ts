import { ApiError, Meta } from "#domain/Api";
import { apiBase } from "#domain/Location";
import { Query } from "@effect/ui";
import { Effect, Schema } from "effect";
import { reader } from "./Http.ts";

/**
 * GET api/meta: the project's name, the vocabularies, the store behind the
 * server (`store.live` says whether writes land in real data) and how the
 * page learns of a write (`changes`: `poll` or `socket`). It is fixed for the
 * server's lifetime.
 */
export class ProjectMeta extends Query.Service<ProjectMeta>()("projects/ProjectMeta", {
  args: { project: Schema.String },
  success: Meta,
  error: ApiError,
  staleTime: "Infinity",
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      reader,
      (get) =>
        ({ project }: { readonly project: string }) =>
          get(`${apiBase(project)}/meta`, Meta),
    ),
  );
}
