package main

import (
	"fmt"

	"zombiezen.com/go/sqlite"

	"github.com/michaeldwan/things/internal/db"
)

// resolvePair resolves two thing prefixes, wrapping each error with its
// argument role (source/target) so the user knows which side failed.
func resolvePair(conn *sqlite.Conn, srcPrefix, tgtPrefix string) (db.Thing, db.Thing, error) {
	source, err := db.GetThingByPrefix(conn, srcPrefix)
	if err != nil {
		return db.Thing{}, db.Thing{}, fmt.Errorf("source: %w", err)
	}
	target, err := db.GetThingByPrefix(conn, tgtPrefix)
	if err != nil {
		return db.Thing{}, db.Thing{}, fmt.Errorf("target: %w", err)
	}
	return source, target, nil
}
