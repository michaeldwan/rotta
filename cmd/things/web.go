package main

import (
	"context"

	"github.com/michaeldwan/things/internal/db"
	"github.com/michaeldwan/things/internal/web"
)

// WebCmd launches the browser dashboard server. Like `things tui` it runs in
// the foreground and stops on Ctrl-C; it binds 127.0.0.1 on a random port,
// prints the URL, and opens it in the browser.
type WebCmd struct{}

func (c *WebCmd) Run(ctx context.Context, database *db.DB) error {
	return web.New(database).Run(ctx)
}
