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
	"github.com/michaeldwan/things/internal/storage"
	"github.com/michaeldwan/things/internal/web"
)

// TestLaunchCommandsHandoffExitsNonZero pins the exit code of the handoff: with
// a server already serving this DB, `things web` and `things serve` must still
// fail. web.Launch prints the friendly line (and for web opens a tab), which
// reads like success — collapsing this branch to `return nil` would flip the
// exit code 1→0 and let a scripted restart whose stop silently missed believe
// it was looking at the new build (see web.ErrAlreadyRunning). errSilentExit is
// what carries the non-zero exit without dumping a JSON error over the line
// Launch already printed.
func TestLaunchCommandsHandoffExitsNonZero(t *testing.T) {
	store, database := isolatedStore(t)

	// A real first server, on a free port rather than the fixed default, so the
	// test can't hand off to (or clash with) a `things web` running on this
	// machine. stdout is not a tty under `go test`, so no browser opens.
	t.Setenv("THINGS_WEB_PORT", freePort(t))
	serverCtx, stopServer := context.WithCancel(context.Background())
	served := make(chan error, 1)
	go func() { served <- web.Launch(serverCtx, database, store.DBPath(), web.Options{}) }()
	t.Cleanup(func() {
		stopServer()
		<-served
	})
	lockPath := store.DBPath() + ".web.lock"
	require.Eventually(t, func() bool {
		_, err := os.Stat(lockPath)
		return err == nil
	}, 5*time.Second, 10*time.Millisecond, "the first server should write its lockfile")

	// The deadline is a safety net: the handoff returns immediately, so a hang
	// would mean the second launch wrongly tried to bind and serve.
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	err := (&WebCmd{}).Run(ctx, database, store)
	assert.True(t, errors.Is(err, errSilentExit), "web: a handoff exits non-zero, silently; got %v", err)
	err = (&ServeCmd{}).Run(ctx, database, store)
	assert.True(t, errors.Is(err, errSilentExit), "serve: a handoff exits non-zero, silently; got %v", err)
}

// TestServeCmdStopsCleanly pins what a process supervisor relies on: `things
// serve` runs until its context is canceled (main cancels it on SIGINT and
// SIGTERM), then returns nil for a zero exit and removes its lockfile.
func TestServeCmdStopsCleanly(t *testing.T) {
	store, database := isolatedStore(t)
	t.Setenv("THINGS_WEB_PORT", freePort(t))

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	served := make(chan error, 1)
	go func() { served <- (&ServeCmd{}).Run(ctx, database, store) }()

	lockPath := store.DBPath() + ".web.lock"
	require.Eventually(t, func() bool {
		_, err := os.Stat(lockPath)
		return err == nil
	}, 5*time.Second, 10*time.Millisecond, "serve should write its lockfile")

	cancel()
	select {
	case err := <-served:
		require.NoError(t, err, "a canceled serve is a clean stop")
	case <-time.After(6 * time.Second):
		t.Fatal("serve did not return after its context was canceled")
	}
	assert.NoFileExists(t, lockPath, "a clean stop removes the lockfile")
}

// TestServeCmdRefusesHeldPort pins that `things serve` doesn't fall back to an
// ephemeral port the way `things web` does: its MCP clients have the port in
// their config, so with the port held by something that isn't a things server
// on this database it exits non-zero naming the port and THINGS_WEB_PORT.
func TestServeCmdRefusesHeldPort(t *testing.T) {
	store, database := isolatedStore(t)
	held, err := net.Listen("tcp", "127.0.0.1:0")
	require.NoError(t, err)
	defer held.Close()
	_, port, err := net.SplitHostPort(held.Addr().String())
	require.NoError(t, err)
	t.Setenv("THINGS_WEB_PORT", port)

	// The deadline is a safety net: a refusal returns at once, so a hang means
	// serve bound some other port and is serving.
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	err = (&ServeCmd{}).Run(ctx, database, store)
	require.Error(t, err)
	assert.False(t, errors.Is(err, errSilentExit), "the refusal is a real error, not the handoff")
	assert.Contains(t, err.Error(), "things serve: port "+port+" is held by another process")
	assert.Contains(t, err.Error(), "THINGS_WEB_PORT")
	assert.NoFileExists(t, store.DBPath()+".web.lock", "a refused serve writes no lockfile")
}

// TestServeCmdRefusesBadProjectsConfig pins that serve reads config.json's
// projects before binding: a malformed entry stops it with an error rather
// than serving routes nobody configured.
func TestServeCmdRefusesBadProjectsConfig(t *testing.T) {
	store, database := isolatedStore(t)
	require.NoError(t, os.WriteFile(store.ConfigPath(), []byte(`{"projects":{"things":["not-a-scope"]}}`), 0o600))

	err := (&ServeCmd{}).Run(context.Background(), database, store)
	require.Error(t, err)
	assert.Contains(t, err.Error(), `"not-a-scope" is not a scope id`)
}

func TestLoadProjects(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "config.json")
	t.Setenv("USER", "md")

	projects, err := loadProjects(path)
	require.NoError(t, err, "a missing config.json is no projects")
	assert.Equal(t, web.Projects{Owner: "md"}, projects)

	require.NoError(t, os.WriteFile(path, []byte(`{"owner":"mdwan","projects":{"things":["git:github.com/michaeldwan/things"]}}`), 0o600))
	projects, err = loadProjects(path)
	require.NoError(t, err)
	assert.Equal(t, web.Projects{Owner: "mdwan", Scopes: map[string][]string{"things": {"git:github.com/michaeldwan/things"}}}, projects)
}

// isolatedStore resolves a throwaway store the way a from-source build does
// and opens its database.
func isolatedStore(t *testing.T) (storage.Resolved, *db.DB) {
	t.Helper()
	t.Setenv("THINGS_ISOLATED_DIR", t.TempDir())
	store, err := storage.Resolve(storage.Options{})
	require.NoError(t, err)
	database, err := db.Open(store.DBPath())
	require.NoError(t, err)
	t.Cleanup(func() { _ = database.Close() })
	return store, database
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
