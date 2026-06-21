// Package webassets embeds the built web dashboard SPA in place. This directory
// is dual-identity: it is the Vite/Node project (index.html, src/, package.json,
// node_modules/) that builds the SolidJS frontend into ./dist, and it is a Go
// package that embeds that same ./dist via go:embed — Go ignores the non-Go
// files and embeds only dist. This mirrors prime/, which likewise embeds its own
// files in place with no copy step. internal/web imports FS to serve the SPA.
// Only dist/.gitkeep is committed; the Vite build output is gitignored, so a
// fresh checkout compiles before any build, and `mise run setup` populates the
// real SPA.
package webassets

import "embed"

//go:embed all:dist
var FS embed.FS
