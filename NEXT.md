# Pick up here

Last touched: 2026-05-27. Methodology design pass continues. The five-state progression survived its pressure-test; the next session resolves evidence-shape.

## TL;DR — what's landed

- 2026-05-21 → 2026-05-23: primitive-axis pass. One work primitive, status carries progression `observed → ready → active → submitted → done`. Three substrate primitives: work, decisions, commentary. Outcome+conditions as first-class. Plan-vs-work session split. Tool validates structure; skills validate semantics. New edge `contributes_to`. Full detail in `notes/methodology.md`.
- 2026-05-27: pressure-test against the current db (option (c) from the prior NEXT). Verdict: **progression survives.** Confidence on "five-state progression as the right number of cuts" promoted from synthesized → most-confident. Four adjacent misfits surfaced and named as follow-up sessions. Meta-finding: sessions should begin with a declared outcome+conditions, including methodology sessions. NEXT.md handoffs are contracts, not menus.

## Methodology rule established this session

**Every session — work or methodology — begins by declaring outcome + conditions for success.** If the outcome isn't worth articulating, the session isn't worth running. NEXT.md must hand forward a contract, not a list of options. The agent should refuse to start substantive work until the contract is named.

## Next session — declared contract

**Topic: Evidence-shape resolution.** The strongest unresolved misfit from the pressure-test: how do issues / bug reports / observations fit the one-primitive model? They have no outcome of their own; their status tracks "is this still a live problem?" not "is the work done?"

**Outcome:** A decision recorded in `notes/methodology.md` on how evidence-shape work items fit the substrate. One of:
- **(α)** Evidence is work in `observed` until the addressing work closes it; status mirrors the addressing item.
- **(β)** Evidence is commentary, not work; bug reports become a commentary subtype; `addresses` dangles off the work they motivated.
- **(γ)** Evidence is work with outcome "this problem is documented / closed by X"; flows ready → done via the addressing link.
- **(δ)** Some other shape that emerges in the interview.

**Conditions for success:**
1. The decision is one of (α)/(β)/(γ)/(δ) — picked, not deferred.
2. The decision survives a pressure-test against at least three real issues in the current db (e.g. `01ks0cjjc78ef`, `01ks0cyvg1zb`, `01ks0faemc`). For each: what status does it carry under the chosen shape? What transitions are it eligible for? What closes it?
3. The relationship between the resolved evidence-shape and the existing `addresses` edge is articulated explicitly.
4. The commentary primitive (currently defined as decisions + descriptive observations) is either reaffirmed unchanged or revised based on what evidence-shape resolution implies.
5. Calibration in `notes/methodology.md` updated accordingly.

**Non-goals:**
- No data migrations. No status flips on existing issues.
- No name finalization for the chosen shape.
- No solving the other three misfits (umbrella restructure, size signal, hollow milestones) in this session.
- No tool/schema implementation.

**Done when:** A new dated section in `notes/methodology.md` records the interview, the chosen shape, the three-item pressure-test, and the calibration update.

## Other follow-ups (smaller, can session later)

- **Umbrella restructure** — migrate `01ks5ht5sqt2y0dx1bxxkgtypq` and its children from `child_of` grouping to `contributes_to`. Probably waits on `contributes_to` shipping in the tool.
- **Size signal** — does subtype carry "this is big" or does tree-shape suffice? Small design pass, can pair with subtype work.
- **Hollow milestones** — backfill or delete the two empty milestone placeholders (`01krq0xhqv2r4xav1svtda0ntd`, `01krq0xhv0gbgap38bs11jnee1`). Task, not methodology.
- **Project scope and context resolution** — still the biggest unresolved methodology question. Independent of evidence-shape; needs its own deep session with its own contract.
- **Transition contract + verb surface** — sequence after evidence-shape; some transitions may differ for evidence vs deliverable work.
- **WORKFLOW.md rewrite** — waits for project scope.

## How to work this

Agent posture: the user holds the methodology; the agent asks, reflects, pushes back, assesses. Synthesize into clear framing, then *assess* — let the user reject or refine. Append findings to `notes/methodology.md` as they settle. Do not promote to `WORKFLOW.md` until project scope resolves. Do not finalize names. Do not implement.

If the user invokes the next session without declaring a contract, **prompt for one** — pointing at this NEXT.md's declared contract as the default. The discipline is the point.

## Files

- `notes/methodology.md` — **canonical pickup, read this first.** Includes the 2026-05-27 pressure-test section.
- `WORKFLOW.md` — old framing, reference only
- `ROADMAP.md` — old iteration sequence, reference only
- `JOURNAL_DIGEST.md` — signal source from 2026-05-14 → 2026-05-20
- `things show 01ks5hq389hrx0y10d49jb19c9` — bootstrap task (pickup instructions, may be stale relative to this file)
- Branch: `core`
