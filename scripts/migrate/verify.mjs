// node --no-warnings verify.mjs <backup> <plan-file> [store dir]
// For each plan project, compares the backup (what the import should take) with
// projects/<project>.db, read-only, by SQL: every selected old id present as a
// thing_oid, type and status equal, and live counts of comments, goals, stamps,
// properties and edges equal. Run right after the import: later edits in the new
// store legitimately differ. Prints JSON lines; exit 1 if anything differs.
import { openRO, projectDbPath, readGo, readPlan, select, storeDir } from "./lib.mjs";
import { existsSync } from "node:fs";

const [backup, planPath, dirArg] = process.argv.slice(2);
if (!backup || !planPath) {
  console.error("usage: verify.mjs <backup> <plan-file> [store dir]");
  process.exit(2);
}
const dir = storeDir(dirArg);
const go = readGo(backup);
const goById = new Map(go.things.map((t) => [t.id, t]));
let failed = false;
const count = (rows, key) => rows.reduce((m, r) => m.set(key(r), (m.get(key(r)) ?? 0) + 1), new Map());

for (const { project, scopes } of readPlan(planPath)) {
  const path = projectDbPath(dir, project);
  const diffs = [];
  if (!existsSync(path)) {
    console.log(JSON.stringify({ project, ok: false, diffs: [`no database at ${path}`] }));
    failed = true;
    continue;
  }
  const sel = select(go, scopes);
  const db = openRO(path);
  const q = (sql) => db.prepare(sql).all();
  // old id -> new id, live things only
  const oid = new Map(
    q(
      `SELECT p.thing_id AS id, json_extract(p.value,'$') AS old, t.type, t.status FROM properties p
       JOIN things t ON t.id = p.thing_id WHERE p.key='thing_oid' AND p.deleted_at IS NULL AND t.deleted_at IS NULL`,
    ).map((r) => [String(r.old).toLowerCase(), r]),
  );
  const missing = [...sel].filter((id) => !oid.has(id));
  if (missing.length) diffs.push({ missing_in_new: missing.length, sample: missing.slice(0, 5) });
  const badState = [...sel].filter((id) => {
    const n = oid.get(id), g = goById.get(id);
    return n && (n.status !== g.status || n.type !== g.type);
  });
  if (badState.length) diffs.push({ type_or_status_differs: badState.length, sample: badState.slice(0, 5) });

  const newIds = new Set([...sel].map((id) => oid.get(id)?.id).filter((x) => x !== undefined));
  const newOf = (id) => oid.get(id)?.id;
  const cmp = (name, want, got) => {
    if (want !== got) diffs.push({ [name]: { backup: want, new: got } });
  };
  const inSel = (r) => sel.has(r.thing_id);
  const inNew = (r) => newIds.has(r.thing_id);
  cmp("comments", go.comments.filter(inSel).length, q("SELECT thing_id FROM comments WHERE deleted_at IS NULL").filter(inNew).length);
  cmp("goals", go.goals.filter(inSel).length, q("SELECT thing_id FROM goals WHERE deleted_at IS NULL").filter(inNew).length);
  cmp("stamps", go.stampRows.filter(inSel).length, q("SELECT thing_id FROM stamps WHERE deleted_at IS NULL").filter(inNew).length);
  cmp(
    "properties",
    go.properties.filter(inSel).length,
    q("SELECT thing_id FROM properties WHERE deleted_at IS NULL AND key != 'thing_oid'").filter(inNew).length,
  );
  const wantEdges = count(go.edges.filter((e) => sel.has(e.source_id) && sel.has(e.target_id)), (e) => e.type);
  const gotEdges = count(
    q("SELECT source_id, target_id, type FROM edges WHERE deleted_at IS NULL").filter(
      (e) => newIds.has(e.source_id) && newIds.has(e.target_id),
    ),
    (e) => e.type,
  );
  for (const type of new Set([...wantEdges.keys(), ...gotEdges.keys()]))
    cmp(`edges:${type}`, wantEdges.get(type) ?? 0, gotEdges.get(type) ?? 0);

  const extra = q("SELECT COUNT(*) AS n FROM things WHERE deleted_at IS NULL")[0].n - newIds.size;
  db.close();
  if (diffs.length) failed = true;
  console.log(JSON.stringify({ project, ok: diffs.length === 0, expected_things: sel.size, new_things_without_a_backup_match: extra, diffs }));
}
console.log(JSON.stringify({ summary: failed ? "DIFFERENCES" : "PASS" }));
process.exit(failed ? 1 : 0);
