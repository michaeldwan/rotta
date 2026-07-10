//go:build !release

package devhelpers

// IsRelease is false for every untagged build — go run, go build without
// -tags release, the test binary, gen-types. This is the fail-safe default:
// forgetting the tag on an install keeps a binary off the live store rather
// than granting it access. See release.go for the tagged, release const.
const IsRelease = false
