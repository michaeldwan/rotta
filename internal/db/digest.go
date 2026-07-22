package db

import "crypto/sha256"

// ContentDigest is a goal's text-staleness key: the first 16 bytes (128 bits) of
// SHA-256 over the outcome, a NUL separator, and the verification. It is a pure
// function of the goal text -- no clock, counter, or DB state -- so the Go
// author path and migration backfill compute the same value for the same text.
//
// Text staleness compares a goal's current digest to the digest a stamp bound
// when it blessed the goal (stamps.bound_digest). The authoring path writes the
// digest directly; no trigger fills it. Achieved stamps have a separate
// committed-subtree binding -- see Stamp.
//
// The NUL separator keeps the (outcome, verification) split unambiguous: without
// it, moving a character across the boundary ("ab","c" vs "a","bc") would hash
// identically. 128 bits is "never think about collisions" for a domain that is
// one goal's handful of edit texts.
func ContentDigest(outcome, verification string) []byte {
	sum := sha256.Sum256([]byte(outcome + "\x00" + verification))
	return sum[:16]
}
