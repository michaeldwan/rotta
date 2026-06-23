-- migrate:no-foreign-keys
--
-- Identity cutover: remap every id from the old back-loaded-entropy ULID format
-- to entropy-first Crockford base32 (internal/id). new_id = first 16 Crockford
-- chars of sha256(old_id) — a deterministic global hash (things_remap_id), so
-- two installs migrating independently produce identical ids and converge under
-- the sync LWW-on-id merge. migrate-on-pull runs this same 011 over an older
-- remote's ULID snapshot before import, so the determinism is also what makes
-- sync convergence hold.
--
-- Two kinds of reference move: the enforced FK columns (things.id and every
-- column that points at it) and the unenforced ULID references agents paste into
-- free text. Foreign keys are disabled (the marker above) so rewriting the
-- things primary key does not orphan children mid-statement; every reference is
-- rewritten in this one migration, so integrity holds at commit.
--
-- updated_at / updated_by are never written here: a remapped row is the same row
-- under a new id, not a fresh edit, so it must not look freshly edited to a
-- peer's merge LWW (TestDeltaMigrationsPreserveTimestamps guards this).

-- Snapshot the old id set FIRST, before any rewrite. It is immutable for the
-- rest of the migration, so UPDATE order does not matter and prose prefix
-- salvage resolves against the original ids independent of the id-column
-- rewrite. things_remap_prose reads this table via ctx.Conn().
CREATE TEMP TABLE _remap_old_ids AS SELECT id FROM things;

-- Prose first (it must resolve prefixes against the old ids, which the id
-- rewrite below would destroy). A full 26-char ULID token becomes its remap; a
-- 6..25-char token that uniquely prefixes exactly one old id becomes that id's
-- new full id; ambiguous or no-match tokens are left as accepted residue.
UPDATE things SET
  title      = things_remap_prose(title),
  body       = things_remap_prose(body),
  outcome    = things_remap_prose(outcome),
  conditions = things_remap_prose(conditions);
UPDATE comments SET body = things_remap_prose(body);
UPDATE properties SET value = things_remap_prose(value);

-- Ids and FK references. Every column that holds or points at a thing id moves
-- through the same deterministic things_remap_id.
UPDATE things SET id = things_remap_id(id);
UPDATE edges SET
  source_id = things_remap_id(source_id),
  target_id = things_remap_id(target_id);
UPDATE properties SET thing_id = things_remap_id(thing_id);
-- A floating comment has thing_id NULL; only remap real homes (NULL stays NULL).
UPDATE comments SET thing_id = things_remap_id(thing_id) WHERE thing_id IS NOT NULL;

DROP TABLE _remap_old_ids;
