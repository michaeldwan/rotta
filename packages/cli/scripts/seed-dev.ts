#!/usr/bin/env node
// Copies TS backup snapshots, each project's newest and the directory's, without
// opening a source database or migrating it:
//
//   node packages/cli/scripts/seed-dev.ts [--reset] <dev store> <backup source store>
//
// A completed seed is left alone. --reset replaces the whole seeded store, but
// never while a server holds its lock.
// Unmarked, nonempty destinations must be moved aside, not merged or deleted.
import { Effect } from "effect";
import {
  chmodSync,
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { readLock } from "../src/lock.ts";
import { listBackups, type ProjectBackup } from "../src/storeBackups.ts";
import { paths } from "../src/StoreDirectory.ts";

const usage = "usage: seed-dev.ts [--reset] <dev store> <backup source store>";

// Resolve existing ancestors too, so a symlink can't disguise a live path.
const canonical = (path: string): string => {
  const absolute = resolve(path);
  try {
    return realpathSync.native(absolute);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const parent = dirname(absolute);
    if (parent === absolute) throw error;
    return join(canonical(parent), basename(absolute));
  }
};
const contains = (parent: string, child: string) =>
  parent === child || child.startsWith(parent.endsWith(sep) ? parent : `${parent}${sep}`);
const overlaps = (a: string, b: string) => contains(a, b) || contains(b, a);

const assertStopped = async (store: string) => {
  const lockPath = paths(store).lock;
  if (!existsSync(lockPath)) return;
  const lock = await Effect.runPromise(readLock(lockPath));
  if (lock === undefined) throw new Error(`unreadable ${lockPath}; inspect it before resetting`);
  try {
    process.kill(lock.pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return;
    throw new Error(`can't confirm pid ${lock.pid} stopped; stop it before resetting`);
  }
  throw new Error(`a server (pid ${lock.pid}) may be serving ${store}; stop it first`);
};

const isSeeded = (store: string): boolean => {
  const marker = join(store, "seeded-from");
  if (!existsSync(marker) || !lstatSync(marker).isFile()) return false;
  try {
    const data = JSON.parse(readFileSync(marker, "utf8")) as {
      format?: string;
      version?: number;
    } | null;
    return data?.format === "things-dev-seed" && data.version === 2;
  } catch {
    return false;
  }
};

const run = async () => {
  const { values, positionals } = parseArgs({
    options: { reset: { type: "boolean", default: false } },
    allowPositionals: true,
  });
  const [destination, source] = positionals;
  if (destination === undefined || source === undefined || positionals.length !== 2) {
    throw new Error(usage);
  }
  // Refuse a final symlink rather than replacing the directory it points at.
  if (existsSync(destination) && lstatSync(destination).isSymbolicLink()) {
    throw new Error(`destination ${destination} is a symlink`);
  }
  const store = canonical(destination);
  const backups = canonical(source);
  const livePaths = [join(homedir(), ".config", "things")];
  if (process.env["THINGS_DIR"]?.trim()) livePaths.push(process.env["THINGS_DIR"]!);
  if (overlaps(store, backups) || livePaths.some((live) => overlaps(store, canonical(live)))) {
    throw new Error(`destination ${store} must be isolated from the backup source and live stores`);
  }
  const present = existsSync(store);
  if (present && !lstatSync(store).isDirectory()) throw new Error(`${store} isn't a directory`);
  const seeded = isSeeded(store);
  if (seeded && !values.reset) return;
  if (present && readdirSync(store).length > 0 && !seeded) {
    throw new Error(`${store} isn't a seeded dev store; move it aside before seeding`);
  }
  await assertStopped(store);

  const files = await Effect.runPromise(listBackups(backups, undefined));
  const newest = new Map<string, ProjectBackup>();
  for (const file of files) {
    if ("project" in file && !newest.has(file.project)) newest.set(file.project, file);
  }
  if (newest.size === 0)
    throw new Error(`no TS project backup snapshots in ${paths(backups).backupsRoot}`);
  // The directory's newest snapshot, if the source has one, keeps its aliases.
  // Without one, the dev store's first open registers its projects.
  const directory = files.find((file) => "directory" in file);

  mkdirSync(dirname(store), { recursive: true });
  const staging = mkdtempSync(join(dirname(store), `.${basename(store)}-seed-`));
  const previous = `${staging}.previous`;
  try {
    mkdirSync(paths(staging).projects, { mode: 0o700 });
    for (const [project, file] of newest) {
      const target = paths(staging).database(project);
      copyFileSync(file.path, target, constants.COPYFILE_EXCL);
      chmodSync(target, 0o600);
    }
    if (directory !== undefined) {
      copyFileSync(directory.path, paths(staging).directory, constants.COPYFILE_EXCL);
      chmodSync(paths(staging).directory, 0o600);
    }
    const snapshots = [...newest.values(), ...(directory === undefined ? [] : [directory])];
    writeFileSync(
      join(staging, "seeded-from"),
      `${JSON.stringify({ format: "things-dev-seed", version: 2, source: backups, snapshots }, null, 2)}\n`,
      { mode: 0o600 },
    );
    // A failed copy doesn't discard a previous seed. Check the lock again
    // before replacing it, since collecting and copying backups takes time.
    await assertStopped(store);
    if (present) renameSync(store, previous);
    try {
      renameSync(staging, store);
    } catch (error) {
      if (present) renameSync(previous, store);
      throw error;
    }
    rmSync(previous, { recursive: true, force: true });
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
  process.stdout.write(
    `seeded ${store} from ${newest.size} TS project backup snapshots${directory === undefined ? "" : " and the directory's newest"} in ${backups}\n`,
  );
};

try {
  await run();
} catch (error) {
  process.stderr.write(`data:seed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
