-- Add a compiled `subtype` column on things. Subtype is the per-type
-- discriminator (e.g. note: question | decision); a compiled per-type allowlist
-- lives in Go alongside validateType.
--
-- Diverges from migration 004's `type TEXT NOT NULL DEFAULT 'task'` precedent
-- because subtype is sparse — most types do not carry one. Storing NULL keeps
-- the absence honest and lets the validator demand non-empty only where the
-- allowlist is non-empty.

ALTER TABLE things ADD COLUMN subtype TEXT;
