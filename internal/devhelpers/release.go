//go:build release

package devhelpers

// IsRelease is true when the binary is built with -tags release (the
// installed release binary). See dev.go for the untagged, fail-safe default.
const IsRelease = true
