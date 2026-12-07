import { Effect, FileSystem } from "effect";

/**
 * Whether something is at `path`, following symbolic links. A path that
 * can't be checked, as when a directory on the way can't be read, counts as
 * missing, as with Node's `existsSync`: what is done with the path next
 * fails with its own error.
 */
export const exists = (path: string): Effect.Effect<boolean, never, FileSystem.FileSystem> =>
  FileSystem.FileSystem.use((fs) => fs.exists(path).pipe(Effect.orElseSucceed(() => false)));
