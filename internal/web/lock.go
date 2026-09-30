package web

import (
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
)

// defaultPort is the fixed loopback port `things web` binds by default, so a
// re-launch finds the running server at a known address. It's high and static to
// avoid clashing with common dev servers, and overridable via THINGS_WEB_PORT.
const defaultPort = 7717

// portEnvVar overrides defaultPort.
const portEnvVar = "THINGS_WEB_PORT"

// lockInfo is the JSON payload of the per-DB lockfile: the running server's pid
// and the port it bound. A re-launch reads it to decide whether a live server
// already serves this DB.
type lockInfo struct {
	PID  int `json:"pid"`
	Port int `json:"port"`
}

// lockPath is the lockfile location for a database: a sibling of the DB file,
// keyed per-DB, so two different DBs each get their own server. The path is
// made absolute so launches from different cwds against the same DB agree on
// it; an Abs failure (e.g. an unreadable cwd) falls back to the path as given.
func lockPath(dbPath string) string {
	if abs, err := filepath.Abs(dbPath); err == nil {
		dbPath = abs
	}
	return dbPath + ".web.lock"
}

// readLock reads and parses the lockfile. Any failure — missing file, malformed
// JSON, a zero pid or port — reports ok=false, treating the lock as absent so a
// stale or corrupt file never blocks a fresh launch.
func readLock(path string) (lockInfo, bool) {
	data, err := os.ReadFile(path)
	if err != nil {
		return lockInfo{}, false
	}
	var info lockInfo
	if err := json.Unmarshal(data, &info); err != nil {
		return lockInfo{}, false
	}
	if info.PID <= 0 || info.Port <= 0 || info.Port > 65535 {
		return lockInfo{}, false
	}
	return info, true
}

// writeLock writes the lockfile atomically so a reader never sees a half-written
// file and concurrent launches don't collide on a shared temp name.
func writeLock(path string, info lockInfo) error {
	data, err := json.Marshal(info)
	if err != nil {
		return fmt.Errorf("web: marshal lock: %w", err)
	}
	if err := writeAtomic(path, data); err != nil {
		return fmt.Errorf("web: write lock: %w", err)
	}
	return nil
}

// writeAtomic writes data through a temporary file in the destination directory
// so readers never observe a partial lockfile.
func writeAtomic(path string, data []byte) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return fmt.Errorf("mkdir %s: %w", dir, err)
	}
	tmp, err := os.CreateTemp(dir, filepath.Base(path)+".tmp-*")
	if err != nil {
		return fmt.Errorf("temp file: %w", err)
	}
	tmpPath := tmp.Name()
	defer os.Remove(tmpPath)

	if _, err := tmp.Write(data); err != nil {
		tmp.Close()
		return fmt.Errorf("write %s: %w", tmpPath, err)
	}
	if err := tmp.Close(); err != nil {
		return fmt.Errorf("close %s: %w", tmpPath, err)
	}
	if err := os.Rename(tmpPath, path); err != nil {
		return fmt.Errorf("rename %s: %w", tmpPath, err)
	}
	return nil
}

// removeLockIfOwned removes the lockfile only while it still names this process.
// Under the accepted concurrent-cold-start race two servers serve the same DB
// and the later writer's lock wins; this keeps the loser's shutdown from
// deleting the winner's lock. A gone or unreadable lock is removed too — a no-op
// when already absent.
func removeLockIfOwned(path string) {
	if info, ok := readLock(path); ok && info.PID != os.Getpid() {
		return
	}
	_ = os.Remove(path)
}

// processAlive reports whether a process with the given pid exists. Signal 0
// performs the existence/permission check without delivering a signal: a nil
// error or EPERM (the process exists but is owned by another user) both mean
// alive; ESRCH means no such process.
func processAlive(pid int) bool {
	err := syscall.Kill(pid, 0)
	return err == nil || errors.Is(err, syscall.EPERM)
}

// serverAnswers reports whether a things web server is actually answering on the
// loopback port. It probes the things-specific /api/version endpoint, so a
// non-things process that happens to hold the port from a stale lock is not
// mistaken for our server.
func serverAnswers(port int) bool {
	client := http.Client{Timeout: 500 * time.Millisecond}
	resp, err := client.Get(fmt.Sprintf("http://127.0.0.1:%d/api/version", port))
	if err != nil {
		return false
	}
	defer resp.Body.Close()
	return resp.StatusCode == http.StatusOK
}

// liveServer reports the running server for this lockfile, if one is genuinely
// live: the lock parses, its pid is alive, and a things server answers on its
// port. A stale lock (dead pid, or a port now held by something else) reports
// ok=false so the caller starts a fresh server.
func liveServer(path string) (lockInfo, bool) {
	info, ok := readLock(path)
	if !ok {
		return lockInfo{}, false
	}
	if !processAlive(info.PID) {
		return lockInfo{}, false
	}
	if !serverAnswers(info.Port) {
		return lockInfo{}, false
	}
	return info, true
}

// resolveDesiredPort is the port a fresh launch tries to bind: THINGS_WEB_PORT if
// set to a valid port, else defaultPort. A malformed or out-of-range override
// falls back to the default rather than failing the launch.
func resolveDesiredPort() int {
	if v := strings.TrimSpace(os.Getenv(portEnvVar)); v != "" {
		if p, err := strconv.Atoi(v); err == nil && p > 0 && p <= 65535 {
			return p
		}
	}
	return defaultPort
}

// bindLoopback binds 127.0.0.1 on the desired port. If that port is already
// held and fallback is true, it falls back to an ephemeral port (port 0) and
// reports fellBack=true so the caller can warn; with fallback false it returns
// an error naming the port and THINGS_WEB_PORT. A desired port of 0 means "ephemeral" outright and never counts
// as a fallback.
func bindLoopback(desired int, fallback bool) (ln net.Listener, fellBack bool, err error) {
	ln, err = net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", desired))
	if err == nil {
		return ln, false, nil
	}
	if desired == 0 {
		return nil, false, fmt.Errorf("web: listen: %w", err)
	}
	if !fallback {
		return nil, false, fmt.Errorf("port %d is held by another process; stop it or set %s to a free port: %w",
			desired, portEnvVar, err)
	}
	// Keep the 'desired port held' cause: the ephemeral fallback below reassigns
	// err, so without capturing it here the original reason is lost.
	heldErr := err
	ln, err = net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, false, fmt.Errorf("web: listen: desired port held (%w) and ephemeral fallback failed (%w)", heldErr, err)
	}
	return ln, true, nil
}

// scopePathForCwd is the SPA route a launch opens to: the cwd's scope list, or
// the all-scopes root when the cwd resolves to no scope. It mirrors the
// front-end's scopePath (web/src/route.ts) — a scope id is a typed kind:value
// carrying ':' and '/', percent-encoded into its single path segment.
func scopePathForCwd(scopes []string) string {
	if len(scopes) == 0 {
		return "/"
	}
	return "/scope/" + encodeURIComponent(scopes[0])
}

// encodeURIComponent percent-encodes a scope id into one path segment that the
// SPA decodes back to the same id (web/src/route.ts decodes its route params).
// url.QueryEscape over-encodes a few sub-delims that JS encodeURIComponent
// leaves literal (! * ' ( )) — harmless, since the SPA decodes %28 back to '('.
// The load-bearing fix is '+'→'%20': QueryEscape renders a space as '+', which a
// path segment would decode as a literal '+', not a space. Scope ids carry no
// spaces today, but the replacement keeps the encoders aligned regardless.
func encodeURIComponent(s string) string {
	return strings.ReplaceAll(url.QueryEscape(s), "+", "%20")
}
