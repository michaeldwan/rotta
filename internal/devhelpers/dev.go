//go:build !release

package devhelpers

// IsRelease is false for every untagged build — go run, go build without
// -tags release, the test binary, gen-types. This is the fail-safe default:
// forgetting the tag on an install keeps a binary off the live store rather
// than granting it access. See release.go for the tagged, release const.
const IsRelease = false

// Release metadata doesn't exist in an untagged build. These are const, not
// var, so -ldflags -X — which can only write to a package-level var — has
// nothing to inject into here. Same reason IsRelease is const: a build without
// the tag can't be given release identity from the command line.
const (
	Version  = ""
	Revision = ""
	BuiltAt  = ""
)
