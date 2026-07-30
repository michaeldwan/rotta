package main

import (
	"context"
	"errors"

	"github.com/michaeldwan/things/internal/db"
	"github.com/michaeldwan/things/internal/web"
)

// WebCmd launches the browser dashboard server. Like `things tui` it runs in
// the foreground and stops on Ctrl-C. It enforces one server per DB: a second
// launch detects the running one via the per-DB lockfile, opens a tab to it at
// the cwd's scope and exits non-zero; a fresh launch binds the
// fixed/overridable port, writes the lockfile, prints the URL, and opens it.
type WebCmd struct{}

func (c *WebCmd) Run(ctx context.Context, database *db.DB) error {
	err := web.Launch(ctx, database, database.Path())
	// The handoff to an already-running server exits non-zero so a script can
	// tell it apart from a fresh start (see web.ErrAlreadyRunning), but Launch
	// already printed the human explanation — so exit silently instead of
	// dumping a JSON error on top of it.
	if errors.Is(err, web.ErrAlreadyRunning) {
		return errSilentExit
	}
	return err
}
