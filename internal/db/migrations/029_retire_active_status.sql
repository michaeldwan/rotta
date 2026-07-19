-- Retire `active` as an authored status. "Someone is working this" is a runtime
-- fact, not a hand-set intent: it becomes the derived `claimed` frontier, backed
-- by a claim record (migration 030). For now, every row sitting at status=active
-- reverts to its actionable intent, planned, back on the ready frontier for
-- whoever picks it up.
--
-- status is a free TEXT column (no CHECK/enum constraint in SQL), so this is a
-- data migration only -- nothing else to alter.
UPDATE things SET status = 'planned' WHERE status = 'active';
