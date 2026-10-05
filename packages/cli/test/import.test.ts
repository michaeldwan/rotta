// `things import`, run as a process on small Go-schema backups.
import { existsSync, readdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { actorJson, Directory } from "@things/core";
import { Effect } from "effect";
import { assert, describe, it } from "vitest";
import { openDirectory } from "../src/StoreDirectory.ts";
import { runCli as run, tempDir as makeTempDir } from "./processes.ts";
import { A, B, digest, edge, goId, writeSnapshot, type Row } from "./goSnapshot.ts";

const tempDir = () => makeTempDir("things-import-");

/** The stamps' writer in the fixture, as actorJson reads it. */
const reviewer = '{"user":"reviewer"}';

const lines = (stdout: string) =>
  stdout
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>);

/** Writes a backup into a fresh directory. */
const snapshot = async (
  things: ReadonlyArray<Row>,
  extra?: (db: DatabaseSync) => void,
  name?: string,
) => writeSnapshot(await tempDir(), things, extra, name);

const open = (dir: string, project: string) =>
  new DatabaseSync(join(dir, "projects", `${project}.db`), { readOnly: true });

const all = (db: DatabaseSync, sql: string, ...params: Array<string | number>) =>
  db.prepare(sql).all(...params) as Array<Record<string, unknown>>;

/** The key each output line is under: "project" for the project's line. */
const kinds = (output: ReadonlyArray<Record<string, unknown>>) =>
  output.map((line) => ("project" in line ? "project" : Object.keys(line)[0]));

describe("things import", () => {
  it("adds a project's things, and adds to it when run again", async () => {
    const plan = goId("p");
    const task = goId("t");
    const unscoped = goId("u");
    const both = goId("m");
    const beta = goId("b");
    const path = await snapshot(
      [
        { id: task, title: "Task", scopes: [A], created_at: 2000 },
        { id: plan, type: "plan", title: "Plan", scopes: [A], created_at: 1000 },
        // No scope: taken with its child_of parent.
        { id: unscoped, type: "note", title: "Note", created_at: 3000 },
        // Scopes in two projects: copied into both.
        { id: both, title: "Both", scopes: [A, B], created_at: 4000 },
        { id: beta, title: "Beta", body: `After ${plan}.`, scopes: [B], created_at: 500 },
      ],
      (db) => {
        edge(db, task, plan, "child_of");
        edge(db, unscoped, plan, "child_of");
        edge(db, beta, task, "blocks");
        edge(db, both, task, "relates_to");
      },
    );
    const dir = await tempDir();

    const alpha = await run(["import", "--dir", dir, "--scope", A, "alpha", path]);
    assert.strictEqual(alpha.code, 0, alpha.stderr);
    const output = lines(alpha.stdout);
    assert.deepStrictEqual(kinds(output), ["project", "dropped_edge", "rewritten_ids"]);
    assert.deepStrictEqual(output[0], {
      project: "alpha",
      database: join(dir, "projects", "alpha.db"),
      created: true,
      scopes: { [A]: 3 },
      things: 4,
      skipped: 0,
      properties: 0,
      edges: 3,
      comments: 0,
      goals: 0,
      stamps: 0,
      claims: 0,
    });
    assert.deepStrictEqual(output[1], {
      dropped_edge: { type: "blocks", source: beta, target: task, outside: beta, deleted: false },
    });

    const alphaDb = open(dir, "alpha");
    // Integer ids in creation order; each old id a thing_oid property.
    assert.deepStrictEqual(
      all(
        alphaDb,
        `SELECT thing_id, json_extract(value, '$') AS old_id, updated_at,
                ${actorJson("updated_by")} AS updated_by
         FROM properties WHERE key = 'thing_oid' ORDER BY thing_id`,
      ),
      [
        { thing_id: 1, old_id: plan, updated_at: 1000, updated_by: '{"user":"go-agent"}' },
        { thing_id: 2, old_id: task, updated_at: 2000, updated_by: '{"user":"go-agent"}' },
        { thing_id: 3, old_id: unscoped, updated_at: 3000, updated_by: '{"user":"go-agent"}' },
        { thing_id: 4, old_id: both, updated_at: 4000, updated_by: '{"user":"go-agent"}' },
      ],
    );
    assert.deepStrictEqual(all(alphaDb, `SELECT value FROM counters WHERE name = 'things'`), [
      { value: 4 },
    ]);
    assert.deepStrictEqual(
      all(alphaDb, `SELECT source_id, target_id, type FROM edges ORDER BY 1`),
      [
        { source_id: 2, target_id: 1, type: "child_of" },
        { source_id: 3, target_id: 1, type: "child_of" },
        { source_id: 4, target_id: 2, type: "relates_to" },
      ],
    );
    alphaDb.close();

    // Another project from the same backup gets its own copy of the shared thing.
    const betaRun = await run(["import", "--dir", dir, "--scope", B, "beta", path]);
    assert.strictEqual(betaRun.code, 0, betaRun.stderr);
    const betaOutput = lines(betaRun.stdout);
    assert.deepInclude(betaOutput[0], { project: "beta", created: true, things: 2, edges: 0 });
    assert.deepStrictEqual(
      betaOutput.filter((line) => "id_left_alone" in line),
      [
        {
          id_left_alone: {
            id: plan,
            reason: "not in the project",
            thing: plan,
            scopes: [A],
            occurrences: 1,
          },
        },
      ],
    );

    // Run again: everything is there, so it is skipped and nothing is added.
    const again = await run(["import", "--dir", dir, "--scope", A, "alpha", path]);
    assert.strictEqual(again.code, 0, again.stderr);
    const rerun = lines(again.stdout);
    assert.deepStrictEqual(kinds(rerun), [
      "project",
      "skipped",
      "skipped",
      "skipped",
      "skipped",
      "rewritten_ids",
    ]);
    assert.deepInclude(rerun[0], { created: false, things: 0, skipped: 4, edges: 0 });
    assert.deepStrictEqual(rerun[1], { skipped: { old_id: plan, id: 1, title: "Plan" } });
    const after = open(dir, "alpha");
    assert.deepStrictEqual(all(after, `SELECT count(*) AS n FROM things`), [{ n: 4 }]);
    after.close();
  });

  it("carries goals, stamps in Go's order, comments, properties and claims", async () => {
    const plan = goId("p");
    const other = goId("o");
    const token = "claim_0123456789abcdefghjkmnpqrs";
    const path = await snapshot(
      [
        { id: plan, type: "plan", scopes: [A], created_at: 1000 },
        { id: other, scopes: [A], created_at: 2000 },
      ],
      (db) => {
        const goal = db.prepare(
          `INSERT INTO goals (id, thing_id, outcome, verification, position, created_at, updated_at, deleted_at, content_digest)
           VALUES (?, ?, ?, 'check', ?, ?, ?, ?, ?)`,
        );
        // Created out of position order, plus a removed goal.
        goal.run(goId("x"), plan, "second", 2, 100, 100, null, digest("second", "check"));
        goal.run(goId("y"), plan, "first", 1, 200, 200, null, digest("first", "check"));
        goal.run(goId("z"), plan, "removed", 3, 50, 50, 300, digest("removed", "check"));
        const stamp = db.prepare(
          `INSERT INTO stamps (id, goal_id, verdict, actor, created_at, write_order, bound_digest)
           VALUES (?, ?, ?, 'reviewer', ?, ?, ?)`,
        );
        // Goal "second": approved, then rejected later; the rejection's id
        // sorts first, so only Go's order (created_at, write_order, id) makes
        // it the latest.
        stamp.run("9".repeat(16), goId("x"), "approved", 400, 1, digest("second", "check"));
        stamp.run("1".repeat(16), goId("x"), "rejected", 500, 2, digest("second", "check"));
        // Goal "first": the same millisecond, ordered by write_order.
        stamp.run("8".repeat(16), goId("y"), "rejected", 600, 3, digest("first", "check"));
        stamp.run("2".repeat(16), goId("y"), "approved", 600, 4, digest("first", "check"));
        const comment = db.prepare(
          `INSERT INTO comments (id, thing_id, title, body, created_at, updated_at, created_by, from_status, to_status)
           VALUES (?, ?, ?, ?, ?, ?, 'commenter', ?, ?)`,
        );
        comment.run(goId("c"), plan, "later", "second comment", 900, 900, "open", "done");
        comment.run(goId("d"), plan, "", "first comment", 800, 800, null, null);
        const property = db.prepare(
          `INSERT INTO properties (thing_id, key, value, updated_at, deleted_at) VALUES (?, ?, ?, 1, ?)`,
        );
        property.run(plan, "spaced", '{ "a" : [1, 2.0] }', null);
        property.run(plan, "gone", '"x"', 5);
        const claim = db.prepare(
          `INSERT INTO claims (thing_id, session, claimed_at, holder, claimed_by) VALUES (?, ?, ?, ?, ?)`,
        );
        claim.run(plan, "", 700, token, "claude-code/1");
        claim.run(other, "d4abb3a9", 710, "d4abb3a9", "");
      },
    );
    const dir = await tempDir();

    const result = await run(["import", "--dir", dir, "--scope", A, "alpha", path]);
    assert.strictEqual(result.code, 0, result.stderr);
    assert.deepInclude(lines(result.stdout)[0], {
      project: "alpha",
      things: 2,
      goals: 3,
      stamps: 4,
      comments: 2,
      properties: 2,
      claims: 2,
    });

    const db = open(dir, "alpha");
    // Live goals numbered by position, then the removed one.
    assert.deepStrictEqual(
      all(
        db,
        `SELECT id, outcome, position, deleted_at IS NOT NULL AS gone FROM goals ORDER BY id`,
      ),
      [
        { id: 1, outcome: "first", position: 1, gone: 0 },
        { id: 2, outcome: "second", position: 2, gone: 0 },
        { id: 3, outcome: "removed", position: 3, gone: 1 },
      ],
    );
    assert.deepStrictEqual(
      all(
        db,
        `SELECT goal_id, verdict, ${actorJson("created_by")} AS created_by FROM stamps ORDER BY id`,
      ),
      [
        { goal_id: 2, verdict: "approved", created_by: reviewer },
        { goal_id: 2, verdict: "rejected", created_by: reviewer },
        { goal_id: 1, verdict: "rejected", created_by: reviewer },
        { goal_id: 1, verdict: "approved", created_by: reviewer },
      ],
    );
    // The latest stamp is the one Go took as latest.
    assert.deepStrictEqual(all(db, `SELECT id, state FROM goals_current ORDER BY id`), [
      { id: 1, state: "approved" },
      { id: 2, state: "declared" },
    ]);
    assert.deepStrictEqual(all(db, `SELECT frontier FROM things_frontier WHERE id = 1`), [
      { frontier: "blocked" },
    ]);
    assert.deepStrictEqual(
      all(db, `SELECT type, source_id FROM frontier_reasons WHERE thing_id = 1`),
      [{ type: "goal_unapproved", source_id: 2 }],
    );
    // Comments count up in time.
    assert.deepStrictEqual(
      all(
        db,
        `SELECT id, thing_id, title, body, from_status, to_status,
                ${actorJson("created_by")} AS created_by
         FROM comments ORDER BY id`,
      ),
      [
        {
          id: 1,
          thing_id: 1,
          title: "",
          body: "first comment",
          from_status: null,
          to_status: null,
          created_by: '{"user":"commenter"}',
        },
        {
          id: 2,
          thing_id: 1,
          title: "later",
          body: "second comment",
          from_status: "open",
          to_status: "done",
          created_by: '{"user":"commenter"}',
        },
      ],
    );
    // Values re-encoded as JSON.stringify writes them; deletions kept.
    assert.deepStrictEqual(
      all(
        db,
        `SELECT key, value, deleted_at FROM properties WHERE key != 'thing_oid' ORDER BY key`,
      ),
      [
        { key: "gone", value: '"x"', deleted_at: 5 },
        { key: "spaced", value: '{"a":[1,2]}', deleted_at: null },
      ],
    );
    // An MCP claim keeps its token; a CLI session's claim gets a fresh one.
    const claims = all(
      db,
      `SELECT thing_id, token, ${actorJson("claimed_by")} AS claimed_by FROM claims ORDER BY thing_id`,
    );
    assert.deepStrictEqual(claims[0], {
      thing_id: 1,
      token,
      claimed_by: '{"agent":"claude-code"}',
    });
    assert.match(claims[1]?.["token"] as string, /^claim_[0-9a-hjkmnp-tv-z]{26}$/);
    assert.notStrictEqual(claims[1]?.["token"], token);
    db.close();
  });

  it("reports every child_of cycle and imports it unchanged", async () => {
    const plan = goId("p");
    const a = goId("a");
    const b = goId("b");
    const self = goId("s");
    const x = goId("x");
    const y = goId("y");
    const c = goId("c");
    const d = goId("d");
    const path = await snapshot(
      [
        { id: plan, type: "plan", scopes: [A], created_at: 1000 },
        { id: a, scopes: [A], created_at: 2000 },
        { id: b, scopes: [A], created_at: 3000 },
        { id: self, scopes: [A], created_at: 4000 },
        { id: x, scopes: [A], created_at: 5000 },
        { id: y, scopes: [B], created_at: 6000 },
        { id: c, scopes: [A], created_at: 7000 },
        { id: d, scopes: [A], created_at: 8000 },
      ],
      (db) => {
        edge(db, a, plan, "child_of");
        edge(db, b, a, "child_of");
        edge(db, a, b, "child_of");
        edge(db, self, self, "child_of");
        // Across projects: the import drops both edges, and still reports the cycle.
        edge(db, x, y, "child_of");
        edge(db, y, x, "child_of");
        // A cycle closed only by a soft-deleted edge isn't one.
        edge(db, c, d, "child_of");
        edge(db, d, c, "child_of", true);
        // blocks cycles aren't child_of cycles.
        edge(db, c, plan, "blocks");
        edge(db, plan, c, "blocks");
      },
    );
    const dir = await tempDir();

    const result = await run(["import", "--dir", dir, "--scope", A, "alpha", path]);
    assert.strictEqual(result.code, 0, result.stderr);
    const output = lines(result.stdout);
    assert.deepStrictEqual(
      output.filter((line) => "child_of_cycle" in line).map((line) => line["child_of_cycle"]),
      [
        {
          things: [
            { old_id: a, id: 2, title: a },
            { old_id: b, id: 3, title: b },
          ],
        },
        { things: [{ old_id: self, id: 4, title: self }] },
        {
          things: [
            { old_id: x, id: 5, title: x },
            // Not in the project: the import drops both edges, and still reports the cycle.
            { old_id: y, id: null, title: y },
          ],
        },
      ],
    );
    assert.deepStrictEqual(
      output
        .filter((line) => "dropped_edge" in line)
        .map((line) => {
          const dropped = line["dropped_edge"] as Record<string, unknown>;
          return [dropped["source"], dropped["target"]];
        }),
      [
        [x, y],
        [y, x],
      ],
    );

    const alpha = open(dir, "alpha");
    assert.deepStrictEqual(
      all(
        alpha,
        `SELECT json_extract(s.value, '$') AS source, json_extract(t.value, '$') AS target
         FROM edges e
         JOIN properties s ON s.thing_id = e.source_id AND s.key = 'thing_oid'
         JOIN properties t ON t.thing_id = e.target_id AND t.key = 'thing_oid'
         WHERE e.type = 'child_of' AND e.deleted_at IS NULL ORDER BY source, target`,
      ),
      [
        { source: a, target: b },
        { source: a, target: plan },
        { source: b, target: a },
        { source: c, target: d },
        { source: self, target: self },
      ],
    );
    alpha.close();
  });

  it("rewrites old ids in prose to #N when they name a thing in the same project", async () => {
    const D = "git:example.com/dropped";
    // plan, task and gone share the 8-character prefix pppppppp.
    const plan = "ppppppppaaaaaaaa";
    const task = "ppppppppbbbbbbbb";
    const gone = "ppppppppdddddddd";
    const beta = goId("b");
    const comment = goId("c");
    const goal = goId("g");
    const path = await snapshot(
      [
        { id: plan, type: "plan", title: "Plan", scopes: [A], body: "Plan.", created_at: 1000 },
        {
          id: task,
          title: `Follow up ${plan}`,
          body: [
            `Under ${plan} (prefix ppppppppa, and ${task.slice(0, 12)}).`,
            `Elsewhere: ${beta}, dropped ${gone} and ppppppppd.`,
            `Ambiguous: pppppppp. Too short: ppppppp.`,
            `Not whole words: x${plan} ${plan}_2 ${plan.toUpperCase()}.`,
            `Not things: comment ${comment}, goal ${goal}.`,
          ].join("\n"),
          scopes: [A],
          created_at: 2000,
        },
        {
          id: beta,
          title: "Beta",
          body: `Blocks ${task} (ppppppppb).`,
          scopes: [B],
          created_at: 500,
        },
        { id: gone, scopes: [D], created_at: 600 },
      ],
      (db) => {
        db.prepare(
          `INSERT INTO comments (id, thing_id, title, body, created_at, updated_at) VALUES (?, ?, ?, ?, 1, 1)`,
        ).run(comment, task, `re ${plan}`, `done in ${task}`);
        const outcome = `${task} lands`;
        const verification = `show ${task.slice(0, 10)}`;
        const insertGoal = db.prepare(
          `INSERT INTO goals (id, thing_id, outcome, verification, position, created_at, updated_at, content_digest)
           VALUES (?, ?, ?, ?, ?, 1, 1, ?)`,
        );
        const stamp = db.prepare(
          `INSERT INTO stamps (id, goal_id, verdict, created_at, bound_digest) VALUES (?, ?, 'approved', 2, ?)`,
        );
        insertGoal.run(goal, plan, outcome, verification, 1, digest(outcome, verification));
        stamp.run(goId("s"), goal, digest(outcome, verification));
        // Edited since its approval: the stamp is bound to the earlier text.
        insertGoal.run(goId("h"), plan, `${task} edited`, "v", 2, digest(`${task} edited`, "v"));
        stamp.run(goId("t"), goId("h"), digest("earlier", "v"));
        db.prepare(`INSERT INTO properties (thing_id, key, value) VALUES (?, 'ref', ?)`).run(
          task,
          JSON.stringify(plan),
        );
      },
    );
    const dir = await tempDir();

    const result = await run(["import", "--dir", dir, "--scope", A, "alpha", path]);
    assert.strictEqual(result.code, 0, result.stderr);
    const output = lines(result.stdout);
    assert.deepStrictEqual(
      output.filter((line) => "rewritten_ids" in line).map((line) => line["rewritten_ids"]),
      [
        // task's title and body, the comment's title and body, the first
        // goal's outcome and verification, the second goal's outcome.
        { fields: 7, full: 6, prefix: 3 },
      ],
    );
    assert.deepStrictEqual(
      output.filter((line) => "id_left_alone" in line).map((line) => line["id_left_alone"]),
      [
        {
          id: beta,
          reason: "not in the project",
          thing: beta,
          scopes: [B],
          occurrences: 1,
        },
        {
          id: "pppppppp",
          reason: "ambiguous prefix",
          matches: 3,
          occurrences: 1,
        },
        {
          id: "ppppppppd",
          reason: "not in the project",
          thing: gone,
          scopes: [D],
          occurrences: 1,
        },
        {
          id: gone,
          reason: "not in the project",
          thing: gone,
          scopes: [D],
          occurrences: 1,
        },
      ],
    );

    const alpha = open(dir, "alpha");
    assert.deepStrictEqual(all(alpha, `SELECT id, title, body FROM things ORDER BY id`), [
      { id: 1, title: "Plan", body: "Plan." },
      {
        id: 2,
        title: "Follow up #1",
        body: [
          `Under #1 (prefix #1, and #2).`,
          `Elsewhere: ${beta}, dropped ${gone} and ppppppppd.`,
          `Ambiguous: pppppppp. Too short: ppppppp.`,
          `Not whole words: x${plan} ${plan}_2 ${plan.toUpperCase()}.`,
          `Not things: comment ${comment}, goal ${goal}.`,
        ].join("\n"),
      },
    ]);
    assert.deepStrictEqual(all(alpha, `SELECT title, body FROM comments`), [
      { title: "re #1", body: "done in #2" },
    ]);
    // A goal's digest is its new text's. The approval of the unedited goal
    // still holds; the edited goal still reads as edited.
    const goals = all(alpha, `SELECT outcome, verification, content_digest FROM goals ORDER BY id`);
    assert.deepStrictEqual(
      goals.map((row): Record<string, unknown> => ({
        ...row,
        content_digest: Buffer.from(row["content_digest"] as Uint8Array),
      })),
      [
        {
          outcome: "#2 lands",
          verification: "show #2",
          content_digest: digest("#2 lands", "show #2"),
        },
        { outcome: "#2 edited", verification: "v", content_digest: digest("#2 edited", "v") },
      ],
    );
    assert.deepStrictEqual(all(alpha, `SELECT id, state FROM goals_current ORDER BY id`), [
      { id: 1, state: "approved" },
      { id: 2, state: "declared" },
    ]);
    // Property values stay as written.
    assert.deepStrictEqual(all(alpha, `SELECT value FROM properties WHERE key != 'thing_oid'`), [
      { value: JSON.stringify(plan) },
    ]);
    alpha.close();

    // In another project, the same ids name things outside it.
    const betaRun = await run(["import", "--dir", dir, "--scope", B, "beta", path]);
    assert.strictEqual(betaRun.code, 0, betaRun.stderr);
    assert.deepStrictEqual(
      lines(betaRun.stdout)
        .filter((line) => "id_left_alone" in line)
        .map((line) => (line["id_left_alone"] as Record<string, unknown>)["id"]),
      ["ppppppppb", task],
    );
    const betaDb = open(dir, "beta");
    assert.deepStrictEqual(all(betaDb, `SELECT body FROM things`), [
      { body: `Blocks ${task} (ppppppppb).` },
    ]);
    betaDb.close();
  });

  it("imports into the project a name in another case names, under its database's name", async () => {
    const path = await snapshot([
      { id: goId("a"), scopes: [A], created_at: 1 },
      { id: goId("b"), scopes: [B], created_at: 2 },
    ]);
    const dir = await tempDir();
    assert.strictEqual((await run(["import", "--dir", dir, "--scope", A, "alpha", path])).code, 0);
    // Its file becomes Alpha.db, renamed by hand or copied from another
    // filesystem, so the project takes that name. Through a temporary name,
    // which a case-insensitive filesystem needs.
    assert.deepStrictEqual(readdirSync(join(dir, "projects")), ["alpha.db"]);
    renameSync(join(dir, "projects", "alpha.db"), join(dir, "projects", "tmp.db"));
    renameSync(join(dir, "projects", "tmp.db"), join(dir, "projects", "Alpha.db"));

    const other = await run(["import", "--dir", dir, "--scope", B, "ALPHA", path]);
    assert.strictEqual(other.code, 0, other.stderr);
    assert.deepInclude(lines(other.stdout)[0], {
      project: "Alpha",
      database: join(dir, "projects", "Alpha.db"),
      created: false,
      things: 1,
    });
    const databases = readdirSync(join(dir, "projects")).filter((name) => name.endsWith(".db"));
    assert.deepStrictEqual(databases, ["Alpha.db"]);
    const alpha = open(dir, "Alpha");
    assert.deepStrictEqual(all(alpha, `SELECT count(*) AS n FROM things`), [{ n: 2 }]);
    alpha.close();
  });

  it("registers a project it creates in directory.db, and imports into an alias's project", async () => {
    const path = await snapshot([
      { id: goId("a"), scopes: [A], created_at: 1 },
      { id: goId("b"), scopes: [B], created_at: 2 },
    ]);
    const dir = await tempDir();
    const imported = await run(["import", "--dir", dir, "--scope", A, "alpha", path]);
    assert.strictEqual(imported.code, 0, imported.stderr);
    const listed = await Effect.runPromise(
      Effect.gen(function* () {
        const directory = yield* openDirectory(dir);
        yield* directory(Directory.addAlias("alpha", "a"));
        return yield* directory(Directory.listProjects);
      }).pipe(Effect.scoped),
    );
    assert.deepStrictEqual(listed, [{ name: "alpha", aliases: ["a"] }]);

    const throughAlias = await run(["import", "--dir", dir, "--scope", B, "a", path]);
    assert.strictEqual(throughAlias.code, 0, throughAlias.stderr);
    assert.deepInclude(lines(throughAlias.stdout)[0], {
      project: "alpha",
      created: false,
      things: 1,
    });
    const alpha = open(dir, "alpha");
    assert.deepStrictEqual(all(alpha, `SELECT count(*) AS n FROM things`), [{ n: 2 }]);
    alpha.close();
    assert.isFalse(existsSync(join(dir, "projects", "a.db")));

    // A name that differs only in case from the alias is the alias.
    const inCase = await run(["import", "--dir", dir, "--scope", A, "A", path]);
    assert.strictEqual(inCase.code, 0, inCase.stderr);
    assert.deepInclude(lines(inCase.stdout)[0], { project: "alpha", created: false, things: 0 });
    assert.isFalse(existsSync(join(dir, "projects", "A.db")));
  });

  const refusals: ReadonlyArray<{
    readonly name: string;
    readonly snapshotName?: string;
    readonly args?: ReadonlyArray<string>;
    readonly error: string;
  }> = [
    { name: "a file named like the live store", snapshotName: "things.db", error: "live" },
    {
      name: "a project name with an empty segment",
      args: ["--scope", A, "a.b//c"],
      error: "isn't usable as a project name",
    },
    {
      name: "a project name with a '+'",
      args: ["--scope", A, "a+b"],
      error: "isn't usable as a project name",
    },
    {
      name: "a reserved project segment",
      args: ["--scope", A, "a/_"],
      error: "isn't usable as a project name",
    },
    { name: "an import with no scope", args: ["alpha"], error: "scope" },
  ];
  for (const refusal of refusals) {
    it(`refuses ${refusal.name}`, async () => {
      const path = await snapshot(
        [{ id: goId("a"), scopes: [A], created_at: 1 }],
        undefined,
        refusal.snapshotName,
      );
      const dir = await tempDir();
      const result = await run([
        "import",
        "--dir",
        dir,
        ...(refusal.args ?? ["--scope", A, "alpha"]),
        path,
      ]);
      assert.notStrictEqual(result.code, 0);
      assert.include(result.stdout + result.stderr, refusal.error);
      assert.isFalse(existsSync(join(dir, "projects", "alpha.db")));
    });
  }

  it("refuses a file that isn't a Go store backup, creating no project", async () => {
    const path = join(await tempDir(), "other.db");
    const db = new DatabaseSync(path);
    db.exec("CREATE TABLE things (id TEXT)");
    db.close();
    const dir = await tempDir();
    const result = await run(["import", "--dir", dir, "--scope", A, "alpha", path]);
    assert.strictEqual(result.code, 1);
    assert.include(result.stderr, "isn't a Go things store backup");
    assert.isFalse(existsSync(join(dir, "projects")));
  });

  it("reports a failed write and leaves the project as it was, unregistered", async () => {
    const path = await snapshot([
      { id: goId("a"), scopes: [A], created_at: 1 },
      { id: goId("b"), type: "epic", scopes: [A], created_at: 2 },
    ]);
    const dir = await tempDir();
    const result = await run(["import", "--dir", dir, "--scope", A, "alpha", path]);
    assert.strictEqual(result.code, 1);
    assert.include(result.stderr, "CHECK constraint failed");
    assert.isFalse(existsSync(join(dir, "projects", "alpha.db")));
    const listed = await Effect.runPromise(
      Effect.scoped(
        Effect.flatMap(openDirectory(dir), (directory) => directory(Directory.listProjects)),
      ),
    );
    assert.deepStrictEqual(listed, []);
  });
});
