// Package engine defines the pluggable sync engine boundary.
//
// An engine is responsible for transport and wire format. It produces and
// consumes Snapshots — temp SQLite databases with the same schema as the
// local DB. Conflict resolution lives in internal/db (Merge), not here:
// engines never decide who wins.
package engine

import "context"

// Snapshot points at a temp SQLite DB containing the remote state with the
// same schema as the local DB. The caller owns the path and is responsible
// for cleaning it up.
type Snapshot struct {
	Path string
}

// Engine is the contract every transport implements.
type Engine interface {
	// Pull fetches the remote state and writes it into a temp DB. The
	// returned Snapshot's Path is the caller's to clean up.
	Pull(ctx context.Context) (*Snapshot, error)

	// Push uploads the local DB (passed as a Snapshot) to the remote.
	Push(ctx context.Context, s *Snapshot) error
}
