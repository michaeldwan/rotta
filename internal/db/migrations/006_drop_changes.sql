-- Drop the changes audit table. With status-transition narration routed to
-- comments, nothing reads change rows: the `things log` command is gone and the
-- table was the only non-LWW (append-only) table in sync, so removing it
-- collapses sync to a single merge model. The ~169 existing close/cancel
-- messages live on already-closed work and are intentionally not ported — git
-- log and done-status are the durable record (CLAUDE.md: the DB is a scratchpad,
-- terminal records are purgeable). DROP TABLE takes its indexes with it; the
-- changes table carried no foreign keys, so no fk-off marker is needed.
DROP TABLE changes;
