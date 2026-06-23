package id

import (
	"testing"

	"github.com/stretchr/testify/assert"
)

func TestShortestPrefixes(t *testing.T) {
	// Crafted set with near-collisions: abcd1/abcd2 share 4 chars, abce shares 3,
	// xyz9 shares nothing. The floor is MinPrefixLen (3).
	ids := []string{"abcd1", "abcd2", "abce", "xyz9"}
	got := ShortestPrefixes(ids)

	// abcd1 vs abcd2 collide through "abcd", so each needs its 5th char.
	assert.Equal(t, "abcd1", got["abcd1"])
	assert.Equal(t, "abcd2", got["abcd2"])
	// abce diverges from the abcd pair at char 4, but the floor forces 3, and
	// "abc" still collides — so it lands at "abce".
	assert.Equal(t, "abce", got["abce"])
	// xyz9 is unique by char 1, but the floor (3) holds it at "xyz".
	assert.Equal(t, "xyz", got["xyz9"])
}

func TestShortestPrefixesFloor(t *testing.T) {
	// Distinct at char 1, but the floor never renders shorter than MinPrefixLen.
	got := ShortestPrefixes([]string{"a1234", "b1234"})
	assert.Equal(t, "a12", got["a1234"])
	assert.Equal(t, "b12", got["b1234"])
}

func TestShortestPrefixesSingle(t *testing.T) {
	// One id has nothing to collide with: floor applies.
	got := ShortestPrefixes([]string{"abcdefgh"})
	assert.Equal(t, "abc", got["abcdefgh"])
}

func TestShortestPrefixesShorterThanFloor(t *testing.T) {
	// An id shorter than the floor maps to itself, never a longer string.
	got := ShortestPrefixes([]string{"ab", "cd"})
	assert.Equal(t, "ab", got["ab"])
	assert.Equal(t, "cd", got["cd"])
}

func TestShortestPrefixesDuplicate(t *testing.T) {
	// A repeated id collapses to one entry (the map key dedupes) and resolves as
	// if it appeared once — duplicates of the same id are not a collision.
	got := ShortestPrefixes([]string{"abcd1", "abcd1"})
	assert.Equal(t, "abc", got["abcd1"])
	assert.Len(t, got, 1)
}

func TestShortestPrefixesEmpty(t *testing.T) {
	assert.Empty(t, ShortestPrefixes(nil))
}
