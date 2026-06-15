-- Session-scoped provenance: a per-session identifier stamped alongside actor
-- on every change row. Where actor is the coarse kind (which harness/agent),
-- session distinguishes two concurrent tabs of that same harness in one
-- worktree — the audit dimension actor alone cannot resolve.
--
-- Empty string means "no session signal in the environment" (provenance omits
-- it rather than inventing one), mirroring how actor defaults rather than
-- erroring.

ALTER TABLE changes ADD COLUMN session TEXT NOT NULL DEFAULT '';
