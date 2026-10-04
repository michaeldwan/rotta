// node --no-warnings verify-content.mjs <backup> <plan-file> [store dir]
// Field-level check, complementing verify.mjs's counts. For each plan project,
// every selected Go thing is matched to its new thing by thing_oid and compared:
// type, status, subtype, tags, created/updated at/by, title, body, properties
// (key and JSON value), comments, goals, stamps, and the set of edges between
// selected things (endpoints mapped through thing_oid).
// Prose (titles, bodies, comments, goal text) may differ only where the import
// rewrote an old id to #N; any other difference is reported. A writer (a
// created_by or updated_by) is an actors row in the new store: it matches when
// the backup's text is empty or `unknown` and there is no actor, or when every
// part the actor has set appears in the backup's text (`claude-code_2-1-207_agent`
// becomes agent `claude-code`).
// Prints JSON lines (a sample of mismatches per kind); exit 1 on any mismatch.
import { openRO, projectDbPath, readPlan, select, storeDir } from "./lib.mjs";
import { existsSync } from "node:fs";

const [backup, planPath, dirArg] = process.argv.slice(2);
if (!backup || !planPath) {
  console.error("usage: verify-content.mjs <backup> <plan-file> [store dir]");
  process.exit(2);
}
const dir = storeDir(dirArg);
const gdb = openRO(backup);
const all = (db, sql) => db.prepare(sql).all();
const things = all(gdb, "SELECT * FROM things WHERE deleted_at IS NULL").map((t) => ({ ...t, scopes: JSON.parse(t.scopes) }));
const go = {
  things,
  edges: all(gdb, "SELECT * FROM edges WHERE deleted_at IS NULL"),
};
const byId = new Map(things.map((t) => [t.id, t]));
const gProps = all(gdb, "SELECT * FROM properties WHERE deleted_at IS NULL AND key != 'thing_oid'");
const gComments = all(gdb, "SELECT * FROM comments WHERE deleted_at IS NULL ORDER BY created_at, id");
const gGoals = all(gdb, "SELECT * FROM goals WHERE deleted_at IS NULL ORDER BY position, created_at, id");
const gStamps = all(
  gdb,
  "SELECT s.*, g.thing_id AS thing_id FROM stamps s JOIN goals g ON g.id = s.goal_id WHERE s.deleted_at IS NULL ORDER BY s.created_at, s.write_order, s.id",
);
const group = (rows, key = (r) => r.thing_id) => {
  const m = new Map();
  for (const r of rows) (m.get(key(r)) ?? m.set(key(r), []).get(key(r))).push(r);
  return m;
};
const gP = group(gProps), gC = group(gComments), gG = group(gGoals), gS = group(gStamps);

// Old-id prefixes (8..16 chars) so prose differing only by an id rewrite compares equal.
const prefixes = new Set();
for (const t of things) for (let n = 8; n <= 16; n++) prefixes.add(t.id.slice(0, n));
const norm = (s) =>
  String(s ?? "")
    .replace(/#\d+/g, "§")
    .replace(/\b[0-9a-z]{8,16}\b/g, (w) => (prefixes.has(w.toLowerCase()) ? "§" : w));
const canon = (v) => {
  try {
    const walk = (x) => (x && typeof x === "object" ? (Array.isArray(x) ? x.map(walk) : Object.fromEntries(Object.keys(x).sort().map((k) => [k, walk(x[k])]))) : x);
    return JSON.stringify(walk(JSON.parse(v)));
  } catch {
    return String(v);
  }
};

let failed = false;
for (const { project, scopes } of readPlan(planPath)) {
  const path = projectDbPath(dir, project);
  if (!existsSync(path)) {
    console.log(JSON.stringify({ project, ok: false, error: `no database at ${path}` }));
    failed = true;
    continue;
  }
  const sel = select(go, scopes);
  const db = openRO(path);
  const oidRows = all(db, "SELECT p.thing_id AS id, json_extract(p.value,'$') AS old FROM properties p WHERE p.key='thing_oid' AND p.deleted_at IS NULL");
  const newOf = new Map(oidRows.map((r) => [String(r.old).toLowerCase(), r.id]));
  const tRows = new Map(all(db, "SELECT * FROM things WHERE deleted_at IS NULL").map((t) => [t.id, t]));
  const nP = group(all(db, "SELECT * FROM properties WHERE deleted_at IS NULL AND key != 'thing_oid'"));
  const nC = group(all(db, "SELECT * FROM comments WHERE deleted_at IS NULL ORDER BY created_at, id"));
  const nG = group(all(db, "SELECT * FROM goals WHERE deleted_at IS NULL ORDER BY position, id"));
  const nS = group(all(db, "SELECT * FROM stamps WHERE deleted_at IS NULL ORDER BY created_at, id"));
  const actors = new Map(all(db, "SELECT * FROM actors").map((a) => [a.id, a]));
  const writer = (text, actorId) => {
    const old = (text ?? "").trim();
    if (old === "" || old === "unknown") return actorId === null ? old : `${old} (actor ${actorId})`;
    const parts = ["user", "host", "agent", "model", "session"].map((p) => actors.get(actorId)?.[p] ?? "").filter((v) => v !== "");
    return parts.length > 0 && parts.every((v) => old.includes(v)) ? old : parts.join(" ") || "<no actor>";
  };
  const bad = {};
  const flag = (kind, id, detail) => {
    const b = (bad[kind] ??= { n: 0, sample: [] });
    b.n++;
    if (b.sample.length < 3) b.sample.push({ old_id: id, ...detail });
  };
  const eq = (kind, id, field, a, b, prose = false) => {
    if (prose ? norm(a) !== norm(b) : a !== b) flag(kind, id, { field, backup: String(a).slice(0, 120), new: String(b).slice(0, 120) });
  };
  for (const id of sel) {
    const g = byId.get(id), nid = newOf.get(id);
    const n = tRows.get(nid);
    if (!n) { flag("thing", id, { field: "missing" }); continue; }
    for (const f of ["type", "status", "created_at", "updated_at", "tags"]) eq("thing", id, f, g[f], n[f]);
    for (const f of ["created_by", "updated_by"]) eq("thing", id, f, g[f], writer(g[f], n[f]));
    eq("thing", id, "subtype", g.subtype ?? "", n.subtype ?? "");
    eq("thing", id, "title", g.title, n.title, true);
    eq("thing", id, "body", g.body, n.body, true);
    // properties
    const gp = new Map((gP.get(id) ?? []).map((p) => [p.key, canon(p.value)]));
    const np = new Map((nP.get(nid) ?? []).map((p) => [p.key, canon(p.value)]));
    for (const k of new Set([...gp.keys(), ...np.keys()])) eq("property", id, k, gp.get(k) ?? "<none>", np.get(k) ?? "<none>");
    // comments, in order
    const gc = gC.get(id) ?? [], nc = nC.get(nid) ?? [];
    gc.forEach((c, i) => {
      const m = nc[i];
      if (!m) return flag("comment", id, { field: "missing", index: i });
      for (const f of ["from_status", "to_status", "created_at"]) eq("comment", id, f, c[f] ?? "", m[f] ?? "");
      eq("comment", id, "created_by", c.created_by ?? "", writer(c.created_by, m.created_by));
      eq("comment", id, "title", c.title, m.title, true);
      eq("comment", id, "body", c.body, m.body, true);
    });
    // goals, in position order
    const gg = gG.get(id) ?? [], ng = nG.get(nid) ?? [];
    gg.forEach((x, i) => {
      const m = ng[i];
      if (!m) return flag("goal", id, { field: "missing", index: i });
      eq("goal", id, "position", x.position, m.position);
      eq("goal", id, "created_at", x.created_at, m.created_at);
      eq("goal", id, "outcome", x.outcome, m.outcome, true);
      eq("goal", id, "verification", x.verification, m.verification, true);
    });
    // stamps: same (verdict, created_at, description) multiset per thing
    const key = (s) => `${s.verdict}|${s.created_at}|${norm(s.description)}`;
    const a = (gS.get(id) ?? []).map(key).sort(), b = (nS.get(nid) ?? []).map(key).sort();
    if (a.join("\n") !== b.join("\n")) flag("stamp", id, { backup: a.length, new: b.length });
  }
  // edges between selected things
  const want = new Set(go.edges.filter((e) => sel.has(e.source_id) && sel.has(e.target_id)).map((e) => `${newOf.get(e.source_id)}>${newOf.get(e.target_id)}:${e.type}`));
  const got = new Set(all(db, "SELECT * FROM edges WHERE deleted_at IS NULL").map((e) => `${e.source_id}>${e.target_id}:${e.type}`));
  for (const e of want) if (!got.has(e)) flag("edge", e, { field: "missing_in_new" });
  const selNew = new Set([...sel].map((i) => newOf.get(i)));
  for (const e of got) { const [s, t] = e.split(":")[0].split(">").map(Number); if (selNew.has(s) && selNew.has(t) && !want.has(e)) flag("edge", e, { field: "extra_in_new" }); }
  db.close();
  const ok = Object.keys(bad).length === 0;
  if (!ok) failed = true;
  console.log(JSON.stringify({ project, ok, things_checked: sel.size, mismatches: bad }));
}
console.log(JSON.stringify({ summary: failed ? "CONTENT DIFFERENCES" : "CONTENT PASS" }));
process.exit(failed ? 1 : 0);
