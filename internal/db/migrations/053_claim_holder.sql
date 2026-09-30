-- A claim's holder is an opaque string, no longer assumed to be a session. The
-- CLI holds a claim by its session, as before; the MCP server, which has no
-- session, holds it by a token it mints and hands back to the caller
-- (SetClaimByToken in claim.go). holder is what admission compares, and it is
-- never displayed: for a token claim it is the token.
--
-- session and claimed_by are for display only. session is the claiming session
-- ('' for a token claim); claimed_by is the claiming actor, named like the things
-- table's created_by/updated_by.
--
-- Existing claims were all made from the CLI, so their holder is their session.
-- Their actor was never recorded, so claimed_by stays ''.
--
-- claims_live is SELECT * FROM claims, which SQLite expands when the view is
-- read, so it carries the new columns without being recreated.
ALTER TABLE claims ADD COLUMN holder TEXT NOT NULL DEFAULT '';
ALTER TABLE claims ADD COLUMN claimed_by TEXT NOT NULL DEFAULT '';
UPDATE claims SET holder = session;
