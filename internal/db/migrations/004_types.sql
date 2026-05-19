-- Add a compiled `type` enum column on things: issue | plan | task | note.
-- The DEFAULT 'task' exists only so the ALTER succeeds on existing NOT NULL
-- rows; a backfill pass rewrites them based on inferred type. Enum validation
-- is enforced in Go, not by a CHECK constraint, so future enum additions
-- don't require a table rebuild.

ALTER TABLE things ADD COLUMN type TEXT NOT NULL DEFAULT 'task';
