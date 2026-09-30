package main

import (
	"context"
	"fmt"

	"github.com/michaeldwan/things/internal/db"
)

type ReadyCmd struct {
	Targets        []string `arg:"" optional:"" name:"target" help:"Target root IDs or prefixes; ready returns the actionable frontier of their combined completion closure. With no targets, the global all-work frontier."`
	IncludeClaimed bool     `help:"Include claimed work that otherwise qualifies as ready, with its session and claimed_at."`
	Fields         string   `help:"Comma-separated dotted paths to project, or a named set: all (full shape) or slim (id,title,status). Default is the working view."`
	projectFlags
}

func (c *ReadyCmd) Run(ctx context.Context, database *db.DB) error {
	conn, err := database.Conn(ctx)
	if err != nil {
		return err
	}
	defer database.Put(conn)
	return c.exec(cliCaller(conn))
}

func (c *ReadyCmd) exec(cl *caller) error {
	sel, err := resolveSelector(c.Fields, readySets)
	if err != nil {
		return err
	}

	targets := make([]string, len(c.Targets))
	for i, t := range c.Targets {
		target, err := db.GetThingByPrefix(cl.conn, t)
		if err != nil {
			return err
		}
		targets[i] = target.ID
	}

	projectScope, err := c.scope(cl)
	if err != nil {
		return err
	}

	candidates, err := db.ListReady(cl.conn, db.ListReadyParams{Targets: targets, Projects: projectScope, IncludeClaimed: c.IncludeClaimed})
	if err != nil {
		return err
	}

	enc := newJSONEncoder(cl.out)
	for i := range candidates {
		out, err := projectRecord(candidates[i], sel)
		if err != nil {
			return err
		}
		if err := enc.Encode(out); err != nil {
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
		crossProject, err := db.ListReady(cl.conn, db.ListReadyParams{Targets: targets, IncludeClaimed: c.IncludeClaimed})
		if err != nil {
			return err
		}
		if dropped := len(crossProject) - len(candidates); dropped > 0 {
			fmt.Fprintf(cl.notes, "note: %d actionable prerequisite(s) for the named target(s) are outside the current project; rerun with --all-projects to include them\n", dropped)
		}
	}
	return nil
}
