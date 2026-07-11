package db

import "crypto/sha256"

// ContentDigest is a goal's staleness key: the first 16 bytes (128 bits) of
// SHA-256 over the outcome, a NUL separator, and the verification. It is a pure
// function of the goal text — no clock, no counter, no DB state — so the Go
// author path, the migration backfill (via the things_content_digest SQL
// scalar, which calls this), and every peer all compute the identical value for
// the same text.
//
// Staleness compares a goal's current digest to the digest a stamp bound when it
// blessed the goal (stamps.bound_digest): is_stale = content_digest !=
// bound_digest. Because the digest is authored, not DB-assigned, no trigger fills
// it and no sync/import path can silently recompute it — the sync-staleness bug
// the counter scheme carried is unrepresentable here.
//
// The NUL separator keeps the (outcome, verification) split unambiguous: without
// it, moving a character across the boundary ("ab","c" vs "a","bc") would hash
// identically. 128 bits is "never think about collisions" for a domain that is
// one goal's handful of edit texts.
func ContentDigest(outcome, verification string) []byte {
	sum := sha256.Sum256([]byte(outcome + "\x00" + verification))
	return sum[:16]
}
