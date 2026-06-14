-- Move comments out of the polymorphic `things` table into a standalone
-- `comments` table where a comment has exactly ONE home (thing_id). Today a
-- comment is a type='comment' row attached via relates_to edge(s) — the
-- representation that produced the review's double-surface and edge-leak bugs.
-- This migration creates the table and relocates the existing rows; the write
-- and read paths follow in later leaves.
--
-- HOME = lowest common ancestor (LCA) of a comment's relates_to targets in the
-- child_of graph. This is the only uniform rule that never silently drops a
-- connection:
--   single target            -> itself (it is its own deepest ancestor).
--   plan + its descendants   -> the plan (LCA and a target; lossless).
--   sibling pair (one parent) -> the parent plan (LCA, not itself a target;
--                               over-broadens benignly, never under-reaches).
--   disjoint trees (no common -> lowest target id (fallback; 0 such rows today,
--     ancestor)                  defensive — homes on a real target, no drop).
--   zero targets             -> thing_id NULL (floating in scope).
--
-- HARD DELETE of the old comment rows + their relates_to edges is intentional
-- here (unlike the UPDATE-in-place migrations 014/018, which avoided it to keep
-- tombstones). The belt is L4's wire SchemaVersion bump: a peer that hasn't run
-- 019 can't push its old type='comment' rows back in, because cross-version
-- pulls are refused. Surviving rows' updated_at is untouched.
--
-- Idempotent: CREATE ... IF NOT EXISTS, and after the first run no type='comment'
-- rows remain, so the INSERT selects nothing and the DELETEs are no-ops.

-- thing_id carries a REFERENCES things(id) ON DELETE CASCADE like every sibling
-- (properties.thing_id, edges.source_id/target_id): "exactly one home" is the
-- move's whole premise, so a dangling home must be unrepresentable, and the
-- cascade is the right behavior if a home thing is ever hard-deleted. NULL
-- (floating) still satisfies the constraint. Timestamps are INTEGER epoch-ms to
-- match every other table — no CAST churn at the read/merge sites, and ORDER BY
-- created_at sorts numerically rather than lexically-only-while-13-digits.
CREATE TABLE IF NOT EXISTS comments (
  id         TEXT PRIMARY KEY NOT NULL,
  thing_id   TEXT REFERENCES things(id) ON DELETE CASCADE,
  title      TEXT NOT NULL DEFAULT '',
  body       TEXT NOT NULL DEFAULT '',
  scope      TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL,
  created_by TEXT NOT NULL DEFAULT '',
  session    TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL,
  updated_by TEXT NOT NULL DEFAULT '',
  deleted_at INTEGER
) STRICT;

-- Partial live index (convention: idx_properties_live etc.) so both the
-- deleted_at IS NULL filter and the ORDER BY created_at resolve from the index.
CREATE INDEX IF NOT EXISTS idx_comments_thing_id ON comments(thing_id, created_at) WHERE deleted_at IS NULL;

-- Copy each comment's content + provenance, homing it on the LCA of its targets.
-- Provenance (created_by/session) lives in the properties table as JSON scalars;
-- scope is already a JSON array there. Tombstoned property rows are ignored.
WITH RECURSIVE
  -- Absolute depth from a root (a thing with no live child_of out-edge = 0).
  -- Multi-parent diamonds collapse to MAX depth (deepest path) per node.
  node_depth_raw(id, depth) AS (
    SELECT t.id, 0
    FROM things t
    WHERE NOT EXISTS (
      SELECT 1 FROM edges e
      WHERE e.source_id = t.id AND e.type = 'child_of' AND e.deleted_at IS NULL
    )
    UNION ALL
    SELECT e.source_id, nd.depth + 1
    FROM edges e
    JOIN node_depth_raw nd ON e.target_id = nd.id
    WHERE e.type = 'child_of' AND e.deleted_at IS NULL
  ),
  node_depth(id, depth) AS (
    SELECT id, MAX(depth) FROM node_depth_raw GROUP BY id
  ),
  -- Ancestor-or-self of every relates_to target of every comment.
  anc(comment_id, target_id, ancestor_id) AS (
    SELECT e.source_id, e.target_id, e.target_id
    FROM edges e
    WHERE e.type = 'relates_to' AND e.deleted_at IS NULL
      AND e.source_id IN (SELECT id FROM things WHERE type = 'comment')
    UNION
    SELECT a.comment_id, a.target_id, ce.target_id
    FROM anc a
    JOIN edges ce ON ce.source_id = a.ancestor_id
      AND ce.type = 'child_of' AND ce.deleted_at IS NULL
  ),
  target_counts(comment_id, n) AS (
    SELECT source_id, COUNT(DISTINCT target_id)
    FROM edges
    WHERE type = 'relates_to' AND deleted_at IS NULL
      AND source_id IN (SELECT id FROM things WHERE type = 'comment')
    GROUP BY source_id
  ),
  -- An ancestor common to ALL of a comment's targets.
  common_anc(comment_id, ancestor_id) AS (
    SELECT a.comment_id, a.ancestor_id
    FROM anc a
    JOIN target_counts tc ON tc.comment_id = a.comment_id
    GROUP BY a.comment_id, a.ancestor_id
    HAVING COUNT(DISTINCT a.target_id) = tc.n
  )
INSERT INTO comments (id, thing_id, title, body, scope, created_at, created_by, session, updated_at, updated_by, deleted_at)
SELECT
  t.id,
  COALESCE(
    -- LCA: deepest common ancestor, ties broken by id for determinism.
    (SELECT ca.ancestor_id
       FROM common_anc ca
       JOIN node_depth nd ON nd.id = ca.ancestor_id
       WHERE ca.comment_id = t.id
       ORDER BY nd.depth DESC, ca.ancestor_id ASC
       LIMIT 1),
    -- Fallback: disjoint targets with no common ancestor home on the lowest
    -- target id. NULL when the comment has no targets (floating).
    (SELECT MIN(e.target_id) FROM edges e
       WHERE e.source_id = t.id AND e.type = 'relates_to' AND e.deleted_at IS NULL)
  ),
  t.title,
  t.body,
  COALESCE((SELECT p.value FROM properties p
              WHERE p.thing_id = t.id AND p.key = 'scope' AND p.deleted_at IS NULL), '[]'),
  t.created_at,
  COALESCE((SELECT json_extract(p.value, '$') FROM properties p
              WHERE p.thing_id = t.id AND p.key = 'created_by' AND p.deleted_at IS NULL), ''),
  COALESCE((SELECT json_extract(p.value, '$') FROM properties p
              WHERE p.thing_id = t.id AND p.key = 'session' AND p.deleted_at IS NULL), ''),
  t.updated_at,
  t.updated_by,
  NULL
FROM things t
WHERE t.type = 'comment';

-- Drop EVERY edge touching a former comment, on either endpoint and of any
-- type — not just the relates_to source-edges the comment command created. The
-- comment command only ever wrote relates_to, so 0 rows differ today; the broad
-- predicate makes a surviving orphan-endpoint edge (which codec.go would sync to
-- peers, having no endpoint-existence filter) unrepresentable rather than
-- merely improbable.
DELETE FROM edges
WHERE source_id IN (SELECT id FROM things WHERE type = 'comment')
   OR target_id IN (SELECT id FROM things WHERE type = 'comment');

DELETE FROM things WHERE type = 'comment';
