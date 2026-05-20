---
name: journal
description: "Append journal entries to JOURNAL.md from the current session. Use when the user says '/journal', 'update the journal', 'log this', or after a meaningful chunk of work to capture wins/friction/feature-wants/new-uses about *using* the `things` tool. Invokable repeatedly within a session. Appends directly — do not ask the user for confirmation."
---

# Journal: Append Session Feedback

This is a **log by agents, for agents**. Treat it like a customer-interview transcript from expert users, where the customers are future agents trying to do their job and `things` is the product. A future agent reading the journal should be able to form a plan: *what to fix*, *what to double down on*, *what new things to build*. Honesty matters more than politeness — if a markdown file beat `things`, write that down.

The goal `things` is aiming at: be the most critical tool in an agent's toolbox for managing work. Every gap between that goal and reality is journal material.

## What belongs

Capture any of the following from this session:

- **What worked well** — wins to defend in future refactors. Be specific: which command, what made it cheap or smooth, what *would* have been painful without it.
- **What was confusing, broken, or high-friction** — failed calls, workarounds you reached for (shell heredocs, tempfiles, manual JSON construction), commands whose output you had to re-parse mentally, error messages that didn't help.
- **Features you wished existed** — moments you reached for something the tool didn't have. Include the intent shape, not just the command name ("I wanted to do X in one call instead of N").
- **New uses for the tool** — emergent patterns, surprising fits, ways `things` solved a problem it wasn't obviously designed for.
- **Honest assessment of relevance** — if `things` was barely used this session and other tools did the heavy lifting, *that is the most important entry*. The tool's job is to be central; sessions where it isn't are diagnostic.

## What to exclude

- Trivial, well-scoped bugs you can file directly to `things`. (Those are work, not feedback. The journal is the *input* to prioritization, not the prioritized list.)
- Engineering observations unrelated to `things` ergonomics (codebase quality, language gripes, etc.).
- Word-for-word re-statements of entries already added in this session. Recurrence *across sessions* is signal — record it. Recurrence within one session is just noise.

## Process

1. **Read `JOURNAL.md`** end-to-bottom. Note format and what has already been captured (especially anything from today's date).
2. **Scan the conversation** for every interaction with `things` (any command) AND for every moment that *should* have been a `things` interaction but wasn't (used markdown, Bash, Read, Edit instead). Both are signal.
3. **Categorize and filter** each observation against "What belongs" and "What to exclude."
4. **Apply the reviewer test before appending.** For each candidate, ask: *"If a future agent read only this entry while planning what to fix in `things`, would they value it?"* Be honest. If the observation has the *shape* of friction but no substance (circular, tautological, or only true because of an unrelated constraint), drop it. Common failure modes to watch for:
   - **Category errors:** "I didn't use feature X in the session where I built feature X." Of course you didn't; X didn't exist yet. Not friction, just circumstance.
   - **Padding to hit a count:** stretching to add a third entry because you proposed three. The journal has no minimum; one solid entry beats three thin ones.
   - **Restating known wins/friction without new evidence:** "the tool works well" / "the tool has friction" with no specifics. The signal is in the contrast — what was cheap that would have been expensive, what was Nth-recurrence.
   - **Engineering observations dressed as `things` feedback:** if the friction is really about Go/SQLite/git/etc., it doesn't belong here.
5. **Append directly.** Do not ask the user to confirm. If an observation passes the reviewer test, write it. The cost of capture must stay near zero — that includes not interrupting the user with a checklist. Over-capture of *real signal* is cheaper than under-capture; over-capture of *noise* is worse than either.
5. **One entry, one Edit.** Each separable observation gets its own `## YYYY-MM-DD — <heading>` block so future synthesis can pull them apart.

## Entry format

```
---

## YYYY-MM-DD — <short, specific heading>

**Win.** / **Friction.** / **Feature want.** / **New use.** <one paragraph describing the observation, with specifics: which command, what you tried, what happened, what you wanted. Include contrast — what would have been hard / what was avoided / what made it cheap.>

Related: `<thing-id>` (optional, when an existing ticket covers the root cause).
```

Today's date is in the system context (`currentDate`). Headings should be specific enough that a future agent can locate this entry by scanning the table of contents.

## Constraints

- **Append-only chronological.** New entries at the end of the file. Do not reorder or rewrite existing entries.
- **Do not dedupe against prior entries.** Recurrence is signal. If the same friction is hitting for the Nth time, write "Nth recurrence" in the entry — that's the actionable detail.
- **One entry, one Edit.** Do not bundle observations into a single entry.
- **Do not file `things` tickets from this skill.** Journal capture only.
- **No JSON, no triage mid-flow.** Plain markdown, written for a future agent re-reading it.
- **Do not ask for confirmation.** Just append. The user retains full edit access to the file.
- **Do not announce the intent to journal — journal.** Phrases like "worth flagging," "worth a journal entry," "I'll note this for next session" are stop-and-defer signals where the right move is to append the entry in the same turn. Strike the announcement from the user-facing message, write the entry, then (briefly) tell the user it's logged. Action-then-acknowledge, not announcement-without-action.
