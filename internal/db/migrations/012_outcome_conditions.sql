-- Add nullable `outcome` and `conditions` columns on things.
--
-- These are first-class columns, not properties: outcome is the planned-gate's
-- payload (a thing cannot enter `planned` without one — enforced by a later
-- migration), and conditions captures the acceptance criteria the doer checks
-- against. Both are sparse, so they follow migration 009's `subtype` precedent
-- (nullable, no DEFAULT) rather than 004's NOT NULL DEFAULT — storing NULL keeps
-- the absence honest.
--
-- Purely additive: no gate enforcement here. That ships with the status
-- progression migration this column work unblocks.

ALTER TABLE things ADD COLUMN outcome TEXT;
ALTER TABLE things ADD COLUMN conditions TEXT;
