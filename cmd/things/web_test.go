package main

import (
	"context"
	"errors"
	"net"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/michaeldwan/things/internal/db"
	"github.com/michaeldwan/things/internal/web"
)

// TestWebCmdHandoffExitsNonZero pins the exit code of the handoff: with a server
// already serving this DB, `things web` must still fail. web.Launch prints the
// friendly line and opens a tab, which reads like success — collapsing this
// branch to `return nil` would flip the exit code 1→0 and let a scripted
// restart whose stop silently missed believe it was looking at the new build
// (see web.ErrAlreadyRunning). errSilentExit is what carries the non-zero exit
// without dumping a JSON error over the line Launch already printed.
func TestWebCmdHandoffExitsNonZero(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "t.db")
	database, err := db.Open(dbPath)
	require.NoError(t, err)
	t.Cleanup(func() { _ = database.Close() })

	// A real first server, on a free port rather than the fixed default, so the
	// test can't hand off to (or clash with) a `things web` running on this
	// machine. stdout is not a tty under `go test`, so no browser opens.
	t.Setenv("THINGS_WEB_PORT", freePort(t))
	serverCtx, stopServer := context.WithCancel(context.Background())
	served := make(chan error, 1)
	go func() { served <- web.Launch(serverCtx, database, dbPath) }()
	t.Cleanup(func() {
		stopServer()
		<-served
	})
	lockPath := dbPath + ".web.lock"
	require.Eventually(t, func() bool {
		_, err := os.Stat(lockPath)
		return err == nil
	}, 5*time.Second, 10*time.Millisecond, "the first server should write its lockfile")

	// The deadline is a safety net: the handoff returns immediately, so a hang
	// would mean the second launch wrongly tried to bind and serve.
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	err = (&WebCmd{}).Run(ctx, database)
	assert.True(t, errors.Is(err, errSilentExit), "a handoff exits non-zero, silently; got %v", err)
}

// freePort returns a loopback port number nothing listens on, as a string for
// THINGS_WEB_PORT.
func freePort(t *testing.T) string {
	t.Helper()
	probe, err := net.Listen("tcp", "127.0.0.1:0")
	require.NoError(t, err)
	_, port, err := net.SplitHostPort(probe.Addr().String())
	require.NoError(t, err)
	require.NoError(t, probe.Close())
	return port
}
