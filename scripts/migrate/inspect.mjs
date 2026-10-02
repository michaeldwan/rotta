// node --no-warnings inspect.mjs <backup> [plan-file] [store dir]
// Without a plan: every scope in the backup with live counts, and unscoped
// things. With a plan: what each project takes, what stays behind, and mistakes
// (unknown scopes, scopes nobody takes, things taken by two projects).
// Prints JSON lines. Exit 1 if the plan names a scope no live thing carries.
import { existingProjects, readGo, readPlan, select, storeDir } from "./lib.mjs";

const [backup, planPath, dirArg] = process.argv.slice(2);
if (!backup) {
  console.error("usage: inspect.mjs <backup> [plan-file] [store dir]");
  process.exit(2);
}
const out = (o) => console.log(JSON.stringify(o));
const go = readGo(backup);
const byScope = new Map();
let unscoped = 0;
for (const t of go.things) {
  if (t.scopes.length === 0) unscoped++;
  for (const s of t.scopes) {
    const c = byScope.get(s) ?? { open: 0, done: 0, canceled: 0 };
    c[t.status]++;
    byScope.set(s, c);
  }
}
for (const [scope, c] of [...byScope].sort())
  out({ scope, live: c.open + c.done + c.canceled, ...c });
out({ unscoped_live_things: unscoped, live_things: go.things.length });
out({ existing_projects_in_target_store: existingProjects(storeDir(dirArg)) });

if (planPath) {
  const plan = readPlan(planPath);
  let bad = false;
  const taken = new Map();
  const planned = new Set();
  for (const { project, scopes } of plan) {
    const unknown = scopes.filter((s) => !byScope.has(s));
    if (unknown.length) bad = true;
    scopes.forEach((s) => planned.add(s));
    const sel = select(go, scopes);
    for (const id of sel) taken.set(id, [...(taken.get(id) ?? []), project]);
    out({ project, scopes, takes: sel.size, unknown_scopes: unknown });
  }
  out({ scopes_no_project_takes: [...byScope.keys()].filter((s) => !planned.has(s)).sort() });
  const left = go.things.filter((t) => !taken.has(t.id));
  out({
    left_behind: left.length,
    sample: left.slice(0, 15).map((t) => ({ id: t.id, scopes: t.scopes, status: t.status, title: t.title.slice(0, 70) })),
  });
  const multi = [...taken].filter(([, p]) => p.length > 1);
  out({ taken_by_several_projects: multi.length, sample: multi.slice(0, 5).map(([id, p]) => ({ id, projects: p })) });
  process.exit(bad ? 1 : 0);
}
