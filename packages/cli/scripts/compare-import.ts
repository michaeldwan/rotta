#!/usr/bin/env node
// Compares imported projects with Go's derived state for the same snapshot.
//
//   node packages/cli/scripts/compare-import.ts --snapshot <backup.db> \
//     --imported <store dir> [--config <Go config.json>] \
//     [--project <project> --scope <scope> [--scope <scope> ...]] [--go <things binary>]
//
// With --project, compares that project as an import of its --scope values
// would take it. Otherwise compares every project in the Go store's
// config.json `projects` (project to scopes), by default the config.json in
// the store directory the backup's `backups/` is in.
//
// Go's side is the Go server built at the go-reference tag (or --go), run for
// each project on a copy of the snapshot in a temporary directory, with the
// edges an import of the project drops (an edge of a selected thing whose
// other end isn't selected) soft-deleted, so differences that come only from
// those edges don't count. The TS side is the TS server run on a copy of the
// imported store directory. Both are read over MCP. For each project it
// reports:
//
// - unresolved: the selected things' old ids the TS server can't show;
// - prefix differences: old ids whose first 8 characters, as agents write them
//   in prose, don't name the same thing, or, when two of the project's live old
//   ids share them, aren't refused as ambiguous (a prefix of digits only is an
//   integer id, so it is listed as digit_prefixes and not checked);
// - status counts, Go's and TS's, when they differ (and TS things no old id names);
// - every thing whose frontier or frontier reasons differ, with reasons mapped
//   through the old ids (a thing reason through its old id, a goal_unapproved
//   reason through the goal's position);
// - a properties-filter spot check: for a sample of live property values, the
//   things TS's list finds against the things that hold the value in the snapshot.
//
// Prints one JSON line per project and a summary line, and exits non-zero when
// anything differs. Zero differences is the pass.
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { Effect } from "effect";
import { freshThings, planImport, readSnapshot, selectThings } from "../src/importer.ts";

const { values: args } = parseArgs({
  options: {
    snapshot: { type: "string" },
    imported: { type: "string" },
    config: { type: "string" },
    project: { type: "string" },
    scope: { type: "string", multiple: true },
    go: { type: "string" },
  },
});
const usage =
  "usage: compare-import.ts --snapshot <backup.db> --imported <store dir> [--config <Go config.json>] [--project <project> --scope <scope>...] [--go <things binary>]\n";
if (
  args.snapshot === undefined ||
  args.imported === undefined ||
  (args.project !== undefined) !== (args.scope !== undefined)
) {
  process.stderr.write(usage);
  process.exit(2);
}
const snapshotPath = resolve(args.snapshot);
const importedDir = resolve(args.imported);
const cli = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const repo = fileURLToPath(new URL("../../..", import.meta.url));
const statuses = ["open", "done", "canceled"] as const;

/** The projects to compare, each with its scopes. */
const projectScopes = (): ReadonlyArray<readonly [string, ReadonlyArray<string>]> => {
  if (args.project !== undefined) return [[args.project, args.scope ?? []]];
  const path = resolve(args.config ?? join(dirname(dirname(snapshotPath)), "config.json"));
  const config = JSON.parse(readFileSync(path, "utf8")) as {
    readonly projects?: Readonly<Record<string, ReadonlyArray<string>>>;
  };
  const projects = Object.entries(config.projects ?? {});
  if (projects.length === 0) throw new Error(`${path} names no projects`);
  return projects.toSorted(([a], [b]) => a.localeCompare(b));
};
// ---------------------------------------------------------------------------
// MCP over HTTP

interface Reason {
  readonly type: string;
  readonly thing_id: string | number;
}
interface Goal {
  readonly id: string | number;
  readonly position: number;
}
interface Thing {
  readonly id: string | number;
  readonly status: string;
  readonly frontier?: string;
  readonly frontier_reasons?: ReadonlyArray<Reason>;
  readonly goals?: ReadonlyArray<Goal>;
}
interface Refusal {
  readonly error: string;
  readonly code?: string;
  readonly input?: unknown;
}

const client = (url: string, headers: Record<string, string> = {}) => {
  let id = 0;
  return async (name: string, input: Record<string, unknown>) => {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        ...headers,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2026-07-28",
        "Mcp-Method": "tools/call",
        "Mcp-Name": name,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: ++id,
        method: "tools/call",
        params: {
          name,
          arguments: input,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientInfo": { name: "compare-import", version: "0" },
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`${url} ${name}: HTTP ${response.status}: ${text}`);
    const envelope = JSON.parse(text) as {
      result?: { content: ReadonlyArray<{ text?: string }> };
      error?: unknown;
    };
    if (envelope.result === undefined) throw new Error(`${url} ${name}: ${text}`);
    // One JSON object ({"items": [...]}), or, when some ids fail, one line per
    // result or refusal.
    const body = envelope.result.content.map((block) => block.text ?? "").join("\n");
    const lines = body
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const values = lines.flatMap((line) =>
      Array.isArray(line["items"]) ? (line["items"] as Array<Record<string, unknown>>) : [line],
    );
    return {
      things: values.filter((value) => !("error" in value)) as unknown as Array<Thing>,
      refusals: values.filter((value) => "error" in value) as unknown as Array<Refusal>,
    };
  };
};

const chunks = <T>(items: ReadonlyArray<T>, size: number) =>
  Array.from({ length: Math.ceil(items.length / size) }, (_, i) =>
    items.slice(i * size, i * size + size),
  );

// ---------------------------------------------------------------------------
// Servers

const freePort = () =>
  new Promise<number>((resolvePort, reject) => {
    const listener = createServer();
    listener.once("error", reject);
    listener.listen(0, "127.0.0.1", () => {
      const address = listener.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      listener.close(() => resolvePort(port));
    });
  });

const cleanEnv = () =>
  Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("THINGS_")));

const children: Array<ChildProcess> = [];
const scratch = mkdtempSync(join(tmpdir(), "things-compare-"));
const stopAll = () => {
  for (const child of children) child.kill("SIGTERM");
};
process.on("exit", () => {
  stopAll();
  rmSync(scratch, { recursive: true, force: true });
});

const start = async (
  label: string,
  command: string,
  argv: Array<string>,
  env: Record<string, string>,
  port: number,
) => {
  let logs = "";
  const child = spawn(command, argv, {
    cwd: scratch,
    env: { ...cleanEnv(), ...env, THINGS_WEB_PORT: String(port) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(child);
  child.stdout?.on("data", (chunk: Buffer) => (logs += chunk.toString()));
  child.stderr?.on("data", (chunk: Buffer) => (logs += chunk.toString()));
  for (let attempt = 0; attempt < 200; attempt++) {
    if (child.exitCode !== null) throw new Error(`${label} exited: ${logs}`);
    try {
      const response = await fetch(`http://127.0.0.1:${port}/`, {
        signal: AbortSignal.timeout(1000),
      });
      await response.text();
      return child;
    } catch {
      await delay(100);
    }
  }
  throw new Error(`${label} didn't start: ${logs}`);
};

const stop = async (child: ChildProcess) => {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((resolveExit) => child.once("exit", resolveExit));
  child.kill("SIGTERM");
  await exited;
};

const goBinary = () => {
  if (args.go !== undefined) return resolve(args.go);
  const source = join(scratch, "go-reference");
  mkdirSync(source);
  execFileSync("sh", ["-c", `git -C "${repo}" archive go-reference | tar -x -C "${source}"`]);
  const binary = join(scratch, "things-go");
  execFileSync("go", ["build", "-o", binary, "./cmd/things"], { cwd: source, stdio: "inherit" });
  return binary;
};

// ---------------------------------------------------------------------------
// The comparison

const main = async () => {
  const snapshot = await Effect.runPromise(readSnapshot(snapshotPath));
  const projects = projectScopes();
  const go = goBinary();
  const anyScope = snapshot.things.flatMap((thing) => thing.scopes)[0] ?? "compare";

  // TS on a copy of the imported directory, so serving it (its lock, its
  // periodic backups) leaves the original as the import wrote it.
  const tsStore = join(scratch, "ts-store");
  mkdirSync(tsStore);
  cpSync(join(importedDir, "projects"), join(tsStore, "projects"), { recursive: true });
  writeFileSync(join(tsStore, "config.json"), JSON.stringify({ owner: "compare" }));
  const tsPort = await freePort();
  await start("ts server", process.execPath, [cli, "serve", "--dir", tsStore], {}, tsPort);

  const liveProperties = new Map<string, Array<{ key: string; value: string }>>();
  for (const property of snapshot.properties) {
    if (property.deleted_at !== null) continue;
    const list = liveProperties.get(property.thing_id) ?? [];
    list.push({ key: property.key, value: property.value });
    liveProperties.set(property.thing_id, list);
  }

  let failures = 0;
  const totals = { projects: 0, things: 0, differences: 0 };
  for (const [project, scopes] of projects) {
    const selected = selectThings(snapshot, scopes);
    // The thing ids and dropped edges of an import of these scopes into an
    // empty project.
    const fresh = freshThings(snapshot, selected, new Map());
    const plan = planImport(
      snapshot,
      selected,
      new Map(),
      fresh.map((_, i) => i + 1),
    );
    const oldIds = fresh.map((thing) => thing.id);
    if (!existsSync(join(importedDir, "projects", `${project}.db`))) {
      failures += 1;
      totals.projects += 1;
      totals.differences += 1;
      process.stdout.write(`${JSON.stringify({ project, missing: true })}\n`);
      continue;
    }

    // Go on a copy of the snapshot without the edges the import drops. Its
    // show isn't limited to a project's scopes, so one configured project
    // reads every thing.
    const goStore = join(scratch, `go-${project}`);
    mkdirSync(goStore);
    copyFileSync(snapshotPath, join(goStore, "things.db"));
    const db = new DatabaseSync(join(goStore, "things.db"));
    const dropEdge = db.prepare(
      `UPDATE edges SET deleted_at = updated_at, deleted_by = 'compare-import'
       WHERE source_id = ? AND target_id = ? AND type = ? AND deleted_at IS NULL`,
    );
    for (const edge of plan.dropped) dropEdge.run(edge.source, edge.target, edge.type);
    db.close();
    writeFileSync(
      join(goStore, "config.json"),
      JSON.stringify({ owner: "compare", projects: { all: [anyScope] } }),
    );
    const goPort = await freePort();
    const goServer = await start(
      `go server (${project})`,
      go,
      ["serve"],
      // A from-source build reads only THINGS_ISOLATED_DIR; a release build
      // (--go ~/bin/things-go) ignores it and reads THINGS_DIR, else
      // ~/.config/things.
      { THINGS_ISOLATED_DIR: goStore, THINGS_DIR: goStore },
      goPort,
    );
    const goClient = client(`http://127.0.0.1:${goPort}/compare/all/mcp`);
    const ts = client(`http://127.0.0.1:${tsPort}/mcp`, { "X-Things-Project": project });
    const fields = "id,status,frontier,frontier_reasons,goals";

    const goThings = new Map<string, Thing>();
    const tsThings = new Map<string, Thing>();
    const unresolved: Array<string> = [];
    for (const chunk of chunks(oldIds, 100)) {
      const fromGo = await goClient("show", { ids: chunk, fields });
      if (fromGo.refusals.length > 0) {
        throw new Error(`go show refused: ${JSON.stringify(fromGo.refusals.slice(0, 3))}`);
      }
      for (const thing of fromGo.things) goThings.set(String(thing.id), thing);
      const fromTs = await ts("show", { ids: chunk, fields });
      if (fromTs.refusals.length === 0 && fromTs.things.length === chunk.length) {
        chunk.forEach((old, i) => tsThings.set(old, fromTs.things[i]!));
        continue;
      }
      // Some ids failed: show them one by one to find which.
      for (const old of chunk) {
        const one = await ts("show", { ids: [old], fields });
        if (one.things.length === 1) tsThings.set(old, one.things[0]!);
        else unresolved.push(old);
      }
    }

    const newId = new Map([...tsThings].map(([old, thing]) => [old, Number(thing.id)]));

    const prefix = (old: string) => old.slice(0, 8);
    const isDigits = (text: string) => /^[0-9]+$/u.test(text);
    const sharing = new Map<string, number>();
    for (const old of oldIds) sharing.set(prefix(old), (sharing.get(prefix(old)) ?? 0) + 1);
    const digitPrefixes = oldIds.filter((old) => isDigits(prefix(old)));
    const prefixChecked = oldIds.filter((old) => newId.has(old) && !isDigits(prefix(old)));
    const prefixDifferences: Array<Record<string, unknown>> = [];
    const checkPrefix = async (old: string) => {
      const one = await ts("show", { ids: [prefix(old)], fields: "id" });
      const got = one.things[0] === undefined ? one.refusals[0]?.code : Number(one.things[0].id);
      const expected = sharing.get(prefix(old))! > 1 ? "ambiguous_prefix" : newId.get(old);
      if (got !== expected)
        prefixDifferences.push({ old_id: old, prefix: prefix(old), expected, got });
    };
    const uniquePrefixes = prefixChecked.filter((old) => sharing.get(prefix(old)) === 1);
    for (const chunk of chunks(uniquePrefixes, 100)) {
      const found = await ts("show", { ids: chunk.map(prefix), fields: "id" });
      const matched =
        found.refusals.length === 0 &&
        found.things.length === chunk.length &&
        chunk.every((old, i) => Number(found.things[i]!.id) === newId.get(old));
      if (matched) continue;
      for (const old of chunk) await checkPrefix(old);
    }
    for (const old of prefixChecked.filter((old) => sharing.get(prefix(old))! > 1)) {
      await checkPrefix(old);
    }
    const goalNumber = (thing: Thing | undefined, position: number) =>
      thing?.goals?.find((goal) => goal.position === position)?.id;

    const statusCounts = (things: Iterable<Thing>) => {
      const counts: Record<string, number> = { open: 0, done: 0, canceled: 0 };
      for (const thing of things) counts[thing.status] = (counts[thing.status] ?? 0) + 1;
      return counts;
    };
    const listed = await ts("list", { filter: { status: [...statuses] }, fields: "id,status" });
    const goCounts = statusCounts(goThings.values());
    const tsCounts = statusCounts(listed.things);
    const knownIds = new Set(newId.values());
    const unnamed = listed.things
      .map((thing) => Number(thing.id))
      .filter((id) => !knownIds.has(id));

    const frontierDifferences: Array<Record<string, unknown>> = [];
    for (const old of oldIds) {
      const goThing = goThings.get(old);
      const tsThing = tsThings.get(old);
      if (goThing === undefined || tsThing === undefined) continue;
      const goReasons = (goThing.frontier_reasons ?? [])
        .map((reason) => {
          if (reason.type === "goal_unapproved") {
            const position = goThing.goals?.find((goal) => goal.id === reason.thing_id)?.position;
            const number = position === undefined ? undefined : goalNumber(tsThing, position);
            return `${reason.type}:${number ?? `goal ${String(reason.thing_id)}`}`;
          }
          const old = String(reason.thing_id);
          const mapped = newId.get(old);
          return `${reason.type}:${mapped ?? `${old} (${selected.has(old) ? "unresolved" : "not imported"})`}`;
        })
        .toSorted();
      const tsReasons = (tsThing.frontier_reasons ?? [])
        .map((reason) => `${reason.type}:${String(reason.thing_id)}`)
        .toSorted();
      if (goThing.frontier !== tsThing.frontier || goReasons.join("\n") !== tsReasons.join("\n")) {
        frontierDifferences.push({
          old_id: old,
          id: tsThing.id,
          go: { frontier: goThing.frontier, reasons: goReasons },
          ts: { frontier: tsThing.frontier, reasons: tsReasons },
        });
      }
    }

    // Properties spot check: up to 5 structured and 5 scalar values.
    const candidates = new Map<string, { key: string; value: string }>();
    for (const old of oldIds) {
      for (const property of liveProperties.get(old) ?? []) {
        // The import keeps the old id under thing_oid and leaves out a Go property of that name.
        if (property.key === "thing_oid") continue;
        candidates.set(
          `${property.key}\u0000${JSON.stringify(JSON.parse(property.value))}`,
          property,
        );
      }
    }
    const sorted = [...candidates.values()].toSorted((a, b) =>
      `${a.key}${a.value}`.localeCompare(`${b.key}${b.value}`),
    );
    const structured = sorted.filter((p) => /^[[{]/.test(p.value.trim())).slice(0, 5);
    const scalar = sorted.filter((p) => !/^[[{]/.test(p.value.trim())).slice(0, 5);
    const propertyDifferences: Array<Record<string, unknown>> = [];
    for (const { key, value } of [...structured, ...scalar]) {
      const canonical = JSON.stringify(JSON.parse(value));
      const expected = oldIds
        .filter((old) =>
          (liveProperties.get(old) ?? []).some(
            (p) => p.key === key && JSON.stringify(JSON.parse(p.value)) === canonical,
          ),
        )
        .map((old) => newId.get(old))
        .filter((id): id is number => id !== undefined)
        .toSorted((a, b) => a - b);
      const found = await ts("list", {
        filter: { status: [...statuses], properties: { [key]: JSON.parse(value) } },
        fields: "id",
      });
      const got = found.things.map((thing) => Number(thing.id)).toSorted((a, b) => a - b);
      if (got.join(",") !== expected.join(",")) {
        propertyDifferences.push({ key, value: canonical, expected, got });
      }
    }

    const countsDiffer = statuses.some((status) => goCounts[status] !== tsCounts[status]);
    const differences =
      unresolved.length +
      prefixDifferences.length +
      (countsDiffer ? 1 : 0) +
      unnamed.length +
      frontierDifferences.length +
      propertyDifferences.length;
    failures += differences;
    totals.projects += 1;
    totals.things += oldIds.length;
    totals.differences += differences;
    process.stdout.write(
      `${JSON.stringify({
        project,
        things: oldIds.length,
        status_counts: countsDiffer ? { go: goCounts, ts: tsCounts } : goCounts,
        unresolved,
        prefix_checks: prefixChecked.length,
        prefix_differences: prefixDifferences,
        ...(digitPrefixes.length > 0 ? { digit_prefixes: digitPrefixes } : {}),
        ...(unnamed.length > 0 ? { ts_things_without_old_id: unnamed } : {}),
        frontier_differences: frontierDifferences,
        property_checks: structured.length + scalar.length,
        property_differences: propertyDifferences,
        dropped_edges: plan.dropped.length,
      })}\n`,
    );
    await stop(goServer);
  }
  process.stdout.write(`${JSON.stringify({ summary: totals, pass: failures === 0 })}\n`);
  stopAll();
  process.exitCode = failures === 0 ? 0 : 1;
};

main().catch((error: unknown) => {
  process.stderr.write(
    `compare-import: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  stopAll();
  process.exitCode = 1;
});
