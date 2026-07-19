-- Claims on already-terminal things: sweep the backlog 030 left behind. Until
-- now ClearClaim (internal/db/claim.go) ran only on the delete tombstone, so a
-- thing that was claimed and then closed kept its claim row. Those claims are
-- stale by construction — the work is over and the session that took the lease
-- is gone — and they are actively harmful: reopening such a thing resurrects
-- the lease, which then fails SetClaim's admission with claim_held naming a
-- holder that no longer exists.
--
-- Every terminal path now clears the claim in its own transaction (UpdateThing's
-- terminal transition, the cancel cascade, resolveAddressedEvidence), so this is
-- a one-time sweep of rows written before that, not a rule the schema enforces.
DELETE FROM claims WHERE thing_id IN (
  SELECT id FROM things WHERE status IN ('done', 'canceled')
);
