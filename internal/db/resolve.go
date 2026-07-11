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
	return hydrateThing(conn, things[0])
}

// GetGoalByPrefix resolves a prefix to a single live goal — the goal analog
// of GetThingByPrefix: shortest-unique-prefix matching, case-insensitive,
// over live (non-tombstoned) goals only. A nonexistent or tombstoned goal id
// surfaces as a NotFoundError, the same shape a bad thing id gets.
func GetGoalByPrefix(conn *sqlite.Conn, prefix string) (Goal, error) {
	prefix = strings.ToLower(prefix) // IDs are always lowercase

	var goals []Goal
	escaped := likeEscaper.Replace(prefix)
	err := Query(conn,
		"SELECT "+goalColumns+" FROM goals WHERE deleted_at IS NULL AND id LIKE ? || '%' ESCAPE '\\' LIMIT 2",
		func(stmt *sqlite.Stmt) error {
			goals = append(goals, scanGoal(stmt))
			return nil
		},
		escaped,
	)
	if err != nil {
		return Goal{}, fmt.Errorf("get goal by prefix: %w", err)
	}
	if len(goals) == 0 {
		return Goal{}, &NotFoundError{Kind: KindGoal, ID: prefix}
	}
	if len(goals) > 1 {
		return Goal{}, &AmbiguousPrefixError{Prefix: prefix, Matches: []string{goals[0].ID, goals[1].ID}}
	}
	return goals[0], nil
}
