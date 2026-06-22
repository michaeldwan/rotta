-- Route a status transition's `message` to a comment homed on the thing, tagged
-- with the transition it accompanied. from_status/to_status are NULL for a
-- freestanding `things comment` (no transition) and carry the from→to pair for a
-- comment auto-written by a status flip in UpdateThing.
ALTER TABLE comments ADD COLUMN from_status TEXT;
ALTER TABLE comments ADD COLUMN to_status TEXT;
