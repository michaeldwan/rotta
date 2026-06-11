# Pick up here

Last touched: 2026-05-27 (second session same day). Methodology design pass continues. Evidence-shape resolved; cycle/habit/time-invariance framing landed.

## TL;DR — what's landed

- 2026-05-21 → 2026-05-23: primitive-axis pass. One work primitive, status carries progression `observed → ready → active → submitted → done`. Three substrate primitives: work, decisions, commentary. Outcome+conditions as first-class. Plan-vs-work session split. Tool validates structure; skills validate semantics. New edge `contributes_to`. Full detail in `notes/methodology.md`.
- 2026-05-27 (morning): pressure-test against the current db. Verdict: **progression survives.** Five-state progression promoted to most-confident. Four adjacent misfits named.
- 2026-05-27 (afternoon): evidence-shape resolved. **Edge-derived effective_status** for issues (from `addressed_by`) and milestones (from `contributes_to`). Issues never appear in `ready`. Sprint = milestone. The cycle named explicitly (direction-setting / plan-authoring / execution), habit-driven, time-invariant. SCRUM critique recorded. Commentary reaffirmed as agent export-learnings channel. Meta-finding: project-tool self-reference distorts the methodology; derive from non-self-referential cases.

## Methodology rule established this session

**Every session — work or methodology — begins by declaring outcome + conditions for success.** If the outcome isn't worth articulating, the session isn't worth running. NEXT.md must hand forward a contract, not a list of options. The agent should refuse to start substantive work until the contract is named.

## Next session — declared contract

**Topic: Project scope and context resolution.** The biggest remaining methodology question. A project has a canonical identity; many heterogeneous contexts resolve to it (repo on disk, fast worktrees, an obsidian draft folder, related infra repo). Context boundary, not security boundary — agents in one project must not see things from another.

Sub-questions to resolve:
1. **What is a project, conceptually?** A `things` row (e.g. `type=project`, or a top-of-tree work item under the unified primitive)? A config file in the repo? Implicit resolution from cwd → git remote → known project map?
2. **How does context resolve at runtime?** From obsidian, from a worktree, from a related repo — how does an agent know what scope it's in?
3. **What's the cross-project boundary?** Sync, listing, search — where does isolation live?

**Outcome:** A decision recorded in `notes/methodology.md` on (a) the conceptual definition of a project, (b) the runtime context-resolution mechanism, and (c) the cross-project boundary contract. Each is picked, not deferred.

**Conditions for success:**
1. Definition of "project" is one shape, not a menu. If it's a `things` row, name the type/role. If it's a config file, name the file shape. If it's implicit resolution, name the resolution order.
2. Runtime resolution survives at least three real scenarios: (a) agent in `agent-tasks.core/` repo, (b) agent invoked from `~/notes/obsidian/` with no repo, (c) agent in a worktree of a related repo. For each: what scope does the agent see?
3. The cross-project boundary is articulated: which surfaces enforce it (sync? list? show?), what the failure mode looks like when the boundary is violated.
4. Compatibility with already-settled methodology: edge-derived effective_status, focus-as-query, direction-setting/plan-authoring/execution cycle. Project shape must not break any of these.
5. Calibration in `notes/methodology.md` updated.

**Non-goals:**
- No tool implementation. No schema changes. No migrations.
- No name finalization (project, scope, context, etc. — all working names).
- No solving the transition-contract or verb-surface questions.
- No WORKFLOW.md rewrite — that waits until after this session.

**Done when:** A new dated section in `notes/methodology.md` records the interview, the three resolved sub-questions, the three-scenario pressure-test, and the calibration update.

## Other follow-ups (smaller, can session later)

- **Umbrella restructure** — migrate `01ks5ht5sqt2y0dx1bxxkgtypq` and its children from `child_of` grouping to `contributes_to`. Mechanism settled; waits on `contributes_to` shipping.
- **Size signal** — does subtype carry "this is big" or does tree-shape suffice?
- **Hollow milestones** — backfill or delete `01krq0xhqv2r4xav1svtda0ntd` and `01krq0xhv0gbgap38bs11jnee1`. Task, not methodology.
- **Transition contract + verb surface** — who can transition at each step, what's enforced. Sequence after project scope.
- **How stale issues with no addressing edge die** — manual cancel vs. auto-decay. Sub-question from this session; not a blocker.
- **Milestone quorum rule** — effective_status `done` when all contributors done, or some threshold? Defer to milestone work.
- **WORKFLOW.md rewrite** — waits for project scope.

## How to work this

Agent posture: the user holds the methodology; the agent asks, reflects, pushes back, assesses. Synthesize into clear framing, then *assess* — let the user reject or refine. Append findings to `notes/methodology.md` as they settle. Do not promote to `WORKFLOW.md` until project scope resolves. Do not finalize names. Do not implement.

If the user invokes the next session without declaring a contract, **prompt for one** — pointing at this NEXT.md's declared contract as the default. The discipline is the point.

## Files

- `notes/methodology.md` — **canonical pickup, read this first.** Includes the 2026-05-27 pressure-test and evidence-shape resolution sections.
- `WORKFLOW.md` — old framing, reference only
- `ROADMAP.md` — old iteration sequence, reference only
- `JOURNAL_DIGEST.md` — signal source from 2026-05-14 → 2026-05-20
- `things show 01ks5hq389hrx0y10d49jb19c9` — bootstrap task (pickup instructions, may be stale relative to this file)
- Branch: `core`
