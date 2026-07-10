package storage

import (
	"fmt"
	"os"
	"path/filepath"

	"github.com/michaeldwan/things/internal/thingserr"
)

const dbFile = "things.db"

// Dir is the root directory for local things storage.
type Dir string

// Resolved is the local storage layout after applying environment and CLI overrides.
type Resolved struct {
	Dir    Dir
	dbPath string
}

// Options controls storage resolution.
type Options struct {
	DBPath string

	// Release marks the binary as an installed release build (built with
	// -tags release, surfaced as devhelpers.IsRelease). Untagged from-source
	// builds (go run, go build without the tag, the test binary) leave this
	// false and are resolved exclusively from THINGS_ISOLATED_DIR — this is
	// the fail-safe default that keeps branch code off the live store.
	Release bool
}

// Resolve applies the local storage override rules.
//
// Release binaries keep the historical precedence: THINGS_DIR / THINGS_DB /
// --db / default (~/.config/things). Non-release binaries ignore all of
// that and resolve only from THINGS_ISOLATED_DIR, erroring if it is unset,
// so a from-source build can never reach the live store by accident.
func Resolve(opts Options) (Resolved, error) {
	if !opts.Release {
		return resolveIsolated()
	}

	thingsDir := os.Getenv("THINGS_DIR")
	thingsDB := os.Getenv("THINGS_DB")
	if thingsDir != "" && thingsDB != "" {
		return Resolved{}, fmt.Errorf("storage: THINGS_DIR cannot be combined with THINGS_DB")
	}
	if thingsDir != "" && opts.DBPath != "" {
		return Resolved{}, fmt.Errorf("storage: THINGS_DIR cannot be combined with --db")
	}
	if thingsDir != "" {
		return fromDir(thingsDir), nil
	}
	if opts.DBPath != "" {
		return fromExactDBPath(opts.DBPath), nil
	}
	if thingsDB != "" {
		return fromExactDBPath(thingsDB), nil
	}
	dir, err := DefaultDir()
	if err != nil {
		return Resolved{}, err
	}
	return fromDir(dir), nil
}

// LiveDefaultDir returns the directory a release binary would resolve to for
// the live store, for callers (the things-dev seeder) that need to find it
// without going through Resolve itself — so the THINGS_DIR/default part of
// the precedence lives in one place rather than being re-derived. It only
// covers the directory-based part of Resolve's release precedence
// (THINGS_DIR, else DefaultDir): THINGS_DB and --db name an exact database
// file, not a directory to seed from, so a caller relying on THINGS_DB alone
// gets an explicit error here rather than LiveDefaultDir silently resolving
// to the wrong (default) directory.
func LiveDefaultDir() (string, error) {
	if dir := os.Getenv("THINGS_DIR"); dir != "" {
		return dir, nil
	}
	if db := os.Getenv("THINGS_DB"); db != "" {
		return "", fmt.Errorf("storage: THINGS_DB=%s is set but names an exact database file, not a "+
			"directory to seed from; set THINGS_DIR instead, or unset THINGS_DB to use the default", db)
	}
	return DefaultDir()
}

func resolveIsolated() (Resolved, error) {
	dir := os.Getenv("THINGS_ISOLATED_DIR")
	if dir == "" {
		return Resolved{}, &thingserr.ValidationError{
			Field: "THINGS_ISOLATED_DIR",
			Message: "a from-source things build (things-dev or a bare go run/go build) refuses to " +
				"resolve a store without THINGS_ISOLATED_DIR set, so branch code can never touch the " +
				"live store; set THINGS_ISOLATED_DIR to a throwaway directory, or use the installed " +
				"release `things` binary for real work — if this IS the installed binary, it predates " +
				"build stamping and needs a rebuild: `mise run binstall`",
		}
	}
	return fromDir(dir), nil
}

// DefaultDir returns the default storage directory: XDG_CONFIG_HOME/things
// if XDG_CONFIG_HOME is set, else ~/.config/things.
func DefaultDir() (string, error) {
	if x := os.Getenv("XDG_CONFIG_HOME"); x != "" {
		return filepath.Join(x, "things"), nil
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return "", fmt.Errorf("storage: home dir: %w", err)
	}
	return filepath.Join(home, ".config", "things"), nil
}

func fromDir(dir string) Resolved {
	return Resolved{Dir: Dir(dir), dbPath: filepath.Join(dir, dbFile)}
}

func fromExactDBPath(path string) Resolved {
	return Resolved{Dir: Dir(filepath.Dir(path)), dbPath: path}
}

// FromDBPath returns the storage layout anchored by an exact database path.
func FromDBPath(path string) Resolved {
	return fromExactDBPath(path)
}

// DBPath returns the local SQLite database path.
func (r Resolved) DBPath() string { return r.dbPath }

// BackupsDir returns the directory that holds local database backups.
func (r Resolved) BackupsDir() string { return r.Dir.BackupsDir() }

// SyncConfigPath returns the sync config path.
func (r Resolved) SyncConfigPath() string { return r.Dir.SyncConfigPath() }

// SyncStatePath returns the sync state path.
func (r Resolved) SyncStatePath() string { return r.Dir.SyncStatePath() }

// SyncLockPath returns the sync lock path.
func (r Resolved) SyncLockPath() string { return r.Dir.SyncLockPath() }

// SyncGitDir returns the bare git repository path for a sync remote.
func (r Resolved) SyncGitDir(name string) string { return r.Dir.SyncGitDir(name) }

// DBPath returns the default database path under the storage directory.
func (d Dir) DBPath() string { return filepath.Join(string(d), dbFile) }

// BackupsDir returns the directory that holds local database backups.
func (d Dir) BackupsDir() string { return filepath.Join(string(d), "backups") }

// SyncConfigPath returns the sync config path.
func (d Dir) SyncConfigPath() string { return filepath.Join(string(d), "config.json") }

// SyncStatePath returns the sync state path.
func (d Dir) SyncStatePath() string { return filepath.Join(string(d), "sync-state.json") }

// SyncLockPath returns the sync lock path.
func (d Dir) SyncLockPath() string { return filepath.Join(string(d), "sync.lock") }

// SyncGitDir returns the bare git repository path for a sync remote.
func (d Dir) SyncGitDir(name string) string { return filepath.Join(string(d), "sync-"+name+".git") }
