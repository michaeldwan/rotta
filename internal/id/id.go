// Package id provides entropy-first Crockford base32 identifiers for things.
//
// An id is 16 lowercase Crockford base32 characters (80 bits) drawn from
// crypto/rand. Entropy leads, so ids created close in time do not share a
// prefix — visual scanning and shortest-unique-prefix matching both work.
package id

import (
	"crypto/rand"
	"crypto/sha256"
)

// crockford is the Crockford base32 alphabet (0-9 plus a-z minus i, l, o, u),
// lowercase. Indexed by 5-bit group to encode a byte stream.
const crockford = "0123456789abcdefghjkmnpqrstvwxyz"

// New generates a new id: 80 bits from crypto/rand encoded as 16 Crockford
// base32 characters. crypto/rand is concurrency-safe, so no locking is needed.
func New() string {
	var b [10]byte
	if _, err := rand.Read(b[:]); err != nil {
		panic(err)
	}
	return encode(b)
}

// Remap derives a deterministic id from an existing identifier: the first 16
// Crockford characters of sha256(oldID). Pure — no time, no randomness — so two
// installs remapping the same id independently produce identical output and
// converge under sync's LWW-on-id merge.
func Remap(oldID string) string {
	sum := sha256.Sum256([]byte(oldID))
	var b [10]byte
	copy(b[:], sum[:10])
	return encode(b)
}

// encode renders 10 bytes (80 bits) as 16 Crockford base32 characters, no
// padding. Each output char consumes 5 bits, most-significant first.
func encode(b [10]byte) string {
	var out [16]byte
	var acc uint64 // holds one 5-byte half (40 bits) at a time
	// Process in two 5-byte halves: 40 bits → 8 chars each.
	for half := 0; half < 2; half++ {
		acc = 0
		for i := 0; i < 5; i++ {
			acc = acc<<8 | uint64(b[half*5+i])
		}
		for i := 0; i < 8; i++ {
			shift := uint(5 * (7 - i))
			out[half*8+i] = crockford[(acc>>shift)&0x1f]
		}
	}
	return string(out[:])
}
