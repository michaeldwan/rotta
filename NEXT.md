# Pick up here

Last touched: 2026-05-24. You (or the agent) are landing back into a methodology design pass that ran 2026-05-21 → 2026-05-23.

## TL;DR — what happened

Three-day interview session collapsed the methodology from a tool-shaped framing into a primitive-axis pass. Output landed in `notes/methodology.md` (commit `ea1d108` on branch `core`). The earlier "file the meta-plan" framing in `things` is superseded.

**The big shifts that settled:**

- One work primitive, not four. Status carries the progression: `observed → ready → active → submitted → done`. `issue`, `plan`, `task` collapse.
- Three substrate primitives total: **work**, **decisions** (tied to a work item, constrain forward), **commentary** (loose attachment, generates triage signal).
- `outcome` + `conditions` become first-class fields. Required at `ready`.
- Plan-vs-work session split: a session is either planning or working, never both.
- Tool validates structure; skills validate semantics.
- New edge `contributes_to` for milestone/sprint grouping. No new primitive type for containers.

Full detail and confidence calibration in `notes/methodology.md`.

## Where to start

Read `notes/methodology.md` cold, then pick one of:

- **(a) Project scope and context resolution.** *Biggest open question.* What is a project conceptually? How does context resolve from cwd / git remote / worktree / obsidian? Unblocks the most downstream work. Probably needs a deep interview session.
- **(b) Transition contract + verb surface.** Who can transition between statuses, what's required, what's enforced. Verbs fall out naturally. Probably resolves the question-as-primitive question along the way.
- **(c) Pressure-test the status progression against current db.** Cheapest. Empirical: read existing items, see which don't fit. Confirms foundation before going further.
- **(d) WORKFLOW.md rewrite.** Only after (a) resolves.

**My recommendation, if you don't already have one:** start with (c) — it's a single focused session, doesn't require deep design energy, and either validates the foundation or surfaces what's missing. Then (a) when you have a real chunk of time. Defer (b) and (d).

## How to work this

The interview pattern that produced `notes/methodology.md` is the model. Agent posture for this work:

- The user holds the methodology; the agent asks, reflects, pushes back, and assesses.
- Do NOT synthesize fuzzy thoughts into clean conclusions and lock them in. Synthesize into clear framing, then *assess* — let the user reject or refine.
- Push back when the user is wrong. Ask clarifying questions when the agent doesn't understand.
- Append findings to `notes/methodology.md` (or sibling files in `notes/`) as they settle. Do not promote to `WORKFLOW.md` until projects resolves.

## Explicit non-goals

- Do not file iteration subplans in `things`. The umbrella plan body (`01ks5ht5sqt2y0dx1bxxkgtypq`) lists old iteration areas under the superseded framing.
- Do not implement features or schema changes.
- Do not finalize names. Status values, edge types, field names all subject to change.
- Do not delete `WORKFLOW.md`, `ROADMAP.md`, or `JOURNAL_DIGEST.md`. They're old framing but useful reference until WORKFLOW.md is rewritten.

## Files

- `notes/methodology.md` — **canonical pickup, read this first**
- `WORKFLOW.md` — old framing, reference only
- `ROADMAP.md` — old iteration sequence, reference only
- `JOURNAL_DIGEST.md` — signal source from 2026-05-14 → 2026-05-20
- `things show 01ks5hq389hrx0y10d49jb19c9` — bootstrap task with the same pickup instructions
- Branch: `core` (last commit `ea1d108`)

## If you're a fresh agent reading this

You don't have the prior session's context, and that's fine. The interview style and the open questions are documented; the user knows what they want from you. Read `notes/methodology.md`, ask which of (a)–(d) they want to take, then run that session in interview mode. Resist the urge to file work items, write code, or finalize names. The deliverable is a sharper section of `notes/methodology.md`, nothing more.
