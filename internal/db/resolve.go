package db

import (
	"fmt"
	"strings"

	"zombiezen.com/go/sqlite"
)

var likeEscaper = strings.NewReplacer("%", "\\%", "_", "\\_")

// GetThingByPrefix resolves a prefix to a single live thing.
// Returns an error if the prefix is ambiguous or matches nothing.
func GetThingByPrefix(conn *sqlite.Conn, prefix string) (Thing, error) {
	prefix = strings.ToLower(prefix) // IDs are always lowercase

	var things []Thing
	escaped := likeEscaper.Replace(prefix)
	err := Query(conn,
		"SELECT "+thingColumns+" FROM things_live WHERE id LIKE ? || '%' ESCAPE '\\' LIMIT 2",
		func(stmt *sqlite.Stmt) error {
			things = append(things, scanThing(stmt))
			return nil
		},
		escaped,
	)
	if err != nil {
		return Thing{}, fmt.Errorf("get thing by prefix: %w", err)
	}
	if len(things) == 0 {
		return Thing{}, &NotFoundError{Kind: KindThing, ID: prefix}
	}
	if len(things) > 1 {
		return Thing{}, &AmbiguousPrefixError{Prefix: prefix, Matches: []string{things[0].ID, things[1].ID}}
	}
	thing := things[0]
	if err := loadProperties(conn, &thing); err != nil {
		return Thing{}, err
	}
	if err := loadEdges(conn, &thing); err != nil {
		return Thing{}, err
	}
	thing.EffectiveStatus = deriveEffectiveStatus(thing, derivationFromEdges(thing))
	return thing, nil
}
