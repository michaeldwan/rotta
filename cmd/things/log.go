package main

import (
	"context"
	"encoding/json"
	"os"

	"github.com/michaeldwan/things/internal/db"
	"github.com/michaeldwan/things/internal/fieldselect"
)

var logAllowed = fieldselect.AllowSet{
	Top: map[string]bool{
		"kind":           true,
		"id":             true,
		"created_at":     true,
		"created_by":     true,
		"session":        true,
		"message":        true,
		"op":             true,
		"subject_kind":   true,
		"thing_id":       true,
		"edge_source_id": true,
		"edge_target_id": true,
		"edge_type":      true,
		"diff":           true,
		"context":        true,
		"note_type":      true,
		"note_status":    true,
		"note_title":     true,
		"note_body":      true,
	},
}

var logDefaults = fieldselect.Paths(
	"kind", "id", "created_at", "created_by", "session",
	"op", "edge_type", "message",
	"note_type", "note_status", "note_title",
)

type LogCmd struct {
	ID     string `arg:"" help:"Thing ID or prefix."`
	Fields string `help:"Comma-separated dotted paths to project, or 'all' for full shape. Default is a compact set."`
}

func (c *LogCmd) Run(ctx context.Context, database *db.DB) error {
	conn, err := database.Conn(ctx)
	if err != nil {
		return err
	}
	defer database.Put(conn)

	sel, err := resolveSelector(c.Fields, logAllowed, logDefaults)
	if err != nil {
		return err
	}

	// A deleted thing has no log: delete removes its audit trail outright, and
	// the live-only resolver hides the thing itself, so its history is gone from
	// every surface.
	thing, err := db.GetThingByPrefix(conn, c.ID)
	if err != nil {
		return err
	}

	entries, err := db.GetLog(conn, thing.ID)
	if err != nil {
		return err
	}

	enc := json.NewEncoder(os.Stdout)
	for i := range entries {
		m, err := fieldselect.ToMap(entries[i])
		if err != nil {
			return err
		}
		if err := enc.Encode(orderize(sel.Project(m))); err != nil {
			return err
		}
	}
	return nil
}
