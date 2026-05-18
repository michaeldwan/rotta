# Plan 06: Agent integration polish

**Status:** pending
**Goal:** Make things easy for agents to adopt. Schema introspection, dry-run, structured errors, and the agent onboarding path.

## Dependencies

Plan 05 (plan behavior — the core feature set is complete by this point).

## Work units

Specifics are intentionally loose — this plan gets written in detail once plans 01-05 are done and we have real usage experience.

### 1. `things schema [command]`

Dump the accepted JSON shape for a command's input and output. Agents can introspect what the CLI accepts at runtime instead of relying on docs.

```bash
things schema new
# {"input": {"title": "string (required)", "body": "string", "properties": {...}}, "output": {...}}
```

### 2. `--dry-run` for mutations

`things new --dry-run --body '{...}'` validates the input and returns what *would* be created without writing to the DB. Same for `update`, `link`. Cheap safety rail for agents.

### 3. Structured errors

Formalize the error JSON shape. Ambiguous prefix errors should list candidates. Validation errors should identify which field failed. Status transition errors should say what transitions are valid.

### 4. Input hardening

Per the agent-first article: validate inputs defensively. Reject control characters in titles, validate status values against the known set, reject unknown top-level JSON keys (typo/hallucination protection).

### 5. Agent onboarding

Update AGENTS.md with `things prime` output and usage instructions. Ship a skill file or context doc that agents can load. The goal: an agent in a fresh session can run `things prime`, understand the tool, and start working.

## What does NOT get built

- Human CLI layer (separate plan)
- MCP server surface (future)
- Sync (separate plan track)
- Config loading beyond defaults (separate plan)

## Open questions

- Schema format — JSON Schema? Simplified custom format? Whatever agents parse best.
- How strict on unknown keys? Reject (safe, catches hallucinations) vs. warn (flexible, forward-compatible). Probably reject for now, relax later.

## Verification

An agent in a clean session can use `things` to read and manage tasks for this repo without human guidance beyond the prime/skill context.
