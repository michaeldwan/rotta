-- Claims: the runtime replacement for status=active (retired in 029). A claim
-- row makes a thing read frontier=claimed (derived, not stored) and drop out of
-- `things ready`; removing the row returns it to its edge/status-derived
-- frontier. Keyed by thing_id — one live claim per thing — with no
-- expiry/reaper. SetClaim (claim.go) is the admission gate: a claim is a
-- coordination lease, so it rejects only a held-by-another session or a
-- terminal thing; see leaf bcj1sz78's plan for the full lease design
-- (6ycsq5ax).
--
-- A claim is local runtime state: session + time, meaningful only on the machine
-- that made it. It never touches the thing's own row, so claiming is not an
-- edit. It carries no soft-delete columns — ClearClaim hard-deletes, the way a
-- purely local table can. ON DELETE CASCADE is currently inert: every delete
-- path in this codebase soft-deletes a thing (UPDATE ... SET deleted_at) rather
-- than issuing a hard DELETE, so the FK cascade never fires — tombstoneOwnedRows
-- (internal/db/thing.go) explicitly calls ClearClaim on soft-delete instead. The
-- FK stays as a schema-level integrity guard for any future hard-delete path.
CREATE TABLE claims (
  thing_id   TEXT PRIMARY KEY NOT NULL REFERENCES things(id) ON DELETE CASCADE,
  session    TEXT NOT NULL DEFAULT '',
  claimed_at INTEGER NOT NULL
) STRICT, WITHOUT ROWID;

-- Mirrors things_live/edges_live (004_live_views.sql): claims has no tombstone
-- column, but the view still gives the frontier query a name to join that reads
-- "the live claims" and stays consistent with the other *_live views if a
-- soft-delete column is ever added later.
CREATE VIEW claims_live AS SELECT * FROM claims;

-- Recreate things_frontier (migration 024) with the claimed derivation folded
-- in. A live claim on an actionable (planned) thing that would otherwise read
-- `ready` instead reads `claimed`: someone is working it, so it leaves the ready
-- frontier until the claim clears. Precedence inside the planned branch is
-- blocked > claimed > reviewable > ready — an open blocker/child still reads
-- `blocked` over a claim (the claim doesn't unblock it), and a claimed
-- in-flight container beats `reviewable` (it's being worked, not a human's to
-- land yet). ready.go reads frontier='ready' from this view, so a claimed thing
-- is excluded from `things ready` for free — no separate claims filter there.
--
-- Everything else is verbatim from 024; only the claimed_flag column and the one
-- CASE branch are new. frontier_reasons (024) references this view by name and
-- needs no change: it emits rows only for frontier='blocked', so a claimed thing
-- yields no reasons.
DROP VIEW things_frontier;
CREATE VIEW things_frontier AS
SELECT
  id,
  CASE
    -- Actionable (planned): blocked first, then claimed, then reviewable, then ready.
    WHEN status = 'planned' THEN
      CASE
        WHEN blocked_flag = 1 THEN 'blocked'
        WHEN claimed_flag = 1 THEN 'claimed'
        -- Not blocked already establishes every live goal is at least approved
        -- and no committed child is open; reviewable is the stricter rollup:
        -- every own goal achieved and fresh.
        WHEN unachieved_flag = 0 THEN 'reviewable'
        ELSE 'ready'
      END
    -- Non-actionable goalless evidence whose addressers have all landed reads
    -- addressed; a planned goalless thing is blocked above (blocked_flag), so it
    -- never reaches here even though evidence_closed may be 1.
    WHEN evidence_closed = 1 THEN 'addressed'
    -- Everything else mirrors its raw status (observed, submitted, done, canceled).
    ELSE status
  END AS frontier,
  -- evidence_closed is exposed as its own column: resolveAddressedEvidence
  -- (addressed_close.go) auto-materializes goalless fully-addressed evidence to
  -- done regardless of whether the frontier value happens to read 'addressed', so
  -- it reads this signal directly.
  evidence_closed
FROM (
  SELECT
    t.id AS id,
    t.status AS status,
    -- blocked: an open blocks predecessor, an open committed child (approved or
    -- achieved goal), an open addresser, an unapproved-or-stale goal, or no live
    -- goal at all.
    CASE WHEN
      EXISTS (SELECT 1 FROM edges_live e JOIN things_live s ON s.id = e.source_id
              WHERE e.target_id = t.id AND e.type = 'blocks'
                AND s.status NOT IN ('done', 'canceled'))
      OR EXISTS (SELECT 1 FROM edges_live e JOIN things_live c ON c.id = e.source_id
              WHERE e.target_id = t.id AND e.type = 'child_of'
                AND c.status NOT IN ('done', 'canceled')
                AND EXISTS (SELECT 1 FROM goals_current g WHERE g.thing_id = c.id AND g.state != 'declared'))
      OR EXISTS (SELECT 1 FROM edges_live e JOIN things_live a ON a.id = e.source_id
              WHERE e.target_id = t.id AND e.type = 'addresses'
                AND a.status NOT IN ('done', 'canceled'))
      OR EXISTS (SELECT 1 FROM goals_current g WHERE g.thing_id = t.id
                AND (g.state NOT IN ('approved', 'achieved') OR g.is_stale = 1))
      OR NOT EXISTS (SELECT 1 FROM goals_current g WHERE g.thing_id = t.id)
    THEN 1 ELSE 0 END AS blocked_flag,
    -- claimed: a live claim row exists for this thing. Only consulted in the
    -- planned branch above; a claim on a non-actionable thing has no frontier effect.
    CASE WHEN
      EXISTS (SELECT 1 FROM claims_live cl WHERE cl.thing_id = t.id)
    THEN 1 ELSE 0 END AS claimed_flag,
    -- unachieved: any live goal not yet achieved, or stale. Reviewable requires
    -- this to be 0 (and, via the blocked check above, at least one goal present).
    CASE WHEN
      EXISTS (SELECT 1 FROM goals_current g WHERE g.thing_id = t.id
                AND (g.state != 'achieved' OR g.is_stale = 1))
    THEN 1 ELSE 0 END AS unachieved_flag,
    -- evidence_closed: goalless, with at least one non-canceled addresser, all of
    -- them done — i.e. non-canceled addressers exist and none is still open.
    CASE WHEN
      NOT EXISTS (SELECT 1 FROM goals_current g WHERE g.thing_id = t.id)
      AND EXISTS (SELECT 1 FROM edges_live e JOIN things_live a ON a.id = e.source_id
              WHERE e.target_id = t.id AND e.type = 'addresses' AND a.status != 'canceled')
      AND NOT EXISTS (SELECT 1 FROM edges_live e JOIN things_live a ON a.id = e.source_id
              WHERE e.target_id = t.id AND e.type = 'addresses'
                AND a.status NOT IN ('done', 'canceled'))
    THEN 1 ELSE 0 END AS evidence_closed
  FROM things_live t
);
