package main

import (
	"context"
	"encoding/json"
	"fmt"
	"os"

	"github.com/michaeldwan/things/internal/db"
	"github.com/michaeldwan/things/internal/fieldselect"
)

type ReadyCmd struct {
	Targets []string `arg:"" optional:"" name:"target" help:"Target root IDs or prefixes; ready returns the actionable frontier of their combined completion closure. With no targets, the global all-work frontier."`
	Fields  string   `help:"Comma-separated dotted paths to project, or 'all' for full shape. Default is a compact set."`
	projectFlags
}

func (c *ReadyCmd) Run(ctx context.Context, database *db.DB) error {
	conn, err := database.Conn(ctx)
	if err != nil {
		return err
	}
	defer database.Put(conn)

	sel, err := resolveSelector(c.Fields, readyAllowed, readyDefaults)
	if err != nil {
		return err
	}

	targets := make([]string, len(c.Targets))
	for i, t := range c.Targets {
		target, err := db.GetThingByPrefix(conn, t)
		if err != nil {
			return err
		}
		targets[i] = target.ID
	}

	projectScope, err := c.scope()
	if err != nil {
		return err
	}

	candidates, err := db.ListReady(conn, db.ListReadyParams{Targets: targets, Projects: projectScope})
	if err != nil {
		return err
	}

	enc := json.NewEncoder(os.Stdout)
	for i := range candidates {
		m, err := fieldselect.ToMap(candidates[i])
		if err != nil {
			return err
		}
		if err := enc.Encode(orderize(sel.Project(m))); err != nil {
			return err
		}
	}

	// The completion closure reaches across project boundaries, but the project
	// filter is applied to the frontier — so an actionable prerequisite living in
	// another project is silently dropped. That can leave an empty result that
	// reads as "nothing to do", or a partial one that reads as the whole frontier
	// while cross-project work stays hidden. Either way, point at --all-projects.
	// The all-projects closure frontier is a superset of the bounded one (the
	// project filter only narrows), so their size difference is exactly how many
	// the boundary dropped. Only meaningful with targets (no targets = the global
	// frontier, nothing to reach across to) and an active boundary.
	if len(targets) > 0 && len(projectScope) > 0 {
		crossProject, err := db.ListReady(conn, db.ListReadyParams{Targets: targets})
		if err != nil {
			return err
		}
		if dropped := len(crossProject) - len(candidates); dropped > 0 {
			fmt.Fprintf(os.Stderr, "note: %d actionable prerequisite(s) for the named target(s) are outside the current project; rerun with --all-projects to include them\n", dropped)
		}
	}
	return nil
}
