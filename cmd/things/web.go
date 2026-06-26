package main

import (
	"context"

	"github.com/michaeldwan/things/internal/db"
	"github.com/michaeldwan/things/internal/web"
)

// WebCmd launches the browser dashboard server. Like `things tui` it runs in
// the foreground and stops on Ctrl-C. It enforces one server per DB: a second
// launch detects the running one via the per-DB lockfile and just opens a tab
// to it at the cwd's scope; a fresh launch binds the fixed/overridable port,
// writes the lockfile, prints the URL, and opens it.
type WebCmd struct{}

func (c *WebCmd) Run(ctx context.Context, database *db.DB) error {
	return web.Launch(ctx, database, database.Path())
}
