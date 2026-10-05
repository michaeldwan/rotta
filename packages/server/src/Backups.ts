import type { BackupStatus } from "@things/core/dashboard";
import { Context, type Effect } from "effect";
import type { StoreError } from "./Store.ts";

/**
 * The periodic backups a host takes, for `/_/status`. The Node host provides it
 * from `things serve`'s own checks; a host that takes none leaves it out, and
 * `/_/status` then lists no backups.
 */
export class Backups extends Context.Service<
  Backups,
  {
    /** Each project's backup state now, sorted by project, then the directory's. */
    readonly status: Effect.Effect<ReadonlyArray<BackupStatus>, StoreError>;
  }
>()("@things/server/Backups") {}
