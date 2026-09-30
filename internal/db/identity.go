package db

import (
	"sync"

	"zombiezen.com/go/sqlite"

	"github.com/michaeldwan/things/internal/provenance"
)

// Identity is who a write is recorded as: the actor stamped into created_by,
// updated_by, a comment's created_by and a stamp's actor, and the session
// stamped beside it. An empty Session records no session.
type Identity struct {
	Actor   string
	Session string
}

// connIdentities holds the identity WithIdentity attached to a connection for
// the duration of its callback. A connection absent from the map records the
// process's identity (provenance.CurrentActor/CurrentSession), which is what
// the CLI wants: one process, one caller.
var connIdentities sync.Map // *sqlite.Conn -> Identity

// WithIdentity runs fn with every write made on conn recorded as ident rather
// than as the process's environment. A long-running server uses it to record
// each request's caller: the environment describes the server, not the
// client. The identity travels with the connection because every write
// function already takes one; it is detached when fn returns.
//
// conn must not be shared with another goroutine while fn runs, which is
// already true of a connection taken from the pool.
func WithIdentity(conn *sqlite.Conn, ident Identity, fn func() error) error {
	connIdentities.Store(conn, ident)
	defer connIdentities.Delete(conn)
	return fn()
}

// actorFor returns the actor a write on conn records: the identity attached by
// WithIdentity, or the process's.
func actorFor(conn *sqlite.Conn) string {
	if ident, ok := connIdentities.Load(conn); ok {
		return ident.(Identity).Actor
	}
	return provenance.CurrentActor()
}

// sessionFor returns the session a write on conn records: the identity
// attached by WithIdentity (possibly none), or the process's.
func sessionFor(conn *sqlite.Conn) string {
	if ident, ok := connIdentities.Load(conn); ok {
		return ident.(Identity).Session
	}
	return provenance.CurrentSession()
}
