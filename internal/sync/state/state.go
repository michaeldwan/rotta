// Package state manages the per-install sync-state file and process lock.
//
// sync-state.json is the canonical home for the install's actor_id and
// per-backend bookkeeping. The DB schema deliberately does not store actor_id
// — identity is per-machine, and copying the DB to a new machine must not
// carry the old identity with it.
package state

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"syscall"

	"github.com/michaeldwan/things/internal/id"
)

const (
	stateFile = "sync-state.json"
	lockFile  = "sync.lock"
)

// State is the on-disk shape of sync-state.json.
type State struct {
	ActorID  string             `json:"actor_id"`
	Backends map[string]Backend `json:"backends,omitempty"`
}

// Backend holds per-backend sync bookkeeping. EngineState is opaque to
// everything outside the engine that owns the backend.
type Backend struct {
	LastSyncedAt string          `json:"last_synced_at,omitempty"`
	EngineState  json.RawMessage `json:"engine_state,omitempty"`
}

// ErrNoState is returned by Load when no sync-state.json exists at the given
// directory. Callers can use errors.Is to distinguish first-run from genuine
// I/O failures.
var ErrNoState = errors.New("state: sync-state.json not found")

// ParseError wraps a JSON parse failure with the offending path.
type ParseError struct {
	Path string
	Err  error
}

func (e *ParseError) Error() string {
	return fmt.Sprintf("state: parse %s: %v", e.Path, e.Err)
}

func (e *ParseError) Unwrap() error { return e.Err }

// Load reads sync-state.json from dir. Returns ErrNoState if the file does
// not exist, or *ParseError if it exists but cannot be decoded.
func Load(dir string) (*State, error) {
	path := filepath.Join(dir, stateFile)
	data, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return nil, ErrNoState
		}
		return nil, fmt.Errorf("state: read %s: %w", path, err)
	}
	var s State
	if err := json.Unmarshal(data, &s); err != nil {
		return nil, &ParseError{Path: path, Err: err}
	}
	return &s, nil
}

// Save writes sync-state.json atomically: temp file + rename. A crash
// mid-write leaves the previous file intact.
func (s *State) Save(dir string) error {
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return fmt.Errorf("state: mkdir %s: %w", dir, err)
	}
	data, err := json.MarshalIndent(s, "", "  ")
	if err != nil {
		return fmt.Errorf("state: marshal: %w", err)
	}
	data = append(data, '\n')

	tmp, err := os.CreateTemp(dir, stateFile+".tmp-*")
	if err != nil {
		return fmt.Errorf("state: temp file: %w", err)
	}
	tmpPath := tmp.Name()
	if _, err := tmp.Write(data); err != nil {
		tmp.Close()
		os.Remove(tmpPath)
		return fmt.Errorf("state: write %s: %w", tmpPath, err)
	}
	if err := tmp.Close(); err != nil {
		os.Remove(tmpPath)
		return fmt.Errorf("state: close %s: %w", tmpPath, err)
	}
	if err := os.Rename(tmpPath, filepath.Join(dir, stateFile)); err != nil {
		os.Remove(tmpPath)
		return fmt.Errorf("state: rename: %w", err)
	}
	return nil
}

// NewActorID generates a fresh per-install id. Stable for the life of the
// install, it identifies the origin in the sync commit message. It is NOT the
// LWW tiebreak — the merge tiebreaks on the row's updated_host (see merge.go).
func NewActorID() string {
	return id.New()
}

// Lock is a held BSD advisory file lock on sync.lock. Release with Release().
type Lock struct {
	f *os.File
}

// AcquireSyncLock takes an exclusive non-blocking lock on `dir/sync.lock`.
// Returns ErrLockHeld if another process already holds it.
func AcquireSyncLock(dir string) (*Lock, error) {
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return nil, fmt.Errorf("state: mkdir %s: %w", dir, err)
	}
	path := filepath.Join(dir, lockFile)
	f, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0o644)
	if err != nil {
		return nil, fmt.Errorf("state: open %s: %w", path, err)
	}
	if err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		f.Close()
		if errors.Is(err, syscall.EWOULDBLOCK) {
			return nil, ErrLockHeld
		}
		return nil, fmt.Errorf("state: flock %s: %w", path, err)
	}
	return &Lock{f: f}, nil
}

// ErrLockHeld is returned by AcquireSyncLock when another holder has the lock.
var ErrLockHeld = errors.New("state: sync lock held by another process")

// Release drops the lock and closes the underlying file descriptor.
func (l *Lock) Release() error {
	if l == nil || l.f == nil {
		return nil
	}
	err := syscall.Flock(int(l.f.Fd()), syscall.LOCK_UN)
	cerr := l.f.Close()
	l.f = nil
	if err != nil {
		return fmt.Errorf("state: unlock: %w", err)
	}
	if cerr != nil {
		return fmt.Errorf("state: close lock: %w", cerr)
	}
	return nil
}

// ConfigDir resolves the per-install state directory: $XDG_CONFIG_HOME/things
// or $HOME/.config/things if XDG is unset.
func ConfigDir() (string, error) {
	if x := os.Getenv("XDG_CONFIG_HOME"); x != "" {
		return filepath.Join(x, "things"), nil
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return "", fmt.Errorf("state: home dir: %w", err)
	}
	return filepath.Join(home, ".config", "things"), nil
}
