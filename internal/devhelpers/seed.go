// Package devhelpers holds the build-tag release signal (IsRelease) and the
// dev-store seeding logic shared by things-dev tooling. Seed and its helpers
// are always compiled (no build tag) — they are kept out of the release
// binary by the linker's dead-code elimination, since cmd/things imports
// this package only for IsRelease and never references Seed.
package devhelpers

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
	"time"

	"github.com/michaeldwan/things/internal/storage"
)

const lockRetryTimeout = 30 * time.Second

// Seed copies the live store into targetDir, stripping sync files, unless
// targetDir already holds a things.db (idempotent no-op). The source is not
// a parameter: Seed resolves it itself via storage.LiveDefaultDir(), which
// reads THINGS_DIR, else the default config dir. Lock and staging live in
// filepath.Dir(targetDir) — the caller's storage/ root — so concurrent
// first-time seeds serialize on a lockfile rather than racing to write the
// same destination directory.
func Seed(targetDir string) error {
	dbPath := filepath.Join(targetDir, "things.db")
	if exists(dbPath) {
		return nil
	}

	storageRoot := filepath.Dir(targetDir)
	if err := os.MkdirAll(storageRoot, 0o755); err != nil {
		return fmt.Errorf("mkdir %s: %w", storageRoot, err)
	}

	release, err := acquireLock(filepath.Join(storageRoot, ".dev-seed.lock"))
	if err != nil {
		return err
	}
	defer release()

	// Re-check under the lock: a concurrent seed may have finished while we
	// were waiting for it.
	if exists(dbPath) {
		return nil
	}

	liveDir, err := storage.LiveDefaultDir()
	if err != nil {
		return err
	}
	if !exists(liveDir) {
		return fmt.Errorf("no live store found at %s — run `things` at least once first", liveDir)
	}

	staging, err := os.MkdirTemp(storageRoot, "things-dev.tmp-")
	if err != nil {
		return fmt.Errorf("stage dir: %w", err)
	}
	defer os.RemoveAll(staging)

	if err := copyDir(liveDir, staging); err != nil {
		return fmt.Errorf("copy live store: %w", err)
	}
	if err := stripSyncFiles(staging); err != nil {
		return fmt.Errorf("strip sync files: %w", err)
	}
	if err := recaptureDB(liveDir, staging); err != nil {
		return fmt.Errorf("recapture things.db: %w", err)
	}

	// os.Rename refuses to land in an existing non-empty directory rather
	// than nesting into it (unlike shell `mv`), so a leftover partial
	// targetDir from an interrupted prior run fails loudly instead of
	// silently producing a nested store.
	if err := os.RemoveAll(targetDir); err != nil {
		return fmt.Errorf("clear %s: %w", targetDir, err)
	}
	if err := os.Rename(staging, targetDir); err != nil {
		return fmt.Errorf("move seeded store into place: %w", err)
	}

	fmt.Fprintf(os.Stderr, "devhelpers: seeded %s from %s\n", targetDir, liveDir)
	return nil
}

// acquireLock takes a BSD advisory lock (flock, matching the mechanism
// internal/sync/state uses for sync.lock) on path, retrying while another
// process holds it. Unlike an O_EXCL lockfile, the kernel releases a flock
// automatically when the holding process dies for any reason — including
// SIGKILL — so a crashed seed can never permanently wedge every future
// invocation. The returned func releases it.
func acquireLock(path string) (func(), error) {
	f, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0o644)
	if err != nil {
		return nil, fmt.Errorf("open lock %s: %w", path, err)
	}
	deadline := time.Now().Add(lockRetryTimeout)
	for {
		err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB)
		if err == nil {
			return func() {
				syscall.Flock(int(f.Fd()), syscall.LOCK_UN)
				f.Close()
			}, nil
		}
		if !errors.Is(err, syscall.EWOULDBLOCK) {
			f.Close()
			return nil, fmt.Errorf("lock %s: %w", path, err)
		}
		if time.Now().After(deadline) {
			f.Close()
			return nil, fmt.Errorf("lock %s: held by another seed after %s", path, lockRetryTimeout)
		}
		time.Sleep(200 * time.Millisecond)
	}
}

func exists(path string) bool {
	_, err := os.Stat(path)
	return err == nil
}

// copyDir shells out to cp -R: this is a one-time convenience copy of a
// developer's local store, not a hot path, and reimplementing a recursive,
// permission-preserving copy in Go buys nothing here.
func copyDir(src, dst string) error {
	cmd := exec.Command("cp", "-R", src+"/.", dst)
	out, err := cmd.CombinedOutput()
	if err != nil {
		return fmt.Errorf("%w: %s", err, out)
	}
	return nil
}

// stripSyncFiles removes anything that would let the isolated copy reach the
// live sync remote or spoof a live `things web` lock: config.json (remote
// list), sync-state.json (cursor/actor state), sync-*.git (bare mirror
// repos), and *.web.lock (a copied lock still names the live server's pid
// and port, which — if that process is still running — makes `things-dev
// web` defer to it instead of starting its own).
func stripSyncFiles(dir string) error {
	for _, name := range []string{"config.json", "sync-state.json"} {
		if err := os.Remove(filepath.Join(dir, name)); err != nil && !os.IsNotExist(err) {
			return err
		}
	}
	for _, pattern := range []string{"sync-*.git", "*.web.lock"} {
		matches, err := filepath.Glob(filepath.Join(dir, pattern))
		if err != nil {
			return err
		}
		for _, m := range matches {
			if err := os.RemoveAll(m); err != nil {
				return err
			}
		}
	}
	return nil
}

// recaptureDB re-copies things.db through sqlite3's online backup API when
// available. cp -R can grab things.db/-shm/-wal at different points during a
// live checkpoint and leave a torn snapshot; .backup re-reads the live DB as
// one consistent transaction, including any data still in the WAL that
// hasn't been checkpointed into the main file yet.
//
// This connects to the live store read-write, not -readonly: two read-only
// modes were tried and both are actually wrong here. `-readonly` requires
// -shm to already exist (WAL-mode databases can't be opened read-only
// without it) and fails outright in the common case — no live `things`
// process running, so -shm/-wal were already cleaned up on its last close.
// `file:...?immutable=1` opens without needing -shm, but silently ignores
// the WAL entirely, so it misses any row committed since the last
// checkpoint — the exact "torn/stale snapshot" problem this function exists
// to avoid. A plain read-write connection can trigger a WAL checkpoint if it
// happens to be the last connection to close, which rewrites the live
// things.db and truncates things.db-wal — but a checkpoint is a lossless,
// content-preserving consolidation (the same operation `things` itself
// performs on a clean exit), not a risk to the data.
//
// Falls back to the raw cp -R copy (already in place) when sqlite3 isn't
// installed — that fallback risks a torn copy under concurrent live writes,
// acceptable since this is a one-time dev-store convenience seed, not
// something correctness depends on.
func recaptureDB(liveDir, staging string) error {
	if _, err := exec.LookPath("sqlite3"); err != nil {
		return nil
	}
	for _, suffix := range []string{"", "-shm", "-wal"} {
		if err := os.Remove(filepath.Join(staging, "things.db"+suffix)); err != nil && !os.IsNotExist(err) {
			return err
		}
	}
	// Destination is always the fixed literal "things.db" run from staging as
	// cwd, so the .backup dot-command never interpolates a variable path —
	// sqlite3's dot-command tokenizer has no escaping for embedded quotes, so
	// a live-store path containing one would otherwise break the command.
	cmd := exec.Command("sqlite3", filepath.Join(liveDir, "things.db"), ".backup 'things.db'")
	cmd.Dir = staging
	out, err := cmd.CombinedOutput()
	if err != nil {
		return fmt.Errorf("%w: %s", err, out)
	}
	return nil
}
