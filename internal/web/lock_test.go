package web

import (
	"context"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/michaeldwan/things/internal/db"
)

// closedPort returns a loopback port number that nothing listens on: it binds an
// ephemeral port, reads its number, then releases it.
func closedPort(t *testing.T) int {
	t.Helper()
	probe, err := net.Listen("tcp", "127.0.0.1:0")
	require.NoError(t, err)
	port := probe.Addr().(*net.TCPAddr).Port
	require.NoError(t, probe.Close())
	return port
}

func TestLockRoundTrip(t *testing.T) {
	path := filepath.Join(t.TempDir(), "t.db.web.lock")
	require.NoError(t, writeLock(path, lockInfo{PID: 1234, Port: 7717}))

	got, ok := readLock(path)
	require.True(t, ok)
	assert.Equal(t, lockInfo{PID: 1234, Port: 7717}, got)
}

func TestReadLockTreatsBadFileAsAbsent(t *testing.T) {
	dir := t.TempDir()

	_, ok := readLock(filepath.Join(dir, "missing.lock"))
	assert.False(t, ok, "a missing lockfile is absent")

	garbage := filepath.Join(dir, "garbage.lock")
	require.NoError(t, os.WriteFile(garbage, []byte("{not json"), 0o644))
	_, ok = readLock(garbage)
	assert.False(t, ok, "malformed JSON is absent")

	zero := filepath.Join(dir, "zero.lock")
	require.NoError(t, os.WriteFile(zero, []byte(`{"pid":0,"port":0}`), 0o644))
	_, ok = readLock(zero)
	assert.False(t, ok, "a zero pid/port is absent")
}

func TestLockPathIsDBSibling(t *testing.T) {
	assert.Equal(t, "/tmp/things/things.db.web.lock", lockPath("/tmp/things/things.db"))
}

// TestLockPathRelativeIsAbsolute pins that a relative dbPath resolves to an
// absolute lock path, so launches from different cwds against the same DB agree
// on the lockfile.
func TestLockPathRelativeIsAbsolute(t *testing.T) {
	got := lockPath("things.db")
	assert.True(t, filepath.IsAbs(got), "a relative dbPath yields an absolute lock path, got %q", got)
	assert.True(t, strings.HasSuffix(got, "things.db.web.lock"), "the lock keeps the .web.lock suffix, got %q", got)
}

func TestProcessAlive(t *testing.T) {
	assert.True(t, processAlive(os.Getpid()), "this process is alive")

	// Run a child to completion so its pid is reaped, then confirm it reads as dead.
	cmd := exec.Command("sh", "-c", "exit 0")
	require.NoError(t, cmd.Run())
	assert.False(t, processAlive(cmd.Process.Pid), "a reaped process is dead")
}

// TestRemoveLockIfOwned covers the race-safe cleanup: a server removes the lock
// only while it still names itself, so a losing cold-start's shutdown can't
// delete the winning server's lock.
func TestRemoveLockIfOwned(t *testing.T) {
	t.Run("removes a lock this process owns", func(t *testing.T) {
		lp := filepath.Join(t.TempDir(), "t.db.web.lock")
		require.NoError(t, writeLock(lp, lockInfo{PID: os.Getpid(), Port: 7717}))
		removeLockIfOwned(lp)
		_, err := os.Stat(lp)
		assert.True(t, os.IsNotExist(err), "an owned lock is removed")
	})
	t.Run("leaves a lock owned by another process", func(t *testing.T) {
		lp := filepath.Join(t.TempDir(), "t.db.web.lock")
		require.NoError(t, writeLock(lp, lockInfo{PID: os.Getpid() + 1, Port: 7717}))
		removeLockIfOwned(lp)
		_, ok := readLock(lp)
		assert.True(t, ok, "a lock another process owns survives")
	})
}

func TestResolveDesiredPort(t *testing.T) {
	t.Run("default when unset", func(t *testing.T) {
		t.Setenv(portEnvVar, "")
		assert.Equal(t, defaultPort, resolveDesiredPort())
	})
	t.Run("env override", func(t *testing.T) {
		t.Setenv(portEnvVar, "9000")
		assert.Equal(t, 9000, resolveDesiredPort())
	})
	t.Run("malformed override falls back to default", func(t *testing.T) {
		t.Setenv(portEnvVar, "not-a-port")
		assert.Equal(t, defaultPort, resolveDesiredPort())
	})
	t.Run("out-of-range override falls back to default", func(t *testing.T) {
		t.Setenv(portEnvVar, "70000")
		assert.Equal(t, defaultPort, resolveDesiredPort())
	})
}

// TestEncodeURIComponentSpace pins the load-bearing '+'→'%20' fix: url.QueryEscape
// renders a space as '+', which a path segment decodes as a literal '+', not a
// space — so the encoder must emit %20 to round-trip through the SPA router.
func TestEncodeURIComponentSpace(t *testing.T) {
	assert.Equal(t, "a%20b", encodeURIComponent("a b"))
}

func TestScopePathForCwd(t *testing.T) {
	assert.Equal(t, "/", scopePathForCwd(nil), "no scope opens the all-scopes root")
	// Matches the front-end's scopePath (web/src/route.ts): a kind:value scope id
	// percent-encodes ':' and '/' into one path segment.
	assert.Equal(t, "/scope/git%3Agithub.com%2Facme%2Frepo",
		scopePathForCwd([]string{"git:github.com/acme/repo"}))
	assert.Equal(t, "/scope/project%3Aalpha", scopePathForCwd([]string{"project:alpha", "project:beta"}),
		"the first cwd scope is the one opened")
}

// TestBindLoopbackFallsBackWhenPortHeld covers the ephemeral-port fallback: when
// the desired port is held, bindLoopback binds an ephemeral port instead and
// flags the fallback (which Run turns into a stderr warning).
func TestBindLoopbackFallsBackWhenPortHeld(t *testing.T) {
	// Hold an ephemeral port, then ask bindLoopback for that exact port.
	held, err := net.Listen("tcp", "127.0.0.1:0")
	require.NoError(t, err)
	defer held.Close()
	heldPort := held.Addr().(*net.TCPAddr).Port

	ln, fellBack, err := bindLoopback(heldPort, true)
	require.NoError(t, err)
	defer ln.Close()
	assert.True(t, fellBack, "a held desired port forces a fallback")
	assert.NotEqual(t, heldPort, ln.Addr().(*net.TCPAddr).Port, "the fallback binds a different port")
}

// TestBindLoopbackRefusesHeldPortWithoutFallback covers `things serve`: with
// fallback off, a held desired port is an error naming the port and the
// variable that moves it, not a server on some other port.
func TestBindLoopbackRefusesHeldPortWithoutFallback(t *testing.T) {
	held, err := net.Listen("tcp", "127.0.0.1:0")
	require.NoError(t, err)
	defer held.Close()
	heldPort := held.Addr().(*net.TCPAddr).Port

	ln, fellBack, err := bindLoopback(heldPort, false)
	require.Error(t, err)
	assert.Nil(t, ln)
	assert.False(t, fellBack)
	assert.Contains(t, err.Error(), fmt.Sprintf("port %d is held", heldPort))
	assert.Contains(t, err.Error(), portEnvVar)
}

func TestBindLoopbackUsesDesiredPortWhenFree(t *testing.T) {
	freePort := closedPort(t)

	ln, fellBack, err := bindLoopback(freePort, false)
	require.NoError(t, err)
	defer ln.Close()
	assert.False(t, fellBack, "a free desired port is used as-is")
	assert.Equal(t, freePort, ln.Addr().(*net.TCPAddr).Port)
}

// TestServerAnswersFalseWhenNothingListens covers the probe's negative path: a
// port nothing answers on is not a live server, so a stale lock pointing at it
// falls through to a fresh launch.
func TestServerAnswersFalseWhenNothingListens(t *testing.T) {
	assert.False(t, serverAnswers(closedPort(t)), "a closed port does not answer")
}

// runServer starts a lockfile-managing server on an ephemeral port and returns
// its lock path, waiting until the lockfile is written so the test sees a live
// server. It registers cleanup that cancels and joins the server.
func runServer(t *testing.T, database *db.DB, dbPath string) string {
	t.Helper()
	lp := lockPath(dbPath)
	s := New(database)
	s.lockPath = lp
	// desiredPort 0 keeps the test off the fixed 7717, so it never clashes with a
	// real running server or a sibling test.
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- s.Run(ctx) }()
	t.Cleanup(func() {
		cancel()
		<-done
	})
	require.Eventually(t, func() bool {
		_, ok := readLock(lp)
		return ok
	}, 2*time.Second, 10*time.Millisecond, "server should write its lockfile")
	return lp
}

// TestLiveServerDetectsRunning is the heart of the single-server guarantee: a
// running server's lockfile reads as live (pid alive, port answers).
func TestLiveServerDetectsRunning(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "t.db")
	database, err := db.Open(dbPath)
	require.NoError(t, err)
	t.Cleanup(func() { _ = database.Close() })

	lp := runServer(t, database, dbPath)

	info, ok := liveServer(lp)
	require.True(t, ok, "a running server reads as live")
	assert.Equal(t, os.Getpid(), info.PID, "the lock names this process")
	assert.True(t, serverAnswers(info.Port), "the server answers on its locked port")
}

// TestLiveServerStaleLockIsDead covers the stale-lock branch: a lockfile naming a
// dead pid is not a live server, so a re-launch starts fresh. The port is a
// closed one, not the live default, so even under pid reuse the probe can't be
// fooled by a real `things web` running on this machine.
func TestLiveServerStaleLockIsDead(t *testing.T) {
	lp := filepath.Join(t.TempDir(), "t.db.web.lock")

	cmd := exec.Command("sh", "-c", "exit 0")
	require.NoError(t, cmd.Run())
	require.NoError(t, writeLock(lp, lockInfo{PID: cmd.Process.Pid, Port: closedPort(t)}))

	_, ok := liveServer(lp)
	assert.False(t, ok, "a dead pid is not a live server")
}

// TestLiveServerRejectsForeignPortHolder covers the guard that underpins the
// single-server promise: an alive pid whose locked port is held by a non-things
// HTTP server (no 200 from /api/version) reads as stale, so a re-launch doesn't
// hand off to an unrelated process that recycled the pid and port.
func TestLiveServerRejectsForeignPortHolder(t *testing.T) {
	foreign := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusNotFound)
	}))
	defer foreign.Close()
	port := foreign.Listener.Addr().(*net.TCPAddr).Port

	lp := filepath.Join(t.TempDir(), "t.db.web.lock")
	// os.Getpid() is unmistakably alive, so the probe — not the pid check — is what
	// must reject this lock.
	require.NoError(t, writeLock(lp, lockInfo{PID: os.Getpid(), Port: port}))

	_, ok := liveServer(lp)
	assert.False(t, ok, "an alive pid whose port is not a things server is not live")
}

// TestRunRemovesLockOnShutdown covers condition 4: a clean shutdown (ctx cancel)
// removes the lockfile so no husk is left behind.
func TestRunRemovesLockOnShutdown(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "t.db")
	database, err := db.Open(dbPath)
	require.NoError(t, err)
	t.Cleanup(func() { _ = database.Close() })

	lp := lockPath(dbPath)
	s := New(database)
	s.lockPath = lp
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- s.Run(ctx) }()

	require.Eventually(t, func() bool {
		_, ok := readLock(lp)
		return ok
	}, 2*time.Second, 10*time.Millisecond)

	cancel()
	require.NoError(t, <-done)
	_, err = os.Stat(lp)
	assert.True(t, os.IsNotExist(err), "the lockfile is gone after a clean shutdown")
}

// TestLaunchHandsOffToLiveServer covers condition 1: with a server already
// running against a DB, a second Launch detects it and returns
// ErrAlreadyRunning without starting a second server — the lockfile still names
// the original. The error is what makes a scripted restart able to tell a
// handoff from a fresh start.
func TestLaunchHandsOffToLiveServer(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "t.db")
	database, err := db.Open(dbPath)
	require.NoError(t, err)
	t.Cleanup(func() { _ = database.Close() })

	lp := runServer(t, database, dbPath)
	before, ok := readLock(lp)
	require.True(t, ok)

	// A second launch against the same DB must hand off, not bind a rival server.
	// The deadline is a safety net: the handoff path returns immediately, so a
	// hang would mean Launch wrongly tried to bind and serve. stdout is not a tty
	// under `go test`, so no browser opens.
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	require.ErrorIs(t, Launch(ctx, database, dbPath, Options{}), ErrAlreadyRunning)

	after, ok := readLock(lp)
	require.True(t, ok, "the lockfile survives the handoff")
	assert.Equal(t, before, after, "no second server overwrote the lock")
}
