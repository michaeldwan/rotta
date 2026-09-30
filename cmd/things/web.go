package main

import (
	"context"
	"errors"
	"fmt"
	"os"

	"github.com/michaeldwan/things/internal/config"
	"github.com/michaeldwan/things/internal/db"
	"github.com/michaeldwan/things/internal/storage"
	"github.com/michaeldwan/things/internal/web"
)

// WebCmd launches the browser dashboard server in the foreground and stops on
// Ctrl-C. It enforces one server per DB: a second
// launch detects the running one via the per-DB lockfile, opens a tab to it at
// the cwd's scope and exits non-zero; a fresh launch binds the
// fixed/overridable port, writes the lockfile, prints the URL, and opens it.
type WebCmd struct{}

func (c *WebCmd) Run(ctx context.Context, database *db.DB, store storage.Resolved) error {
	return launchServer(ctx, database, store, true)
}

// ServeCmd runs the same server as WebCmd in the foreground without opening a
// browser, for a process supervisor. It stops cleanly on SIGINT or SIGTERM, and
// a launch while a server already serves this DB exits non-zero without opening
// a tab. Unlike WebCmd it never falls back to an ephemeral port: when the fixed
// port is held by anything else it exits non-zero naming the port, since its
// MCP clients have that port in their config.
type ServeCmd struct{}

func (c *ServeCmd) Run(ctx context.Context, database *db.DB, store storage.Resolved) error {
	return launchServer(ctx, database, store, false)
}

func launchServer(ctx context.Context, database *db.DB, store storage.Resolved, openBrowser bool) error {
	projects, err := loadProjects(store.ConfigPath())
	if err != nil {
		return err
	}
	err = web.Launch(ctx, database, database.Path(), web.Options{
		OpenBrowser: openBrowser,
		FixedPort:   !openBrowser,
		Projects:    projects,
		MCP:         newMCPHandler(database, store.ConfigPath()),
	})
	// The handoff to an already-running server exits non-zero so a script can
	// tell it apart from a fresh start (see web.ErrAlreadyRunning), but Launch
	// already printed the human explanation — so exit silently instead of
	// dumping a JSON error on top of it.
	if errors.Is(err, web.ErrAlreadyRunning) {
		return errSilentExit
	}
	return err
}

// loadProjects reads the /{owner}/{project} routing table from config.json. A
// missing file configures no projects and leaves the owner as $USER.
func loadProjects(path string) (web.Projects, error) {
	cfg, err := config.Load(path)
	if errors.Is(err, config.ErrNotFound) {
		cfg, err = &config.Config{}, nil
	}
	if err != nil {
		return web.Projects{}, fmt.Errorf("load server config: %w", err)
	}
	owner, err := cfg.ResolveOwner(os.Getenv("USER"))
	if err != nil {
		return web.Projects{}, fmt.Errorf("load server config: %w", err)
	}
	return web.Projects{Owner: owner, Scopes: cfg.Projects}, nil
}
