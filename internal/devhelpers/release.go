//go:build release

package devhelpers

// IsRelease is true when the binary is built with -tags release (the
// installed release binary). See dev.go for the untagged, fail-safe default.
const IsRelease = true

// Version, Revision, and BuiltAt are set by release builds with -ldflags -X.
// Keeping them in this release-tagged file preserves the build-tag boundary:
// injecting metadata can't turn an untagged development binary into a release.
var (
	Version  string
	Revision string
	BuiltAt  string
)
