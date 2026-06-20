// Package engine defines shared sync types used across transport implementations.
//
// Transport and wire-format details live in the concrete engine packages (e.g.
// internal/sync/git). Conflict resolution lives in internal/db (Merge), not here:
// engines never decide who wins.
package engine

// Snapshot points at a temp SQLite DB containing the remote state with the
// same schema as the local DB. The caller owns the path and is responsible
// for cleaning it up.
type Snapshot struct {
	Path string
}
