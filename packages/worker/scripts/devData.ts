// Generated dev data: writes projects through MCP, as agents would, into a
// local Worker under `cf dev`, which signs every loopback request in as its
// ROTTA_DEV_EMAIL. The same seed and size write the same things, comments,
// edges and goal verdicts in the same order, so their ids match from run to
// run; only timestamps and claim tokens differ.
//
// The data covers what dashboard work needs to look at: deep nesting, long
// titles and bodies, goals in every state, comments from several agents,
// every edge type, live and closed claims, tags, and more than one project,
// one with a `/` in its name. `large` adds enough filler plans and notes to
// judge layout and density.

const protocolVersion = "2026-07-28";

export type Size = "small" | "large";
export const sizes: ReadonlyArray<Size> = ["small", "large"];

export interface GenerateOptions {
  readonly size: Size;
  readonly seed: number;
  readonly log?: (line: string) => void;
}

/** Who a write is recorded as: the MCP client's name, and the actor headers a harness sends. */
export interface Agent {
  readonly client: string;
  readonly model?: string;
  readonly host?: string;
  readonly session?: string;
}

const agents = {
  claude: {
    client: "claude-code",
    model: "claude-opus-5-5",
    host: "devbox",
    session: "s-claude-1",
  },
  pi: { client: "pi", model: "claude-sonnet-5-5", host: "devbox", session: "s-pi-1" },
  codex: { client: "codex-mcp-client", model: "gpt-5.5", host: "laptop", session: "s-codex-1" },
  // The agent the dashboard's own writes are recorded as.
  human: { client: "web" },
} satisfies Record<string, Agent>;

type Json = Record<string, unknown>;

/** A stateless MCP client for one project, as one agent. */
export const client = (base: string, project: string, agent: Agent) => {
  let next = 0;
  const call = async (name: string, args: Json): Promise<Json> => {
    const response = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": protocolVersion,
        "mcp-method": "tools/call",
        "mcp-name": name,
        "x-rotta-project": project,
        ...(agent.model === undefined ? {} : { "x-rotta-model": agent.model }),
        ...(agent.host === undefined ? {} : { "x-rotta-host": agent.host }),
        ...(agent.session === undefined ? {} : { "x-rotta-session": agent.session }),
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: ++next,
        method: "tools/call",
        params: {
          name,
          arguments: args,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": protocolVersion,
            "io.modelcontextprotocol/clientInfo": { name: agent.client, version: "dev-data" },
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    });
    const text = await response.text();
    if (response.status === 401) {
      throw new Error(
        `${base} answered 401: the Worker signs loopback requests in only with ROTTA_DEV_EMAIL set in packages/worker/.dev.vars`,
      );
    }
    if (!response.ok) throw new Error(`${project} ${name}: HTTP ${response.status}: ${text}`);
    const envelope = JSON.parse(text) as { result?: Json; error?: unknown };
    if (envelope.error !== undefined) {
      throw new Error(`${project} ${name}: ${JSON.stringify(envelope.error)}`);
    }
    const result = envelope.result as {
      isError?: boolean;
      structuredContent?: Json;
      content: Array<{ type: string; text?: string }>;
    };
    if (result.isError) {
      throw new Error(
        `${project} ${name}: ${result.content.map((block) => block.text).join("\n")}`,
      );
    }
    return result.structuredContent ?? (JSON.parse(result.content[0]?.text ?? "{}") as Json);
  };
  return call;
};

/** mulberry32: a small seeded generator, so a seed always gives the same data. */
const random = (seed: number) => {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (min: number, max: number) => min + Math.floor(next() * (max - min + 1));
  const pick = <T>(items: ReadonlyArray<T>): T => items[int(0, items.length - 1)]!;
  const chance = (p: number) => next() < p;
  return { int, pick, chance };
};
type Random = ReturnType<typeof random>;

const verbs = [
  "Add",
  "Fix",
  "Move",
  "Split",
  "Rename",
  "Cache",
  "Retry",
  "Validate",
  "Measure",
  "Document",
  "Drop",
  "Batch",
  "Stream",
  "Index",
  "Debounce",
];
const objects = [
  "the sync queue",
  "comment threads",
  "goal stamps",
  "the frontier view",
  "claim expiry",
  "project aliases",
  "nightly backups",
  "the import path",
  "tag filters",
  "search results",
  "the plan header",
  "dependency edges",
  "WebSocket reconnects",
  "the summary job",
  "long titles",
];
const qualifiers = [
  "on reconnect",
  "behind a flag",
  "for large projects",
  "in the dashboard",
  "under load",
  "without a reload",
  "per project",
  "on mobile widths",
  "after a restart",
  "for read-only users",
];
const words =
  "the queue replays each write in order and drops a duplicate when the server already has it so a flaky network never doubles a comment while the page shows a banner until every pending change lands and the frontier recomputes from the edges that changed".split(
    " ",
  );
const tagPool = ["ui", "sync", "perf", "bug", "research", "api", "docs", "infra", "design", "debt"];

const title = (r: Random) =>
  `${r.pick(verbs)} ${r.pick(objects)}${r.chance(0.5) ? ` ${r.pick(qualifiers)}` : ""}`;
const sentence = (r: Random) => {
  const start = r.int(0, words.length - 12);
  const text = words.slice(start, start + r.int(6, 12)).join(" ");
  return `${text[0]!.toUpperCase()}${text.slice(1)}.`;
};
const paragraph = (r: Random, sentences = r.int(2, 5)) =>
  Array.from({ length: sentences }, () => sentence(r)).join(" ");
const tags = (r: Random) => {
  const chosen = new Set<string>();
  for (let i = r.int(0, 3); i > 0; i--) chosen.add(r.pick(tagPool));
  return [...chosen];
};

const longTitle =
  "Make the dashboard keep a stable layout when a plan title runs far past the width of its column, wraps onto three or more lines, and still has to share the row with its frontier badge, its tag chips, the claim marker and the goal tally";

const longBody = `## Why

Agents write titles and bodies with no length limit, and the dashboard has to hold up when they do. ${"This sentence repeats to make the paragraph long enough to wrap many times at every width the layout supports. ".repeat(6)}

## What changes

1. The row truncates the title after three lines and shows the rest on hover.
2. Tag chips wrap under the title instead of pushing the frontier badge off the row.
3. The goal tally keeps a fixed width so columns line up across rows.
   - Nested list items stay indented.
   - \`inline code\` keeps its monospace style.

\`\`\`ts
// A code block wider than the panel scrolls sideways instead of widening the page.
export const layout = { titleLines: 3, chipWrap: "below", tallyWidth: "4ch", reason: "an unbroken identifier: ${"x".repeat(120)}" };
\`\`\`

| Column | Before | After |
| ------ | ------ | ----- |
| Title | overflowed | clamps at three lines |
| Tags | pushed the badge | wrap below |

> A quote block, for a body that pastes an error or a reviewer's note.

https://example.com/a/very/long/link/that/has/no/natural/break/point/and/must/wrap/somewhere/${"segment/".repeat(10)}
`;

/** Builds one apply call: create ops get a "$n" ref later ops can name. */
const batch = () => {
  const ops: Json[] = [];
  let refs = 0;
  return {
    ops,
    create(fields: Json): string {
      const ref = `$${++refs}`;
      ops.push({ op: "create", ref, ...fields });
      return ref;
    },
    op(op: string, fields: Json) {
      ops.push({ op, ...fields });
    },
  };
};

/** Runs a batch, returning the id each create's ref named. */
const run = async (
  call: ReturnType<typeof client>,
  b: ReturnType<typeof batch>,
): Promise<Record<string, number>> => {
  const { items } = (await call("apply", { ops: b.ops })) as { items: Array<{ id: number }> };
  const ids: Record<string, number> = {};
  b.ops.forEach((op, i) => {
    if (op["op"] === "create") ids[op["ref"] as string] = items[i]!.id;
  });
  return ids;
};

const goalsFor = async (call: ReturnType<typeof client>, id: number) => {
  const { items } = (await call("show", { ids: [id], fields: ["goals"] })) as {
    items: Array<{ goals: Array<{ id: number; outcome: string; verification: string }> }>;
  };
  return items[0]!.goals;
};

/** The project rotta, the one this repo's harness config names: the hand-built cases, then filler. */
const rottaProject = async (base: string, project: string, r: Random, size: Size) => {
  const as = {
    claude: client(base, project, agents.claude),
    pi: client(base, project, agents.pi),
    codex: client(base, project, agents.codex),
    human: client(base, project, agents.human),
  };

  // A plan in progress, nested seven deep, with work done, claimed,
  // canceled and blocked.
  const offline = batch();
  const plan = offline.create({
    type: "plan",
    title: "Ship offline mode",
    body: `Let the dashboard keep working when the network drops.\n\n${paragraph(r, 6)}`,
    tags: ["sync", "ui"],
    goals: [
      {
        outcome: "Edits made offline sync on reconnect",
        verification:
          "Toggle the network off in devtools, edit, reconnect, and see the edit in another tab",
      },
      {
        outcome: "No edit is lost on a conflict",
        verification: "Run the conflict suite and see every case keep both edits",
      },
    ],
  });
  offline.op("approve_goals", { id: plan, reason: "Reviewed with the team." });
  const queue = offline.create({
    type: "task",
    title: "Queue writes while offline",
    parent: plan,
    body: paragraph(r),
  });
  const replay = offline.create({
    type: "task",
    title: "Replay the queue on reconnect",
    parent: plan,
    body: paragraph(r),
  });
  const banner = offline.create({
    type: "task",
    title: "Show a sync banner",
    parent: plan,
    tags: ["ui"],
  });
  const conflicts = offline.create({
    type: "task",
    title: "Resolve conflicts",
    parent: plan,
    body: paragraph(r),
  });
  let parent = conflicts;
  const depthTitles = [
    "Detect a conflicting edit",
    "Compare the base and both sides",
    "Merge fields that don't overlap",
    "Ask which title wins when both changed",
    "Remember the choice for the session",
    "Explain the choice in a comment",
  ];
  const deep: string[] = [];
  for (const depthTitle of depthTitles) {
    parent = offline.create({ type: "task", title: depthTitle, parent, body: sentence(r) });
    deep.push(parent);
  }
  const serviceWorker = offline.create({
    type: "task",
    title: "Cache the app shell in a service worker",
    parent: plan,
    subtype: "spike",
  });
  const indexedDb = offline.create({
    type: "note",
    title: "IndexedDB quota differs by browser",
    parent: plan,
    body: paragraph(r, 4),
    tags: ["research"],
  });
  const announce = offline.create({ type: "task", title: "Announce offline mode", parent: plan });
  offline.op("link", { source: queue, target: replay, type: "blocks" });
  offline.op("link", { source: banner, target: announce, type: "blocks" });
  offline.op("link", { source: indexedDb, target: queue, type: "relates_to" });
  offline.op("close", {
    id: serviceWorker,
    status: "canceled",
    message: "The app shell is small enough to load from the network.",
  });
  const offlineIds = await run(as.claude, offline);
  const id = (ref: string) => offlineIds[ref]!;

  await as.pi("add_comment", { id: id(plan), body: "Kicking this off this week." });
  await as.human("add_comment", {
    id: id(plan),
    title: "Scope",
    body: `Keep the first version to text edits.\n\n${paragraph(r, 5)}`,
  });
  await as.codex("add_comment", {
    id: id(queue),
    title: "Design",
    body: "Use an append-only queue keyed by thing id.",
  });
  const done = (await as.pi("claim", { ids: [id(queue)] })) as { items: Array<{ token: string }> };
  await as.pi("close", {
    id: id(queue),
    status: "done",
    message: "The queue lands behind a flag.",
    token: done.items[0]!.token,
  });
  // A live claim. It expires 30 minutes after its last renewal, so each dev
  // loop start renews it (renewClaims).
  const active = (await as.codex("claim", { ids: [id(banner)] })) as {
    items: Array<{ token: string }>;
  };
  await as.claude("add_comment", { id: id(deep.at(-1)!), body: longBody });

  // One plan with a goal in each state: declared, approved, rejected,
  // achieved, unmet, and approved then edited back to declared.
  const approved = "Approved goal";
  const rejected = "Rejected goal";
  const achieved = "Achieved goal";
  const unmet = "Unmet goal";
  const edited = "Goal edited after approval";
  const states = batch();
  const review = states.create({
    type: "plan",
    title: "Rework goal review",
    body: paragraph(r, 4),
    tags: ["design"],
    goals: [
      { outcome: "Declared goal, never reviewed", verification: "Read it" },
      { outcome: approved, verification: "Approve it" },
      { outcome: rejected, verification: "Reject it" },
      { outcome: achieved, verification: "Mark it achieved" },
      { outcome: unmet, verification: "Mark it unmet" },
      { outcome: edited, verification: "Edit it" },
    ],
  });
  states.create({ type: "task", title: "Draft the review states", parent: review });
  const reviewIds = await run(as.claude, states);
  const reviewId = reviewIds[review]!;
  const reviewGoals = await goalsFor(as.claude, reviewId);
  const goal = (outcome: string) => reviewGoals.find((g) => g.outcome === outcome)!.id;
  await as.human("approve_goals", {
    id: reviewId,
    goals: [approved, achieved, unmet, edited].map(goal),
  });
  await as.human("reject_goal", {
    id: reviewId,
    goal: goal(rejected),
    reason: "Too vague: say what the reviewer sees.",
  });
  await as.claude("mark_goal_achieved", {
    id: reviewId,
    goal: goal(achieved),
    evidence: "Ran it and saw it pass.",
  });
  await as.claude("mark_goal_unmet", {
    id: reviewId,
    goal: goal(unmet),
    evidence: "Ran it and saw it fail on Safari.",
  });
  await as.claude("edit_goal", {
    id: reviewId,
    goal: goal(edited),
    outcome: "Goal edited after approval, now declared again",
  });

  // Reviewable, done, canceled, goal-less and unplanned plans, a long
  // title and body, and the other edge types.
  const rest = batch();
  const reviewable = rest.create({
    type: "plan",
    title: "Speed up the project list",
    tags: ["perf"],
    goals: [
      { outcome: "The list renders in under 100 ms", verification: "Profile a 500-thing project" },
    ],
  });
  rest.op("approve_goals", { id: reviewable });
  const reviewableTask = rest.create({
    type: "task",
    title: "Virtualize the rows",
    parent: reviewable,
  });
  rest.op("close", { id: reviewableTask, status: "done", message: "Rows virtualize past 200." });
  rest.create({ type: "note", title: "Follow up: measure on a slow phone", parent: reviewable });

  const shipped = rest.create({
    type: "plan",
    title: "Add tag filters",
    tags: ["ui"],
    goals: [
      { outcome: "Filtering by tag narrows the list", verification: "Pick a tag and count rows" },
    ],
  });
  rest.op("approve_goals", { id: shipped });
  const shippedTask = rest.create({ type: "task", title: "Add the tag picker", parent: shipped });
  rest.op("close", { id: shippedTask, status: "done", message: "Picker shipped." });

  const dropped = rest.create({
    type: "plan",
    title: "Rewrite the dashboard in another framework",
    tags: ["debt"],
  });
  rest.op("close", { id: dropped, status: "canceled", message: "Not worth the churn." });

  const umbrella = rest.create({ type: "plan", title: "Hosted onboarding", body: paragraph(r, 3) });
  const child = rest.create({
    type: "plan",
    title: "Sign-in flow",
    parent: umbrella,
    goals: [
      {
        outcome: "A new user reaches their first project",
        verification: "Sign up with a fresh account",
      },
    ],
  });
  rest.create({ type: "task", title: "Design the welcome page", parent: child });

  const long = rest.create({
    type: "plan",
    title: longTitle,
    body: longBody,
    tags: ["ui", "design", "perf", "a-very-long-tag-name-that-keeps-going"],
    goals: [{ outcome: `${longTitle}, verified`, verification: longBody.slice(0, 400) }],
  });
  rest.op("approve_goals", { id: long });
  rest.create({
    type: "task",
    title: longTitle.replace("Make", "Check"),
    parent: long,
    body: longBody,
  });

  const inbox = rest.create({
    type: "note",
    title: "Comments could support reactions",
    tags: ["ui"],
  });
  const dup = rest.create({
    type: "note",
    title: "Reactions on comments",
    body: "Same idea as the other note.",
  });
  rest.op("link", { source: dup, target: inbox, type: "duplicate_of" });
  const old = rest.create({
    type: "note",
    title: "Poll for changes every 5 seconds",
    tags: ["sync"],
  });
  const newer = rest.create({
    type: "note",
    title: "Push changes over a WebSocket",
    tags: ["sync"],
  });
  rest.op("link", { source: newer, target: old, type: "supersedes" });
  rest.op("link", { source: newer, target: id(plan), type: "relates_to" });
  rest.create({ type: "note", title: "Untagged thought with no body" });
  const restIds = await run(as.codex, rest);
  const finish = batch();
  for (const [ref, evidence] of [
    [reviewable, "42 ms on the 500-thing fixture."],
    [shipped, "Picked ui and saw 4 of 12 rows."],
  ] as const) {
    const planId = restIds[ref]!;
    const [onlyGoal] = await goalsFor(as.codex, planId);
    finish.op("mark_goal_achieved", { id: planId, goal: onlyGoal!.id, evidence });
  }
  finish.op("close", {
    id: restIds[shipped]!,
    status: "done",
    message: "Shipped in the last release.",
  });
  await run(as.codex, finish);
  await as.pi("add_comment", { id: restIds[reviewable]!, body: "Ready for review." });
  await as.human("add_comment", { id: restIds[inbox]!, body: paragraph(r, 2) });

  if (size === "large") {
    for (let p = 0; p < 30; p++) await fillerPlan(as.claude, r);
    const notes = batch();
    for (let n = 0; n < 80; n++) {
      notes.create({
        type: "note",
        title: title(r),
        body: r.chance(0.6) ? paragraph(r) : "",
        tags: tags(r),
      });
    }
    await run(as.pi, notes);
  }
  return [{ project, token: active.items[0]!.token }];
};

/** A random plan: goals in a random state, a task tree up to four deep, some closed. */
const fillerPlan = async (call: ReturnType<typeof client>, r: Random) => {
  const b = batch();
  const goalCount = r.int(1, 4);
  const planFields = {
    type: "plan",
    title: title(r),
    body: paragraph(r, r.int(1, 8)),
    tags: tags(r),
    goals: Array.from({ length: goalCount }, () => ({
      outcome: title(r),
      verification: sentence(r),
    })),
  };
  const plan = b.create(planFields);
  const approved = r.chance(0.8);
  if (approved) b.op("approve_goals", { id: plan });
  const leaves: string[] = [];
  const grow = (parent: string, depth: number) => {
    for (let i = r.int(1, depth === 1 ? 5 : 3); i > 0; i--) {
      const task = b.create({
        type: "task",
        title: title(r),
        parent,
        body: r.chance(0.5) ? paragraph(r) : "",
        tags: tags(r),
      });
      if (depth < 4 && r.chance(0.35)) grow(task, depth + 1);
      else leaves.push(task);
    }
  };
  grow(plan, 1);
  for (const leaf of leaves) {
    if (r.chance(0.4))
      b.op("close", {
        id: leaf,
        status: r.chance(0.85) ? "done" : "canceled",
        message: sentence(r),
      });
    else if (r.chance(0.15)) b.op("add_comment", { id: leaf, body: paragraph(r) });
  }
  if (leaves.length > 1 && r.chance(0.4))
    b.op("link", { source: leaves[1]!, target: leaves[0]!, type: "blocks" });
  const evidence = approved && r.chance(0.3) ? sentence(r) : undefined;
  const planId = (await run(call, b))[plan]!;
  if (evidence !== undefined) {
    const expected = planFields.goals[0]!;
    const goals = await goalsFor(call, planId);
    const goal = goals.find(
      (g) => g.outcome === expected.outcome && g.verification === expected.verification,
    )!;
    await call("mark_goal_achieved", { id: planId, goal: goal.id, evidence });
  }
};

/** A smaller project with a `/` in its name. */
const acmeWeb = async (base: string, project: string, r: Random) => {
  const call = client(base, project, agents.pi);
  const b = batch();
  const plan = b.create({
    type: "plan",
    title: "Launch the marketing site",
    body: paragraph(r, 3),
    goals: [
      {
        outcome: "The site is live on the apex domain",
        verification: "Load it from a fresh browser",
      },
    ],
  });
  b.op("approve_goals", { id: plan });
  for (const step of ["Pick a static host", "Write the landing copy", "Set up redirects"]) {
    b.create({ type: "task", title: step, parent: plan, tags: tags(r) });
  }
  b.create({
    type: "note",
    title: "The old site still gets traffic from a 2019 blog post",
    tags: ["research"],
  });
  await run(call, b);
};

/** A project of notes only, nothing planned. */
const inbox = async (base: string, project: string, r: Random) => {
  const call = client(base, project, agents.human);
  const b = batch();
  for (let i = 0; i < 6; i++)
    b.create({ type: "note", title: title(r), body: paragraph(r), tags: tags(r) });
  await run(call, b);
};

/** The projects generate writes, in the order it writes them. */
const writers = {
  rotta: rottaProject,
  "acme/web": acmeWeb,
  inbox,
};
export const projects = Object.keys(writers) as Array<keyof typeof writers>;

/** Claim leases a later run can renew, by project and token. */
export interface Generated {
  readonly claims: ReadonlyArray<{
    readonly project: string;
    readonly token: string;
  }>;
}

/**
 * Extends leases held by the fixture tokens, including expired leases. An
 * imported project or a released claim has no matching token to extend.
 */
export const renewClaims = async (base: string, claims: Generated["claims"]): Promise<void> => {
  for (const { project, token } of claims) {
    if (typeof token === "string") {
      await client(base, project, agents.codex)("ready", { token, fields: ["id"] });
    }
  }
};

/** Writes the dev projects into the Worker at `base`, e.g. http://127.0.0.1:8787. */
export const generate = async (base: string, options: GenerateOptions): Promise<Generated> => {
  if (!/^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(base)) {
    throw new Error(`dev data goes only to a loopback Worker, not ${base}`);
  }
  const log = options.log ?? (() => {});
  const r = random(options.seed);
  const claims = [];
  for (const project of projects) {
    // Only create_project starts a project; a write to one the Worker lacks is refused.
    await client(base, project, agents.human)("create_project", { project });
    const leases = await writers[project](base, project, r, options.size);
    if (leases !== undefined) claims.push(...leases);
    log(`${project}: generated`);
  }
  return { claims };
};
