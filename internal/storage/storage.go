package storage

import (
	"fmt"
	"os"
	"path/filepath"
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
}

// Resolve applies the local storage override rules.
func Resolve(opts Options) (Resolved, error) {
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
	dir, err := defaultDir()
	if err != nil {
		return Resolved{}, err
	}
	return fromDir(dir), nil
}

func defaultDir() (string, error) {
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
